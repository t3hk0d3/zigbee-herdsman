import {closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync} from "node:fs";
import type * as Models from "../../../models";
import {logger} from "../../../utils/logger";
import type {Eui64} from "../../../zspec/tstypes";
import type * as TsType from "../../tstype";
import {type AddressEntry, ChildDeviceType, type ChildEntry, type KeyEntry, type NetworkState, TclkFlavorId} from "./wire";

const NS = "zh:ziggurat:state";

/** Name of the state file, next to the unified backup. */
export const STATE_FILE_NAME = "ziggurat_state.json";
/** Format version written to, and the newest accepted from, the state file. */
export const STATE_FORMAT_VERSION = 1;
/** Quiet period after the first scheduled save before the file is written. */
export const SAVE_DEBOUNCE_MS = 5000;
/** Added to the outgoing NWK and APS frame counters when state is restored, to stay ahead of counters lost since the last save. */
export const FRAME_COUNTER_BUMP = 1000;
/**
 * Added on top of {@link FRAME_COUNTER_BUMP} per second of age of the restored state: while no client is connected the stack
 * keeps transmitting and its counter notifications are lost, and a unified backup can be a day old.
 */
export const FRAME_COUNTER_BUMP_PER_SECOND = 20;

const MAX_U32 = 0xffffffff;
/** The well-known default global trust center link key, "ZigBeeAlliance09". */
export const DEFAULT_TC_LINK_KEY = Buffer.from([0x5a, 0x69, 0x67, 0x42, 0x65, 0x65, 0x41, 0x6c, 0x6c, 0x69, 0x61, 0x6e, 0x63, 0x65, 0x30, 0x39]);
/** Transmit power used when the backup cannot say (the adapter overrides it when `transmitPower` is configured). */
const DEFAULT_TX_POWER = 8;
const SECURITY_LEVEL = 5;
const COORDINATOR_NWK = 0x0000;

/** The persisted network: everything `ziggurat-server` forgets between runs. */
export interface ZigguratState {
    version: 1;
    network: NetworkState;
    keys: KeyEntry[];
    children: ChildEntry[];
    addresses: AddressEntry[];
}

// -- JSON form -----------------------------------------------------------------
//
// Buffers are hex strings. Every number in the wire types is at most 32 bits (counters are u32), so plain JSON numbers
// are lossless and no 64-bit value is stored as a decimal string: IEEE addresses and extended PAN IDs are already
// `0x`-prefixed hex strings.

type Json = Record<string, unknown>;

function record(value: unknown, what: string): Json {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`${what} is not an object`);
    }

    return value as Json;
}

function list(value: unknown, what: string): unknown[] {
    if (!Array.isArray(value)) {
        throw new Error(`${what} is not an array`);
    }

    return value;
}

function uint(obj: Json, key: string, max: number): number {
    return int(obj, key, 0, max);
}

function int(obj: Json, key: string, min: number, max: number): number {
    const value = obj[key];

    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
        throw new Error(`${key} is not an integer in ${min}..${max}`);
    }

    return value as number;
}

function bool(obj: Json, key: string): boolean {
    const value = obj[key];

    if (typeof value !== "boolean") {
        throw new Error(`${key} is not a boolean`);
    }

    return value;
}

function oneOf<T extends number>(obj: Json, key: string, allowed: readonly T[]): T {
    const value = obj[key];

    if (!allowed.includes(value as T)) {
        throw new Error(`${key} is not one of ${allowed.join(", ")}`);
    }

    return value as T;
}

function hex(obj: Json, key: string, bytes: number): Buffer {
    const value = obj[key];

    if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "i").test(value)) {
        throw new Error(`${key} is not ${bytes} bytes of hex`);
    }

    return Buffer.from(value, "hex");
}

function eui64(obj: Json, key: string): Eui64 {
    const value = obj[key];

    if (typeof value !== "string" || !/^0x[0-9a-f]{16}$/i.test(value)) {
        throw new Error(`${key} is not a 0x-prefixed EUI-64`);
    }

    return value as Eui64;
}

