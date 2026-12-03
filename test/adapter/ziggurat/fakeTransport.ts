import {EventEmitter} from "node:events";
import type {ZigguratTransport, ZigguratTransportEventMap} from "../../../src/adapter/ziggurat/driver/transport";
import {
    type ChildFlags,
    type EventFrame,
    FrameType,
    MAX_FRAME_SIZE,
    type NetworkState,
    NotificationCommand,
    type NotificationFrame,
    PROTOCOL_VERSION,
    RequestCommand,
    type ResponseBody,
    type ResponseFrame,
    Status,
} from "../../../src/adapter/ziggurat/driver/wire";
import {Buffalo} from "../../../src/buffalo";

/**
 * Server side of the Ziggurat wire format, for tests: the inverse of `wireDecode.ts`.
 *
 * Builds the frames a device sends (responses, events, notifications) from the same objects `decodeFrame` returns. Checked against
 * the reference vectors in `client.test.ts`, so it cannot drift from the real format.
 */

type ServerFrame = ResponseFrame | EventFrame | NotificationFrame;

/** The value of the synthetic `Unknown` members of the leniently decoded enums. */
const UNKNOWN_ENUM_MEMBER = -1;
/** The byte written for it: outside every leniently decoded enum. */
const UNKNOWN_WIRE_BYTE = 0xff;

/** Write up to 8 booleans as one byte, first argument in bit 0. */
function writeFlags(buffalo: Buffalo, ...bits: boolean[]): void {
    buffalo.writeUInt8(bits.reduce((byte, bit, index) => byte | (bit ? 1 << index : 0), 0));
}

function writeChildFlags(buffalo: Buffalo, flags: ChildFlags): void {
    buffalo.writeUInt8((flags.rxOnWhenIdle ? 1 : 0) | (flags.deviceType << 1));
}

function writeBytes(buffalo: Buffalo, bytes: Buffer, lengthWidth: 0 | 1 | 2): void {
    if (lengthWidth === 1) {
        buffalo.writeUInt8(bytes.length);
    } else if (lengthWidth === 2) {
        buffalo.writeUInt16(bytes.length);
    }

    buffalo.writeBuffer(bytes, bytes.length);
}

function writeText(buffalo: Buffalo, text: string): void {
    writeBytes(buffalo, Buffer.from(text, "utf8"), 2);
}

function writeNetworkState(buffalo: Buffalo, state: NetworkState): void {
    buffalo.writeUInt8(state.channel);
    buffalo.writeUInt8(state.nwkUpdateId);
    buffalo.writeUInt16(state.panId);
    buffalo.writeIeeeAddr(state.extendedPanId);
    buffalo.writeUInt16(state.nwkAddress);
    buffalo.writeIeeeAddr(state.ieeeAddress);
    writeBytes(buffalo, state.networkKey, 0);
    buffalo.writeUInt8(state.networkKeySeq);
    buffalo.writeUInt32(state.networkKeyTxCounter);
    writeBytes(buffalo, state.tcLinkKey, 0);
    writeFlags(buffalo, state.hasTclkSeed);
    writeBytes(buffalo, state.tclkSeed, 0);
    buffalo.writeUInt8(state.tclkFlavor);
    buffalo.writeInt8(state.txPower);
    buffalo.writeUInt32(state.apsFrameCounter);
}

