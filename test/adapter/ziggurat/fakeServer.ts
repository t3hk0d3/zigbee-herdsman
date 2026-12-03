import type {ZigguratTransport} from "../../../src/adapter/ziggurat/driver/transport";
import {
    type AddressEntry,
    type ChildEntry,
    type ChildFlags,
    type EventFrame,
    GpdfTargetKind,
    type KeyEntry,
    type NetworkState,
    NotificationCommand,
    PROTOCOL_VERSION,
    type Request,
    RequestCommand,
    type ResponseBody,
    RouteControl,
    type RouteEntry,
    SendStatus,
    Status,
} from "../../../src/adapter/ziggurat/driver/wire";
import {Buffalo} from "../../../src/buffalo";
import {eventFrame, FakeTransport, helloFrame, notificationFrame, okResponse, requestHeader, statusResponse} from "./fakeTransport";

/**
 * A scripted `ziggurat-server` for adapter tests, on top of {@link FakeTransport}.
 *
 * Decodes every request the client sends ({@link decodeRequest}), records it in {@link FakeServer.requests} and answers it by command.
 * The default answers model a stateful server: Configure/Load* /StartNetwork build the network that GetNetworkInfo and the Scan*
 * commands report, sends are accepted and confirmed successfully. {@link FakeServer.on} replaces the answer for one command.
 */

// -- request decoding (the inverse of encodeRequest) ----------------------------------------

function readFlags(buffalo: Buffalo, count: number): boolean[] {
    const byte = buffalo.readUInt8();

    return Array.from({length: count}, (_, index) => (byte & (1 << index)) !== 0);
}

function readChildFlags(buffalo: Buffalo): ChildFlags {
    const byte = buffalo.readUInt8();

    return {rxOnWhenIdle: (byte & 1) !== 0, deviceType: (byte >> 1) & 0x03};
}

function readNetworkState(buffalo: Buffalo): NetworkState {
    return {
        channel: buffalo.readUInt8(),
        nwkUpdateId: buffalo.readUInt8(),
        panId: buffalo.readUInt16(),
        extendedPanId: buffalo.readIeeeAddr(),
        nwkAddress: buffalo.readUInt16(),
        ieeeAddress: buffalo.readIeeeAddr(),
        networkKey: buffalo.readBuffer(16),
        networkKeySeq: buffalo.readUInt8(),
        networkKeyTxCounter: buffalo.readUInt32(),
        tcLinkKey: buffalo.readBuffer(16),
        hasTclkSeed: readFlags(buffalo, 1)[0],
        tclkSeed: buffalo.readBuffer(16),
        tclkFlavor: buffalo.readUInt8(),
        txPower: buffalo.readInt8(),
        apsFrameCounter: buffalo.readUInt32(),
    };
}

function readList<T>(count: number, read: () => T): T[] {
    return Array.from({length: count}, read);
}

function readNwkList(buffalo: Buffalo): number[] {
    return buffalo.readListUInt16(buffalo.readUInt8());
}

function readAsdu(buffalo: Buffalo): Buffer {
    return buffalo.readBuffer(buffalo.readUInt16());
}

function readSendUnicast(buffalo: Buffalo): Request {
    const [hasEui64, apsAck, apsEncryption, sleepyDestination, forceApsSeq] = readFlags(buffalo, 5);
    const common = {
        command: RequestCommand.SendUnicast as const,
        flags: {hasEui64, apsAck, apsEncryption, sleepyDestination, forceApsSeq},
        destination: buffalo.readUInt16(),
        destinationEui64: buffalo.readIeeeAddr(),
        profileId: buffalo.readUInt16(),
        clusterId: buffalo.readUInt16(),
        srcEp: buffalo.readUInt8(),
        dstEp: buffalo.readUInt8(),
        apsSeq: buffalo.readUInt8(),
        radius: buffalo.readUInt8(),
        priority: buffalo.readInt8(),
    };
    const route = buffalo.readUInt8() as RouteControl;

    switch (route) {
        case RouteControl.HintNextHop:
        case RouteControl.ForceNextHop: {
            const nextHop = buffalo.readUInt16();

            return {...common, route, nextHop, asdu: readAsdu(buffalo)};
        }
        case RouteControl.HintSourceRoute:
        case RouteControl.ForceSourceRoute: {
            const relays = readNwkList(buffalo);

            return {...common, route, relays, asdu: readAsdu(buffalo)};
        }
        default:
            return {...common, route: RouteControl.StackDecides, asdu: readAsdu(buffalo)};
    }
}

