import {randomBytes} from "node:crypto";
import {dirname, join} from "node:path";
import type * as Models from "../../../models";
import {BackupUtils} from "../../../utils";
import {logger} from "../../../utils/logger";
import {wait} from "../../../utils/wait";
import {Waitress} from "../../../utils/waitress";
import * as ZSpec from "../../../zspec";
import type {BroadcastAddress} from "../../../zspec/enums";
import type {Eui64} from "../../../zspec/tstypes";
import * as Zcl from "../../../zspec/zcl";
import * as Zdo from "../../../zspec/zdo";
import type * as ZdoTypes from "../../../zspec/zdo/definition/tstypes";
import {Adapter, type ClusterWaitressMatcher, type ZclWaitressPayload} from "../../adapter";
import type * as AdapterEvents from "../../events";
import type * as TsType from "../../tstype";
import {readBackup} from "../../utils";
import {type Notification, ZigguratClient} from "../driver/client";
import {ZigguratDeliveryError, ZigguratStatusError} from "../driver/errors";
import {
    backupFromState,
    bumpFrameCounters,
    DEFAULT_TC_LINK_KEY,
    fileAgeSeconds,
    reverseBackupIeeeAddresses,
    STATE_FILE_NAME,
    stateFromBackup,
    type ZigguratState,
    ZigguratStateStore,
} from "../driver/state";
import type {ZigguratTransport} from "../driver/transport";
import {isWebSocketPath, ZigguratWebSocket} from "../driver/websocket";
import {
    type AddressEntry,
    ChildDeviceType,
    type ChildEntry,
    type DeviceJoinedPayload,
    type DeviceLeftPayload,
    type KeyEntry,
    type LinkKeyPayload,
    type NetworkState,
    NodeRole,
    NotificationCommand,
    type ReceivedApsPayload,
    RequestCommand,
    RouteControl,
    type SendUnicastPayload,
    Status,
    TclkFlavorId,
} from "../driver/wire";
import {buildCoordinatorZdoResponse, COORDINATOR_ENDPOINTS} from "./zdoServer";

const NS = "zh:ziggurat";

/** Entries per LoadKeyTable / LoadChildren / LoadAddressCache request. */
export const LOAD_BATCH_SIZE = 12;
/** Transmit power for a freshly formed network when `transmitPower` is not configured (as zigpy-ziggurat). */
const DEFAULT_TX_POWER = 8;
const COORDINATOR_NWK = 0x0000;
/** NWK radius of every send, ZDO included: the stack clamps 0 to 1, which relays drop. */
export const SEND_RADIUS = 30;
/** Time allowed for the response to a ZDO request, counted from the send's confirm. */
export const ZDO_RESPONSE_TIMEOUT_MS = 15000;
/** Priority of every send (the stack's default). */
const SEND_PRIORITY = 0;
/** Placeholder destination EUI64 for unicasts addressed by NWK address only (`hasEui64` false). */
const NO_EUI64: Eui64 = "0x0000000000000000";
/** Mgmt_NWK_Update_req scan duration that announces a channel change. */
const CHANNEL_CHANGE_SCAN_DURATION = 0xfe;
/**
 * How long after the broadcast of a channel change the stack itself moves: routers wait as long before switching, and sleepy
 * children that poll the coordinator must still reach it on the old channel to hear of the change.
 */
export const CHANNEL_CHANGE_DELAY_MS = 9000;
/** ZDO requests the stack answers itself, even with no endpoint registered: never answered on the host for remote requesters. */
const STACK_ANSWERED_ZDO_REQUESTS: readonly number[] = [Zdo.ClusterId.LQI_TABLE_REQUEST, Zdo.ClusterId.ROUTING_TABLE_REQUEST];
/**
 * Statuses of a refused send that a resend may get past (busy, no route yet, out of buffers, rate limited); any other refusal
 * (payload too long, not started or configured, invalid request, no key for APS security, a status this client does not know)
 * would only be refused again.
 */
const TRANSIENT_SEND_STATUSES: readonly Status[] = [Status.RateLimited, Status.BudgetExhausted, Status.NoRoute, Status.RadioError];
/**
 * How long `deviceJoined` is held back for a device that is not rx-on-when-idle (as zoh): end devices can be slow to finish
 * the key exchange, and the interview would only time out. A Device_annce from the device ends the wait early.
 */
export const SLEEPY_JOIN_DELAY_MS = 5000;
/**
 * How often and how far apart the radio's address is asked for: the server opens the radio on its first radio request, and a
 * radio that resets when its port is opened fails that request with RadioError.
 */
export const RADIO_ADDRESS_ATTEMPTS = 5;
export const RADIO_ADDRESS_RETRY_MS = 1000;
/** ZDO requests whose payload names a NWK address of interest after the sequence byte. */
const NWK_OF_INTEREST_REQUESTS: readonly number[] = [
    Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST,
    Zdo.ClusterId.POWER_DESCRIPTOR_REQUEST,
    Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST,
    Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST,
    Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST,
];
/** ZDO cluster IDs from here on are responses. */
const ZDO_RESPONSE_CLUSTER_MIN = 0x8000;

/** A ZDO response as the inbound path hands it to {@link ZigguratAdapter.zdoWaitress}. */
export interface ZdoWaitressPayload {
    /** The sender's NWK address; for NWK_addr_rsp, the IEEE address it resolves (`0x…`, lowercase). */
    address: number | string;
    clusterId: number;
    response: ZdoTypes.GenericZdoResponse;
    /** The ZDO sequence number (first payload byte). */
    seqNum: number;
}

/** What a ZDO request waits for. */
export interface ZdoWaitressMatcher {
    address: number | string;
    clusterId: number;
    transactionSequenceNumber: number;
}

/** What identifies a network: two networks are the same when all three match. */
interface NetworkIdentity {
    panId: number;
    extendedPanId: Eui64;
    networkKey: Buffer;
}

function describeIdentity(identity: NetworkIdentity): string {
    return `PAN ID 0x${identity.panId.toString(16).padStart(4, "0")}, extended PAN ID ${identity.extendedPanId}`;
}

/** How `actual` differs from `expected`, for the refusal to replace a running network. Never names a key. */
function describeDifference(actual: NetworkIdentity, expected: NetworkIdentity): string {
    if (actual.panId === expected.panId && actual.extendedPanId.toLowerCase() === expected.extendedPanId.toLowerCase()) {
        return `the same PAN ID and extended PAN ID but a different network key (${describeIdentity(actual)})`;
    }

    return `${describeIdentity(actual)}, configured: ${describeIdentity(expected)}`;
}

function sameNetwork(a: NetworkIdentity, b: NetworkIdentity): boolean {
    return a.panId === b.panId && a.extendedPanId.toLowerCase() === b.extendedPanId.toLowerCase() && a.networkKey.equals(b.networkKey);
}

/**
 * Adapter for the Ziggurat host-side Zigbee stack, driven through `ziggurat-server` over a WebSocket (`ws://host:port`).
 *
 * The server keeps no state across restarts, so the adapter persists the network (keys, counters, children, address cache) in
 * `ziggurat_state.json` next to the coordinator backup. The base class's serial/TCP transport is never opened.
 */
