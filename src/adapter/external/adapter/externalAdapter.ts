import type * as Models from "../../../models";
import type {BroadcastAddress} from "../../../zspec/enums";
import type * as Zcl from "../../../zspec/zcl";
import type * as Zdo from "../../../zspec/zdo";
import type * as ZdoTypes from "../../../zspec/zdo/definition/tstypes";
import {Adapter} from "../../adapter";
import type * as AdapterEvents from "../../events";
import type * as TsType from "../../tstype";

const REQUIRED_METHODS = [
    "start",
    "stop",
    "getCoordinatorIEEE",
    "getCoordinatorVersion",
    "reset",
    "supportsBackup",
    "backup",
    "getNetworkParameters",
    "addInstallCode",
    "waitFor",
    "sendZdo",
    "permitJoin",
    "sendZclFrameToEndpoint",
    "sendZclFrameToGroup",
    "sendZclFrameToAll",
    "setChannelInterPAN",
    "sendZclFrameInterPANToIeeeAddr",
    "sendZclFrameInterPANBroadcast",
    "restoreChannelInterPAN",
] as const satisfies readonly (keyof TsType.ExternalAdapterDefinition)[];

/**
 * Adapts an external adapter definition to `Adapter`. Today the translation is the identity, plus a cast of the result
 * of `sendZdo`; this is where a future difference between the two signatures is bridged. Changing an internal
 * signature fails to compile here until this class is adapted, while the public definition stays untouched.
 */
export class ExternalAdapter extends Adapter {
    // set by `create`, before the adapter is handed out
    private definition!: TsType.ExternalAdapterDefinition;

    private constructor(
        networkOptions: TsType.NetworkOptions,
        transportOptions: TsType.TransportOptions,
        backupPath: string,
        adapterOptions: TsType.AdapterOptions,
    ) {
        super(networkOptions, transportOptions, backupPath, adapterOptions);
    }

    public static async fromFactory(
        factory: TsType.ExternalAdapterFactory,
        networkOptions: TsType.NetworkOptions,
        transportOptions: TsType.TransportOptions,
        backupPath: string,
        adapterOptions: TsType.AdapterOptions,
    ): Promise<ExternalAdapter> {
        // the wrapper comes first because the factory needs an `emit` bound to it
        const adapter = new ExternalAdapter(networkOptions, transportOptions, backupPath, adapterOptions);
        const emit: TsType.ExternalAdapterEmit = (event, ...args) => {
            // EventEmitter's conditional argument type cannot be resolved for a generic event key
            adapter.emit(event, ...(args as never));
        };
        const definition = await factory(emit, networkOptions, transportOptions, backupPath, adapterOptions);

        adapter.attach(definition);

        return adapter;
    }

    private attach(definition: unknown): void {
        if (typeof definition !== "object" || definition === null) {
            throw new Error("The factory of an external adapter must resolve to an adapter definition, an object with the adapter's methods");
        }

        const missing = REQUIRED_METHODS.filter((name) => typeof (definition as Record<string, unknown>)[name] !== "function");

        if (missing.length > 0) {
            throw new Error(`The adapter definition lacks these methods: ${missing.join(", ")}`);
        }

        const {hasZdoMessageOverhead, manufacturerID} = definition as TsType.ExternalAdapterDefinition;

        if (hasZdoMessageOverhead !== undefined) {
            this.hasZdoMessageOverhead = hasZdoMessageOverhead;
        }

        if (manufacturerID !== undefined) {
            this.manufacturerID = manufacturerID;
        }

        this.definition = definition as TsType.ExternalAdapterDefinition;
    }

    public start(): Promise<TsType.StartResult> {
        return this.definition.start();
    }

    public stop(): Promise<void> {
        return this.definition.stop();
    }

    public getCoordinatorIEEE(): Promise<string> {
        return this.definition.getCoordinatorIEEE();
    }

    public getCoordinatorVersion(): Promise<TsType.CoordinatorVersion> {
        return this.definition.getCoordinatorVersion();
    }

    public reset(type: "soft" | "hard"): Promise<void> {
        return this.definition.reset(type);
    }

    public supportsBackup(): Promise<boolean> {
        return this.definition.supportsBackup();
    }