function readSendGpdf(buffalo: Buffalo): Request {
    const target = buffalo.readUInt8() as GpdfTargetKind;
    let address:
        | {target: GpdfTargetKind.SrcId; srcId: number}
        | {target: GpdfTargetKind.Ieee; gpdIeee: `0x${string}`; endpoint: number}
        | {target: GpdfTargetKind.Maintenance};

    if (target === GpdfTargetKind.SrcId) {
        address = {target, srcId: buffalo.readUInt32()};
    } else if (target === GpdfTargetKind.Ieee) {
        address = {target, gpdIeee: buffalo.readIeeeAddr(), endpoint: buffalo.readUInt8()};
    } else {
        address = {target: GpdfTargetKind.Maintenance};
    }

    const channel = buffalo.readUInt8();
    const lifetimeMs = buffalo.readUInt32();
    const commandId = buffalo.readUInt8();
    const payload = buffalo.readBuffer(buffalo.readUInt8());

    return {command: RequestCommand.SendGpdf, ...address, channel, lifetimeMs, commandId, payload};
}

function readClusterList(buffalo: Buffalo): number[] {
    return buffalo.readListUInt16(buffalo.readUInt8());
}

/** Decode a request frame the client sent: the `Request` object passed to `encodeRequest`, and its request id. */
export function decodeRequest(frame: Buffer): {requestId: number; request: Request} {
    const {command, requestId} = requestHeader(frame);
    const b = new Buffalo(frame, 3);
    let request: Request;

    switch (command) {
        case RequestCommand.GetFirmwareInfo:
        case RequestCommand.GetHwAddress:
        case RequestCommand.Shutdown:
        case RequestCommand.StartNetwork:
        case RequestCommand.GetNetworkInfo:
        case RequestCommand.ScanKeyTable:
        case RequestCommand.ScanChildren:
        case RequestCommand.ScanAddressCache:
        case RequestCommand.ScanRouteTable:
            request = {command};
            break;
        case RequestCommand.Reset:
            request = {command, hard: readFlags(b, 1)[0]};
            break;
        case RequestCommand.Configure: {
            const role = b.readUInt8();
            const bits = b.readUInt8();

            request = {command, role, sourceRouting: (bits & 1) !== 0, depth: (bits >> 1) & 0x0f, state: readNetworkState(b)};
            break;
        }
        case RequestCommand.LoadKeyTable:
            request = {
                command,
                entries: readList(
                    b.readUInt16(),
                    (): KeyEntry => ({
                        key: b.readBuffer(16),
                        txCounter: b.readUInt32(),
                        rxCounter: b.readUInt32(),
                        seq: b.readUInt8(),
                        partnerIeee: b.readIeeeAddr(),
                    }),
                ),
            };
            break;
        case RequestCommand.LoadChildren:
            request = {
                command,
                entries: readList(b.readUInt16(), (): ChildEntry => ({ieee: b.readIeeeAddr(), nwk: b.readUInt16(), flags: readChildFlags(b)})),
            };
            break;
        case RequestCommand.LoadAddressCache:
            request = {command, entries: readList(b.readUInt16(), (): AddressEntry => ({ieee: b.readIeeeAddr(), nwk: b.readUInt16()}))};
            break;
        case RequestCommand.LoadRouteTable:
            request = {
                command,
                entries: readList(
                    b.readUInt16(),
                    (): RouteEntry => ({destination: b.readUInt16(), nextHop: b.readUInt16(), pathCost: b.readUInt8()}),
                ),
            };
            break;
        case RequestCommand.LoadSourceRoutes:
            request = {command, entries: readList(b.readUInt16(), () => ({destination: b.readUInt16(), relays: readNwkList(b)}))};
            break;
        case RequestCommand.SendUnicast:
            request = readSendUnicast(b);
            break;
        case RequestCommand.SendBroadcast: {
            b.readUInt8(); // reserved flags
            const destination = b.readUInt16();
            const profileId = b.readUInt16();
            const clusterId = b.readUInt16();
            const srcEp = b.readUInt8();
            const dstEp = b.readUInt8();
            b.readUInt8(); // ignored aps_seq
            const radius = b.readUInt8();
            const priority = b.readInt8();

            request = {command, destination, profileId, clusterId, srcEp, dstEp, radius, priority, asdu: readAsdu(b)};
            break;
        }
        case RequestCommand.SendGroupcast: {
            b.readUInt8(); // reserved flags
            const groupId = b.readUInt16();
            const profileId = b.readUInt16();
            const clusterId = b.readUInt16();
            const srcEp = b.readUInt8();
            b.readUInt8(); // ignored aps_seq
            const radius = b.readUInt8();
            const priority = b.readInt8();

            request = {command, groupId, profileId, clusterId, srcEp, radius, priority, asdu: readAsdu(b)};
            break;
        }
        case RequestCommand.CancelRequest:
            request = {command, requestId: b.readUInt16()};
            break;
        case RequestCommand.PermitJoins:
            request = {command, duration: b.readUInt16(), acceptDirectJoins: readFlags(b, 1)[0]};
            break;
        case RequestCommand.SetChannel:
        case RequestCommand.PacketCapture:
        case RequestCommand.PacketCaptureChannel:
            request = {command, channel: b.readUInt8()};
            break;
        case RequestCommand.SetNwkUpdateId:
            request = {command, nwkUpdateId: b.readUInt8()};
            break;
        case RequestCommand.SetProvisionalKey:
            request = {command, ieee: b.readIeeeAddr(), key: b.readBuffer(16)};
            break;
        case RequestCommand.SetTunable:
            request = {command, name: b.readUtf8String(b.readUInt8()), value: b.readUInt64()};
            break;
        case RequestCommand.SendGpdf:
            request = readSendGpdf(b);
            break;
        case RequestCommand.AddEndpoint:
            request = {
                command,
                endpoint: b.readUInt8(),
                profileId: b.readUInt16(),
                deviceId: b.readUInt16(),
                deviceVersion: b.readUInt8(),
                inputClusters: readClusterList(b),
                outputClusters: readClusterList(b),
            };
            break;
        case RequestCommand.SetManufacturerCodes:
            request = {command, entries: readList(b.readUInt8(), () => ({prefix: b.readBuffer(b.readUInt8()), code: b.readUInt16()}))};
            break;
        case RequestCommand.SetConcentrator:
            request = {command, enabled: readFlags(b, 1)[0]};
            break;
        case RequestCommand.EnergyScan:
        case RequestCommand.NetworkScan: {
            const channels = readList(b.readUInt16(), () => b.readUInt8());

            request = {command, channels, durationPerChannelMs: b.readUInt16()};
            break;
        }
        default:
            throw new Error(`Unknown request command ${command}`);
    }

    return {requestId, request};
}

