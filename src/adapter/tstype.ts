import type * as Models from "../models";
import type {BroadcastAddress} from "../zspec/enums";
import type * as Zcl from "../zspec/zcl";
import type * as Zdo from "../zspec/zdo";
import type * as ZdoTypes from "../zspec/zdo/definition/tstypes";
import type * as AdapterEvents from "./events";

export type Adapter = "deconz" | "ember" | "zstack" | "zboss" | "zigate" | "ezsp" | "zoh";
export type DiscoverableUsbAdapter = "deconz" | "ember" | "zstack" | "zboss" | "zigate";

export type UsbAdapterFingerprint = {
    vendorId: string;
    productId: string;
    manufacturer?: string;
    pathRegex: string;
    options?: Pick<TransportOptions, "baudRate" | "rtscts">;
};

export interface NetworkOptions {
    panID: number;
    extendedPanID?: number[];
    channelList: number[];
    networkKey?: number[];
    networkKeyDistribute?: boolean;
}

export interface TransportOptions {
    path?: string;
    /** A built-in adapter name, or a factory for an adapter that lives outside herdsman. */
    adapter?: Adapter | ExternalAdapterFactory;
    /** serial-only */
    baudRate?: number;
    /** serial-only */
    rtscts?: boolean;
}

/** What discovery finds: it only ever names a built-in adapter. */
export type DiscoveredTransportOptions = Omit<TransportOptions, "adapter"> & {adapter?: Adapter};

export interface AdapterOptions {
    concurrent?: number;
    delay?: number;
    disableLED: boolean;
    transmitPower?: number;
    forceStartWithInconsistentAdapterConfiguration?: boolean;
}

export interface CoordinatorVersion {
    type: string;
    meta: {[s: string]: number | string};
}

export type DeviceType = "Coordinator" | "EndDevice" | "Router" | "Unknown";

export type StartResult = "resumed" | "reset" | "restored";

export interface Backup {
    adapterType: "zStack";
    time: string;
    meta: {[s: string]: number};
    // biome-ignore lint/suspicious/noExplicitAny: API
    data: any;
}

export interface NetworkParameters {
    panID: number;
    extendedPanID: string; // `0x${string}` same as IEEE address
    channel: number;
    nwkUpdateID: number;
}

/** The events an external adapter reports to herdsman through `emit`. */
export interface ExternalAdapterEventMap {
    /** A device joined the network. */
    deviceJoined: [payload: AdapterEvents.DeviceJoinedPayload];
    /** A ZCL frame arrived. */
    zclPayload: [payload: AdapterEvents.ZclPayload];
    /** A ZDO response arrived, with its cluster id. */
    zdoResponse: [clusterId: Zdo.ClusterId, response: ZdoTypes.GenericZdoResponse];
    /** The connection to the adapter was lost. */
    disconnected: [];
    /** A device left the network. */
    deviceLeave: [payload: AdapterEvents.DeviceLeavePayload];
}

/** Reports an event to herdsman. The payloads are herdsman's `AdapterEvents` types. */
export type ExternalAdapterEmit = <K extends keyof ExternalAdapterEventMap>(event: K, ...args: ExternalAdapterEventMap[K]) => void;

/**
 * The operations of an adapter that lives outside herdsman. This interface is kept stable independently of herdsman's
 * internal adapter class: herdsman adapts to it, so internal changes do not break external adapters.
 *
 * Events go through the `emit` function the factory received.
 */
export interface ExternalAdapterDefinition {
    /** Whether ZDO payloads carry the transaction sequence number overhead. Defaults to `true`. */
    hasZdoMessageOverhead?: boolean;
    /** Manufacturer code to use for the coordinator. Defaults to `Zcl.ManufacturerCode.RESERVED_10`. */
    manufacturerID?: Zcl.ManufacturerCode;

