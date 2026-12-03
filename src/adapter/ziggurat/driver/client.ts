import {EventEmitter} from "node:events";
import {logger} from "../../../utils/logger";
import {Queue} from "../../../utils/queue";
import {ZigguratDeliveryError, ZigguratDisconnectedError, ZigguratStatusError} from "./errors";
import type {ZigguratTransport} from "./transport";
import {
    type CancelResultPayload,
    type EventFrame,
    encodeRequest,
    type FirmwareInfoPayload,
    FrameType,
    type HelloPayload,
    type HwAddressPayload,
    MAX_REQUEST_ID,
    type NetworkInfoPayload,
    NotificationCommand,
    type NotificationFrame,
    PROTOCOL_VERSION,
    type Request,
    RequestCommand,
    type ResponseBody,
    type ResponseFrame,
    type ScanCountPayload,
    type SendBroadcastPayload,
    type SendConfirmPayload,
    type SendGroupcastPayload,
    SendStatus,
    type SendUnicastPayload,
    type SendUnicastResultPayload,
    Status,
} from "./wire";
import {decodeFrame} from "./wireDecode";

const NS = "zh:ziggurat:client";

/** Time allowed for the server's Hello once the transport is open. */
export const HANDSHAKE_TIMEOUT_MS = 5000;
/** Time allowed for the response to a request (for a streamed request: the terminal response). */
export const REQUEST_TIMEOUT_MS = 15000;
/** Pause between heartbeats (`GetFirmwareInfo`), counted from the end of the previous one. */
export const HEARTBEAT_INTERVAL_MS = 15000;
/** Time allowed for a send's terminal confirm, counted from its OK response. */
export const CONFIRM_TIMEOUT_MS = 30000;
/** Sends in flight at once (response and confirm still awaited); further sends queue. */
export const MAX_CONCURRENT_SENDS = 128;

/** The requests that are confirmed by a notification after their response. */
type SendRequest = Extract<Request, {command: RequestCommand.SendUnicast | RequestCommand.SendBroadcast | RequestCommand.SendGroupcast}>;

/** The notifications that carry a send's verdict. */
type ConfirmCommand = NotificationCommand.SendConfirm | NotificationCommand.ApsAckConfirm | NotificationCommand.BroadcastConfirm;

/** An unsolicited server frame, as decoded: discriminated on `command`, payload in `body`. */
export type Notification = NotificationFrame;

/** Body of the OK response to each command that has one. */
interface ResponseBodyByCommand {
    [RequestCommand.GetFirmwareInfo]: FirmwareInfoPayload;
    [RequestCommand.GetHwAddress]: HwAddressPayload;
    [RequestCommand.GetNetworkInfo]: NetworkInfoPayload;
    [RequestCommand.ScanKeyTable]: ScanCountPayload;
    [RequestCommand.ScanChildren]: ScanCountPayload;
    [RequestCommand.ScanAddressCache]: ScanCountPayload;
    [RequestCommand.ScanRouteTable]: ScanCountPayload;
    [RequestCommand.CancelRequest]: CancelResultPayload;
    [RequestCommand.SendUnicast]: SendUnicastResultPayload;
}

/** What `request` resolves with for request `R`: the OK response's body, `undefined` for commands with an empty reply. */
export type ResponseBodyOf<R extends Request> = R["command"] extends keyof ResponseBodyByCommand ? ResponseBodyByCommand[R["command"]] : undefined;

/** The body of each event streamed for request `R` (`never` for commands that stream nothing). */
export type EventBodyOf<R extends Request> = Extract<EventFrame, {command: R["command"]}>["body"];

export interface ZigguratClientEventMap {
    /** Every notification except Hello, which belongs to the handshake (and, later, means the server restarted). */
    notification: [n: Notification];
    /** The link was lost after a successful handshake: transport closed, server restarted, or heartbeat failed. Not emitted by `close()`. */
    disconnected: [];
}

interface RequestResult {
    body: ResponseBody | undefined;
    events: EventFrame["body"][];
}

interface PendingRequest {
    command: RequestCommand;
    /** Events collected so far; only streamed requests have it. */
    events: EventFrame["body"][] | undefined;
    timer: NodeJS.Timeout;
    resolve: (result: RequestResult) => void;
    reject: (error: Error) => void;
}