export class ZigguratAdapter extends Adapter {
    /** The protocol client of the current connection; set by `start()`, cleared by `stop()` and by a failed start. */
    protected client: ZigguratClient | undefined;
    /** The live network as last configured or read from the server; `undefined` until started. */
    protected networkState: NetworkState | undefined;
    /** Trust center link key table, as last loaded or read. */
    protected keys: KeyEntry[] = [];
    /** Direct children, as last loaded or read. */
    protected children: ChildEntry[] = [];
    /** IEEE/NWK address cache, as last loaded or read. */
    protected addresses: AddressEntry[] = [];
    /** Whether a device keeps its receiver on, by network address. Unknown means not sleepy. */
    protected readonly rxOnWhenIdle = new Map<number, boolean>();
    /** The persisted network state file. */
    protected readonly store: ZigguratStateStore;
    /** ZCL responses awaited by `sendZclFrameToEndpoint` and `waitFor`; resolved by the inbound path. */
    protected readonly zclWaitress = new Waitress<ZclWaitressPayload, ClusterWaitressMatcher>(
        Adapter.zclWaitressValidator,
        Adapter.clusterWaitressTimeoutFormatter,
    );
    /** ZDO responses awaited by `sendZdo`; resolved by the inbound path. */
    protected readonly zdoWaitress = new Waitress<ZdoWaitressPayload, ZdoWaitressMatcher>(
        (payload, matcher) =>
            payload.address === matcher.address && payload.clusterId === matcher.clusterId && payload.seqNum === matcher.transactionSequenceNumber,
        (matcher, timeout) =>
            `Timeout after ${timeout}ms [address=${matcher.address} clusterId=${matcher.clusterId} tsn=${matcher.transactionSequenceNumber}]`,
    );
    /** `deviceJoined` held back for devices not known to be rx-on-when-idle, by IEEE address. */
    private readonly pendingJoins = new Map<Eui64, {timer: NodeJS.Timeout; payload: AdapterEvents.DeviceJoinedPayload}>();
    /** Set once `start()` succeeded, cleared by `stop()`. */
    private started = false;
    /** Sequence number of the last remote ZDO request (8 bits; the controller leaves the request's first byte for it). */
    private zdoSequenceNumber = 0;
    /** The channel change waiting for {@link CHANNEL_CHANGE_DELAY_MS} after its broadcast; one at a time. */
    private pendingChannelChange: NodeJS.Timeout | undefined;

    public constructor(
        networkOptions: TsType.NetworkOptions,
        transportOptions: TsType.TransportOptions,
        backupPath: string,
        adapterOptions: TsType.AdapterOptions,
    ) {
        super(networkOptions, transportOptions, backupPath, adapterOptions);

        this.store = new ZigguratStateStore(join(dirname(backupPath), STATE_FILE_NAME));
    }

    /** Create the transport to `ziggurat-server`. Overridden by tests. */
    protected createTransport(path: string): ZigguratTransport {
        return new ZigguratWebSocket(path);
    }

    /**
     * Connect to the server and bring the network up. Decision order (see the design):
     * 1. server running the configured network: keep it running, read its state back → "resumed"
     *    (a different network on the server is refused before anything is changed)
     * 2. state file matching the config: Configure from it (frame counters bumped by its age), load tables, start → "resumed"
     * 3. unified backup matching the config: the same from the backup → "restored"
     * 4. server configured with the configured network but not started: start it, read its state back → "resumed"
     * 5. otherwise form the configured network → "reset"
     *
     * Steps 2 and 3 also apply to a server that holds the configured network without having started it: a start that died
     * between Configure and the last Load* leaves it with partial tables.
     */
    public async start(): Promise<TsType.StartResult> {
        const path = this.transport.options.path ?? "";

        if (!isWebSocketPath(path)) {
            throw new Error(`Ziggurat port '${path}' is not a WebSocket URL: use the form ws://host:port (or wss://host:port)`);
        }

        if (this.client !== undefined) {
            throw new Error("Already started");
        }

        const client = new ZigguratClient(this.createTransport(path));

        this.client = client;

        client.on("disconnected", () => this.onDisconnected(client));
        client.on("notification", (notification) => this.onNotification(notification, client));

        try {
            const result = await this.bringUp(client);

            client.startHeartbeat();
            this.started = true;
            logger.info(`Network up (${result}): ${describeIdentity(this.requireNetwork())}, channel ${this.requireNetwork().channel}`, NS);

            return result;
        } catch (error) {
            this.client = undefined;
            await client.close();

            throw error;
        }
    }

    /** Persist the state and close the connection. Emits no `disconnected`. Does nothing when not started. */
    public async stop(): Promise<void> {
        const client = this.client;

        if (client === undefined) {
            return;
        }

        this.client = undefined;
        this.started = false;
        this.zclWaitress.clear();
        this.zdoWaitress.clear();

        for (const {timer} of this.pendingJoins.values()) {
            clearTimeout(timer);
        }

        this.pendingJoins.clear();
        clearTimeout(this.pendingChannelChange);

        this.pendingChannelChange = undefined;

        if (this.networkState !== undefined) {
            // supersedes any scheduled save with the newest state
            this.store.save(this.snapshotState());
        }

        await client.close();
    }

    public async getCoordinatorIEEE(): Promise<string> {
        return await Promise.resolve(this.requireNetwork().ieeeAddress);
    }

    public async getCoordinatorVersion(): Promise<TsType.CoordinatorVersion> {
        const firmware = await this.requireClient().request({command: RequestCommand.GetFirmwareInfo});

        return {type: "Ziggurat", meta: {protocolVersion: firmware.protocolVersion, version: firmware.version}};
    }

    public async reset(type: "soft" | "hard"): Promise<void> {
        await this.requireClient().request({command: RequestCommand.Reset, hard: type === "hard"});
    }

    public async supportsBackup(): Promise<boolean> {
        return await Promise.resolve(true);
    }

    /**
     * Build a herdsman backup from the live server (network info and tables), for migrating to another adapter.
     * The scanned state also becomes the adapter's and is saved, so the state file never lags the backup.
     */
    public async backup(_ieeeAddressesInDatabase: string[]): Promise<Models.Backup> {
        const client = this.requireClient();
        const {state} = await client.request({command: RequestCommand.GetNetworkInfo});
        const scanned = await this.readServerState(client, state);

        this.adoptState(scanned, false);
        this.store.scheduleSave(() => this.snapshotState());

        return backupFromState(scanned, this.networkOptions);
    }

    public async getNetworkParameters(): Promise<TsType.NetworkParameters> {
        const network = this.requireNetwork();

        return await Promise.resolve({
            panID: network.panId,
            extendedPanID: network.extendedPanId,
            channel: network.channel,
            nwkUpdateID: network.nwkUpdateId,
        });
    }

    // -- start-up -------------------------------------------------------------------------------

