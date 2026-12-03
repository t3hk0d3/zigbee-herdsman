/**
 * Ziggurat binary control protocol: decoding of the frames a device sends (responses, events and notifications).
 *
 * Mirrors the payload parsers of `crates/ziggurat-protocol/src/wire.rs` of Ziggurat (protocol version 2). Like the Rust parser, bytes
 * after the last known field of a payload are ignored, so a newer device that appends fields still decodes.
 */

import {Buffalo} from "../../../buffalo";
import type {Eui64} from "../../../zspec/tstypes";
import {
    type AddressEntry,
    type ApsDecryptFailPayload,
    type BeaconPayload,
    type CancelResultPayload,
    type CapturedPacketPayload,
    ChildDeviceType,
    type ChildEntry,
    type ChildFlags,
    type DeviceJoinedPayload,
    type DeviceLeftPayload,
    type EnergyResultPayload,
    type EventFrame,
    type FirmwareInfoPayload,
    type FrameCounterPayload,
    FrameType,
    type HelloPayload,
    type HwAddressPayload,
    type KeyEntry,
    KeyId,
    type LastResetPayload,
    LeaveReason,
    type LinkKeyPayload,
    type NetworkInfoPayload,
    type NetworkState,
    NotificationCommand,
    type NotificationFrame,
    type ReceivedApsPayload,
    type ReceivedGpdfPayload,
    RequestCommand,
    type ResponseBody,
    type ResponseFrame,
    type RouteEntry,
    type RouteRecordPayload,
    type ScanCountPayload,
    type SendConfirmPayload,
    SendStatus,
    type SendUnicastResultPayload,
    Status,
    TclkFlavorId,
} from "./wire";

/** A frame from the device that cannot be decoded: truncated, of a type or command this codec does not know, or with an invalid value. */
export class ZigguratDecodeError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "ZigguratDecodeError";
    }
}

/** Format a command byte for an error message. */
function hexByte(value: number): string {
    return `0x${value.toString(16).padStart(2, "0")}`;
}

/** Whether `value` is a member of the numeric enum `enumeration` (numeric enums map every value back to its name). */
/** The value of the synthetic `Unknown` member of the enums decoded leniently ({@link SendStatus}, {@link LeaveReason}, {@link KeyId}). */
const UNKNOWN_ENUM_MEMBER = -1;

function isMember(enumeration: object, value: number): boolean {
    return typeof (enumeration as Record<number, unknown>)[value] === "string";
}

/** Buffalo over a received frame that reports a read past the end as a decode error instead of throwing or truncating. */
class FrameReader extends Buffalo {
    private need(length: number): void {
        if (this.position + length > this.buffer.length) {
            throw new ZigguratDecodeError(`Ziggurat frame truncated: needs ${length} byte(s) at offset ${this.position} of ${this.buffer.length}`);
        }
    }

    public override readUInt8(): number {
        this.need(1);
        return super.readUInt8();
    }

    public override readUInt16(): number {
        this.need(2);
        return super.readUInt16();
    }

    public override readUInt32(): number {
        this.need(4);
        return super.readUInt32();
    }

    public override readInt8(): number {
        this.need(1);
        return super.readInt8();
    }

    /** A copy: the result must not alias the buffer the frame arrived in. */
    public override readBuffer(length: number): Buffer {
        this.need(length);
        return Buffer.from(super.readBuffer(length));
    }

    /** A flags byte: bit 0 first. */
    public readFlags(): number {
        return this.readUInt8();
    }

    /** A value of a numeric enum, rejecting what the device's own parser would reject. */
    public readEnum<E extends number>(enumeration: object, name: string, value = this.readUInt8()): E {
        if (!isMember(enumeration, value)) {
            throw new ZigguratDecodeError(`Ziggurat ${name} ${value} is not valid`);
        }

        return value as E;
    }

    /**
     * A value of a numeric enum a newer server may extend: a value this codec does not know is its synthetic `Unknown` (-1)
     * member instead of a decode error, so the frame is still delivered.
     */
    public readLenientEnum<E extends number>(enumeration: object): E {
        const value = this.readUInt8();

        return (isMember(enumeration, value) ? value : UNKNOWN_ENUM_MEMBER) as E;
    }

    public readText(length: number): string {
        return this.readBuffer(length).toString("utf8");
    }

    /** A list of `count` NWK addresses. */
    public readNwks(count: number): number[] {
        const nwks: number[] = [];

        for (let i = 0; i < count; i++) {
            nwks.push(this.readUInt16());
        }

        return nwks;
    }
}