/** A send waiting for its terminal confirm; registered under its request id before the request is written. */
interface ConfirmWaiter {
    command: SendRequest["command"];
    /** A unicast with APS ack: a successful SendConfirm is not terminal, the ApsAckConfirm is. */
    apsAck: boolean;
    /** Set when the request id is allocated. */
    requestId: number;
    /** Started once the OK response is in (unless the confirm came first). */
    timer?: NodeJS.Timeout;
    /** A unicast's APS counter, set once its OK response is in; a failed confirm after that carries it. */
    apsSeq?: number;
    resolve: () => void;
    reject: (error: Error) => void;
}

interface Handshake {
    resolve: (hello: HelloPayload) => void;
    reject: (error: Error) => void;
    /** Started once the transport is open. */
    timer?: NodeJS.Timeout;
}

/**
 * Ziggurat protocol client: the connection handshake, the request multiplexer (request ids, responses, streamed events, timeouts),
 * notification dispatch, link-loss detection and the heartbeat. Transport-agnostic.
 */
export class ZigguratClient extends EventEmitter<ZigguratClientEventMap> {
    private readonly transport: ZigguratTransport;
    private state: "idle" | "connecting" | "connected" = "idle";
    private handshake: Handshake | undefined;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly confirms = new Map<number, ConfirmWaiter>();
    private readonly sendQueue = new Queue(MAX_CONCURRENT_SENDS);
    private lastRequestId = 0;
    /** Set while the heartbeat runs, including while a beat is in flight. */
    private heartbeatTimer: NodeJS.Timeout | undefined;

    constructor(transport: ZigguratTransport) {
        super();

        this.transport = transport;

        transport.on("frame", (data) => this.onFrame(data));
        transport.on("close", (error) => this.onTransportClose(error));
    }

    /**
     * Open the transport and wait for the server's Hello.
     * @returns The Hello payload (protocol version and whether the server already holds a configuration)
     * @throws The transport's error if it cannot be opened or closes before the Hello
     * @throws Error if the server speaks another protocol version (the transport is closed) or sends no Hello within
     *   {@link HANDSHAKE_TIMEOUT_MS} of opening (the transport is closed)
     */
    public connect(): Promise<HelloPayload> {
        if (this.state !== "idle") {
            return Promise.reject(new Error("Already connected or connecting"));
        }

        this.state = "connecting";

        return new Promise<HelloPayload>((resolve, reject) => {
            const handshake: Handshake = {resolve, reject};

            this.handshake = handshake;

            this.transport.open().then(
                () => {
                    if (this.handshake === handshake) {
                        handshake.timer = setTimeout(
                            () => this.failHandshake(new Error(`No Ziggurat Hello within ${HANDSHAKE_TIMEOUT_MS} ms`), true),
                            HANDSHAKE_TIMEOUT_MS,
                        );
                    }
                },
                (error: Error) => this.failHandshake(error, false),
            );
        });
    }

    /**
     * Send a request and wait for its response.
     * @returns The OK response's body (`undefined` for commands with an empty reply)
     * @throws ZigguratStatusError if the response status is not OK
     * @throws ZigguratDisconnectedError if not connected, or the link is lost or the client closed before the response
     * @throws Error on timeout ({@link REQUEST_TIMEOUT_MS}), when the request cannot be encoded, or no request id is free
     */
    public async request<R extends Request>(request: R): Promise<ResponseBodyOf<R>> {
        const {body} = await this.issue(request, false);

        return body as ResponseBodyOf<R>;
    }

    /**
     * Send a request that streams events, collecting them until its terminal response.
     * Fails like {@link request}; events received before a failed response are discarded.
     */
    public async requestStream<R extends Request>(request: R): Promise<{events: EventBodyOf<R>[]; response: ResponseBodyOf<R>}> {
        const {body, events} = await this.issue(request, true);

        return {events: events as EventBodyOf<R>[], response: body as ResponseBodyOf<R>};
    }

    /**
     * Send an APS unicast and wait for its delivery verdict: the SendConfirm, or with `flags.apsAck` the ApsAckConfirm
     * (a failed SendConfirm ends it early). At most {@link MAX_CONCURRENT_SENDS} sends are in flight; further sends wait for a slot.
     * @returns The APS counter the frame was sent with
     * @throws ZigguratStatusError if the server refuses the send (e.g. `NoRoute`; `RateLimited` carries `retryInMs`)
     * @throws ZigguratDeliveryError if the terminal confirm is not `Success`
     * @throws ZigguratDisconnectedError if not connected, or the link is lost or the client closed before the verdict
     * @throws Error if the payload does not fit one frame ("payload too large"; nothing is sent and no slot is taken), on a
     *   response timeout ({@link REQUEST_TIMEOUT_MS}), or on a confirm timeout ({@link CONFIRM_TIMEOUT_MS}; a best-effort
     *   `CancelRequest` follows)
     */
    public async sendUnicast(payload: SendUnicastPayload): Promise<{apsSeq: number}> {
        const body = await this.send({command: RequestCommand.SendUnicast, ...payload}, payload.flags.apsAck);

        return body as SendUnicastResultPayload;
    }

