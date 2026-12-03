/**
 * Ziggurat binary control protocol: header, enums, payload types and request encoding.
 *
 * Mirrors `crates/ziggurat-protocol/src/wire.rs` of Ziggurat (protocol version 2), the source of truth for the wire format.
 * Multi-byte integers are little-endian and bit fields pack LSB first, in declaration order.
 *
 * Naming: enum members keep the Rust names (PascalCase). Payload properties are camelCase versions of the Rust field names.
 * Bits that are reserved on the wire, and counts/lengths that follow from a list or buffer, are not part of the TypeScript types.
 */

import {Buffalo} from "../../../buffalo";
import type {Eui64} from "../../../zspec/tstypes";

/** Protocol version this codec speaks (`PROTOCOL_VERSION` in wire.rs). */
export const PROTOCOL_VERSION = 2;

/** Upper bound of one encoded frame, header included (`MAX_FRAME` in wire.rs). */
export const MAX_FRAME_SIZE = 512;

/** Request ids are 14 bits wide; 0 is reserved for notifications. */
export const MAX_REQUEST_ID = 0x3fff;

/** Host -> device opcodes. Responses and events echo the opcode of their request. */
export enum RequestCommand {
    // Device management
    Reset = 0x00,
    GetFirmwareInfo = 0x01,
    GetHwAddress = 0x02,
    Shutdown = 0x03,
    // Phased bring-up: configure, load state into the stopped stack, start
    Configure = 0x10,
    LoadKeyTable = 0x11,
    LoadChildren = 0x12,
    LoadAddressCache = 0x13,
    LoadRouteTable = 0x14,
    LoadSourceRoutes = 0x15,
    StartNetwork = 0x16,
    // Introspection
    GetNetworkInfo = 0x20,
    ScanKeyTable = 0x21,
    ScanChildren = 0x22,
    ScanAddressCache = 0x23,
    ScanRouteTable = 0x24,
    // Send path and runtime control
    SendUnicast = 0x30,
    SendBroadcast = 0x31,
    SendGroupcast = 0x32,
    CancelRequest = 0x33,
    PermitJoins = 0x34,
    SetChannel = 0x35,
    SetNwkUpdateId = 0x36,
    SetProvisionalKey = 0x37,
    SetTunable = 0x38,
    SendGpdf = 0x39,
    AddEndpoint = 0x3a,
    SetManufacturerCodes = 0x3b,
    SetConcentrator = 0x3c,
    // Radio scans and packet capture
    EnergyScan = 0x40,
    NetworkScan = 0x41,
    PacketCapture = 0x42,
    PacketCaptureChannel = 0x43,
}

/** Device -> host opcodes of unsolicited notification frames. A separate namespace from {@link RequestCommand}. */
export enum NotificationCommand {
    // Connection lifecycle
    Hello = 0x00,
    LastReset = 0x01,
    // Traffic
    ReceivedAps = 0x10,
    SendConfirm = 0x11,
    ApsAckConfirm = 0x12,
    BroadcastConfirm = 0x13,
    ReceivedGpdf = 0x14,
    // Network membership
    DeviceJoined = 0x20,
    DeviceLeft = 0x21,
    // Security and routing state the host must persist or act on
    FrameCounter = 0x30,
    ApsFrameCounter = 0x31,
    LinkKey = 0x32,
    ApsDecryptFailure = 0x33,
    RouteRecord = 0x34,
}

/** What a frame is, and which namespace its command byte indexes. Two bits of the header. */
export enum FrameType {
    Request = 0,
    Response = 1,
    Event = 2,
    Notification = 3,
}

/**
 * Response status. Unknown values must be treated as a generic failure.
 * `RateLimited` is followed by a `u32` `retry_in_ms`.
 */
export enum Status {
    Ok = 0x00,
    MalformedPayload = 0x01,
    UnknownCommand = 0x02,
    InvalidRequest = 0x03,
    // Lifecycle
    NotConfigured = 0x10,
    NotStarted = 0x11,
    AlreadyStarted = 0x12,
    // Send admission
    RateLimited = 0x20,
    BudgetExhausted = 0x21,
    PayloadTooLong = 0x22,
    SecurityUnavailable = 0x23,
    NoRoute = 0x24,
    // Execution
    RadioError = 0x30,
    NetworkStartFailed = 0x31,
    ScanFailed = 0x32,
    // Device-side failures
    ResponseTooLarge = 0x40,
    /** Never on the wire: what decoding reports for a status byte this codec does not know. */
    Unknown = -1,
}

