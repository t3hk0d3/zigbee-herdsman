import * as fs from "node:fs";
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import type * as TsType from "../../../src/adapter/tstype";
import {
    backupFromState,
    bumpFrameCounters,
    FRAME_COUNTER_BUMP,
    FRAME_COUNTER_BUMP_PER_SECOND,
    fileAgeSeconds,
    reverseBackupIeeeAddresses,
    SAVE_DEBOUNCE_MS,
    STATE_FILE_NAME,
    STATE_FORMAT_VERSION,
    stateFromBackup,
    type ZigguratState,
    ZigguratStateStore,
} from "../../../src/adapter/ziggurat/driver/state";
import {ChildDeviceType, TclkFlavorId} from "../../../src/adapter/ziggurat/driver/wire";
import type * as Models from "../../../src/models";
import {logger} from "../../../src/utils/logger";

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();

    // pass-through spies, so the order of the durable-write calls can be checked
    return {...actual, fsyncSync: vi.fn(actual.fsyncSync), renameSync: vi.fn(actual.renameSync)};
});

const COORDINATOR_IEEE = "0x00124b0001020304";
const EXT_PAN_ID_LE = Buffer.from([0xdd, 0x11, 0x22, 0xdd, 0xdd, 0x33, 0x44, 0xdd]);
const EXT_PAN_ID = "0xdd4433dddd2211dd";
const NETWORK_KEY = Buffer.from("0102030405060708090a0b0c0d0e0f10", "hex");
const TC_LINK_KEY = Buffer.from("5a6967426565416c6c69616e63653039", "hex");
const TCLK_SEED = Buffer.from("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf", "hex");
const DEFAULT_TC_LINK_KEY = Buffer.from([0x5a, 0x69, 0x67, 0x42, 0x65, 0x65, 0x41, 0x6c, 0x6c, 0x69, 0x61, 0x6e, 0x63, 0x65, 0x30, 0x39]);

/** A state with a non-default value in every field. */
function makeState(): ZigguratState {
    return {
        version: 1,
        network: {
            channel: 15,
            nwkUpdateId: 3,
            panId: 0x1a62,
            extendedPanId: EXT_PAN_ID as `0x${string}`,
            nwkAddress: 0x0000,
            ieeeAddress: COORDINATOR_IEEE,
            networkKey: NETWORK_KEY,
            networkKeySeq: 2,
            networkKeyTxCounter: 123456,
            tcLinkKey: TC_LINK_KEY,
            hasTclkSeed: true,
            tclkSeed: TCLK_SEED,
            tclkFlavor: TclkFlavorId.ZStack,
            txPower: -4,
            apsFrameCounter: 654321,
        },
        keys: [
            {
                key: Buffer.from("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff", "hex"),
                txCounter: 0xfffffff0,
                rxCounter: 77,
                seq: 5,
                partnerIeee: "0x00158d0000aabbcc",
            },
            {
                key: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
                txCounter: 1,
                rxCounter: 2,
                seq: 0,
                partnerIeee: "0x00158d0000ddeeff",
            },
        ],
        children: [
            {ieee: "0x00158d0000aabbcc", nwk: 0x1234, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}},
            {ieee: "0x00158d0000112233", nwk: 0xabcd, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router}},
            {ieee: "0x00158d0000445566", nwk: 0x0001, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Unknown}},
        ],
        addresses: [
            {ieee: "0x00158d0000aabbcc", nwk: 0x1234},
            {ieee: "0x00158d0000778899", nwk: 0x4321},
        ],
    };
}

/** The Zigbee2MQTT-form options matching {@link makeBackup}. */
function makeConfig(): TsType.NetworkOptions {
    return {panID: 0x1a62, extendedPanID: [...EXT_PAN_ID_LE], channelList: [11, 15, 20], networkKey: [...NETWORK_KEY], networkKeyDistribute: false};
}