function writeResponseBody(buffalo: Buffalo, command: RequestCommand, body: ResponseBody): void {
    // biome-ignore lint/suspicious/noExplicitAny: the body shape follows from the command
    const b = body as any;

    switch (command) {
        case RequestCommand.GetFirmwareInfo:
            buffalo.writeUInt8(b.protocolVersion);
            writeText(buffalo, b.version);
            break;
        case RequestCommand.GetHwAddress:
            buffalo.writeIeeeAddr(b.ieee);
            break;
        case RequestCommand.GetNetworkInfo:
            writeNetworkState(buffalo, b.state);
            buffalo.writeUInt16(b.keyCount);
            writeFlags(buffalo, b.started);
            break;
        case RequestCommand.ScanKeyTable:
        case RequestCommand.ScanChildren:
        case RequestCommand.ScanAddressCache:
        case RequestCommand.ScanRouteTable:
            buffalo.writeUInt16(b.count);
            break;
        case RequestCommand.CancelRequest:
            writeFlags(buffalo, b.cancelled);
            break;
        case RequestCommand.SendUnicast:
            buffalo.writeUInt8(b.apsSeq);
            break;
        default:
            throw new Error(`No response body for command ${command}`);
    }
}

function writeEventBody(buffalo: Buffalo, frame: EventFrame): void {
    switch (frame.command) {
        case RequestCommand.ScanKeyTable:
            writeBytes(buffalo, frame.body.key, 0);
            buffalo.writeUInt32(frame.body.txCounter);
            buffalo.writeUInt32(frame.body.rxCounter);
            buffalo.writeUInt8(frame.body.seq);
            buffalo.writeIeeeAddr(frame.body.partnerIeee);
            break;
        case RequestCommand.ScanChildren:
            buffalo.writeIeeeAddr(frame.body.ieee);
            buffalo.writeUInt16(frame.body.nwk);
            writeChildFlags(buffalo, frame.body.flags);
            break;
        case RequestCommand.ScanAddressCache:
            buffalo.writeIeeeAddr(frame.body.ieee);
            buffalo.writeUInt16(frame.body.nwk);
            break;
        case RequestCommand.ScanRouteTable:
            buffalo.writeUInt16(frame.body.destination);
            buffalo.writeUInt16(frame.body.nextHop);
            buffalo.writeUInt8(frame.body.pathCost);
            break;
        case RequestCommand.EnergyScan:
            buffalo.writeUInt8(frame.body.channel);
            buffalo.writeInt8(frame.body.rssi);
            break;
        case RequestCommand.NetworkScan:
            buffalo.writeUInt8(frame.body.channel);
            buffalo.writeUInt16(frame.body.source);
            buffalo.writeUInt16(frame.body.panId);
            buffalo.writeIeeeAddr(frame.body.extendedPanId);
            writeFlags(buffalo, frame.body.permitJoining, frame.body.routerCapacity, frame.body.endDeviceCapacity);
            buffalo.writeUInt8(frame.body.stackProfile);
            buffalo.writeUInt8(frame.body.protocolVersion);
            buffalo.writeUInt8(frame.body.deviceDepth);
            buffalo.writeUInt8(frame.body.updateId);
            buffalo.writeUInt8(frame.body.lqi);
            buffalo.writeInt8(frame.body.rssi);
            break;
        case RequestCommand.PacketCapture:
            buffalo.writeUInt8(frame.body.channel);
            buffalo.writeInt8(frame.body.rssi);
            buffalo.writeUInt8(frame.body.lqi);
            writeBytes(buffalo, frame.body.psdu, 2);
            break;
    }
}