function readChildFlags(reader: FrameReader): ChildFlags {
    const flags = reader.readFlags();

    return {rxOnWhenIdle: (flags & 1) !== 0, deviceType: reader.readEnum<ChildDeviceType>(ChildDeviceType, "child device type", (flags >> 1) & 3)};
}

function readNetworkState(reader: FrameReader): NetworkState {
    const channel = reader.readUInt8();
    const nwkUpdateId = reader.readUInt8();
    const panId = reader.readUInt16();
    const extendedPanId = reader.readIeeeAddr();
    const nwkAddress = reader.readUInt16();
    const ieeeAddress = reader.readIeeeAddr();
    const networkKey = reader.readBuffer(16);
    const networkKeySeq = reader.readUInt8();
    const networkKeyTxCounter = reader.readUInt32();
    const tcLinkKey = reader.readBuffer(16);
    const hasTclkSeed = (reader.readFlags() & 1) !== 0;
    const tclkSeed = reader.readBuffer(16);
    const tclkFlavor = reader.readEnum<TclkFlavorId>(TclkFlavorId, "trust center link key flavor");
    const txPower = reader.readInt8();
    const apsFrameCounter = reader.readUInt32();

    return {
        channel,
        nwkUpdateId,
        panId,
        extendedPanId,
        nwkAddress,
        ieeeAddress,
        networkKey,
        networkKeySeq,
        networkKeyTxCounter,
        tcLinkKey,
        hasTclkSeed,
        tclkSeed,
        tclkFlavor,
        txPower,
        apsFrameCounter,
    };
}

// -- response bodies ---------------------------------------------------------------------

function readFirmwareInfo(reader: FrameReader): FirmwareInfoPayload {
    const protocolVersion = reader.readUInt8();

    return {protocolVersion, version: reader.readText(reader.readUInt16())};
}

function readHwAddress(reader: FrameReader): HwAddressPayload {
    return {ieee: reader.readIeeeAddr()};
}

function readNetworkInfo(reader: FrameReader): NetworkInfoPayload {
    const state = readNetworkState(reader);
    const keyCount = reader.readUInt16();

    return {state, keyCount, started: (reader.readFlags() & 1) !== 0};
}

function readScanCount(reader: FrameReader): ScanCountPayload {
    return {count: reader.readUInt16()};
}

function readCancelResult(reader: FrameReader): CancelResultPayload {
    return {cancelled: (reader.readFlags() & 1) !== 0};
}

function readSendUnicastResult(reader: FrameReader): SendUnicastResultPayload {
    return {apsSeq: reader.readUInt8()};
}

/** The body an OK response to `command` carries, if it has one. */
function readResponseBody(reader: FrameReader, command: RequestCommand): ResponseBody | undefined {
    switch (command) {
        case RequestCommand.GetFirmwareInfo:
            return readFirmwareInfo(reader);
        case RequestCommand.GetHwAddress:
            return readHwAddress(reader);
        case RequestCommand.GetNetworkInfo:
            return readNetworkInfo(reader);
        case RequestCommand.ScanKeyTable:
        case RequestCommand.ScanChildren:
        case RequestCommand.ScanAddressCache:
        case RequestCommand.ScanRouteTable:
            return readScanCount(reader);
        case RequestCommand.CancelRequest:
            return readCancelResult(reader);
        case RequestCommand.SendUnicast:
            return readSendUnicastResult(reader);
        default:
            return undefined;
    }
}

function decodeResponse(reader: FrameReader, command: number, requestId: number): ResponseFrame {
    if (!isMember(RequestCommand, command)) {
        throw new ZigguratDecodeError(`Ziggurat response to unknown request command ${hexByte(command)}`);
    }

    const frame: ResponseFrame = {frameType: FrameType.Response, command, requestId, status: Status.Ok};
    const statusByte = reader.readUInt8();

    if (!isMember(Status, statusByte)) {
        frame.status = Status.Unknown;
    } else {
        frame.status = statusByte;

        if (statusByte === Status.RateLimited) {
            frame.retryInMs = reader.readUInt32();
        } else if (statusByte === Status.Ok) {
            const body = readResponseBody(reader, command);

            if (body !== undefined) {
                frame.body = body;
            }
        }
    }

    return frame;
}

// -- events ------------------------------------------------------------------------------

function readKeyEntry(reader: FrameReader): KeyEntry {
    const key = reader.readBuffer(16);
    const txCounter = reader.readUInt32();
    const rxCounter = reader.readUInt32();
    const seq = reader.readUInt8();

    return {key, txCounter, rxCounter, seq, partnerIeee: reader.readIeeeAddr()};
}