function makeBackup(): Models.Backup {
    return {
        networkOptions: {
            panId: 0x1a62,
            extendedPanId: EXT_PAN_ID_LE,
            channelList: [11, 15, 20],
            networkKey: NETWORK_KEY,
            networkKeyDistribute: false,
        },
        logicalChannel: 15,
        networkKeyInfo: {sequenceNumber: 2, frameCounter: 123456},
        securityLevel: 5,
        networkUpdateId: 3,
        coordinatorIeeeAddress: Buffer.from("00124b0001020304", "hex"),
        devices: [
            {
                networkAddress: 0x1234,
                ieeeAddress: Buffer.from("00158d0000aabbcc", "hex"),
                isDirectChild: true,
                linkKey: {key: Buffer.from("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff", "hex"), rxCounter: 77, txCounter: 88},
            },
            {networkAddress: 0x2345, ieeeAddress: Buffer.from("00158d0000112233", "hex"), isDirectChild: true},
            {networkAddress: 0x3456, ieeeAddress: Buffer.from("00158d0000445566", "hex"), isDirectChild: false},
            {networkAddress: null, ieeeAddress: Buffer.from("00158d0000778899", "hex"), isDirectChild: true},
            {
                networkAddress: null,
                ieeeAddress: Buffer.from("00158d0000ddeeff", "hex"),
                isDirectChild: false,
                linkKey: {key: Buffer.from("00112233445566778899aabbccddeeff", "hex"), rxCounter: 2, txCounter: 1},
            },
        ],
        znp: {trustCenterLinkKeySeed: TCLK_SEED},
    };
}