    /** Connect to the adapter, start (or form) the network and resolve how it started. */
    start(): Promise<StartResult>;
    /** Stop the network and close the connection to the adapter. */
    stop(): Promise<void>;
    /** Resolve the IEEE address of the coordinator. */
    getCoordinatorIEEE(): Promise<string>;
    /** Resolve the coordinator's type and firmware version. */
    getCoordinatorVersion(): Promise<CoordinatorVersion>;
    /** Reset the coordinator, softly (restart) or hard (also erase the network). */
    reset(type: "soft" | "hard"): Promise<void>;
    /** Resolve whether the adapter can produce a network backup. */
    supportsBackup(): Promise<boolean>;
    /** Resolve a backup of the network; the given IEEE addresses are the devices known to the database. */
    backup(ieeeAddressesInDatabase: string[]): Promise<Models.Backup>;
    /** Resolve the parameters of the running network. */
    getNetworkParameters(): Promise<NetworkParameters>;
    /** Add an install code (or its hash) for the device with this IEEE address. */
    addInstallCode(ieeeAddress: string, key: Buffer, hashed: boolean): Promise<void>;
    /** Start waiting for a matching ZCL frame: return at once a promise (rejects on timeout) and a function that cancels the wait. */
    waitFor(
        networkAddress: number,
        endpoint: number,
        frameType: Zcl.FrameType,
        direction: Zcl.Direction,
        transactionSequenceNumber: number | undefined,
        clusterId: number,
        commandId: number,
        defaultRspCommandId: number | undefined,
        timeout: number,
    ): {promise: Promise<AdapterEvents.ZclPayload>; cancel: () => void};
    /** Send a ZDO request; resolve the response, or undefined when `disableResponse` is true. */
    sendZdo(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: Zdo.ClusterId,
        payload: Buffer,
        disableResponse: boolean,
    ): Promise<ZdoTypes.GenericZdoResponse | undefined>;
    /** Open the network for joining for the given seconds, on the whole network or only on the given device. */
    permitJoin(seconds: number, networkAddress?: number): Promise<void>;
    /** Send a ZCL frame to one endpoint; resolve the response, or undefined when `disableResponse` is true. */
    sendZclFrameToEndpoint(
        ieeeAddr: string,
        networkAddress: number,
        endpoint: number,
        zclFrame: Zcl.Frame,
        timeout: number,
        disableResponse: boolean,
        disableRecovery: boolean,
        sourceEndpoint?: number,
        profileId?: number,
    ): Promise<AdapterEvents.ZclPayload | undefined>;
    /** Send a ZCL frame to a group. */
    sendZclFrameToGroup(groupID: number, zclFrame: Zcl.Frame, sourceEndpoint?: number, profileId?: number): Promise<void>;
    /** Broadcast a ZCL frame to the given broadcast address. */
    sendZclFrameToAll(
        endpoint: number,
        zclFrame: Zcl.Frame,
        sourceEndpoint: number,
        destination: BroadcastAddress,
        profileId?: number,
    ): Promise<void>;
    /** Switch to the channel used for InterPAN (touchlink) frames. */
    setChannelInterPAN(channel: number): Promise<void>;
    /** Send an InterPAN frame to one device. */
    sendZclFrameInterPANToIeeeAddr(zclFrame: Zcl.Frame, ieeeAddress: string): Promise<void>;
    /** Broadcast an InterPAN frame; resolve the response, or undefined when `disableResponse` is true. */
    sendZclFrameInterPANBroadcast(zclFrame: Zcl.Frame, timeout: number, disableResponse: boolean): Promise<AdapterEvents.ZclPayload | undefined>;
    /** Leave the InterPAN channel and return to the network channel. */
    restoreChannelInterPAN(): Promise<void>;
}

/**
 * Builds an adapter that lives outside herdsman. Give it as the `adapter` of the transport options.
 *
 * It receives `emit`, to report events to herdsman, and the four arguments `Adapter.create` was called with, and
 * resolves to an adapter definition. herdsman wraps the definition in its own adapter class; nothing needs to extend
 * a herdsman class.
 *
 * Nothing is discovered or resolved for an external adapter: `path`, `baudRate` and `rtscts` reach the factory exactly
 * as configured (an `mdns://` path is not resolved). An error it throws, or a rejection, reaches the caller of
 * `Adapter.create` as it is. Events emitted before the controller has started are not delivered to anyone.
 *
 * @example
 * const factory: ExternalAdapterFactory = async (emit, networkOptions, transportOptions) => ({
 *     start: async () => "resumed",
 *     stop: async () => {},
 *     // ... the remaining methods
 * });
 */
export type ExternalAdapterFactory = (
    emit: ExternalAdapterEmit,
    networkOptions: NetworkOptions,
    transportOptions: TransportOptions,
    backupPath: string,
    adapterOptions: AdapterOptions,
) => Promise<ExternalAdapterDefinition>;