/** A send's terminal verdict, carried by SendConfirm, ApsAckConfirm and BroadcastConfirm. */
export enum SendStatus {
    Success = 0,
    RouteDiscoveryTimeout = 1,
    RouteDiscoveryNoEntry = 2,
    RouteInactiveAfterDiscovery = 3,
    NwkNoAck = 4,
    CcaFailure = 5,
    TransmitFailed = 6,
    ApsAckTimeout = 7,
    BroadcastQuorumNotReached = 8,
    IndirectExpired = 9,
    FrameBudgetExhausted = 10,
    Cancelled = 11,
    RadioError = 12,
    HandoffTimeout = 13,
    FrameTooLong = 14,
    GpdfExpired = 15,
    GpdfReplaced = 16,
    /** Never on the wire: what decoding reports for a status a newer server added. A delivery failure. */
    Unknown = -1,
}

/** Role a Configure sets the node up as. */
export enum NodeRole {
    Coordinator = 0,
    Router = 1,
}

/** The trust-center-link-key derivation scheme carried over from a prior stack. */
export enum TclkFlavorId {
    ZStack = 0,
    Ezsp = 1,
}

/** A restored child's type. `Unknown` is restored as a sleepy end device. */
export enum ChildDeviceType {
    Unknown = 0,
    Router = 1,
    EndDevice = 2,
}

/** Which key an undecryptable APS frame was secured with. */
export enum KeyId {
    Data = 0,
    Network = 1,
    KeyTransport = 2,
    KeyLoad = 3,
    /** Never on the wire: what decoding reports for a key id a newer server added. */
    Unknown = -1,
}

/** How the stack learned a device left. */
export enum LeaveReason {
    Announced = 0,
    RouterReported = 1,
    KeepaliveTimeout = 2,
    /** Never on the wire: what decoding reports for a reason a newer server added. */
    Unknown = -1,
}

/** How the host wants a unicast routed. */
export enum RouteControl {
    /** Leave routing entirely to the stack. */
    StackDecides = 0,
    /** Use `nextHop` only if the stack has no route of its own. */
    HintNextHop = 1,
    /** Use `nextHop` unconditionally. */
    ForceNextHop = 2,
    /** Use `relays` as a source route only if the stack has no route of its own. */
    HintSourceRoute = 3,
    /** Use `relays` as a source route unconditionally. */
    ForceSourceRoute = 4,
}

/** Who a GPDF is for. A Maintenance frame carries no GPD ID, so it reaches whichever GPD listens. */
export enum GpdfTargetKind {
    SrcId = 0,
    Ieee = 1,
    Maintenance = 2,
}

/** The 3-byte header leading every frame in both directions. `command` indexes the namespace selected by `frameType`. */
export interface Header {
    command: number;
    /** 14 bits; 0 for notifications that do not belong to a request. */
    requestId: number;
    frameType: FrameType;
}

// -- payloads --------------------------------------------------------------------

export interface ResetPayload {
    hard: boolean;
}

/** The persistent network state shared by Configure and GetNetworkInfo. */
export interface NetworkState {
    channel: number;
    nwkUpdateId: number;
    panId: number;
    extendedPanId: Eui64;
    nwkAddress: number;
    ieeeAddress: Eui64;
    /** 16 bytes. */
    networkKey: Buffer;
    networkKeySeq: number;
    networkKeyTxCounter: number;
    /** 16 bytes. */
    tcLinkKey: Buffer;
    hasTclkSeed: boolean;
    /** 16 bytes. */
    tclkSeed: Buffer;
    tclkFlavor: TclkFlavorId;
    /** dBm, signed 8-bit. */
    txPower: number;
    apsFrameCounter: number;
}

export interface ConfigurePayload {
    role: NodeRole;
    /** Deprecated on the wire: use SetConcentrator. Still honoured as the starting concentrator state. */
    sourceRouting: boolean;
    /** A router's tree depth (4 bits); the coordinator's is always 0. */
    depth: number;
    state: NetworkState;
}

export interface KeyEntry {
    /** 16 bytes. */
    key: Buffer;
    txCounter: number;
    rxCounter: number;
    seq: number;
    partnerIeee: Eui64;
}

export interface LoadKeyTablePayload {
    entries: KeyEntry[];
}

export interface ChildFlags {
    rxOnWhenIdle: boolean;
    deviceType: ChildDeviceType;
}