describe("ZigguratStateStore", () => {
    let dir: string;
    let path: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "ziggurat-state-"));
        path = join(dir, STATE_FILE_NAME);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        chmodSync(dir, 0o700);
        rmSync(dir, {force: true, recursive: true});
    });

    it("exposes the documented constants", () => {
        expect(STATE_FILE_NAME).toBe("ziggurat_state.json");
        expect(STATE_FORMAT_VERSION).toBe(1);
        expect(SAVE_DEBOUNCE_MS).toBe(5000);
        expect(FRAME_COUNTER_BUMP).toBe(1000);
        expect(FRAME_COUNTER_BUMP_PER_SECOND).toBe(20);
    });

    describe("load", () => {
        describe("On a valid file", () => {
            it("returns the network state, keys, children and address cache", () => {
                const state = makeState();
                const store = new ZigguratStateStore(path);
                store.save(state);

                expect(new ZigguratStateStore(path).load()).toStrictEqual(state);
            });

            it("round-trips extreme counter values", () => {
                const state = makeState();
                state.network.networkKeyTxCounter = 0xffffffff;
                state.network.apsFrameCounter = 0xffffffff;
                state.network.txPower = -128;
                const store = new ZigguratStateStore(path);
                store.save(state);

                expect(store.load()).toStrictEqual(state);
            });

            it("stores buffers as hex strings", () => {
                new ZigguratStateStore(path).save(makeState());
                const json = JSON.parse(readFileSync(path, "utf8"));

                expect(json.version).toBe(1);
                expect(json.network.networkKey).toBe("0102030405060708090a0b0c0d0e0f10");
                expect(json.keys[0].key).toBe("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff");
            });
        });

        describe("On a missing file", () => {
            it("returns undefined", () => {
                expect(new ZigguratStateStore(path).load()).toBeUndefined();
            });
        });

        describe("On a corrupt or newer-format file", () => {
            it("throws with the path in the message for invalid JSON", () => {
                writeFileSync(path, "{not json");

                expect(() => new ZigguratStateStore(path).load()).toThrow(path);
            });

            it("throws with the path in the message for a newer version", () => {
                const json = JSON.parse(JSON.stringify({...makeState(), network: {}}));
                json.version = STATE_FORMAT_VERSION + 1;
                writeFileSync(path, JSON.stringify(json));

                expect(() => new ZigguratStateStore(path).load()).toThrow(path);
                expect(() => new ZigguratStateStore(path).load()).toThrow(/version/);
            });

            it("throws with the path in the message when the path is unreadable", () => {
                mkdirSync(path);

                expect(() => new ZigguratStateStore(path).load()).toThrow(path);
            });

            type Doc = {
                network: Record<string, unknown>;
                children: {flags: Record<string, unknown>}[];
                addresses: Record<string, unknown>[];
            } & Record<string, unknown>;
            const corruptions: [string, (doc: Doc) => unknown][] = [
                ["an array document", () => []],
                ["a null document", () => null],
                ["a missing version", (d) => ({...d, version: undefined})],
                ["a non-array key table", (d) => ({...d, keys: {}})],
                ["a missing network", (d) => ({...d, network: undefined})],
                ["a non-object entry", (d) => ({...d, children: [5]})],
                ["a non-numeric field", (d) => ({...d, network: {...d.network, channel: "15"}})],
                ["a counter above 32 bits", (d) => ({...d, network: {...d.network, apsFrameCounter: 2 ** 32}})],
                ["a negative counter", (d) => ({...d, network: {...d.network, networkKeyTxCounter: -1}})],
                ["a fractional counter", (d) => ({...d, network: {...d.network, apsFrameCounter: 1.5}})],
                ["a non-boolean flag", (d) => ({...d, network: {...d.network, hasTclkSeed: 1}})],
                ["a key of the wrong length", (d) => ({...d, network: {...d.network, networkKey: "0102"}})],
                ["a key that is not hex", (d) => ({...d, network: {...d.network, networkKey: "zz".repeat(16)}})],
                ["a non-string key", (d) => ({...d, network: {...d.network, networkKey: 5}})],
                ["a malformed IEEE address", (d) => ({...d, addresses: [{...d.addresses[0], ieee: "0x12"}]})],
                ["a non-string IEEE address", (d) => ({...d, addresses: [{...d.addresses[0], ieee: 5}]})],
                ["an unknown TCLK flavour", (d) => ({...d, network: {...d.network, tclkFlavor: 9}})],
                ["an unknown child device type", (d) => ({...d, children: [{...d.children[0], flags: {...d.children[0].flags, deviceType: 9}}]})],
            ];

            it.each(corruptions)("throws with the path in the message for %s", (_name, corrupt) => {
                new ZigguratStateStore(path).save(makeState());
                writeFileSync(path, JSON.stringify(corrupt(JSON.parse(readFileSync(path, "utf8")))));

                expect(() => new ZigguratStateStore(path).load()).toThrow(path);
            });
        });
    });

    describe("save", () => {
        it("writes atomically through a temp file", () => {
            new ZigguratStateStore(path).save(makeState());

            expect(existsSync(path)).toBe(true);
            expect(readdirSync(dir)).toStrictEqual([STATE_FILE_NAME]);
        });

        it("flushes the temp file to disk before renaming it into place", () => {
            vi.mocked(fs.fsyncSync).mockClear();
            vi.mocked(fs.renameSync).mockClear();
            new ZigguratStateStore(path).save(makeState());

            expect(fs.fsyncSync).toHaveBeenCalledTimes(1);
            expect(fs.renameSync).toHaveBeenCalledTimes(1);
            expect(vi.mocked(fs.fsyncSync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fs.renameSync).mock.invocationCallOrder[0]);
        });

        it("creates the file readable by the owner only (it holds the network key)", () => {
            new ZigguratStateStore(path).save(makeState());

            expect(statSync(path).mode & 0o777).toBe(0o600);
        });

        it("overwrites an earlier file", () => {
            const store = new ZigguratStateStore(path);
            store.save(makeState());
            const next = makeState();
            next.network.channel = 20;
            store.save(next);

            expect(store.load()?.network.channel).toBe(20);
        });

        describe("When the directory is not writable", () => {
            it("logs an error", () => {
                const error = vi.spyOn(logger, "error").mockImplementation(() => {});
                new ZigguratStateStore(join(dir, "missing", STATE_FILE_NAME)).save(makeState());

                expect(error).toHaveBeenCalledTimes(1);
                expect(error.mock.calls[0][0]).toContain(join(dir, "missing", STATE_FILE_NAME));
                expect(error.mock.calls[0][1]).toBe("zh:ziggurat:state");
            });

            it("does not throw", () => {
                vi.spyOn(logger, "error").mockImplementation(() => {});

                expect(() => new ZigguratStateStore(join(dir, "missing", STATE_FILE_NAME)).save(makeState())).not.toThrow();
            });

            it("leaves any previous file intact", () => {
                const store = new ZigguratStateStore(path);
                const previous = makeState();
                store.save(previous);
                const before = readFileSync(path, "utf8");
                vi.spyOn(logger, "error").mockImplementation(() => {});
                // A directory squatting on the temp name makes the write fail while the target stays in place.
                mkdirSync(`${path}.tmp`);
                const next = makeState();
                next.network.channel = 25;
                store.save(next);

                expect(readFileSync(path, "utf8")).toBe(before);
                expect(store.load()).toStrictEqual(previous);
            });
        });
    });

    describe("ageSeconds", () => {
        describe("With a state file", () => {
            it("returns the whole seconds since the file was last written", () => {
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                const now = Date.now();
                utimesSync(path, new Date(now - 3600_500), new Date(now - 3600_500));
                vi.spyOn(Date, "now").mockReturnValue(now);

                expect(store.ageSeconds()).toBe(3600);
            });

            it("returns 0 for a file written in the future", () => {
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                const now = Date.now();
                utimesSync(path, new Date(now + 60_000), new Date(now + 60_000));
                vi.spyOn(Date, "now").mockReturnValue(now);

                expect(store.ageSeconds()).toBe(0);
            });
        });

        describe("Without a state file", () => {
            it("returns undefined", () => {
                expect(new ZigguratStateStore(path).ageSeconds()).toBeUndefined();
            });
        });
    });

    describe("setAside", () => {
        describe("With a state file", () => {
            it("renames it to ziggurat_state.json.bak and returns the new path", () => {
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                const before = readFileSync(path, "utf8");

                expect(store.setAside()).toBe(`${path}.bak`);
                expect(existsSync(path)).toBe(false);
                expect(readFileSync(`${path}.bak`, "utf8")).toBe(before);
            });

            it("overwrites an older .bak", () => {
                writeFileSync(`${path}.bak`, "older");
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                const before = readFileSync(path, "utf8");

                store.setAside();

                expect(readFileSync(`${path}.bak`, "utf8")).toBe(before);
            });

            it("drops a pending scheduled save, which would write the old network back", () => {
                vi.useFakeTimers();
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                store.scheduleSave(makeState);
                store.setAside();
                vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

                expect(existsSync(path)).toBe(false);
            });
        });

        describe("Without a state file", () => {
            it("returns undefined and creates nothing", () => {
                expect(new ZigguratStateStore(path).setAside()).toBeUndefined();
                expect(readdirSync(dir)).toStrictEqual([]);
            });
        });

        describe("When the rename fails", () => {
            it("logs an error and does not throw", () => {
                const error = vi.spyOn(logger, "error").mockImplementation(() => {});
                const store = new ZigguratStateStore(path);
                store.save(makeState());
                // a non-empty directory squatting on the .bak name cannot be replaced by a file
                mkdirSync(join(`${path}.bak`, "x"), {recursive: true});

                expect(store.setAside()).toBeUndefined();
                expect(error).toHaveBeenCalledTimes(1);
                expect(error.mock.calls[0][1]).toBe("zh:ziggurat:state");
            });
        });
    });

    describe("scheduleSave", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        it("persists within the debounce window", () => {
            const store = new ZigguratStateStore(path);
            store.scheduleSave(makeState);

            expect(existsSync(path)).toBe(false);
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
            expect(store.load()).toStrictEqual(makeState());
        });

        it("coalesces bursts into one write, using the latest state", () => {
            const store = new ZigguratStateStore(path);
            const saveSpy = vi.spyOn(store, "save");
            let channel = 11;
            const getState = vi.fn(() => ({...makeState(), network: {...makeState().network, channel}}));
            store.scheduleSave(getState);
            vi.advanceTimersByTime(1000);
            channel = 12;
            store.scheduleSave(getState);
            vi.advanceTimersByTime(1000);
            channel = 13;
            store.scheduleSave(getState);
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

            expect(saveSpy).toHaveBeenCalledTimes(1);
            expect(getState).toHaveBeenCalledTimes(1);
            expect(store.load()?.network.channel).toBe(13);
        });

        it("does not delay the write when called again", () => {
            const store = new ZigguratStateStore(path);
            store.scheduleSave(makeState);
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS - 1);
            store.scheduleSave(makeState);
            vi.advanceTimersByTime(1);

            expect(existsSync(path)).toBe(true);
        });

        it("starts a new window after a write", () => {
            const store = new ZigguratStateStore(path);
            store.scheduleSave(makeState);
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
            rmSync(path);
            store.scheduleSave(makeState);
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

            expect(existsSync(path)).toBe(true);
        });

        describe("After a failed write", () => {
            it("the next scheduled save writes again", () => {
                vi.spyOn(logger, "error").mockImplementation(() => {});
                const store = new ZigguratStateStore(path);
                mkdirSync(`${path}.tmp`);
                store.scheduleSave(makeState);
                vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

                expect(existsSync(path)).toBe(false);

                rmSync(`${path}.tmp`, {recursive: true});
                store.scheduleSave(makeState);
                vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

                expect(store.load()).toStrictEqual(makeState());
            });
        });

        it("logs and survives a state getter that throws", () => {
            const error = vi.spyOn(logger, "error").mockImplementation(() => {});
            const store = new ZigguratStateStore(path);
            store.scheduleSave(() => {
                throw new Error("boom");
            });

            expect(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS)).not.toThrow();
            expect(error).toHaveBeenCalledTimes(1);
            expect(error.mock.calls[0][0]).toContain("boom");
        });

        it("a direct save supersedes the pending one", () => {
            const store = new ZigguratStateStore(path);
            const getState = vi.fn(makeState);
            store.scheduleSave(getState);
            store.save(makeState());
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);

            expect(getState).not.toHaveBeenCalled();
        });
    });

    describe("flush", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        describe("With a save pending", () => {
            it("writes immediately and clears the timer", () => {
                const store = new ZigguratStateStore(path);
                const getState = vi.fn(makeState);
                store.scheduleSave(getState);
                store.flush();

                expect(store.load()).toStrictEqual(makeState());
                expect(vi.getTimerCount()).toBe(0);
                vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
                expect(getState).toHaveBeenCalledTimes(1);
            });
        });

        describe("With nothing pending", () => {
            it("writes nothing", () => {
                new ZigguratStateStore(path).flush();

                expect(existsSync(path)).toBe(false);
            });
        });
    });

    describe("cancel", () => {
        it("drops a pending save", () => {
            vi.useFakeTimers();
            const store = new ZigguratStateStore(path);
            store.scheduleSave(makeState);
            store.cancel();
            vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
            store.flush();

            expect(existsSync(path)).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        });

        it("does nothing with nothing pending", () => {
            expect(() => new ZigguratStateStore(path).cancel()).not.toThrow();
        });
    });
});