function writeNotificationBody(buffalo: Buffalo, frame: NotificationFrame): void {
    switch (frame.command) {
        case NotificationCommand.Hello:
            buffalo.writeUInt8(frame.body.protocolVersion);
            writeFlags(buffalo, frame.body.configured);
            break;
        case NotificationCommand.LastReset:
            writeText(buffalo, frame.body.message);
            break;
        case NotificationCommand.ReceivedAps:
            buffalo.writeUInt16(frame.body.source);
            buffalo.writeUInt16(frame.body.destination);
            writeFlags(buffalo, frame.body.hasGroup, frame.body.apsEncrypted);
            buffalo.writeUInt16(frame.body.group);
            buffalo.writeUInt16(frame.body.profileId);
            buffalo.writeUInt16(frame.body.clusterId);
            buffalo.writeUInt8(frame.body.srcEp);
            buffalo.writeUInt8(frame.body.dstEp);
            buffalo.writeUInt8(frame.body.lqi);
            buffalo.writeInt8(frame.body.rssi);
            writeBytes(buffalo, frame.body.data, 2);
            break;
        case NotificationCommand.SendConfirm:
        case NotificationCommand.ApsAckConfirm:
        case NotificationCommand.BroadcastConfirm:
            buffalo.writeUInt8(lenientEnumByte(frame.body.status));
            break;
        case NotificationCommand.ReceivedGpdf:
            buffalo.writeUInt8(frame.body.macSequenceNumber);
            writeFlags(buffalo, frame.body.hasSourceIeee);
            buffalo.writeIeeeAddr(frame.body.sourceIeee);
            buffalo.writeUInt8(frame.body.lqi);
            buffalo.writeInt8(frame.body.rssi);
            writeBytes(buffalo, frame.body.data, 2);
            break;
        case NotificationCommand.DeviceJoined:
            buffalo.writeUInt16(frame.body.nwk);
            buffalo.writeIeeeAddr(frame.body.ieee);
            buffalo.writeUInt16(frame.body.parent);
            writeChildFlags(buffalo, frame.body.flags);
            break;
        case NotificationCommand.DeviceLeft:
            buffalo.writeUInt16(frame.body.nwk);
            writeFlags(buffalo, frame.body.hasIeee, frame.body.rejoin, frame.body.hasRouterIeee);
            buffalo.writeIeeeAddr(frame.body.ieee);
            buffalo.writeUInt8(lenientEnumByte(frame.body.reason));
            buffalo.writeUInt16(frame.body.router);
            buffalo.writeIeeeAddr(frame.body.routerIeee);
            break;
        case NotificationCommand.FrameCounter:
        case NotificationCommand.ApsFrameCounter:
            buffalo.writeUInt32(frame.body.frameCounter);
            break;
        case NotificationCommand.LinkKey:
            buffalo.writeIeeeAddr(frame.body.ieee);
            writeBytes(buffalo, frame.body.key, 0);
            break;
        case NotificationCommand.ApsDecryptFailure:
            buffalo.writeUInt16(frame.body.source);
            buffalo.writeIeeeAddr(frame.body.sourceIeee);
            buffalo.writeUInt32(frame.body.frameCounter);
            buffalo.writeUInt8(lenientEnumByte(frame.body.keyId));
            break;
        case NotificationCommand.RouteRecord:
            buffalo.writeUInt16(frame.body.destination);
            buffalo.writeUInt8(frame.body.relays.length);

            for (const relay of frame.body.relays) {
                buffalo.writeUInt16(relay);
            }

            break;
    }
}

/**
 * The byte of a value of an enum decoded leniently (send status, leave reason, key id): the synthetic `Unknown` (-1) has no
 * wire value of its own and is written as 0xFF, which no such enum defines, so it decodes back to `Unknown`.
 */
function lenientEnumByte(value: number): number {
    return value === UNKNOWN_ENUM_MEMBER ? UNKNOWN_WIRE_BYTE : value;
}

/** Encode a device -> host frame. Takes the same shape `decodeFrame` returns. */
export function encodeServerFrame(frame: ServerFrame): Buffer {
    const buffalo = new Buffalo(Buffer.alloc(MAX_FRAME_SIZE));

    buffalo.writeUInt8(frame.command);
    buffalo.writeUInt16((frame.requestId << 2) | frame.frameType);

    switch (frame.frameType) {
        case FrameType.Response: {
            if (frame.status === Status.Unknown) {
                throw new Error("Status.Unknown has no wire value; build the frame by hand");
            }

            buffalo.writeUInt8(frame.status);

            if (frame.status === Status.RateLimited) {
                buffalo.writeUInt32(frame.retryInMs ?? 0);
            } else if (frame.body !== undefined) {
                writeResponseBody(buffalo, frame.command, frame.body);
            }

            break;
        }
        case FrameType.Event: {
            writeEventBody(buffalo, frame);
            break;
        }
        case FrameType.Notification: {
            writeNotificationBody(buffalo, frame);
            break;
        }
    }

    return Buffer.from(buffalo.getWritten());
}