// -- the scripted server ------------------------------------------------------------------------

/** How to answer one request. */
export type Reply =
    /** OK, with the command's response body (if it has one) and, for a streamed command, the events to send first. */
    | {status?: Status.Ok; body?: ResponseBody; events?: EventFrame["body"][]}
    /** A refusal. */
    | {status: Exclude<Status, Status.Ok | Status.Unknown>; retryInMs?: number}
    /** Exactly these frames, in order (e.g. a confirm before the response). */
    | {frames: Buffer[]}
    /** No answer at all (to exercise timeouts). */
    | "none";

/** Answers one request; may mutate the server. */
export type Handler<R extends Request = Request> = (request: R, requestId: number, server: FakeServer) => Reply;

type RequestOf<C extends RequestCommand> = Extract<Request, {command: C}>;

/** Transport whose `open()` is followed by the server's Hello, like a fresh WebSocket connection. */
class ServerTransport extends FakeTransport {
    public constructor(private readonly server: FakeServer) {
        super();
    }

    public override async open(): Promise<void> {
        await super.open();

        if (this.server.sendHello) {
            void Promise.resolve().then(() => this.receive(helloFrame(this.server.network !== undefined, this.server.protocolVersion)));
        }
    }

    public override send(frame: Buffer): void {
        super.send(frame);
        this.server.handle(frame);
    }
}

export class FakeServer {
    public readonly transport: FakeTransport & ZigguratTransport;
    /** Every request the client sent, decoded, in order. */
    public readonly requests: Request[] = [];

    // -- the server's state; GetNetworkInfo and Scan* report it --
    /** The configured network; `undefined` = not configured (Hello says so, GetNetworkInfo answers NotConfigured). */
    public network: NetworkState | undefined;
    public started = false;
    public keys: KeyEntry[] = [];
    public children: ChildEntry[] = [];
    public addresses: AddressEntry[] = [];
    public routes: RouteEntry[] = [];
    /** Answer to GetHwAddress. */
    public hwAddress: `0x${string}` = "0x00124b00aabbccdd";
    /** Answer to GetFirmwareInfo. */
    public firmwareVersion = "0.9.0-test";
    /** Version in the Hello and GetFirmwareInfo. */
    public protocolVersion = PROTOCOL_VERSION;
    /** When false, opening the connection is not followed by a Hello. */
    public sendHello = true;

    private readonly handlers = new Map<RequestCommand, Handler>();

    public constructor() {
        this.transport = new ServerTransport(this);
    }

    /** Replace the answer to `command` (until replaced again). */
    public on<C extends RequestCommand>(command: C, handler: Handler<RequestOf<C>>): this {
        this.handlers.set(command, handler as Handler);

        return this;
    }

    /** The decoded requests with `command`, in order. */
    public requestsOf<C extends RequestCommand>(command: C): RequestOf<C>[] {
        return this.requests.filter((request): request is RequestOf<C> => request.command === command);
    }

    /** The commands of every request, in order. */
    public commands(): RequestCommand[] {
        return this.requests.map((request) => request.command);
    }