    public backup(ieeeAddressesInDatabase: string[]): Promise<Models.Backup> {
        return this.definition.backup(ieeeAddressesInDatabase);
    }

    public getNetworkParameters(): Promise<TsType.NetworkParameters> {
        return this.definition.getNetworkParameters();
    }

    public addInstallCode(ieeeAddress: string, key: Buffer, hashed: boolean): Promise<void> {
        return this.definition.addInstallCode(ieeeAddress, key, hashed);
    }

    public waitFor(
        networkAddress: number,
        endpoint: number,
        frameType: Zcl.FrameType,
        direction: Zcl.Direction,
        transactionSequenceNumber: number | undefined,
        clusterId: number,
        commandId: number,
        defaultRspCommandId: number | undefined,
        timeout: number,
    ): {promise: Promise<AdapterEvents.ZclPayload>; cancel: () => void} {
        return this.definition.waitFor(
            networkAddress,
            endpoint,
            frameType,
            direction,
            transactionSequenceNumber,
            clusterId,
            commandId,
            defaultRspCommandId,
            timeout,
        );
    }

    public sendZdo(ieeeAddress: string, networkAddress: number, clusterId: Zdo.ClusterId, payload: Buffer, disableResponse: true): Promise<void>;
    public sendZdo<K extends keyof ZdoTypes.RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: false,
    ): Promise<ZdoTypes.RequestToResponseMap[K]>;
    public sendZdo<K extends keyof ZdoTypes.RequestToResponseMap>(
        ieeeAddress: string,
        networkAddress: number,
        clusterId: K,
        payload: Buffer,
        disableResponse: boolean,
    ): Promise<ZdoTypes.RequestToResponseMap[K] | undefined> {
        // the definition has one general signature; the class overloads narrow its result by `clusterId` and `disableResponse`
        return this.definition.sendZdo(ieeeAddress, networkAddress, clusterId, payload, disableResponse) as Promise<
            ZdoTypes.RequestToResponseMap[K] | undefined
        >;
    }

    public permitJoin(seconds: number, networkAddress?: number): Promise<void> {
        return this.definition.permitJoin(seconds, networkAddress);
    }

    public sendZclFrameToEndpoint(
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
        return this.definition.sendZclFrameToEndpoint(
            ieeeAddr,
            networkAddress,
            endpoint,
            zclFrame,
            timeout,
            disableResponse,
            disableRecovery,
            sourceEndpoint,
            profileId,
        );
    }

    public sendZclFrameToGroup(groupID: number, zclFrame: Zcl.Frame, sourceEndpoint?: number, profileId?: number): Promise<void> {
        return this.definition.sendZclFrameToGroup(groupID, zclFrame, sourceEndpoint, profileId);
    }

    public sendZclFrameToAll(
        endpoint: number,
        zclFrame: Zcl.Frame,
        sourceEndpoint: number,
        destination: BroadcastAddress,
        profileId?: number,
    ): Promise<void> {
        return this.definition.sendZclFrameToAll(endpoint, zclFrame, sourceEndpoint, destination, profileId);
    }

    public setChannelInterPAN(channel: number): Promise<void> {
        return this.definition.setChannelInterPAN(channel);
    }

    public sendZclFrameInterPANToIeeeAddr(zclFrame: Zcl.Frame, ieeeAddress: string): Promise<void> {
        return this.definition.sendZclFrameInterPANToIeeeAddr(zclFrame, ieeeAddress);
    }

    public sendZclFrameInterPANBroadcast(zclFrame: Zcl.Frame, timeout: number, disableResponse: false): Promise<AdapterEvents.ZclPayload>;
    public sendZclFrameInterPANBroadcast(zclFrame: Zcl.Frame, timeout: number, disableResponse: true): Promise<undefined>;
    public sendZclFrameInterPANBroadcast(
        zclFrame: Zcl.Frame,
        timeout: number,
        disableResponse: boolean,
    ): Promise<AdapterEvents.ZclPayload | undefined> {
        return this.definition.sendZclFrameInterPANBroadcast(zclFrame, timeout, disableResponse);
    }

    public restoreChannelInterPAN(): Promise<void> {
        return this.definition.restoreChannelInterPAN();
    }
}