export interface ChildEntry {
    ieee: Eui64;
    nwk: number;
    flags: ChildFlags;
}

export interface LoadChildrenPayload {
    entries: ChildEntry[];
}

export interface AddressEntry {
    ieee: Eui64;
    nwk: number;
}

export interface LoadAddressCachePayload {
    entries: AddressEntry[];
}

export interface RouteEntry {
    destination: number;
    nextHop: number;
    pathCost: number;
}

export interface LoadRouteTablePayload {
    entries: RouteEntry[];
}

export interface SourceRouteEntry {
    destination: number;
    /** Ordered relay path, excluding the destination. */
    relays: number[];
}

export interface LoadSourceRoutesPayload {
    entries: SourceRouteEntry[];
}

export interface SendUnicastFlags {
    /** `destinationEui64` is valid. */
    hasEui64: boolean;
    apsAck: boolean;
    apsEncryption: boolean;
    /** The destination only sees frames by polling its parent, so the APS ack wait must cover a poll cycle. */
    sleepyDestination: boolean;
    /** Send with `apsSeq` instead of a fresh APS counter, to retry an earlier send. */
    forceApsSeq: boolean;
}

/** Route control of a unicast together with the route data it carries. */
export type SendUnicastRoute =
    | {route: RouteControl.StackDecides}
    | {route: RouteControl.HintNextHop | RouteControl.ForceNextHop; nextHop: number}
    | {route: RouteControl.HintSourceRoute | RouteControl.ForceSourceRoute; relays: number[]};

export interface SendUnicastCommon {
    flags: SendUnicastFlags;
    destination: number;
    destinationEui64: Eui64;
    profileId: number;
    clusterId: number;
    srcEp: number;
    dstEp: number;
    /** The APS counter to send with; only used with `flags.forceApsSeq`. */
    apsSeq: number;
    /** NWK radius; 0 selects the default (30). */
    radius: number;
    /** Signed 8-bit. */
    priority: number;
    asdu: Buffer;
}

export type SendUnicastPayload = SendUnicastCommon & SendUnicastRoute;

/** A broadcast APS send. Never APS-secured or acked. The wire's reserved flags byte and ignored APS counter are written as 0. */
export interface SendBroadcastPayload {
    destination: number;
    profileId: number;
    clusterId: number;
    srcEp: number;
    dstEp: number;
    radius: number;
    priority: number;
    asdu: Buffer;
}

/** A groupcast (APS multicast) send. The wire's reserved flags byte and ignored APS counter are written as 0. */
export interface SendGroupcastPayload {
    groupId: number;
    profileId: number;
    clusterId: number;
    srcEp: number;
    radius: number;
    priority: number;
    asdu: Buffer;
}

export interface SendGpdfCommon {
    channel: number;
    /** How long the GPDF waits for its GPD to listen. */
    lifetimeMs: number;
    commandId: number;
    payload: Buffer;
}

/** A GPDF held until its GPD listens. Which of `srcId`, `gpdIeee` and `endpoint` are present depends on the target. */
export type SendGpdfPayload = SendGpdfCommon &
    (
        | {target: GpdfTargetKind.SrcId; srcId: number}
        | {target: GpdfTargetKind.Ieee; gpdIeee: Eui64; endpoint: number}
        | {target: GpdfTargetKind.Maintenance}
    );

/** Cancels an in-flight send by the id it was issued under. */
export interface CancelRequestPayload {
    requestId: number;
}

export interface PermitJoinsPayload {
    duration: number;
    acceptDirectJoins: boolean;
}

export interface ChannelPayload {
    channel: number;
}

export interface NwkUpdateIdPayload {
    nwkUpdateId: number;
}

export interface ProvisionalKeyPayload {
    ieee: Eui64;
    /** 16 bytes. */
    key: Buffer;
}

/** Sets one driver tunable by its Rust field name. The value is type-punned into a u64. */
export interface SetTunablePayload {
    name: string;
    value: bigint;
}

/** Registers a local endpoint, which the stack describes in its answers to ZDP discovery. Valid endpoints are 1 to 254. */
export interface AddEndpointPayload {
    endpoint: number;
    profileId: number;
    deviceId: number;
    /** 4 bits. */
    deviceVersion: number;
    inputClusters: number[];
    outputClusters: number[];
}

/** The manufacturer code reported to devices whose EUI64 starts with `prefix` (most significant byte first, at most 8 bytes). */
export interface ManufacturerCodeEntry {
    prefix: Buffer;
    code: number;
}