    private async bringUp(client: ZigguratClient): Promise<TsType.StartResult> {
        const hello = await client.connect();
        const config = this.configIdentity();

        if (hello.configured) {
            const info = await client.request({command: RequestCommand.GetNetworkInfo});

            if (!sameNetwork(info.state, config)) {
                throw new Error(
                    `ziggurat-server is running a different network than configured: ${describeDifference(info.state, config)}. ` +
                        "Refusing to replace it: stop the client that owns it or restart ziggurat-server unconfigured, then start again.",
                );
            }

            if (info.started) {
                logger.info("Server is running the configured network, resuming without reconfiguring", NS);
                this.adoptState(await this.readServerState(client, info.state));
                this.store.save(this.snapshotState());

                return "resumed";
            }

            // A start that died between Configure and the last Load* leaves the right identity with partial tables: configure
            // again from what was persisted (nothing live is replaced, the network is not started).
            logger.info("Server holds the configured network but has not started it", NS);

            const restored = await this.restoreFromFiles(client, config);

            if (restored !== undefined) {
                return restored;
            }

            logger.info("No state file or backup of the network, starting it as the server holds it", NS);
            await client.request({command: RequestCommand.StartNetwork});

            const {state} = await client.request({command: RequestCommand.GetNetworkInfo});

            this.adoptState(await this.readServerState(client, state));
            this.store.save(this.snapshotState());

            return "resumed";
        }

        const restored = await this.restoreFromFiles(client, config);

        if (restored !== undefined) {
            return restored;
        }

        logger.info("Forming a new network", NS);
        await this.configureAndStart(client, await this.freshState(client, config));

        return "reset";
    }

    /**
     * Configure, load and start the network from the state file ("resumed") or, failing that, the unified backup ("restored"),
     * whichever matches the config, with the frame counters bumped by the source file's age. A state file of another network is
     * moved aside, as it would be overwritten.
     *
     * @returns `undefined` when neither matches (nothing has been sent then).
     */
    private async restoreFromFiles(client: ZigguratClient, config: NetworkIdentity): Promise<TsType.StartResult | undefined> {
        const saved = this.store.load();

        if (saved !== undefined && sameNetwork(saved.network, config)) {
            logger.info(`Restoring the network from ${STATE_FILE_NAME}`, NS);
            // the file was just read: its age is known unless it vanished since
            /* v8 ignore next */
            const ageSeconds = this.store.ageSeconds() ?? 0;

            await this.configureAndStart(client, bumpFrameCounters(saved, ageSeconds));

            return "resumed";
        }

        if (saved !== undefined) {
            const aside = this.store.setAside();

            logger.warning(
                `Ignoring ${STATE_FILE_NAME}: it holds another network (${describeIdentity(saved.network)})` +
                    (aside === undefined ? "" : `; moved to ${aside}`),
                NS,
            );
        }

        const backup = this.readStoredBackup();

        if (backup !== undefined) {
            const fromBackup = stateFromBackup(await this.inRadioByteOrder(client, backup));

            if (sameNetwork(fromBackup.network, config)) {
                logger.info(`Restoring the network from the backup ${this.backupPath}`, NS);
                // the file was just read: its age is known unless it vanished since
                /* v8 ignore next */
                const ageSeconds = fileAgeSeconds(this.backupPath) ?? 0;

                await this.configureAndStart(client, bumpFrameCounters(fromBackup, ageSeconds));

                return "restored";
            }

            logger.warning(`Ignoring the backup ${this.backupPath}: it holds another network (${describeIdentity(fromBackup.network)})`, NS);
        }

        return undefined;
    }

    /**
     * `backup` with its IEEE addresses in the usual byte order: the Ember adapter writes them byte-reversed, which shows as a
     * coordinator IEEE equal to the radio's reversed. A coordinator IEEE matching neither is kept as it is.
     */
    private async inRadioByteOrder(client: ZigguratClient, backup: Models.Backup): Promise<Models.Backup> {
        const ieee = await this.radioAddress(client);
        const radio = Buffer.from(ieee.slice(2), "hex");

        if (backup.coordinatorIeeeAddress.equals(radio) || !backup.coordinatorIeeeAddress.equals(Buffer.from(radio).reverse())) {
            return backup;
        }

        logger.warning(
            `The backup ${this.backupPath} holds the radio's IEEE address byte-reversed (as the Ember adapter writes it): ` +
                "reading every IEEE address in it reversed",
            NS,
        );

        return reverseBackupIeeeAddresses(backup);
    }

    /** Configure the stopped stack with `state`, load its tables in batches, start it and save the state file. */
    private async configureAndStart(client: ZigguratClient, state: ZigguratState): Promise<void> {
        await client.request({command: RequestCommand.Configure, role: NodeRole.Coordinator, sourceRouting: false, depth: 0, state: state.network});

        for (let i = 0; i < state.keys.length; i += LOAD_BATCH_SIZE) {
            await client.request({command: RequestCommand.LoadKeyTable, entries: state.keys.slice(i, i + LOAD_BATCH_SIZE)});
        }

        for (let i = 0; i < state.children.length; i += LOAD_BATCH_SIZE) {
            await client.request({command: RequestCommand.LoadChildren, entries: state.children.slice(i, i + LOAD_BATCH_SIZE)});
        }

        for (let i = 0; i < state.addresses.length; i += LOAD_BATCH_SIZE) {
            await client.request({command: RequestCommand.LoadAddressCache, entries: state.addresses.slice(i, i + LOAD_BATCH_SIZE)});
        }

        await client.request({command: RequestCommand.StartNetwork});

        this.adoptState(state);
        this.store.save(this.snapshotState());
    }

    /** A new network from the config, with the values zigpy-ziggurat sends when forming. */
    private async freshState(client: ZigguratClient, config: NetworkIdentity): Promise<ZigguratState> {
        const ieee = await this.radioAddress(client);

        return {
            version: 1,
            network: {
                channel: this.networkOptions.channelList[0],
                nwkUpdateId: 0,
                panId: config.panId,
                extendedPanId: config.extendedPanId,
                nwkAddress: COORDINATOR_NWK,
                ieeeAddress: ieee,
                networkKey: config.networkKey,
                networkKeySeq: 0,
                networkKeyTxCounter: 0,
                // the global key joining devices hold: Transport-Key to a joiner is encrypted with it
                tcLinkKey: Buffer.from(DEFAULT_TC_LINK_KEY),
                // unused (hasTclkSeed false), random as zigpy-ziggurat sends it
                hasTclkSeed: false,
                tclkSeed: randomBytes(16),
                tclkFlavor: TclkFlavorId.Ezsp,
                txPower: this.adapterOptions.transmitPower ?? DEFAULT_TX_POWER,
                apsFrameCounter: 0,
            },
            keys: [],
            children: [],
            addresses: [],
        };
    }

    /** Read the server's tables and combine them with its network state. */
    private async readServerState(client: ZigguratClient, network: NetworkState): Promise<ZigguratState> {
        const keys = await client.requestStream({command: RequestCommand.ScanKeyTable});
        const children = await client.requestStream({command: RequestCommand.ScanChildren});
        const addresses = await client.requestStream({command: RequestCommand.ScanAddressCache});

        return {version: 1, network, keys: keys.events, children: children.events, addresses: addresses.events};
    }