describe("fileAgeSeconds", () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "ziggurat-age-"));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        rmSync(dir, {force: true, recursive: true});
    });

    it("returns the whole seconds since the file was last written", () => {
        const file = join(dir, "coordinator_backup.json");
        writeFileSync(file, "{}");
        const now = Date.now();
        utimesSync(file, new Date(now - 86_400_000), new Date(now - 86_400_000));
        vi.spyOn(Date, "now").mockReturnValue(now);

        expect(fileAgeSeconds(file)).toBe(86_400);
    });

    it("returns undefined for a missing file", () => {
        expect(fileAgeSeconds(join(dir, "missing.json"))).toBeUndefined();
    });
});

describe("bumpFrameCounters", () => {
    it("adds 1000 to the NWK and APS outgoing counters", () => {
        const bumped = bumpFrameCounters(makeState());

        expect(bumped.network.networkKeyTxCounter).toBe(123456 + 1000);
        expect(bumped.network.apsFrameCounter).toBe(654321 + 1000);
    });

    describe("With the age of the persisted state", () => {
        it("adds 1000 for age 0", () => {
            const bumped = bumpFrameCounters(makeState(), 0);

            expect(bumped.network.networkKeyTxCounter).toBe(123456 + 1000);
            expect(bumped.network.apsFrameCounter).toBe(654321 + 1000);
        });

        it("adds 1000 plus 20 per second of age: 73000 for an hour", () => {
            const bumped = bumpFrameCounters(makeState(), 3600);

            expect(bumped.network.networkKeyTxCounter).toBe(123456 + 73000);
            expect(bumped.network.apsFrameCounter).toBe(654321 + 73000);
        });

        it("saturates at 0xFFFFFFFF for a very old state", () => {
            const bumped = bumpFrameCounters(makeState(), 0xffffffff);

            expect(bumped.network.networkKeyTxCounter).toBe(0xffffffff);
            expect(bumped.network.apsFrameCounter).toBe(0xffffffff);
        });
    });

    it("saturates at 0xFFFFFFFF instead of wrapping", () => {
        const state = makeState();
        state.network.networkKeyTxCounter = 0xfffffffe;
        state.network.apsFrameCounter = 0xffffffff;
        const bumped = bumpFrameCounters(state);

        expect(bumped.network.networkKeyTxCounter).toBe(0xffffffff);
        expect(bumped.network.apsFrameCounter).toBe(0xffffffff);
    });

    it("leaves everything else and the input untouched", () => {
        const state = makeState();
        const bumped = bumpFrameCounters(state);

        expect(state).toStrictEqual(makeState());
        expect({...bumped.network, networkKeyTxCounter: 0, apsFrameCounter: 0}).toStrictEqual({
            ...state.network,
            networkKeyTxCounter: 0,
            apsFrameCounter: 0,
        });
        expect(bumped.keys).toStrictEqual(state.keys);
        expect(bumped.children).toStrictEqual(state.children);
        expect(bumped.addresses).toStrictEqual(state.addresses);
    });
});