export interface SetManufacturerCodesPayload {
    entries: ManufacturerCodeEntry[];
}

export interface ConcentratorPayload {
    enabled: boolean;
}

export interface ScanRequestPayload {
    channels: number[];
    durationPerChannelMs: number;
}

/** A host -> device request: the command plus its payload fields. */
export type Request =
    | ({command: RequestCommand.Reset} & ResetPayload)
    | {command: RequestCommand.GetFirmwareInfo}
    | {command: RequestCommand.GetHwAddress}
    | {command: RequestCommand.Shutdown}
    | ({command: RequestCommand.Configure} & ConfigurePayload)
    | ({command: RequestCommand.LoadKeyTable} & LoadKeyTablePayload)
    | ({command: RequestCommand.LoadChildren} & LoadChildrenPayload)
    | ({command: RequestCommand.LoadAddressCache} & LoadAddressCachePayload)
    | ({command: RequestCommand.LoadRouteTable} & LoadRouteTablePayload)
    | ({command: RequestCommand.LoadSourceRoutes} & LoadSourceRoutesPayload)
    | {command: RequestCommand.StartNetwork}
    | {command: RequestCommand.GetNetworkInfo}
    | {command: RequestCommand.ScanKeyTable}
    | {command: RequestCommand.ScanChildren}
    | {command: RequestCommand.ScanAddressCache}
    | {command: RequestCommand.ScanRouteTable}
    | ({command: RequestCommand.SendUnicast} & SendUnicastPayload)
    | ({command: RequestCommand.SendBroadcast} & SendBroadcastPayload)
    | ({command: RequestCommand.SendGroupcast} & SendGroupcastPayload)
    | ({command: RequestCommand.CancelRequest} & CancelRequestPayload)
    | ({command: RequestCommand.PermitJoins} & PermitJoinsPayload)
    | ({command: RequestCommand.SetChannel} & ChannelPayload)
    | ({command: RequestCommand.SetNwkUpdateId} & NwkUpdateIdPayload)
    | ({command: RequestCommand.SetProvisionalKey} & ProvisionalKeyPayload)
    | ({command: RequestCommand.SetTunable} & SetTunablePayload)
    | ({command: RequestCommand.SendGpdf} & SendGpdfPayload)
    | ({command: RequestCommand.AddEndpoint} & AddEndpointPayload)
    | ({command: RequestCommand.SetManufacturerCodes} & SetManufacturerCodesPayload)
    | ({command: RequestCommand.SetConcentrator} & ConcentratorPayload)
    | ({command: RequestCommand.EnergyScan} & ScanRequestPayload)
    | ({command: RequestCommand.NetworkScan} & ScanRequestPayload)
    | ({command: RequestCommand.PacketCapture} & ChannelPayload)
    | ({command: RequestCommand.PacketCaptureChannel} & ChannelPayload);

// -- response, event and notification payloads ------------------------------------------

export interface FirmwareInfoPayload {
    protocolVersion: number;
    /** Human-readable firmware version, e.g. "ziggurat/0.1.0". */
    version: string;
}

export interface HwAddressPayload {
    ieee: Eui64;
}

export interface NetworkInfoPayload {
    state: NetworkState;
    keyCount: number;
    started: boolean;
}

/** The terminal response of a table scan: how many events were streamed. */
export interface ScanCountPayload {
    count: number;
}

export interface CancelResultPayload {
    cancelled: boolean;
}

/** The APS counter an accepted unicast was sent with. */
export interface SendUnicastResultPayload {
    apsSeq: number;
}

export interface EnergyResultPayload {
    channel: number;
    /** dBm, signed 8-bit. */
    rssi: number;
}

export interface BeaconPayload {
    channel: number;
    /** 0xFFFF when the beacon had no short source. */
    source: number;
    panId: number;
    extendedPanId: Eui64;
    permitJoining: boolean;
    routerCapacity: boolean;
    endDeviceCapacity: boolean;
    stackProfile: number;
    protocolVersion: number;
    deviceDepth: number;
    updateId: number;
    lqi: number;
    rssi: number;
}

export interface CapturedPacketPayload {
    channel: number;
    rssi: number;
    lqi: number;
    psdu: Buffer;
}

export interface HelloPayload {
    protocolVersion: number;
    /** Whether the device already holds a Configure from before this connection. */
    configured: boolean;
}