function encodeNetwork(n: NetworkState): Json {
    return {
        ...n,
        networkKey: n.networkKey.toString("hex"),
        tcLinkKey: n.tcLinkKey.toString("hex"),
        tclkSeed: n.tclkSeed.toString("hex"),
    };
}

function decodeNetwork(value: unknown): NetworkState {
    const o = record(value, "network");

    return {
        channel: uint(o, "channel", 0xff),
        nwkUpdateId: uint(o, "nwkUpdateId", 0xff),
        panId: uint(o, "panId", 0xffff),
        extendedPanId: eui64(o, "extendedPanId"),
        nwkAddress: uint(o, "nwkAddress", 0xffff),
        ieeeAddress: eui64(o, "ieeeAddress"),
        networkKey: hex(o, "networkKey", 16),
        networkKeySeq: uint(o, "networkKeySeq", 0xff),
        networkKeyTxCounter: uint(o, "networkKeyTxCounter", MAX_U32),
        tcLinkKey: hex(o, "tcLinkKey", 16),
        hasTclkSeed: bool(o, "hasTclkSeed"),
        tclkSeed: hex(o, "tclkSeed", 16),
        tclkFlavor: oneOf(o, "tclkFlavor", [TclkFlavorId.ZStack, TclkFlavorId.Ezsp]),
        txPower: int(o, "txPower", -128, 127),
        apsFrameCounter: uint(o, "apsFrameCounter", MAX_U32),
    };
}

function decodeKey(value: unknown): KeyEntry {
    const o = record(value, "key entry");

    return {
        key: hex(o, "key", 16),
        txCounter: uint(o, "txCounter", MAX_U32),
        rxCounter: uint(o, "rxCounter", MAX_U32),
        seq: uint(o, "seq", 0xff),
        partnerIeee: eui64(o, "partnerIeee"),
    };
}

function decodeChild(value: unknown): ChildEntry {
    const o = record(value, "child entry");
    const flags = record(o.flags, "child flags");

    return {
        ieee: eui64(o, "ieee"),
        nwk: uint(o, "nwk", 0xffff),
        flags: {
            rxOnWhenIdle: bool(flags, "rxOnWhenIdle"),
            deviceType: oneOf(flags, "deviceType", [ChildDeviceType.Unknown, ChildDeviceType.Router, ChildDeviceType.EndDevice]),
        },
    };
}

function decodeAddress(value: unknown): AddressEntry {
    const o = record(value, "address entry");

    return {ieee: eui64(o, "ieee"), nwk: uint(o, "nwk", 0xffff)};
}

function encodeState(state: ZigguratState): string {
    return JSON.stringify({
        version: state.version,
        network: encodeNetwork(state.network),
        keys: state.keys.map((k) => ({...k, key: k.key.toString("hex")})),
        children: state.children,
        addresses: state.addresses,
    });
}

function decodeState(text: string): ZigguratState {
    const root = record(JSON.parse(text), "state file");
    const version = root.version;

    if (typeof version === "number" && version > STATE_FORMAT_VERSION) {
        throw new Error(`format version ${version} is newer than the supported version ${STATE_FORMAT_VERSION}`);
    }

    if (version !== STATE_FORMAT_VERSION) {
        throw new Error(`unknown format version ${String(version)}`);
    }

    return {
        version: STATE_FORMAT_VERSION,
        network: decodeNetwork(root.network),
        keys: list(root.keys, "keys").map(decodeKey),
        children: list(root.children, "children").map(decodeChild),
        addresses: list(root.addresses, "addresses").map(decodeAddress),
    };
}

// -- store ---------------------------------------------------------------------

/**
 * The adapter's persistent network state. `ziggurat-server` has no storage, so this file is where keys, frame counters,
 * children and the address cache live between runs. Writes are atomic (temp file, then rename) and never throw:
 * a failed write is logged and the previous file stays in place.
 */
export class ZigguratStateStore {
    readonly #path: string;
    #timer: NodeJS.Timeout | undefined;
    #pending: (() => ZigguratState) | undefined;