    /**
     * The unified backup at `backupPath`, if there is one.
     * @throws When the file is corrupt, of an unsupported version or not a unified backup
     */
    private readStoredBackup(): Models.Backup | undefined {
        const data = readBackup(this.backupPath);

        if (data === undefined) {
            return undefined;
        }

        if ("metadata" in data && data.metadata?.format === "zigpy/open-coordinator-backup" && data.metadata.version) {
            if (data.metadata.version !== 1) {
                throw new Error(`[BACKUP] Unsupported open coordinator backup version (version=${data.metadata.version}).`);
            }

            return BackupUtils.fromUnifiedBackup(data);
        }

        throw new Error("[BACKUP] Unknown backup format.");
    }

    /** The configured network. Zigbee2MQTT always sets the extended PAN ID and network key (as the other adapters assume). */
    private configIdentity(): NetworkIdentity {
        return {
            panId: this.networkOptions.panID,
            // Zigbee2MQTT gives the extended PAN ID little-endian; Eui64 strings are big-endian
            // biome-ignore lint/style/noNonNullAssertion: always set by Zigbee2MQTT
            extendedPanId: `0x${Buffer.from(this.networkOptions.extendedPanID!).reverse().toString("hex")}`,
            // biome-ignore lint/style/noNonNullAssertion: always set by Zigbee2MQTT
            networkKey: Buffer.from(this.networkOptions.networkKey!),
        };
    }

    // -- internal state ---------------------------------------------------------------------------

    /**
     * Make `state` the adapter's view of the network.
     *
     * @param forget Drop what is known about rx-on-when-idle first. Only the children's is rebuilt from `state`: devices behind
     *   routers are learnt from their Node_Desc responses.
     */
    protected adoptState(state: ZigguratState, forget = true): void {
        this.networkState = state.network;
        this.keys = state.keys;
        this.children = state.children;
        this.addresses = state.addresses;

        if (forget) {
            this.rxOnWhenIdle.clear();
        }

        // devices behind routers are learnt from their Node_Desc responses
        for (const child of state.children) {
            this.rxOnWhenIdle.set(child.nwk, child.flags.rxOnWhenIdle);
        }
    }

    /** The adapter's view of the network, as the state file stores it. */
    protected snapshotState(): ZigguratState {
        return {version: 1, network: this.requireNetwork(), keys: this.keys, children: this.children, addresses: this.addresses};
    }

    /** @throws Error when not started */
    protected requireClient(): ZigguratClient {
        if (this.client === undefined || !this.started) {
            throw new Error("Ziggurat adapter not started");
        }

        return this.client;
    }

    /** @throws Error when no network is up */
    protected requireNetwork(): NetworkState {
        if (this.networkState === undefined) {
            throw new Error("Ziggurat adapter not started");
        }

        return this.networkState;
    }

    /**
     * The link to the server is gone. Before start completes, `start()` reports it by rejecting instead.
     * The client is kept so that `stop()` still persists the state and releases the transport.
     */
    private onDisconnected(client: ZigguratClient): void {
        if (this.started && this.client === client) {
            this.started = false;
            this.emit("disconnected");
        }
    }

    // -- outbound requests ------------------------------------------------------------------------

    public async addInstallCode(ieeeAddress: string, key: Buffer, hashed: boolean): Promise<void> {
        await this.requireClient().request({
            command: RequestCommand.SetProvisionalKey,
            ieee: ieeeAddress as Eui64,
            key: hashed ? key : ZSpec.Utils.aes128MmoHash(key),
        });
    }

    public waitFor(
        networkAddress: number,
        endpoint: number,
        frameType: Zcl.FrameType,
        _direction: Zcl.Direction,
        transactionSequenceNumber: number | undefined,
        clusterId: number,
        commandId: number,
        defaultRspCommandId: number | undefined,
        timeout: number,
    ): {promise: Promise<AdapterEvents.ZclPayload>; cancel: () => void} {
        const waiter = this.zclWaitress.waitFor(
            {address: networkAddress, endpoint, frameType, clusterId, commandId, defaultRspCommandId, transactionSequenceNumber},
            timeout,
        );
        const cancel = (): void => this.zclWaitress.remove(waiter.ID);

        return {cancel, promise: waiter.start().promise};
    }