/** Why the MCU last rebooted, when the reboot was abnormal. Sent once, right after Hello. */
export interface LastResetPayload {
    message: string;
}

export interface ReceivedApsPayload {
    source: number;
    destination: number;
    hasGroup: boolean;
    apsEncrypted: boolean;
    group: number;
    profileId: number;
    clusterId: number;
    srcEp: number;
    dstEp: number;
    lqi: number;
    rssi: number;
    data: Buffer;
}

/** A Green Power frame received directly from a GPD: `data` is the stub NWK header onward, MIC included. */
export interface ReceivedGpdfPayload {
    macSequenceNumber: number;
    hasSourceIeee: boolean;
    /** All zeroes when `hasSourceIeee` is false. */
    sourceIeee: Eui64;
    lqi: number;
    rssi: number;
    data: Buffer;
}

/** The terminal verdict of a send (SendConfirm, ApsAckConfirm and BroadcastConfirm all carry just this). */
export interface SendConfirmPayload {
    status: SendStatus;
}

export interface DeviceJoinedPayload {
    nwk: number;
    ieee: Eui64;
    parent: number;
    flags: ChildFlags;
}

export interface DeviceLeftPayload {
    nwk: number;
    hasIeee: boolean;
    rejoin: boolean;
    hasRouterIeee: boolean;
    ieee: Eui64;
    reason: LeaveReason;
    /** 0xFFFF when the leave was not router-reported. */
    router: number;
    routerIeee: Eui64;
}

export interface FrameCounterPayload {
    frameCounter: number;
}

export interface LinkKeyPayload {
    ieee: Eui64;
    /** 16 bytes. */
    key: Buffer;
}

export interface ApsDecryptFailPayload {
    source: number;
    sourceIeee: Eui64;
    frameCounter: number;
    keyId: KeyId;
}

export interface RouteRecordPayload {
    destination: number;
    /** Ordered relay path, excluding the destination. */
    relays: number[];
}

/** Body of an OK response; which one follows from the request's command. Absent for commands with an empty reply. */
export type ResponseBody =
    | FirmwareInfoPayload
    | HwAddressPayload
    | NetworkInfoPayload
    | ScanCountPayload
    | CancelResultPayload
    | SendUnicastResultPayload;

// -- decoded frames ----------------------------------------------------------------------

/** The reply to a request. Only an OK response has a `body`; RateLimited carries `retryInMs`. */
export interface ResponseFrame {
    frameType: FrameType.Response;
    command: RequestCommand;
    requestId: number;
    status: Status;
    retryInMs?: number;
    body?: ResponseBody;
}

/** A streamed item of a scan or capture, sent before the terminal response of the request it carries the id of. */
export type EventFrame = {frameType: FrameType.Event; requestId: number} & (
    | {command: RequestCommand.ScanKeyTable; body: KeyEntry}
    | {command: RequestCommand.ScanChildren; body: ChildEntry}
    | {command: RequestCommand.ScanAddressCache; body: AddressEntry}
    | {command: RequestCommand.ScanRouteTable; body: RouteEntry}
    | {command: RequestCommand.EnergyScan; body: EnergyResultPayload}
    | {command: RequestCommand.NetworkScan; body: BeaconPayload}
    | {command: RequestCommand.PacketCapture; body: CapturedPacketPayload}
);

/** An unsolicited device frame. Confirms carry the request id of their send; every other notification uses 0. */
export type NotificationFrame = {frameType: FrameType.Notification; requestId: number} & (
    | {command: NotificationCommand.Hello; body: HelloPayload}
    | {command: NotificationCommand.LastReset; body: LastResetPayload}
    | {command: NotificationCommand.ReceivedAps; body: ReceivedApsPayload}
    | {command: NotificationCommand.SendConfirm; body: SendConfirmPayload}
    | {command: NotificationCommand.ApsAckConfirm; body: SendConfirmPayload}
    | {command: NotificationCommand.BroadcastConfirm; body: SendConfirmPayload}
    | {command: NotificationCommand.ReceivedGpdf; body: ReceivedGpdfPayload}
    | {command: NotificationCommand.DeviceJoined; body: DeviceJoinedPayload}
    | {command: NotificationCommand.DeviceLeft; body: DeviceLeftPayload}
    | {command: NotificationCommand.FrameCounter; body: FrameCounterPayload}
    | {command: NotificationCommand.ApsFrameCounter; body: FrameCounterPayload}
    | {command: NotificationCommand.LinkKey; body: LinkKeyPayload}
    | {command: NotificationCommand.ApsDecryptFailure; body: ApsDecryptFailPayload}
    | {command: NotificationCommand.RouteRecord; body: RouteRecordPayload}
);