    /** Send a notification to the client. */
    public notify<C extends NotificationCommand>(command: C, body: Parameters<typeof notificationFrame<C>>[1], requestId = 0): void {
        this.transport.receive(notificationFrame(command, body, requestId));
    }

    /** Called by the transport for every frame the client sends. */
    public handle(frame: Buffer): void {
        const {requestId, request} = decodeRequest(frame);

        this.requests.push(request);

        const handler = this.handlers.get(request.command) ?? DEFAULT_HANDLERS[request.command] ?? (() => ({}));
        const reply = handler(request, requestId, this);

        if (reply === "none") {
            return;
        }

        const frames = this.framesFor(request.command, requestId, reply);

        // answer asynchronously, as a real server would
        void Promise.resolve().then(() => {
            for (const f of frames) {
                if (this.transport.isOpen) {
                    this.transport.receive(f);
                }
            }
        });
    }

    private framesFor(command: RequestCommand, requestId: number, reply: Exclude<Reply, "none">): Buffer[] {
        if ("frames" in reply) {
            return reply.frames;
        }

        if (reply.status !== undefined && reply.status !== Status.Ok) {
            return [statusResponse(command, requestId, reply.status, "retryInMs" in reply ? reply.retryInMs : undefined)];
        }

        const ok = reply as {body?: ResponseBody; events?: EventFrame["body"][]};
        const events = (ok.events ?? []).map((body) => eventFrame(command as EventFrame["command"], requestId, body as never));

        return [...events, okResponse(command, requestId, ok.body)];
    }
}

function scan<T extends EventFrame["body"]>(entries: T[]): Reply {
    return {events: entries, body: {count: entries.length}};
}

const DEFAULT_HANDLERS: Partial<Record<RequestCommand, Handler>> = {
    [RequestCommand.GetFirmwareInfo]: (_r, _id, s) => ({body: {protocolVersion: s.protocolVersion, version: s.firmwareVersion}}),
    [RequestCommand.GetHwAddress]: (_r, _id, s) => ({body: {ieee: s.hwAddress}}),
    [RequestCommand.GetNetworkInfo]: (_r, _id, s) =>
        s.network === undefined ? {status: Status.NotConfigured} : {body: {state: s.network, keyCount: s.keys.length, started: s.started}},
    [RequestCommand.Configure]: (r, _id, s) => {
        s.network = (r as RequestOf<RequestCommand.Configure>).state;
        s.started = false;
        s.keys = [];
        s.children = [];
        s.addresses = [];
        s.routes = [];

        return {};
    },
    [RequestCommand.LoadKeyTable]: (r, _id, s) => {
        s.keys.push(...(r as RequestOf<RequestCommand.LoadKeyTable>).entries);

        return {};
    },
    [RequestCommand.LoadChildren]: (r, _id, s) => {
        s.children.push(...(r as RequestOf<RequestCommand.LoadChildren>).entries);

        return {};
    },
    [RequestCommand.LoadAddressCache]: (r, _id, s) => {
        s.addresses.push(...(r as RequestOf<RequestCommand.LoadAddressCache>).entries);

        return {};
    },
    [RequestCommand.StartNetwork]: (_r, _id, s) => {
        if (s.network === undefined) {
            return {status: Status.NotConfigured};
        }

        s.started = true;

        return {};
    },
    [RequestCommand.ScanKeyTable]: (_r, _id, s) => scan(s.keys),
    [RequestCommand.ScanChildren]: (_r, _id, s) => scan(s.children),
    [RequestCommand.ScanAddressCache]: (_r, _id, s) => scan(s.addresses),
    [RequestCommand.ScanRouteTable]: (_r, _id, s) => scan(s.routes),
    [RequestCommand.CancelRequest]: () => ({body: {cancelled: true}}),
    [RequestCommand.SendUnicast]: (r, id) => {
        const request = r as RequestOf<RequestCommand.SendUnicast>;
        const frames = [
            okResponse(RequestCommand.SendUnicast, id, {apsSeq: request.apsSeq}),
            notificationFrame(NotificationCommand.SendConfirm, {status: SendStatus.Success}, id),
        ];

        if (request.flags.apsAck) {
            frames.push(notificationFrame(NotificationCommand.ApsAckConfirm, {status: SendStatus.Success}, id));
        }

        return {frames};
    },
    [RequestCommand.SendBroadcast]: (_r, id) => ({
        frames: [
            okResponse(RequestCommand.SendBroadcast, id),
            notificationFrame(NotificationCommand.BroadcastConfirm, {status: SendStatus.Success}, id),
        ],
    }),
    [RequestCommand.SendGroupcast]: (_r, id) => ({
        frames: [
            okResponse(RequestCommand.SendGroupcast, id),
            notificationFrame(NotificationCommand.BroadcastConfirm, {status: SendStatus.Success}, id),
        ],
    }),
};