function readChildEntry(reader: FrameReader): ChildEntry {
    const ieee = reader.readIeeeAddr();
    const nwk = reader.readUInt16();

    return {ieee, nwk, flags: readChildFlags(reader)};
}

function readAddressEntry(reader: FrameReader): AddressEntry {
    const ieee = reader.readIeeeAddr();

    return {ieee, nwk: reader.readUInt16()};
}

function readRouteEntry(reader: FrameReader): RouteEntry {
    const destination = reader.readUInt16();
    const nextHop = reader.readUInt16();

    return {destination, nextHop, pathCost: reader.readUInt8()};
}

function readEnergyResult(reader: FrameReader): EnergyResultPayload {
    const channel = reader.readUInt8();

    return {channel, rssi: reader.readInt8()};
}

function readBeacon(reader: FrameReader): BeaconPayload {
    const channel = reader.readUInt8();
    const source = reader.readUInt16();
    const panId = reader.readUInt16();
    const extendedPanId = reader.readIeeeAddr();
    const flags = reader.readFlags();
    const stackProfile = reader.readUInt8();
    const protocolVersion = reader.readUInt8();
    const deviceDepth = reader.readUInt8();
    const updateId = reader.readUInt8();
    const lqi = reader.readUInt8();
    const rssi = reader.readInt8();

    return {
        channel,
        source,
        panId,
        extendedPanId,
        permitJoining: (flags & 1) !== 0,
        routerCapacity: (flags & 2) !== 0,
        endDeviceCapacity: (flags & 4) !== 0,
        stackProfile,
        protocolVersion,
        deviceDepth,
        updateId,
        lqi,
        rssi,
    };
}

function readCapturedPacket(reader: FrameReader): CapturedPacketPayload {
    const channel = reader.readUInt8();
    const rssi = reader.readInt8();
    const lqi = reader.readUInt8();

    return {channel, rssi, lqi, psdu: reader.readBuffer(reader.readUInt16())};
}

function decodeEvent(reader: FrameReader, command: number, requestId: number): EventFrame {
    const frame = {frameType: FrameType.Event, requestId} as const;

    switch (command) {
        case RequestCommand.ScanKeyTable:
            return {...frame, command, body: readKeyEntry(reader)};
        case RequestCommand.ScanChildren:
            return {...frame, command, body: readChildEntry(reader)};
        case RequestCommand.ScanAddressCache:
            return {...frame, command, body: readAddressEntry(reader)};
        case RequestCommand.ScanRouteTable:
            return {...frame, command, body: readRouteEntry(reader)};
        case RequestCommand.EnergyScan:
            return {...frame, command, body: readEnergyResult(reader)};
        case RequestCommand.NetworkScan:
            return {...frame, command, body: readBeacon(reader)};
        case RequestCommand.PacketCapture:
            return {...frame, command, body: readCapturedPacket(reader)};
        default:
            throw new ZigguratDecodeError(`Ziggurat event with unknown command ${hexByte(command)}`);
    }
}

// -- notifications -----------------------------------------------------------------------

function readHello(reader: FrameReader): HelloPayload {
    const protocolVersion = reader.readUInt8();

    return {protocolVersion, configured: (reader.readFlags() & 1) !== 0};
}

function readLastReset(reader: FrameReader): LastResetPayload {
    return {message: reader.readText(reader.readUInt16())};
}

function readReceivedAps(reader: FrameReader): ReceivedApsPayload {
    const source = reader.readUInt16();
    const destination = reader.readUInt16();
    const flags = reader.readFlags();
    const group = reader.readUInt16();
    const profileId = reader.readUInt16();
    const clusterId = reader.readUInt16();
    const srcEp = reader.readUInt8();
    const dstEp = reader.readUInt8();
    const lqi = reader.readUInt8();
    const rssi = reader.readInt8();

    return {
        source,
        destination,
        hasGroup: (flags & 1) !== 0,
        apsEncrypted: (flags & 2) !== 0,
        group,
        profileId,
        clusterId,
        srcEp,
        dstEp,
        lqi,
        rssi,
        data: reader.readBuffer(reader.readUInt16()),
    };
}

function readSendConfirm(reader: FrameReader): SendConfirmPayload {
    return {status: reader.readLenientEnum<SendStatus>(SendStatus)};
}