// -- encoding --------------------------------------------------------------------

/** Buffalo over a frame-sized buffer that reports an overrun as "payload too large" instead of truncating or throwing a bare RangeError. */
class FrameBuffalo extends Buffalo {
    public constructor() {
        super(Buffer.allocUnsafe(MAX_FRAME_SIZE));
    }

    private reserve(length: number): void {
        if (this.position + length > this.buffer.length) {
            throw new Error(`Ziggurat payload too large: a frame holds at most ${MAX_FRAME_SIZE} bytes`);
        }
    }

    public override writeUInt8(value: number): void {
        this.reserve(1);
        super.writeUInt8(value);
    }

    public override writeUInt16(value: number): void {
        this.reserve(2);
        super.writeUInt16(value);
    }

    public override writeUInt32(value: number): void {
        this.reserve(4);
        super.writeUInt32(value);
    }

    public override writeUInt64(value: bigint): void {
        this.reserve(8);
        super.writeUInt64(value);
    }

    public override writeInt8(value: number): void {
        this.reserve(1);
        super.writeInt8(value);
    }

    public override writeBuffer(values: Buffer | number[], length: number): void {
        this.reserve(length);
        super.writeBuffer(values, length);
    }
}

/** Check that `value` fits in `width` bits. */
function checkBits(name: string, value: number, width: number): number {
    if (!Number.isInteger(value) || value < 0 || value >= 1 << width) {
        throw new RangeError(`Ziggurat ${name} ${value} does not fit in ${width} bits`);
    }

    return value;
}

/** Write the 3-byte header: command, then `requestId << 2 | frameType` as a little-endian u16. */
function writeHeader(buffalo: Buffalo, header: Header): void {
    buffalo.writeUInt8(header.command);
    buffalo.writeUInt16((header.requestId << 2) | header.frameType);
}

/** Write up to 8 booleans as one byte, first argument in bit 0. */
function writeFlags(buffalo: Buffalo, ...bits: boolean[]): void {
    buffalo.writeUInt8(bits.reduce((byte, bit, index) => byte | (bit ? 1 << index : 0), 0));
}

function writeNetworkState(buffalo: Buffalo, state: NetworkState): void {
    buffalo.writeUInt8(state.channel);
    buffalo.writeUInt8(state.nwkUpdateId);
    buffalo.writeUInt16(state.panId);
    buffalo.writeIeeeAddr(state.extendedPanId);
    buffalo.writeUInt16(state.nwkAddress);
    buffalo.writeIeeeAddr(state.ieeeAddress);
    buffalo.writeBuffer(state.networkKey, 16);
    buffalo.writeUInt8(state.networkKeySeq);
    buffalo.writeUInt32(state.networkKeyTxCounter);
    buffalo.writeBuffer(state.tcLinkKey, 16);
    writeFlags(buffalo, state.hasTclkSeed);
    buffalo.writeBuffer(state.tclkSeed, 16);
    buffalo.writeUInt8(state.tclkFlavor);
    buffalo.writeInt8(state.txPower);
    buffalo.writeUInt32(state.apsFrameCounter);
}

function writeChildFlags(buffalo: Buffalo, flags: ChildFlags): void {
    buffalo.writeUInt8((flags.rxOnWhenIdle ? 1 : 0) | (flags.deviceType << 1));
}

/** Write a list of NWK addresses led by a u8 count. */
function writeNwkList(buffalo: Buffalo, nwks: number[]): void {
    buffalo.writeUInt8(nwks.length);

    for (const nwk of nwks) {
        buffalo.writeUInt16(nwk);
    }
}

function writeAsdu(buffalo: Buffalo, asdu: Buffer): void {
    buffalo.writeUInt16(asdu.length);
    buffalo.writeBuffer(asdu, asdu.length);
}