    /** Send an APS broadcast and wait for its BroadcastConfirm. Fails like {@link sendUnicast}. */
    public async sendBroadcast(payload: SendBroadcastPayload): Promise<void> {
        await this.send({command: RequestCommand.SendBroadcast, ...payload}, false);
    }

    /** Send an APS groupcast and wait for its BroadcastConfirm. Fails like {@link sendUnicast}. */
    public async sendGroupcast(payload: SendGroupcastPayload): Promise<void> {
        await this.send({command: RequestCommand.SendGroupcast, ...payload}, false);
    }

    /**
     * Send `GetFirmwareInfo` every {@link HEARTBEAT_INTERVAL_MS} until the link is lost or the client is closed.
     * A failed heartbeat is a link loss. Does nothing if already running.
     * @throws ZigguratDisconnectedError if not connected
     */
    public startHeartbeat(): void {
        if (this.state !== "connected") {
            throw new ZigguratDisconnectedError("Ziggurat client not connected");
        }

        if (this.heartbeatTimer === undefined) {
            this.scheduleHeartbeat();
        }
    }

    /**
     * Stop the heartbeat, fail a pending connect and every pending request with {@link ZigguratDisconnectedError}, and close
     * the transport. Does not emit `disconnected`.
     */
    public async close(): Promise<void> {
        const error = new ZigguratDisconnectedError("Ziggurat client closed");

        this.stopHeartbeat();
        this.failHandshake(error, false);
        this.state = "idle";
        this.rejectAll(error);

        await this.transport.close();
    }

    private scheduleHeartbeat(): void {
        this.heartbeatTimer = setTimeout(() => this.beat(), HEARTBEAT_INTERVAL_MS);
    }

    private stopHeartbeat(): void {
        clearTimeout(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
    }

    private beat(): void {
        this.request({command: RequestCommand.GetFirmwareInfo}).then(
            () => {
                // stopped while the response was being handled
                if (this.heartbeatTimer !== undefined) {
                    this.scheduleHeartbeat();
                }
            },
            (error: Error) => {
                // a beat failing because the link is already gone (or the client closed) is not news
                if (this.state === "connected") {
                    this.linkLost(`Ziggurat heartbeat failed: ${error.message}`, true);
                }
            },
        );
    }

    /**
     * Allocate the next free request id: 14-bit, skipping 0, wrapping 0x3FFF -> 1, never an id still in flight.
     * @throws Error if every id is in flight
     */
    private nextRequestId(): number {
        let next = this.lastRequestId;

        for (;;) {
            next = next === MAX_REQUEST_ID ? 1 : next + 1;

            if (!this.pending.has(next) && !this.confirms.has(next)) {
                break;
            }

            if (next === this.lastRequestId) {
                throw new Error("No free Ziggurat request id");
            }
        }

        this.lastRequestId = next;

        return next;
    }

    /**
     * Check the frame fits, take a send slot, and run the send through its response and its terminal confirm.
     * The frame's size does not depend on its request id, so a trial encoding rejects an oversized payload before it takes
     * a slot or an id.
     */
    private async send(request: SendRequest, apsAck: boolean): Promise<ResponseBody | undefined> {
        encodeRequest(1, request);

        return await this.sendQueue.execute(() => this.sendInSlot(request, apsAck));
    }

    private async sendInSlot(request: SendRequest, apsAck: boolean): Promise<ResponseBody | undefined> {
        let waiter: ConfirmWaiter | undefined;
        const confirmed = new Promise<void>((resolve, reject) => {
            waiter = {command: request.command, apsAck, requestId: 0, resolve, reject};
        });

        // the verdict may come before the response, or after a refused response nobody reads it
        confirmed.catch(() => {});

        // biome-ignore lint/style/noNonNullAssertion: the promise executor runs synchronously
        const confirm = waiter!;
        let body: ResponseBody | undefined;

        try {
            ({body} = await this.issue(request, false, confirm));
        } catch (error) {
            if (this.confirms.get(confirm.requestId) === confirm) {
                this.confirms.delete(confirm.requestId);
            }

            throw error;
        }

        // still waiting (the confirm did not come first): the confirm timeout starts with the response
        if (this.confirms.get(confirm.requestId) === confirm) {
            confirm.timer = setTimeout(() => this.confirmTimedOut(confirm), CONFIRM_TIMEOUT_MS);
        }

        await confirmed;

        return body;
    }

    /** Give up on a send's confirm: reject it with a timeout and ask the server, best-effort, to cancel it. */
    private confirmTimedOut(confirm: ConfirmWaiter): void {
        const requestId = confirm.requestId;

        this.confirms.delete(requestId);
        this.request({command: RequestCommand.CancelRequest, requestId}).then(
            (result) => logger.debug(`Cancelling request ${requestId}: ${result.cancelled ? "cancelled" : "already finished"}`, NS),
            (error: Error) => logger.debug(`Cancelling request ${requestId} failed: ${error.message}`, NS),
        );
        confirm.reject(new Error(`Ziggurat ${RequestCommand[confirm.command]} (request ${requestId}) not confirmed within ${CONFIRM_TIMEOUT_MS} ms`));
    }

    /**
     * Register a request, send it, and settle on its response, a timeout or a link loss.
     * A send's confirm waiter is registered under the request id before the frame is written: the server may confirm first.
     */
    private issue(request: Request, stream: boolean, confirm?: ConfirmWaiter): Promise<RequestResult> {
        return new Promise<RequestResult>((resolve, reject) => {
            if (this.state !== "connected") {
                reject(new ZigguratDisconnectedError("Ziggurat client not connected"));

                return;
            }

            const name = RequestCommand[request.command];
            let requestId: number;
            let frame: Buffer;

            try {
                requestId = this.nextRequestId();
                frame = encodeRequest(requestId, request);
            } catch (error) {
                reject(error);

                return;
            }

            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`Ziggurat ${name} (request ${requestId}) timed out after ${REQUEST_TIMEOUT_MS} ms`));
            }, REQUEST_TIMEOUT_MS);