describe("reverseBackupIeeeAddresses", () => {
    it("reverses the coordinator IEEE address", () => {
        const reversed = reverseBackupIeeeAddresses(makeBackup());

        expect(reversed.coordinatorIeeeAddress).toStrictEqual(Buffer.from("04030201004b1200", "hex"));
    });

    it("reverses every device IEEE address and keeps the rest of each device", () => {
        const backup = makeBackup();
        const reversed = reverseBackupIeeeAddresses(backup);

        expect(reversed.devices).toStrictEqual(backup.devices.map((device) => ({...device, ieeeAddress: Buffer.from(device.ieeeAddress).reverse()})));
    });

    it("keeps everything else and leaves the input untouched", () => {
        const backup = makeBackup();
        const reversed = reverseBackupIeeeAddresses(backup);

        expect(backup).toStrictEqual(makeBackup());
        expect({...reversed, coordinatorIeeeAddress: undefined, devices: undefined}).toStrictEqual({
            ...backup,
            coordinatorIeeeAddress: undefined,
            devices: undefined,
        });
    });
});

describe("stateFromBackup / backupFromState", () => {
    it("round-trip PAN ID, extended PAN ID, channel, network key, key sequence, NWK counter, update id and coordinator IEEE", () => {
        const backup = makeBackup();
        const state = stateFromBackup(backup);

        expect(state.version).toBe(1);
        expect(state.network.panId).toBe(0x1a62);
        expect(state.network.extendedPanId).toBe(EXT_PAN_ID);
        expect(state.network.channel).toBe(15);
        expect(state.network.networkKey).toStrictEqual(NETWORK_KEY);
        expect(state.network.networkKeySeq).toBe(2);
        expect(state.network.networkKeyTxCounter).toBe(123456);
        expect(state.network.nwkUpdateId).toBe(3);
        expect(state.network.ieeeAddress).toBe(COORDINATOR_IEEE);
        expect(state.network.nwkAddress).toBe(0);

        const back = backupFromState(state, makeConfig());

        expect(back.networkOptions).toStrictEqual(backup.networkOptions);
        expect(back.logicalChannel).toBe(15);
        expect(back.networkKeyInfo).toStrictEqual({sequenceNumber: 2, frameCounter: 123456});
        expect(back.networkUpdateId).toBe(3);
        expect(back.coordinatorIeeeAddress).toStrictEqual(backup.coordinatorIeeeAddress);
        expect(back.securityLevel).toBe(5);
    });

    it("takes the channel list and key distribution from the configured options, the rest from the state", () => {
        const state = makeState();
        const back = backupFromState(state, {panID: 1, channelList: [25], networkKeyDistribute: true});

        expect(back.networkOptions.channelList).toStrictEqual([25]);
        expect(back.networkOptions.networkKeyDistribute).toBe(true);
        expect(backupFromState(state, {panID: 1, channelList: [25]}).networkOptions.networkKeyDistribute).toBe(false);
        expect(back.networkOptions.panId).toBe(state.network.panId);
        expect(back.networkOptions.extendedPanId).toStrictEqual(EXT_PAN_ID_LE);
        expect(back.networkOptions.networkKey).toStrictEqual(NETWORK_KEY);
    });

    it("maps backup devices with a link key to key table entries with their counters", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.keys).toStrictEqual([
            {
                key: Buffer.from("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff", "hex"),
                txCounter: 88,
                rxCounter: 77,
                seq: 0,
                partnerIeee: "0x00158d0000aabbcc",
            },
            {
                key: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
                txCounter: 1,
                rxCounter: 2,
                seq: 0,
                partnerIeee: "0x00158d0000ddeeff",
            },
        ]);
    });

    it("maps direct children to child entries, treating unknown capability as sleepy", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.children).toStrictEqual([
            {ieee: "0x00158d0000aabbcc", nwk: 0x1234, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}},
            {ieee: "0x00158d0000112233", nwk: 0x2345, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}},
        ]);
    });

    it("skip devices without a network address", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.children.map((c) => c.ieee)).not.toContain("0x00158d0000778899");
        expect(state.addresses.map((a) => a.ieee)).not.toContain("0x00158d0000778899");
        expect(state.addresses.map((a) => a.ieee)).not.toContain("0x00158d0000ddeeff");
    });

    it("fills the address cache from every device with a network address", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.addresses).toStrictEqual([
            {ieee: "0x00158d0000aabbcc", nwk: 0x1234},
            {ieee: "0x00158d0000112233", nwk: 0x2345},
            {ieee: "0x00158d0000445566", nwk: 0x3456},
        ]);
    });

    it("uses the default global TC link key and zero APS counter, which the backup cannot hold", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.network.tcLinkKey).toStrictEqual(DEFAULT_TC_LINK_KEY);
        expect(state.network.apsFrameCounter).toBe(0);
    });

    it("takes a Z-Stack TCLK seed from the znp slot", () => {
        const state = stateFromBackup(makeBackup());

        expect(state.network.hasTclkSeed).toBe(true);
        expect(state.network.tclkSeed).toStrictEqual(TCLK_SEED);
        expect(state.network.tclkFlavor).toBe(TclkFlavorId.ZStack);
    });

    it("takes an EZSP hashed TCLK from the ezsp slot", () => {
        const backup = makeBackup();
        backup.znp = {trustCenterLinkKeySeed: undefined};
        backup.ezsp = {hashed_tclk: TCLK_SEED};
        const state = stateFromBackup(backup);

        expect(state.network.hasTclkSeed).toBe(true);
        expect(state.network.tclkSeed).toStrictEqual(TCLK_SEED);
        expect(state.network.tclkFlavor).toBe(TclkFlavorId.Ezsp);
    });

    it("has no TCLK seed when the backup carries none", () => {
        for (const patch of [{znp: undefined}, {znp: {trustCenterLinkKeySeed: Buffer.alloc(3)}}, {znp: undefined, ezsp: {}}]) {
            const state = stateFromBackup({...makeBackup(), ...patch});

            expect(state.network.hasTclkSeed).toBe(false);
            expect(state.network.tclkSeed).toStrictEqual(Buffer.alloc(16));
        }
    });

    it("defaults the transmit power", () => {
        expect(stateFromBackup(makeBackup()).network.txPower).toBe(8);
    });

    describe("backupFromState", () => {
        const options = makeConfig();

        it("maps key table entries to devices with link keys, resolving addresses and child status", () => {
            const {devices} = backupFromState(makeState(), options);

            expect(devices[0]).toStrictEqual({
                networkAddress: 0x1234,
                ieeeAddress: Buffer.from("00158d0000aabbcc", "hex"),
                isDirectChild: true,
                linkKey: {key: Buffer.from("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff", "hex"), rxCounter: 77, txCounter: 0xfffffff0},
            });
            expect(devices[1]).toStrictEqual({
                networkAddress: null,
                ieeeAddress: Buffer.from("00158d0000ddeeff", "hex"),
                isDirectChild: false,
                linkKey: {key: Buffer.from("00112233445566778899aabbccddeeff", "hex"), rxCounter: 2, txCounter: 1},
            });
        });

        it("adds children and cached addresses without a key as devices without a link key", () => {
            const {devices} = backupFromState(makeState(), options);

            expect(devices.slice(2)).toStrictEqual([
                {networkAddress: 0xabcd, ieeeAddress: Buffer.from("00158d0000112233", "hex"), isDirectChild: true},
                {networkAddress: 0x0001, ieeeAddress: Buffer.from("00158d0000445566", "hex"), isDirectChild: true},
                {networkAddress: 0x4321, ieeeAddress: Buffer.from("00158d0000778899", "hex"), isDirectChild: false},
            ]);
        });

        it("emits each device once", () => {
            const {devices} = backupFromState(makeState(), options);

            expect(new Set(devices.map((d) => d.ieeeAddress.toString("hex"))).size).toBe(devices.length);
        });

        it("exports a Z-Stack seed to the znp slot only", () => {
            const back = backupFromState(makeState(), options);

            expect(back.znp?.trustCenterLinkKeySeed).toStrictEqual(TCLK_SEED);
            expect(back.ezsp).toBeUndefined();
        });

        it("exports an EZSP hashed TCLK to the ezsp slot only", () => {
            const state = makeState();
            state.network.tclkFlavor = TclkFlavorId.Ezsp;
            const back = backupFromState(state, options);

            expect(back.ezsp?.hashed_tclk).toStrictEqual(TCLK_SEED);
            expect(back.znp).toBeUndefined();
        });

        it("exports no seed when the state has none", () => {
            const state = makeState();
            state.network.hasTclkSeed = false;
            const back = backupFromState(state, options);

            expect(back.znp).toBeUndefined();
            expect(back.ezsp).toBeUndefined();
        });

        it("omits the TC link key and the APS counter, which the backup cannot hold", () => {
            const back = backupFromState(makeState(), options);

            expect(JSON.stringify(back)).not.toContain(TC_LINK_KEY.toString("hex"));
            expect(JSON.stringify(back)).not.toContain("654321");
        });

        it("round-trips key entries and children through a backup", () => {
            const state = makeState();
            const restored = stateFromBackup(backupFromState(state, options));

            expect(restored.keys).toStrictEqual(state.keys.map((k) => ({...k, seq: 0})));
            expect(restored.children.map((c) => [c.ieee, c.nwk])).toStrictEqual(state.children.map((c) => [c.ieee, c.nwk]));
            expect(restored.addresses).toStrictEqual([
                {ieee: "0x00158d0000aabbcc", nwk: 0x1234},
                {ieee: "0x00158d0000112233", nwk: 0xabcd},
                {ieee: "0x00158d0000445566", nwk: 0x0001},
                {ieee: "0x00158d0000778899", nwk: 0x4321},
            ]);
        });
    });
});