// -- frame builders ------------------------------------------------------------------------

/** An OK response to `command` with `requestId`, carrying `body` when the command has one. */
export function okResponse(command: RequestCommand, requestId: number, body?: ResponseBody): Buffer {
    return encodeServerFrame({frameType: FrameType.Response, command, requestId, status: Status.Ok, body});
}

/** A non-OK response. `retryInMs` is written for RateLimited only. */
export function statusResponse(command: RequestCommand, requestId: number, status: Status, retryInMs?: number): Buffer {
    return encodeServerFrame({frameType: FrameType.Response, command, requestId, status, retryInMs});
}

/** A streamed event: `body` must match `command` (e.g. a ChildEntry for ScanChildren). */
export function eventFrame<C extends EventFrame["command"]>(command: C, requestId: number, body: Extract<EventFrame, {command: C}>["body"]): Buffer {
    return encodeServerFrame({frameType: FrameType.Event, command, requestId, body} as EventFrame);
}

/** A notification: `body` must match `command`. Confirms pass the send's request id; everything else uses 0. */
export function notificationFrame<C extends NotificationCommand>(
    command: C,
    body: Extract<NotificationFrame, {command: C}>["body"],
    requestId = 0,
): Buffer {
    return encodeServerFrame({frameType: FrameType.Notification, command, requestId, body} as NotificationFrame);
}

/** The connection-opening Hello. */
export function helloFrame(configured = false, protocolVersion = PROTOCOL_VERSION): Buffer {
    return notificationFrame(NotificationCommand.Hello, {protocolVersion, configured});
}

/** The command and request id of a frame the client sent (its 3-byte header). */
export function requestHeader(frame: Buffer): {command: RequestCommand; requestId: number} {
    return {command: frame.readUInt8(0), requestId: frame.readUInt16LE(1) >> 2};
}

// -- transport ---------------------------------------------------------------------------

/** In-memory {@link ZigguratTransport}: records what the client sends and lets the test play the server. */
export class FakeTransport extends EventEmitter<ZigguratTransportEventMap> implements ZigguratTransport {
    /** Every frame the client sent, in order. */
    public readonly sent: Buffer[] = [];
    public isOpen = false;
    public openCalls = 0;
    public closeCalls = 0;
    /** When set, the next `open()` rejects with it and the transport emits `close` with it, like the WebSocket does. */
    public openError: Error | undefined;
    /** When set, `send()` throws it. */
    public sendError: Error | undefined;

    public open(): Promise<void> {
        this.openCalls += 1;

        if (this.openError) {
            const error = this.openError;

            this.openError = undefined;
            this.emit("close", error);

            return Promise.reject(error);
        }

        this.isOpen = true;

        return Promise.resolve();
    }

    public send(frame: Buffer): void {
        if (this.sendError) {
            throw this.sendError;
        }

        if (!this.isOpen) {
            throw new Error("Not connected");
        }

        this.sent.push(frame);
    }

    public close(): Promise<void> {
        this.closeCalls += 1;

        if (this.isOpen) {
            this.isOpen = false;
            this.emit("close");
        }

        return Promise.resolve();
    }

    /** Deliver one frame from the server. */
    public receive(frame: Buffer): void {
        this.emit("frame", frame);
    }

    /** Lose the connection without the owner asking. */
    public drop(error: Error = new Error("connection lost")): void {
        this.isOpen = false;
        this.emit("close", error);
    }

    /** Header of the last frame the client sent. */
    public lastRequest(): {command: RequestCommand; requestId: number} {
        const frame = this.sent[this.sent.length - 1];

        if (!frame) {
            throw new Error("Nothing sent");
        }

        return requestHeader(frame);
    }
}