function writeSendUnicast(buffalo: Buffalo, request: Extract<Request, {command: RequestCommand.SendUnicast}>): void {
    const {flags} = request;

    writeFlags(buffalo, flags.hasEui64, flags.apsAck, flags.apsEncryption, flags.sleepyDestination, flags.forceApsSeq);
    buffalo.writeUInt16(request.destination);
    buffalo.writeIeeeAddr(request.destinationEui64);
    buffalo.writeUInt16(request.profileId);
    buffalo.writeUInt16(request.clusterId);
    buffalo.writeUInt8(request.srcEp);
    buffalo.writeUInt8(request.dstEp);
    buffalo.writeUInt8(request.apsSeq);
    buffalo.writeUInt8(request.radius);
    buffalo.writeInt8(request.priority);
    buffalo.writeUInt8(request.route);

    switch (request.route) {
        case RouteControl.StackDecides: {
            break;
        }
        case RouteControl.HintNextHop:
        case RouteControl.ForceNextHop: {
            buffalo.writeUInt16(request.nextHop);
            break;
        }
        case RouteControl.HintSourceRoute:
        case RouteControl.ForceSourceRoute: {
            writeNwkList(buffalo, request.relays);
            break;
        }
    }

    writeAsdu(buffalo, request.asdu);
}

function writeSendGpdf(buffalo: Buffalo, request: Extract<Request, {command: RequestCommand.SendGpdf}>): void {
    buffalo.writeUInt8(request.target);

    switch (request.target) {
        case GpdfTargetKind.SrcId: {
            buffalo.writeUInt32(request.srcId);
            break;
        }
        case GpdfTargetKind.Ieee: {
            buffalo.writeIeeeAddr(request.gpdIeee);
            buffalo.writeUInt8(request.endpoint);
            break;
        }
        case GpdfTargetKind.Maintenance: {
            break;
        }
    }

    buffalo.writeUInt8(request.channel);
    buffalo.writeUInt32(request.lifetimeMs);
    buffalo.writeUInt8(request.commandId);
    buffalo.writeUInt8(request.payload.length);
    buffalo.writeBuffer(request.payload, request.payload.length);
}

function writeClusterList(buffalo: Buffalo, clusters: number[]): void {
    buffalo.writeUInt8(clusters.length);

    for (const cluster of clusters) {
        buffalo.writeUInt16(cluster);
    }
}

function writeScanRequest(buffalo: Buffalo, request: ScanRequestPayload): void {
    buffalo.writeUInt16(request.channels.length);

    for (const channel of request.channels) {
        buffalo.writeUInt8(channel);
    }

    buffalo.writeUInt16(request.durationPerChannelMs);
}