    public async sendZdo(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: Zdo.ClusterId,
        payload: Buffer,
        disableResponse: true,
    ): Promise<void>;
    public async sendZdo<K extends keyof ZdoTypes.RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: false,
    ): Promise<ZdoTypes.RequestToResponseMap[K]>;
    public async sendZdo<K extends keyof ZdoTypes.RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: boolean,
    ): Promise<ZdoTypes.RequestToResponseMap[K] | undefined> {
        const client = this.requireClient();

        if (networkAddress === ZSpec.COORDINATOR_ADDRESS) {
            return await this.answerCoordinatorZdo(client, clusterId, payload);
        }

        // Zdo.Buffalo.buildRequest leaves the sequence byte to the adapter
        payload[0] = this.nextZdoSequenceNumber();

        logger.debug(
            () => `~~~> [ZDO to=${ieeeAddress}:${networkAddress} clusterId=${clusterId} seq=${payload[0]} disableResponse=${disableResponse}]`,
            NS,
        );

        const responseClusterId = disableResponse ? undefined : Zdo.Utils.getResponseClusterId(clusterId);
        // registered before sending: the response may come before the send's confirm
        const waiter =
            responseClusterId === undefined
                ? undefined
                : this.zdoWaitress.waitFor(
                      {
                          // NWK_addr_rsp is matched by the IEEE it resolves (the request may be broadcast)
                          address: responseClusterId === Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE ? ieeeAddress : networkAddress,
                          clusterId: responseClusterId,
                          transactionSequenceNumber: payload[0],
                      },
                      ZDO_RESPONSE_TIMEOUT_MS,
                  );

        try {
            if (networkAddress >= ZSpec.BROADCAST_MIN) {
                await this.withRateLimit(() =>
                    client.sendBroadcast({
                        destination: networkAddress,
                        profileId: Zdo.ZDO_PROFILE_ID,
                        clusterId,
                        srcEp: Zdo.ZDO_ENDPOINT,
                        dstEp: Zdo.ZDO_ENDPOINT,
                        radius: SEND_RADIUS,
                        priority: SEND_PRIORITY,
                        asdu: payload,
                    }),
                );
            } else {
                await this.withRateLimit(() =>
                    client.sendUnicast(
                        this.unicastPayload(networkAddress, Zdo.ZDO_PROFILE_ID, clusterId, Zdo.ZDO_ENDPOINT, Zdo.ZDO_ENDPOINT, payload),
                    ),
                );
            }
        } catch (error) {
            // the response may have come although the confirm failed (e.g. a lost APS ack)
            const received = waiter === undefined ? undefined : await this.receivedBeforeFailure(this.zdoWaitress, waiter);

            if (received === undefined) {
                throw error;
            }

            logger.debug(() => `ZDO to ${ieeeAddress}:${networkAddress} answered although its send failed (${(error as Error).message})`, NS);

            return received.response as ZdoTypes.RequestToResponseMap[K];
        }

        if (clusterId === Zdo.ClusterId.NWK_UPDATE_REQUEST && networkAddress >= ZSpec.BROADCAST_MIN) {
            this.followChannelChange(client, payload);
        }

        if (waiter === undefined) {
            return undefined;
        }

        const response = await waiter.start().promise;

        return response.response as ZdoTypes.RequestToResponseMap[K];
    }

    public async permitJoin(seconds: number, networkAddress?: number): Promise<void> {
        const client = this.requireClient();
        const clusterId = Zdo.ClusterId.PERMIT_JOINING_REQUEST;
        // TC significance is always 1
        const zdoPayload = Zdo.Buffalo.buildRequest(this.hasZdoMessageOverhead, clusterId, seconds, 1, []);

        if (networkAddress === undefined) {
            await client.request({command: RequestCommand.PermitJoins, duration: seconds, acceptDirectJoins: true});
            await this.sendZdo(ZSpec.BLANK_EUI64, ZSpec.BroadcastAddress.DEFAULT, clusterId, zdoPayload, true);
        } else if (networkAddress === ZSpec.COORDINATOR_ADDRESS) {
            await client.request({command: RequestCommand.PermitJoins, duration: seconds, acceptDirectJoins: true});
        } else {
            await client.request({command: RequestCommand.PermitJoins, duration: seconds, acceptDirectJoins: false});

            const result = await this.sendZdo(ZSpec.BLANK_EUI64, networkAddress, clusterId, zdoPayload, false);

            if (!Zdo.Buffalo.checkStatus<Zdo.ClusterId.PERMIT_JOINING_RESPONSE>(result)) {
                throw new Zdo.StatusError(result[0]);
            }
        }
    }

    public async sendZclFrameToEndpoint(
        ieeeAddr: string,
        networkAddress: number,
        endpoint: number,
        zclFrame: Zcl.Frame,
        timeout: number,
        disableResponse: boolean,
        disableRecovery: boolean,
        sourceEndpoint?: number,
        profileId?: number,
    ): Promise<AdapterEvents.ZclPayload | undefined> {
        const client = this.requireClient();

        if (networkAddress === ZSpec.COORDINATOR_ADDRESS) {
            logger.debug(
                () => `~x~> [ZCL clusterId=${zclFrame.cluster.ID} destEp=${endpoint} sourceEp=${sourceEndpoint}] Not sending to coordinator`,
                NS,
            );

            return undefined;
        }

        let commandResponseId: number | undefined;

        if (zclFrame.command.response !== undefined && !disableResponse) {
            commandResponseId = zclFrame.command.response;
        } else if (!zclFrame.header.frameControl.disableDefaultResponse) {
            commandResponseId = Zcl.Foundation.defaultRsp.ID;
        }

        const srcEp = sourceEndpoint ?? ZSpec.HA_ENDPOINT;
        const profile = profileId ?? (srcEp === ZSpec.GP_ENDPOINT && endpoint === ZSpec.GP_ENDPOINT ? ZSpec.GP_PROFILE_ID : ZSpec.HA_PROFILE_ID);
        const asdu = zclFrame.toBuffer();

        logger.debug(() => `~~~> [ZCL to=${ieeeAddr}:${networkAddress} clusterId=${zclFrame.cluster.ID} destEp=${endpoint} sourceEp=${srcEp}]`, NS);

        const attempt = async (forceApsSeq: number | undefined): Promise<AdapterEvents.ZclPayload | undefined> => {
            // registered before sending: the response may come before the send's confirm
            const waiter =
                commandResponseId === undefined
                    ? undefined
                    : this.zclWaitress.waitFor(
                          {
                              address: networkAddress,
                              frameType: zclFrame.header.frameControl.frameType,
                              clusterId: zclFrame.cluster.ID,
                              endpoint,
                              commandId: commandResponseId,
                              defaultRspCommandId: undefined,
                              transactionSequenceNumber: zclFrame.header.transactionSequenceNumber,
                          },
                          timeout,
                      );

            try {
                await this.withRateLimit(() =>
                    client.sendUnicast(this.unicastPayload(networkAddress, profile, zclFrame.cluster.ID, srcEp, endpoint, asdu, forceApsSeq)),
                );
            } catch (error) {
                // the response may have come although the confirm failed (e.g. a lost APS ack): then there is nothing to retry
                const received = waiter === undefined ? undefined : await this.receivedBeforeFailure(this.zclWaitress, waiter);

                if (received === undefined) {
                    throw error;
                }

                logger.debug(() => `ZCL to ${ieeeAddr}:${networkAddress} answered although its send failed (${(error as Error).message})`, NS);

                return received;
            }

            return waiter === undefined ? undefined : await waiter.start().promise;
        };

        try {
            return await attempt(undefined);
        } catch (error) {
            if (disableRecovery || (error instanceof ZigguratStatusError && !TRANSIENT_SEND_STATUSES.includes(error.status))) {
                throw error;
            }

            // Only a failed delivery whose frame went out with a known APS counter is resent with that counter: if the first
            // copy did arrive (the ack was lost), the device's duplicate filter drops this one. A delivered frame whose response
            // did not come is resent with a fresh counter, or the device would drop it as a duplicate and never answer.
            const apsSeq = error instanceof ZigguratDeliveryError ? error.apsSeq : undefined;

            logger.debug(() => `ZCL to ${ieeeAddr}:${networkAddress} failed (${(error as Error).message}), retrying`, NS);

            return await attempt(apsSeq);
        }
    }

    public async sendZclFrameToGroup(groupID: number, zclFrame: Zcl.Frame, sourceEndpoint?: number, profileId?: number): Promise<void> {
        const client = this.requireClient();

        logger.debug(() => `~~~> [ZCL GROUP to=${groupID} clusterId=${zclFrame.cluster.ID} sourceEp=${sourceEndpoint}]`, NS);

        await this.withRateLimit(() =>
            client.sendGroupcast({
                groupId: groupID,
                profileId: profileId ?? ZSpec.HA_PROFILE_ID,
                clusterId: zclFrame.cluster.ID,
                srcEp: sourceEndpoint ?? ZSpec.HA_ENDPOINT,
                radius: SEND_RADIUS,
                priority: SEND_PRIORITY,
                asdu: zclFrame.toBuffer(),
            }),
        );
    }

    public async sendZclFrameToAll(
        endpoint: number,
        zclFrame: Zcl.Frame,
        sourceEndpoint: number,
        destination: BroadcastAddress,
        profileId?: number,
    ): Promise<void> {
        const client = this.requireClient();

        logger.debug(() => `~~~> [ZCL BROADCAST to=${destination} destEp=${endpoint} sourceEp=${sourceEndpoint}]`, NS);

        await this.withRateLimit(() =>
            client.sendBroadcast({
                destination,
                profileId:
                    profileId ?? (sourceEndpoint === ZSpec.GP_ENDPOINT && endpoint === ZSpec.GP_ENDPOINT ? ZSpec.GP_PROFILE_ID : ZSpec.HA_PROFILE_ID),
                clusterId: zclFrame.cluster.ID,
                srcEp: sourceEndpoint,
                dstEp: endpoint,
                radius: SEND_RADIUS,
                priority: SEND_PRIORITY,
                asdu: zclFrame.toBuffer(),
            }),
        );
    }

    public async setChannelInterPAN(_channel: number): Promise<void> {
        return await Promise.reject(new Error("not supported"));
    }

    public async sendZclFrameInterPANToIeeeAddr(_zclFrame: Zcl.Frame, _ieeeAddress: string): Promise<void> {
        return await Promise.reject(new Error("not supported"));
    }

    public async sendZclFrameInterPANBroadcast(zclFrame: Zcl.Frame, timeout: number, disableResponse: false): Promise<AdapterEvents.ZclPayload>;
    public async sendZclFrameInterPANBroadcast(zclFrame: Zcl.Frame, timeout: number, disableResponse: true): Promise<undefined>;
    public async sendZclFrameInterPANBroadcast(
        _zclFrame: Zcl.Frame,
        _timeout: number,
        _disableResponse: boolean,
    ): Promise<AdapterEvents.ZclPayload | undefined> {
        return await Promise.reject(new Error("not supported"));
    }

    public async restoreChannelInterPAN(): Promise<void> {
        return await Promise.reject(new Error("not supported"));
    }

    // -- request helpers ------------------------------------------------------------------------

    /**
     * A unicast with APS ack at {@link SEND_RADIUS}, without APS encryption unless asked for; `forceApsSeq` resends with that
     * APS counter.
     */
    private unicastPayload(
        destination: number,
        profileId: number,
        clusterId: number,
        srcEp: number,
        dstEp: number,
        asdu: Buffer,
        forceApsSeq?: number,
        apsEncryption = false,
    ): SendUnicastPayload {
        return {
            flags: {
                hasEui64: false,
                apsAck: true,
                apsEncryption,
                // unknown means not sleepy
                sleepyDestination: this.rxOnWhenIdle.get(destination) === false,
                forceApsSeq: forceApsSeq !== undefined,
            },
            destination,
            destinationEui64: NO_EUI64,
            profileId,
            clusterId,
            srcEp,
            dstEp,
            apsSeq: forceApsSeq ?? 0,
            radius: SEND_RADIUS,
            priority: SEND_PRIORITY,
            asdu,
            route: RouteControl.StackDecides,
        };
    }

    /**
     * After a failed send: the response its waiter already received, if any. The waiter is dropped either way.
     * Starting a waiter that has resolved returns its settled promise and starts no timer; for one that has not, `remove()`
     * clears the timer `start()` just set, and its promise stays pending (unobserved).
     */
    private async receivedBeforeFailure<T, M>(
        waitress: Waitress<T, M>,
        waiter: {ID: number; start: () => {promise: Promise<T>}},
    ): Promise<T | undefined> {
        const {promise} = waiter.start();

        waitress.remove(waiter.ID);

        const notReceived = Symbol("not received");
        // an already-resolved promise listed first wins the race against the already-resolved sentinel
        const result = await Promise.race([promise, Promise.resolve(notReceived)]);

        return result === notReceived ? undefined : (result as T);
    }

    /** The next 8-bit ZDO sequence number. */
    private nextZdoSequenceNumber(): number {
        this.zdoSequenceNumber = (this.zdoSequenceNumber + 1) & 0xff;

        return this.zdoSequenceNumber;
    }

    /** The radio's IEEE address, asking again while the radio is not ready yet (see {@link RADIO_ADDRESS_ATTEMPTS}). */
    private async radioAddress(client: ZigguratClient): Promise<Eui64> {
        for (let attempt = 1; ; attempt++) {
            try {
                return (await client.request({command: RequestCommand.GetHwAddress})).ieee;
            } catch (error) {
                if (!(error instanceof ZigguratStatusError) || error.status !== Status.RadioError || attempt >= RADIO_ADDRESS_ATTEMPTS) {
                    throw error;
                }

                logger.debug(() => `Radio not ready (attempt ${attempt}), asking again in ${RADIO_ADDRESS_RETRY_MS} ms`, NS);
                await wait(RADIO_ADDRESS_RETRY_MS);
            }
        }
    }

    /** Run `send`; if the server answers RateLimited, wait the time it asks for and run it once more. */
    private async withRateLimit<T>(send: () => Promise<T>): Promise<T> {
        try {
            return await send();
        } catch (error) {
            if (!(error instanceof ZigguratStatusError) || error.status !== Status.RateLimited) {
                throw error;
            }

            // the decoder always reads retry_in_ms for RateLimited
            /* v8 ignore next */
            const retryInMs = error.retryInMs ?? 0;

            logger.debug(() => `Rate limited by the server, sending again in ${retryInMs} ms`, NS);
            await wait(retryInMs);

            return await send();
        }
    }

    /**
     * After a broadcast NWK_UPDATE_REQUEST: if it announces a move to a single channel (scan duration 0xFE), move the stack too
     * (it does not act on the request itself) {@link CHANNEL_CHANGE_DELAY_MS} later, replacing a change still pending.
     */
    private followChannelChange(client: ZigguratClient, payload: Buffer): void {
        // seq, channel mask (4), scan duration, nwkUpdateId (only with 0xFE / 0xFF)
        if (payload.length < 7 || payload[5] !== CHANNEL_CHANGE_SCAN_DURATION) {
            return;
        }

        const channels = ZSpec.Utils.uint32MaskToChannels(payload.readUInt32LE(1));

        if (channels.length !== 1) {
            return;
        }

        const channel = channels[0];
        const nwkUpdateId = payload[6];

        logger.info(`Moving the network to channel ${channel} (update ID ${nwkUpdateId}) in ${CHANNEL_CHANGE_DELAY_MS} ms`, NS);
        clearTimeout(this.pendingChannelChange);

        this.pendingChannelChange = setTimeout(() => {
            this.pendingChannelChange = undefined;
            void this.applyChannelChange(client, channel, nwkUpdateId);
        }, CHANNEL_CHANGE_DELAY_MS);
    }

    /** Move the stack to `channel` and record it with its update ID. A failure is logged, and leaves the recorded network as it was. */
    private async applyChannelChange(client: ZigguratClient, channel: number, nwkUpdateId: number): Promise<void> {
        try {
            await client.request({command: RequestCommand.SetNwkUpdateId, nwkUpdateId});
            await client.request({command: RequestCommand.SetChannel, channel});
        } catch (error) {
            logger.error(`Failed to move the network to channel ${channel}: ${(error as Error).message}`, NS);

            return;
        }

        logger.info(`Network moved to channel ${channel} (update ID ${nwkUpdateId})`, NS);
        this.updateNetwork({channel, nwkUpdateId});
    }

    /**
     * Answer a ZDO request to the coordinator locally (the stack's own ZDP server is bypassed while no endpoint is registered)
     * and emit the answer as `zdoResponse`.
     * Mgmt_Lqi_req reads the children and Mgmt_Rtg_req the route table from the server first.
     */
    private async answerCoordinatorZdo<K extends keyof ZdoTypes.RequestToResponseMap>(
        client: ZigguratClient,
        clusterId: K,
        payload: Buffer,
    ): Promise<ZdoTypes.RequestToResponseMap[K]> {
        const answer = await this.coordinatorZdoAnswer(client, clusterId, payload);

        if (answer === undefined) {
            throw new Error(`ZDO cluster ${clusterId} to the coordinator not supported`);
        }

        const result = Zdo.Buffalo.readResponse(this.hasZdoMessageOverhead, answer.clusterId, answer.payload) as ZdoTypes.RequestToResponseMap[K];

        this.emit("zdoResponse", answer.clusterId, result);

        return result;
    }

    /**
     * The coordinator's answer to a ZDO request, or undefined when none is due.
     * Mgmt_Lqi_req reads the children and Mgmt_Rtg_req the route table from the server first.
     */
    private async coordinatorZdoAnswer(
        client: ZigguratClient,
        clusterId: number,
        payload: Buffer,
        requester?: Eui64,
    ): Promise<{clusterId: Zdo.ClusterId; payload: Buffer} | undefined> {
        const children =
            clusterId === Zdo.ClusterId.LQI_TABLE_REQUEST
                ? (await client.requestStream({command: RequestCommand.ScanChildren})).events
                : this.children;
        const routes =
            clusterId === Zdo.ClusterId.ROUTING_TABLE_REQUEST ? (await client.requestStream({command: RequestCommand.ScanRouteTable})).events : [];

        return buildCoordinatorZdoResponse(
            clusterId,
            payload,
            {ieee: this.requireNetwork().ieeeAddress, children, routes, endpoints: COORDINATOR_ENDPOINTS},
            requester,
        );
    }

    // -- inbound notifications --------------------------------------------------------------------

    /** Turn a notification of `client` into herdsman events and state updates. Never throws: a failure is logged and dropped. */
    protected onNotification(notification: Notification, client: ZigguratClient): void {
        this.guarded(`notification ${NotificationCommand[notification.command]}`, () => {
            switch (notification.command) {
                case NotificationCommand.ReceivedAps:
                    this.onReceivedAps(notification.body, client);
                    break;
                case NotificationCommand.DeviceJoined:
                    this.onDeviceJoined(notification.body);
                    break;
                case NotificationCommand.DeviceLeft:
                    this.onDeviceLeft(notification.body);
                    break;
                case NotificationCommand.FrameCounter:
                    this.updateNetwork({networkKeyTxCounter: notification.body.frameCounter});
                    break;
                case NotificationCommand.ApsFrameCounter:
                    this.updateNetwork({apsFrameCounter: notification.body.frameCounter});
                    break;
                case NotificationCommand.LinkKey:
                    this.onLinkKey(notification.body);
                    break;
                case NotificationCommand.RouteRecord: {
                    const {destination, relays} = notification.body;

                    logger.debug(() => `<~~~ [RouteRecord destination=${destination} relays=${relays.join(",")}]`, NS);
                    break;
                }
                case NotificationCommand.ApsDecryptFailure: {
                    const {source, sourceIeee, frameCounter, keyId} = notification.body;

                    logger.debug(() => `<~~~ [ApsDecryptFailure from=${sourceIeee}:${source} frameCounter=${frameCounter} keyId=${keyId}]`, NS);
                    break;
                }
                case NotificationCommand.LastReset:
                    logger.debug(() => `<~~~ [LastReset] ${notification.body.message}`, NS);
                    break;
                default:
                    // ReceivedGpdf (Green Power is not supported); Hello and the send confirms are consumed by the client
                    logger.debug(() => `<~~~ [${NotificationCommand[notification.command]}] ignored`, NS);
            }
        });
    }

    /**
     * Apply an update (frame counters, channel) to the live network and schedule a save. Before start-up has the network (the
     * update raced Configure or GetNetworkInfo), it is dropped: the state adopted next supersedes it, and a restore bumps the
     * counters.
     */
    private updateNetwork(update: Partial<NetworkState>): void {
        if (this.networkState === undefined) {
            logger.debug(() => `Counter update ${JSON.stringify(update)} before the network is known, dropped`, NS);

            return;
        }

        this.networkState = {...this.networkState, ...update};
        this.store.scheduleSave(() => this.snapshotState());
    }

    /** Run `fn`; log and drop what it throws. */
    private guarded(what: string, fn: () => void): void {
        try {
            fn();
        } catch (error) {
            logger.error(`Failed to handle ${what}: ${(error as Error).message}`, NS);
        }
    }

    private onReceivedAps(aps: ReceivedApsPayload, client: ZigguratClient): void {
        if (aps.profileId === Zdo.ZDO_PROFILE_ID) {
            this.onZdoFrame(aps, client);

            return;
        }

        logger.debug(() => `<~~~ [APS from=${aps.source} profileId=${aps.profileId} clusterId=${aps.clusterId} srcEp=${aps.srcEp}]`, NS);

        const header = Zcl.Header.fromBuffer(aps.data);

        if (header === undefined) {
            logger.debug(() => `<~x~ [APS from=${aps.source} clusterId=${aps.clusterId}] ZCL header does not parse, frame dropped`, NS);

            return;
        }

        const payload: ZclWaitressPayload = {
            clusterID: aps.clusterId,
            header,
            address: aps.source,
            data: aps.data,
            endpoint: aps.srcEp,
            linkquality: aps.lqi,
            groupID: aps.hasGroup ? aps.group : 0,
            wasBroadcast: !aps.hasGroup && aps.destination >= ZSpec.BROADCAST_MIN,
            destinationEndpoint: aps.dstEp,
        };

        this.zclWaitress.resolve(payload);
        this.emit("zclPayload", payload);
    }

    /**
     * A ZDO frame: requests to the coordinator are answered (the stack's own ZDP server is bypassed while no endpoint is
     * registered), except Mgmt_Lqi_req / Mgmt_Rtg_req, which the stack answers itself; responses and Device_annce are emitted
     * as `zdoResponse` and resolve a waiting `sendZdo`.
     */
    private onZdoFrame(aps: ReceivedApsPayload, client: ZigguratClient): void {
        const {source, clusterId, data} = aps;

        logger.debug(() => `<~~~ [ZDO from=${source} to=${aps.destination} clusterId=${clusterId}]`, NS);

        if (clusterId < ZDO_RESPONSE_CLUSTER_MIN && clusterId !== Zdo.ClusterId.END_DEVICE_ANNOUNCE) {
            if (STACK_ANSWERED_ZDO_REQUESTS.includes(clusterId)) {
                logger.debug(() => `ZDO cluster ${clusterId} from ${source} is answered by the stack`, NS);
            } else if (this.isForCoordinator(aps)) {
                void this.answerZdoRequest(client, aps).catch((error) =>
                    logger.debug(() => `Answer to ZDO cluster ${clusterId} from ${source} failed: ${(error as Error).message}`, NS),
                );
            }

            return;
        }

        let response: ZdoTypes.GenericZdoResponse;

        try {
            response = Zdo.Buffalo.readResponse(this.hasZdoMessageOverhead, clusterId, data);
        } catch (error) {
            logger.debug(() => `ZDO cluster ${clusterId} from ${source} does not parse, dropped: ${(error as Error).message}`, NS);

            return;
        }

        if (clusterId === Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE) {
            // matched by the IEEE address it resolves (the request may have been broadcast); an error status carries none
            if (Zdo.Buffalo.checkStatus<Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE>(response)) {
                this.zdoWaitress.resolve({address: response[1].eui64, clusterId, response, seqNum: data[0]});
            }
        } else {
            this.zdoWaitress.resolve({address: source, clusterId, response, seqNum: data[0]});
        }

        if (clusterId === Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE && Zdo.Buffalo.checkStatus<Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE>(response)) {
            this.rxOnWhenIdle.set(response[1].nwkAddress, response[1].capabilities.rxOnWhenIdle === 1);
        }

        if (clusterId === Zdo.ClusterId.END_DEVICE_ANNOUNCE) {
            // always parsed with a success status
            this.releasePendingJoin((response[1] as ZdoTypes.EndDeviceAnnounce).eui64);
        }

        this.emit("zdoResponse", clusterId, response);
    }

    /**
     * Whether a ZDO request is the coordinator's to answer: sent to it or broadcast, and, where the request names a NWK address
     * of interest, naming the coordinator (or a broadcast address, as Match_Desc does).
     */
    private isForCoordinator(aps: ReceivedApsPayload): boolean {
        if (aps.destination !== COORDINATOR_NWK && aps.destination < ZSpec.BROADCAST_MIN) {
            return false;
        }

        if (!NWK_OF_INTEREST_REQUESTS.includes(aps.clusterId)) {
            return true;
        }

        if (aps.data.length < 3) {
            return false;
        }

        const nwkOfInterest = aps.data.readUInt16LE(1);

        return nwkOfInterest === COORDINATOR_NWK || nwkOfInterest >= ZSpec.BROADCAST_MIN;
    }

    /** Answer a ZDO request to the coordinator: unicast back to the sender, with the request's APS encryption. */
    private async answerZdoRequest(client: ZigguratClient, aps: ReceivedApsPayload): Promise<void> {
        const answer = await this.coordinatorZdoAnswer(client, aps.clusterId, aps.data, this.ieeeOf(aps.source));

        if (answer === undefined) {
            logger.debug(() => `ZDO cluster ${aps.clusterId} from ${aps.source} not answered`, NS);

            return;
        }

        logger.debug(() => `~~~> [ZDO answer to=${aps.source} clusterId=${answer.clusterId}]`, NS);

        await this.withRateLimit(() =>
            client.sendUnicast(
                this.unicastPayload(
                    aps.source,
                    Zdo.ZDO_PROFILE_ID,
                    answer.clusterId,
                    Zdo.ZDO_ENDPOINT,
                    Zdo.ZDO_ENDPOINT,
                    answer.payload,
                    undefined,
                    aps.apsEncrypted,
                ),
            ),
        );
    }

    /** The IEEE address of a network address, when the address cache or the children know it. */
    private ieeeOf(nwk: number): Eui64 | undefined {
        return this.addresses.find((entry) => entry.nwk === nwk)?.ieee ?? this.children.find((child) => child.nwk === nwk)?.ieee;
    }

    /**
     * Record the device (address cache, children when its parent is the coordinator, rx-on-when-idle) and emit `deviceJoined`:
     * at once for devices known to be rx-on-when-idle, else (sleepy, or capability unknown as for joins reported by a router)
     * after {@link SLEEPY_JOIN_DELAY_MS} or its Device_annce, whichever comes first. A join replaces one still held back for
     * the same device or network address, so each device gets one `deviceJoined`, with its newest address.
     */
    private onDeviceJoined(joined: DeviceJoinedPayload): void {
        const {nwk, ieee, parent, flags} = joined;

        logger.debug(() => `<~~~ [DeviceJoined ${ieee}:${nwk} parent=${parent} rxOnWhenIdle=${flags.rxOnWhenIdle} type=${flags.deviceType}]`, NS);

        // a rejoin may come with a new network address: the old one's flag moves along
        const previousNwk =
            this.addresses.find((entry) => entry.ieee === ieee)?.nwk ?? this.children.find((child) => child.ieee === ieee)?.nwk ?? nwk;
        const previousRxOnWhenIdle = this.rxOnWhenIdle.get(previousNwk);
        // a join reported by a router carries no capability (device type Unknown)
        const rxOnWhenIdle = flags.deviceType === ChildDeviceType.Unknown ? previousRxOnWhenIdle : flags.rxOnWhenIdle;

        this.rxOnWhenIdle.delete(previousNwk);

        if (rxOnWhenIdle !== undefined) {
            this.rxOnWhenIdle.set(nwk, rxOnWhenIdle);
        }

        this.addresses = [...this.addresses.filter((entry) => entry.ieee !== ieee && entry.nwk !== nwk), {ieee, nwk}];
        this.children = this.children.filter((child) => child.ieee !== ieee && child.nwk !== nwk);

        if (parent === COORDINATOR_NWK) {
            this.children.push({ieee, nwk, flags});
        }

        this.store.scheduleSave(() => this.snapshotState());

        const payload: AdapterEvents.DeviceJoinedPayload = {networkAddress: nwk, ieeeAddr: ieee};

        this.cancelPendingJoins(ieee, nwk);

        if (rxOnWhenIdle === true) {
            this.emit("deviceJoined", payload);
        } else {
            const timer = setTimeout(() => this.releasePendingJoin(ieee), SLEEPY_JOIN_DELAY_MS);

            this.pendingJoins.set(ieee, {timer, payload});
        }
    }

    /** Emit a held-back `deviceJoined` now. Does nothing when none is pending for `ieee`. */
    private releasePendingJoin(ieee: Eui64): void {
        const pending = this.pendingJoins.get(ieee);

        if (pending !== undefined) {
            clearTimeout(pending.timer);
            this.pendingJoins.delete(ieee);
            this.guarded("deviceJoined", () => this.emit("deviceJoined", pending.payload));
        }
    }

    /** Drop the held-back `deviceJoined` of device `ieee` and any held back under network address `nwk`. */
    private cancelPendingJoins(ieee: Eui64 | undefined, nwk: number): void {
        for (const [key, {timer, payload}] of this.pendingJoins) {
            if (key === ieee || payload.networkAddress === nwk) {
                clearTimeout(timer);
                this.pendingJoins.delete(key);
            }
        }
    }

    /** Forget the device and emit `deviceLeave`, unless it is leaving to rejoin. */
    private onDeviceLeft(left: DeviceLeftPayload): void {
        const {nwk, hasIeee, ieee, rejoin, reason} = left;

        logger.debug(() => `<~~~ [DeviceLeft ${hasIeee ? ieee : "?"}:${nwk} rejoin=${rejoin} reason=${reason}]`, NS);

        if (rejoin) {
            return;
        }

        this.cancelPendingJoins(hasIeee ? ieee : undefined, nwk);
        this.children = this.children.filter((child) => child.nwk !== nwk);
        this.rxOnWhenIdle.delete(nwk);
        this.store.scheduleSave(() => this.snapshotState());
        this.emit("deviceLeave", hasIeee ? {networkAddress: nwk, ieeeAddr: ieee} : {networkAddress: nwk});
    }

    /** Record a negotiated link key. A changed key starts with fresh frame counters. */
    private onLinkKey({ieee, key}: LinkKeyPayload): void {
        const existing = this.keys.find((entry) => entry.partnerIeee === ieee);

        logger.debug(() => `<~~~ [LinkKey ${ieee}]`, NS);

        if (existing === undefined) {
            this.keys = [...this.keys, {key, txCounter: 0, rxCounter: 0, seq: 0, partnerIeee: ieee}];
        } else if (!existing.key.equals(key)) {
            this.keys = this.keys.map((entry) => (entry === existing ? {...entry, key, txCounter: 0, rxCounter: 0} : entry));
        }

        this.store.scheduleSave(() => this.snapshotState());
    }
}