            // registered before sending: the server may answer before send() returns
            this.pending.set(requestId, {command: request.command, events: stream ? [] : undefined, timer, resolve, reject});

            if (confirm) {
                confirm.requestId = requestId;
                this.confirms.set(requestId, confirm);
            }

            try {
                this.transport.send(frame);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(error);

                return;
            }

            logger.debug(() => `--> ${name} (request ${requestId})`, NS);
        });
    }

    private onFrame(data: Buffer): void {
        if (this.state === "idle") {
            logger.debug("Ignoring frame received while not connected", NS);

            return;
        }

        let frame: ReturnType<typeof decodeFrame>;

        try {
            frame = decodeFrame(data);
        } catch (error) {
            logger.warning(`Dropping undecodable frame ${data.toString("hex")}: ${(error as Error).message}`, NS);

            return;
        }

        switch (frame.frameType) {
            case FrameType.Response: {
                this.onResponse(frame);
                break;
            }
            case FrameType.Event: {
                this.onEvent(frame);
                break;
            }
            case FrameType.Notification: {
                this.onNotification(frame);
                break;
            }
        }
    }

    private onResponse(frame: ResponseFrame): void {
        const pending = this.pending.get(frame.requestId);

        if (pending === undefined || pending.command !== frame.command) {
            logger.debug(`Ignoring ${RequestCommand[frame.command]} response for request ${frame.requestId}: nobody is waiting`, NS);

            return;
        }

        clearTimeout(pending.timer);
        this.pending.delete(frame.requestId);
        logger.debug(() => `<-- ${RequestCommand[frame.command]} (request ${frame.requestId}): ${Status[frame.status]}`, NS);

        if (frame.status === Status.Ok) {
            const confirm = this.confirms.get(frame.requestId);

            // a failed confirm from here on carries the APS counter (the confirm itself may already be in)
            if (confirm !== undefined && frame.command === RequestCommand.SendUnicast) {
                confirm.apsSeq = (frame.body as SendUnicastResultPayload).apsSeq;
            }

            pending.resolve({body: frame.body, events: pending.events ?? []});
        } else {
            pending.reject(new ZigguratStatusError(frame.command, frame.status, frame.retryInMs));
        }
    }

    private onEvent(frame: EventFrame): void {
        const pending = this.pending.get(frame.requestId);

        // events after the terminal response (packet capture) land here too
        if (pending?.events === undefined || pending.command !== frame.command) {
            logger.debug(`Ignoring ${RequestCommand[frame.command]} event for request ${frame.requestId}: no stream is waiting`, NS);

            return;
        }

        pending.events.push(frame.body);
    }

    private onNotification(frame: Notification): void {
        if (frame.command === NotificationCommand.Hello) {
            this.onHello(frame.body);

            return;
        }

        if (
            frame.command === NotificationCommand.SendConfirm ||
            frame.command === NotificationCommand.ApsAckConfirm ||
            frame.command === NotificationCommand.BroadcastConfirm
        ) {
            this.onConfirm(frame.command, frame.requestId, frame.body);

            return;
        }

        this.emit("notification", frame);
    }

    /** Settle the send a confirm belongs to, if it is that send's terminal confirm. Confirms are never emitted as notifications. */
    private onConfirm(command: ConfirmCommand, requestId: number, body: SendConfirmPayload): void {
        const confirm = this.confirms.get(requestId);
        const name = NotificationCommand[command];
        const expected =
            confirm !== undefined &&
            (confirm.command === RequestCommand.SendUnicast
                ? command === NotificationCommand.SendConfirm || (confirm.apsAck && command === NotificationCommand.ApsAckConfirm)
                : command === NotificationCommand.BroadcastConfirm);

        if (!expected) {
            logger.debug(`Ignoring ${name} for request ${requestId}: nobody is waiting`, NS);

            return;
        }

        if (confirm.apsAck && command === NotificationCommand.SendConfirm && body.status === SendStatus.Success) {
            logger.debug(() => `<-- ${name} (request ${requestId}): sent, waiting for the APS ack`, NS);

            return;
        }

        clearTimeout(confirm.timer);
        this.confirms.delete(requestId);
        logger.debug(() => `<-- ${name} (request ${requestId}): ${SendStatus[body.status]}`, NS);

        if (body.status === SendStatus.Success) {
            confirm.resolve();
        } else {
            confirm.reject(new ZigguratDeliveryError(confirm.command, body.status, confirm.apsSeq));
        }
    }

    private onHello(hello: HelloPayload): void {
        const handshake = this.handshake;

        if (handshake === undefined) {
            // only reachable while connected: frames are dropped while idle, and connecting always has a handshake
            this.linkLost("Ziggurat server restarted", true);

            return;
        }

        if (hello.protocolVersion !== PROTOCOL_VERSION) {
            this.failHandshake(new Error(`Unsupported Ziggurat protocol version ${hello.protocolVersion} (expected ${PROTOCOL_VERSION})`), true);

            return;
        }

        this.handshake = undefined;
        this.state = "connected";

        clearTimeout(handshake.timer);
        logger.info(`Connected, protocol version ${hello.protocolVersion}, ${hello.configured ? "configured" : "not configured"}`, NS);
        handshake.resolve(hello);
    }

    private onTransportClose(error?: Error): void {
        if (this.state === "connecting") {
            this.failHandshake(error ?? new ZigguratDisconnectedError("Ziggurat transport closed during the handshake"), false);
        } else if (this.state === "connected") {
            this.linkLost(error ? `Ziggurat link lost: ${error.message}` : "Ziggurat link lost", false);
        }
    }

    /** Fail a pending connect, at most once. */
    private failHandshake(error: Error, closeTransport: boolean): void {
        const handshake = this.handshake;

        if (handshake === undefined) {
            return;
        }

        this.handshake = undefined;
        this.state = "idle";

        clearTimeout(handshake.timer);
        handshake.reject(error);

        if (closeTransport) {
            this.closeTransport();
        }
    }

    /**
     * Reject everything pending and emit `disconnected`. Only called while connected; leaving that state makes it once per connection.
     */
    private linkLost(reason: string, closeTransport: boolean): void {
        this.state = "idle";

        logger.error(reason, NS);
        this.stopHeartbeat();
        this.rejectAll(new ZigguratDisconnectedError(reason));

        if (closeTransport) {
            this.closeTransport();
        }

        this.emit("disconnected");
    }

    private rejectAll(error: Error): void {
        const pending = [...this.pending.values()];

        this.pending.clear();

        for (const request of pending) {
            clearTimeout(request.timer);
            request.reject(error);
        }

        const confirms = [...this.confirms.values()];

        this.confirms.clear();

        for (const confirm of confirms) {
            clearTimeout(confirm.timer);
            confirm.reject(error);
        }
    }

    /** Close the transport without waiting; its `close` event is ignored because the state is already idle. */
    private closeTransport(): void {
        this.transport.close().catch((error: Error) => logger.debug(`Closing the transport failed: ${error.message}`, NS));
    }
}