function writePayload(buffalo: Buffalo, request: Request): void {
    switch (request.command) {
        case RequestCommand.GetFirmwareInfo:
        case RequestCommand.GetHwAddress:
        case RequestCommand.Shutdown:
        case RequestCommand.StartNetwork:
        case RequestCommand.GetNetworkInfo:
        case RequestCommand.ScanKeyTable:
        case RequestCommand.ScanChildren:
        case RequestCommand.ScanAddressCache:
        case RequestCommand.ScanRouteTable: {
            break;
        }
        case RequestCommand.Reset: {
            writeFlags(buffalo, request.hard);
            break;
        }
        case RequestCommand.Configure: {
            buffalo.writeUInt8(request.role);
            buffalo.writeUInt8((request.sourceRouting ? 1 : 0) | (checkBits("depth", request.depth, 4) << 1));
            writeNetworkState(buffalo, request.state);
            break;
        }
        case RequestCommand.LoadKeyTable: {
            buffalo.writeUInt16(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeBuffer(entry.key, 16);
                buffalo.writeUInt32(entry.txCounter);
                buffalo.writeUInt32(entry.rxCounter);
                buffalo.writeUInt8(entry.seq);
                buffalo.writeIeeeAddr(entry.partnerIeee);
            }

            break;
        }
        case RequestCommand.LoadChildren: {
            buffalo.writeUInt16(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeIeeeAddr(entry.ieee);
                buffalo.writeUInt16(entry.nwk);
                writeChildFlags(buffalo, entry.flags);
            }

            break;
        }
        case RequestCommand.LoadAddressCache: {
            buffalo.writeUInt16(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeIeeeAddr(entry.ieee);
                buffalo.writeUInt16(entry.nwk);
            }

            break;
        }
        case RequestCommand.LoadRouteTable: {
            buffalo.writeUInt16(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeUInt16(entry.destination);
                buffalo.writeUInt16(entry.nextHop);
                buffalo.writeUInt8(entry.pathCost);
            }

            break;
        }
        case RequestCommand.LoadSourceRoutes: {
            buffalo.writeUInt16(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeUInt16(entry.destination);
                writeNwkList(buffalo, entry.relays);
            }

            break;
        }
        case RequestCommand.SendUnicast: {
            writeSendUnicast(buffalo, request);
            break;
        }
        case RequestCommand.SendBroadcast: {
            buffalo.writeUInt8(0); // reserved flags
            buffalo.writeUInt16(request.destination);
            buffalo.writeUInt16(request.profileId);
            buffalo.writeUInt16(request.clusterId);
            buffalo.writeUInt8(request.srcEp);
            buffalo.writeUInt8(request.dstEp);
            buffalo.writeUInt8(0); // ignored aps_seq
            buffalo.writeUInt8(request.radius);
            buffalo.writeInt8(request.priority);
            writeAsdu(buffalo, request.asdu);
            break;
        }
        case RequestCommand.SendGroupcast: {
            buffalo.writeUInt8(0); // reserved flags
            buffalo.writeUInt16(request.groupId);
            buffalo.writeUInt16(request.profileId);
            buffalo.writeUInt16(request.clusterId);
            buffalo.writeUInt8(request.srcEp);
            buffalo.writeUInt8(0); // ignored aps_seq
            buffalo.writeUInt8(request.radius);
            buffalo.writeInt8(request.priority);
            writeAsdu(buffalo, request.asdu);
            break;
        }
        case RequestCommand.CancelRequest: {
            buffalo.writeUInt16(request.requestId);
            break;
        }
        case RequestCommand.PermitJoins: {
            buffalo.writeUInt16(request.duration);
            writeFlags(buffalo, request.acceptDirectJoins);
            break;
        }
        case RequestCommand.SetChannel:
        case RequestCommand.PacketCapture:
        case RequestCommand.PacketCaptureChannel: {
            buffalo.writeUInt8(request.channel);
            break;
        }
        case RequestCommand.SetNwkUpdateId: {
            buffalo.writeUInt8(request.nwkUpdateId);
            break;
        }
        case RequestCommand.SetProvisionalKey: {
            buffalo.writeIeeeAddr(request.ieee);
            buffalo.writeBuffer(request.key, 16);
            break;
        }
        case RequestCommand.SetTunable: {
            const name = Buffer.from(request.name, "utf8");

            buffalo.writeUInt8(name.length);
            buffalo.writeBuffer(name, name.length);
            buffalo.writeUInt64(request.value);
            break;
        }
        case RequestCommand.SendGpdf: {
            writeSendGpdf(buffalo, request);
            break;
        }
        case RequestCommand.AddEndpoint: {
            buffalo.writeUInt8(request.endpoint);
            buffalo.writeUInt16(request.profileId);
            buffalo.writeUInt16(request.deviceId);
            buffalo.writeUInt8(checkBits("device version", request.deviceVersion, 4));
            writeClusterList(buffalo, request.inputClusters);
            writeClusterList(buffalo, request.outputClusters);
            break;
        }
        case RequestCommand.SetManufacturerCodes: {
            buffalo.writeUInt8(request.entries.length);

            for (const entry of request.entries) {
                buffalo.writeUInt8(entry.prefix.length);
                buffalo.writeBuffer(entry.prefix, entry.prefix.length);
                buffalo.writeUInt16(entry.code);
            }

            break;
        }
        case RequestCommand.SetConcentrator: {
            writeFlags(buffalo, request.enabled);
            break;
        }
        case RequestCommand.EnergyScan:
        case RequestCommand.NetworkScan: {
            writeScanRequest(buffalo, request);
            break;
        }
    }
}

/**
 * Encode one request frame: the 3-byte header followed by the payload.
 *
 * @param requestId Host-chosen id in 1..0x3FFF; the response and events echo it.
 * @param request The command with its payload fields.
 * @returns The complete frame, at most {@link MAX_FRAME_SIZE} bytes.
 * @throws RangeError if `requestId` is 0 or above 0x3FFF.
 * @throws Error ("payload too large") if the frame would exceed {@link MAX_FRAME_SIZE}; no frame is produced.
 */
export function encodeRequest(requestId: number, request: Request): Buffer {
    if (!Number.isInteger(requestId) || requestId < 1 || requestId > MAX_REQUEST_ID) {
        throw new RangeError(`Ziggurat request id ${requestId} out of range 1-${MAX_REQUEST_ID}`);
    }

    const buffalo = new FrameBuffalo();

    writeHeader(buffalo, {command: request.command, requestId, frameType: FrameType.Request});
    writePayload(buffalo, request);

    return Buffer.from(buffalo.getWritten());
}