function readReceivedGpdf(reader: FrameReader): ReceivedGpdfPayload {
    const macSequenceNumber = reader.readUInt8();
    const hasSourceIeee = (reader.readFlags() & 1) !== 0;
    const sourceIeee: Eui64 = reader.readIeeeAddr();
    const lqi = reader.readUInt8();
    const rssi = reader.readInt8();

    return {macSequenceNumber, hasSourceIeee, sourceIeee, lqi, rssi, data: reader.readBuffer(reader.readUInt16())};
}

function readDeviceJoined(reader: FrameReader): DeviceJoinedPayload {
    const nwk = reader.readUInt16();
    const ieee = reader.readIeeeAddr();
    const parent = reader.readUInt16();

    return {nwk, ieee, parent, flags: readChildFlags(reader)};
}

function readDeviceLeft(reader: FrameReader): DeviceLeftPayload {
    const nwk = reader.readUInt16();
    const flags = reader.readFlags();
    const ieee = reader.readIeeeAddr();
    const reason = reader.readLenientEnum<LeaveReason>(LeaveReason);
    const router = reader.readUInt16();

    return {
        nwk,
        hasIeee: (flags & 1) !== 0,
        rejoin: (flags & 2) !== 0,
        hasRouterIeee: (flags & 4) !== 0,
        ieee,
        reason,
        router,
        routerIeee: reader.readIeeeAddr(),
    };
}

function readFrameCounter(reader: FrameReader): FrameCounterPayload {
    return {frameCounter: reader.readUInt32()};
}

function readLinkKey(reader: FrameReader): LinkKeyPayload {
    const ieee = reader.readIeeeAddr();

    return {ieee, key: reader.readBuffer(16)};
}

function readApsDecryptFail(reader: FrameReader): ApsDecryptFailPayload {
    const source = reader.readUInt16();
    const sourceIeee = reader.readIeeeAddr();
    const frameCounter = reader.readUInt32();

    return {source, sourceIeee, frameCounter, keyId: reader.readLenientEnum<KeyId>(KeyId)};
}

function readRouteRecord(reader: FrameReader): RouteRecordPayload {
    const destination = reader.readUInt16();

    return {destination, relays: reader.readNwks(reader.readUInt8())};
}

function decodeNotification(reader: FrameReader, command: number, requestId: number): NotificationFrame {
    const frame = {frameType: FrameType.Notification, requestId} as const;

    switch (command) {
        case NotificationCommand.Hello:
            return {...frame, command, body: readHello(reader)};
        case NotificationCommand.LastReset:
            return {...frame, command, body: readLastReset(reader)};
        case NotificationCommand.ReceivedAps:
            return {...frame, command, body: readReceivedAps(reader)};
        case NotificationCommand.SendConfirm:
        case NotificationCommand.ApsAckConfirm:
        case NotificationCommand.BroadcastConfirm:
            return {...frame, command, body: readSendConfirm(reader)};
        case NotificationCommand.ReceivedGpdf:
            return {...frame, command, body: readReceivedGpdf(reader)};
        case NotificationCommand.DeviceJoined:
            return {...frame, command, body: readDeviceJoined(reader)};
        case NotificationCommand.DeviceLeft:
            return {...frame, command, body: readDeviceLeft(reader)};
        case NotificationCommand.FrameCounter:
        case NotificationCommand.ApsFrameCounter:
            return {...frame, command, body: readFrameCounter(reader)};
        case NotificationCommand.LinkKey:
            return {...frame, command, body: readLinkKey(reader)};
        case NotificationCommand.ApsDecryptFailure:
            return {...frame, command, body: readApsDecryptFail(reader)};
        case NotificationCommand.RouteRecord:
            return {...frame, command, body: readRouteRecord(reader)};
        default:
            throw new ZigguratDecodeError(`Ziggurat notification with unknown command ${hexByte(command)}`);
    }
}

/**
 * Decode one frame received from the device.
 * @param data One complete frame, header included
 * @throws ZigguratDecodeError if the frame is truncated, is of a type or command this codec does not know (a REQUEST frame is never
 *   sent by a device), or carries a value outside an enum
 */
export function decodeFrame(data: Buffer): ResponseFrame | EventFrame | NotificationFrame {
    const reader = new FrameReader(data);
    const command = reader.readUInt8();
    const typeAndId = reader.readUInt16();
    const requestId = typeAndId >> 2;

    switch (typeAndId & 3) {
        case FrameType.Response:
            return decodeResponse(reader, command, requestId);
        case FrameType.Event:
            return decodeEvent(reader, command, requestId);
        case FrameType.Notification:
            return decodeNotification(reader, command, requestId);
        default:
            throw new ZigguratDecodeError(`Ziggurat device sent a REQUEST frame (command ${hexByte(command)})`);
    }
}