    /** @param path Absolute path of the state file. */
    constructor(path: string) {
        this.#path = path;
    }

    /**
     * Read the state file.
     *
     * @returns The state, or `undefined` when there is no file.
     * @throws When the file cannot be read, is corrupt, or has a newer format version; the message names the path.
     */
    public load(): ZigguratState | undefined {
        let text: string;

        try {
            text = readFileSync(this.#path, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return undefined;
            }

            throw new Error(`Cannot read ziggurat state file ${this.#path}: ${(error as Error).message}`, {cause: error});
        }

        try {
            return decodeState(text);
        } catch (error) {
            throw new Error(`Invalid ziggurat state file ${this.#path}: ${(error as Error).message}`, {cause: error});
        }
    }

    /**
     * Write the state now, atomically, superseding any scheduled save. A failure is logged, not thrown, and leaves the
     * previous file intact.
     */
    public save(state: ZigguratState): void {
        this.cancel();

        const tmp = `${this.#path}.tmp`;

        try {
            // owner-only: the file holds the network key
            const fd = openSync(tmp, "w", 0o600);

            try {
                writeSync(fd, encodeState(state));
                // on disk before the rename, so a crash never leaves an empty or partial file under the real name
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }

            renameSync(tmp, this.#path);
        } catch (error) {
            logger.error(`Failed to write state file ${this.#path}: ${(error as Error).message}`, NS);
        }
    }

    /** Seconds since the state file was last written (0 for a time in the future), or `undefined` when there is no file. */
    public ageSeconds(): number | undefined {
        return fileAgeSeconds(this.#path);
    }

    /**
     * Move the state file aside to `<path>.bak`, replacing an older one, and drop any pending scheduled save.
     *
     * @returns The new path, or `undefined` when there was no file or the rename failed (logged, not thrown).
     */
    public setAside(): string | undefined {
        this.cancel();

        const bak = `${this.#path}.bak`;

        try {
            renameSync(this.#path, bak);

            return bak;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                logger.error(`Failed to move state file ${this.#path} aside: ${(error as Error).message}`, NS);
            }

            return undefined;
        }
    }

    /**
     * Write the state once {@link SAVE_DEBOUNCE_MS} after the first call of a burst. Further calls within the window
     * only replace the getter, so the write uses the newest state and the window does not slide.
     */
    public scheduleSave(getState: () => ZigguratState): void {
        this.#pending = getState;

        if (this.#timer === undefined) {
            this.#timer = setTimeout(() => this.flush(), SAVE_DEBOUNCE_MS);
            this.#timer.unref();
        }
    }

    /** Write a pending scheduled save now. Does nothing when none is pending. */
    public flush(): void {
        const getState = this.#pending;

        this.cancel();

        if (getState !== undefined) {
            try {
                this.save(getState());
            } catch (error) {
                logger.error(`Failed to collect state for ${this.#path}: ${(error as Error).message}`, NS);
            }
        }
    }

    /** Drop a pending scheduled save without writing. */
    public cancel(): void {
        clearTimeout(this.#timer);

        this.#timer = undefined;
        this.#pending = undefined;
    }
}

// -- pure helpers ----------------------------------------------------------------

/** Seconds since `path` was last modified, floored at 0, or `undefined` when it cannot be read (e.g. it does not exist). */
export function fileAgeSeconds(path: string): number | undefined {
    let mtimeMs: number;

    try {
        ({mtimeMs} = statSync(path));
    } catch {
        return undefined;
    }

    return Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
}

/**
 * Add {@link FRAME_COUNTER_BUMP} plus {@link FRAME_COUNTER_BUMP_PER_SECOND} per second of `ageSeconds` to the outgoing NWK
 * and APS frame counters, saturating at 0xFFFFFFFF. Counters persisted by the debounced save lag the live ones, and the stack
 * may have kept transmitting after the state was written, so a restore must jump ahead or peers drop the frames.
 *
 * @param ageSeconds Age of the persisted state the counters come from.
 * @returns A copy; the input is not modified.
 */
export function bumpFrameCounters(state: ZigguratState, ageSeconds = 0): ZigguratState {
    const bump = FRAME_COUNTER_BUMP + ageSeconds * FRAME_COUNTER_BUMP_PER_SECOND;

    return {
        ...state,
        network: {
            ...state.network,
            networkKeyTxCounter: Math.min(state.network.networkKeyTxCounter + bump, MAX_U32),
            apsFrameCounter: Math.min(state.network.apsFrameCounter + bump, MAX_U32),
        },
    };
}

/**
 * A copy of `backup` with the coordinator's and every device's IEEE address byte-reversed: for a backup written by the Ember
 * adapter, which stores them in the opposite byte order to the other adapters.
 */
export function reverseBackupIeeeAddresses(backup: Models.Backup): Models.Backup {
    return {
        ...backup,
        coordinatorIeeeAddress: Buffer.from(backup.coordinatorIeeeAddress).reverse(),
        devices: backup.devices.map((device) => ({...device, ieeeAddress: Buffer.from(device.ieeeAddress).reverse()})),
    };
}

function eui64FromBE(buffer: Buffer): Eui64 {
    return `0x${buffer.toString("hex")}`;
}

function eui64ToBE(ieee: Eui64): Buffer {
    return Buffer.from(ieee.slice(2), "hex");
}

/** Herdsman keeps the extended PAN ID little-endian (as configured); the wire's EUI-64 string is big-endian. */
function extendedPanIdFromBackup(buffer: Buffer): Eui64 {
    return eui64FromBE(Buffer.from(buffer).reverse());
}

function extendedPanIdToBackup(ieee: Eui64): Buffer {
    return eui64ToBE(ieee).reverse();
}

/**
 * Build state from a herdsman backup. IEEE addresses in the backup are big-endian, the extended PAN ID little-endian.
 * Frame counters are taken as stored: the caller applies {@link bumpFrameCounters}.
 *
 * Lossy where the backup has no slot (documented defaults):
 * - TC link key: the well-known global key "ZigBeeAlliance09" (the backup does not carry the value).
 * - APS frame counter: 0 (the backup does not carry it).
 * - TCLK seed: `znp.trustCenterLinkKeySeed` becomes a Z-Stack seed, else `ezsp.hashed_tclk` an EZSP one; a seed that is
 *   not 16 bytes is ignored. Without one `hasTclkSeed` is false and the seed zeroed.
 * - Transmit power: 8 dBm.
 * - Key table `seq`: 0.
 * - Children: the backup has no capability information, so every direct child with a network address becomes a sleepy
 *   (rx-on-when-idle false) end device.
 * - Devices without a network address cannot be children or cache entries and are skipped there; their link keys stay.
 */
export function stateFromBackup(backup: Models.Backup): ZigguratState {
    const isSeed = (seed: Buffer | undefined): seed is Buffer => seed?.length === 16;
    const znpSeed = backup.znp?.trustCenterLinkKeySeed;
    const ezspSeed = backup.ezsp?.hashed_tclk;
    const seed = isSeed(znpSeed) ? znpSeed : isSeed(ezspSeed) ? ezspSeed : undefined;
    const keys: KeyEntry[] = [];
    const children: ChildEntry[] = [];
    const addresses: AddressEntry[] = [];

    for (const device of backup.devices) {
        const ieee = eui64FromBE(device.ieeeAddress);

        if (device.linkKey) {
            keys.push({key: device.linkKey.key, txCounter: device.linkKey.txCounter, rxCounter: device.linkKey.rxCounter, seq: 0, partnerIeee: ieee});
        }

        if (device.networkAddress !== null) {
            addresses.push({ieee, nwk: device.networkAddress});

            if (device.isDirectChild) {
                children.push({ieee, nwk: device.networkAddress, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}});
            }
        }
    }

    return {
        version: STATE_FORMAT_VERSION,
        network: {
            channel: backup.logicalChannel,
            nwkUpdateId: backup.networkUpdateId,
            panId: backup.networkOptions.panId,
            extendedPanId: extendedPanIdFromBackup(backup.networkOptions.extendedPanId),
            nwkAddress: COORDINATOR_NWK,
            ieeeAddress: eui64FromBE(backup.coordinatorIeeeAddress),
            networkKey: backup.networkOptions.networkKey,
            networkKeySeq: backup.networkKeyInfo.sequenceNumber,
            networkKeyTxCounter: backup.networkKeyInfo.frameCounter,
            tcLinkKey: Buffer.from(DEFAULT_TC_LINK_KEY),
            hasTclkSeed: seed !== undefined,
            tclkSeed: seed ?? Buffer.alloc(16),
            tclkFlavor: isSeed(znpSeed) ? TclkFlavorId.ZStack : TclkFlavorId.Ezsp,
            txPower: DEFAULT_TX_POWER,
            apsFrameCounter: 0,
        },
        keys,
        children,
        addresses,
    };
}

/**
 * Build a herdsman backup from state, so Zigbee2MQTT's `coordinator_backup.json` stays usable with other adapters.
 *
 * @param networkOptions The configured network options; they supply the channel list and key distribution, which the
 *   state does not hold (it knows only the current channel); key distribution defaults to false. PAN ID, extended PAN ID
 *   and network key come from the state.
 *
 * Lossy where the model has no slot: the TC link key value and the APS frame counter are omitted. The security level is
 * always 5. Devices are the key table entries, then children and cached addresses without a key; a device has a link
 * key only if it has a key table entry. The TCLK seed goes to `znp` (Z-Stack flavour) or `ezsp` (EZSP flavour).
 */
export function backupFromState(state: ZigguratState, networkOptions: TsType.NetworkOptions): Models.Backup {
    const n = state.network;
    const nwkByIeee = new Map<string, number>();
    const childIeees = new Set<string>();

    for (const address of state.addresses) {
        nwkByIeee.set(address.ieee.toLowerCase(), address.nwk);
    }

    for (const child of state.children) {
        nwkByIeee.set(child.ieee.toLowerCase(), child.nwk);
        childIeees.add(child.ieee.toLowerCase());
    }

    const devices = new Map<string, Models.Backup["devices"][number]>();
    const device = (ieee: Eui64): Models.Backup["devices"][number] => ({
        networkAddress: nwkByIeee.get(ieee.toLowerCase()) ?? null,
        ieeeAddress: eui64ToBE(ieee),
        isDirectChild: childIeees.has(ieee.toLowerCase()),
    });

    for (const key of state.keys) {
        devices.set(key.partnerIeee.toLowerCase(), {
            ...device(key.partnerIeee),
            linkKey: {key: key.key, rxCounter: key.rxCounter, txCounter: key.txCounter},
        });
    }

    for (const ieee of [...state.children.map((c) => c.ieee), ...state.addresses.map((a) => a.ieee)]) {
        if (!devices.has(ieee.toLowerCase())) {
            devices.set(ieee.toLowerCase(), device(ieee));
        }
    }

    return {
        networkOptions: {
            panId: n.panId,
            extendedPanId: extendedPanIdToBackup(n.extendedPanId),
            channelList: networkOptions.channelList,
            networkKey: n.networkKey,
            networkKeyDistribute: networkOptions.networkKeyDistribute ?? false,
        },
        logicalChannel: n.channel,
        networkKeyInfo: {sequenceNumber: n.networkKeySeq, frameCounter: n.networkKeyTxCounter},
        securityLevel: SECURITY_LEVEL,
        networkUpdateId: n.nwkUpdateId,
        coordinatorIeeeAddress: eui64ToBE(n.ieeeAddress),
        devices: [...devices.values()],
        ...(n.hasTclkSeed && n.tclkFlavor === TclkFlavorId.ZStack ? {znp: {trustCenterLinkKeySeed: n.tclkSeed}} : undefined),
        ...(n.hasTclkSeed && n.tclkFlavor === TclkFlavorId.Ezsp ? {ezsp: {hashed_tclk: n.tclkSeed}} : undefined),
    };
}
