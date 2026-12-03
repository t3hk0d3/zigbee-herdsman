import {existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type * as TsType from "../../../src/adapter/tstype";
import {buildCoordinatorZdoResponse, COORDINATOR_ENDPOINTS} from "../../../src/adapter/ziggurat/adapter/zdoServer";
import {
    CHANNEL_CHANGE_DELAY_MS,
    LOAD_BATCH_SIZE,
    RADIO_ADDRESS_ATTEMPTS,
    RADIO_ADDRESS_RETRY_MS,
    SEND_RADIUS,
    SLEEPY_JOIN_DELAY_MS,
    ZDO_RESPONSE_TIMEOUT_MS,
    ZigguratAdapter,
} from "../../../src/adapter/ziggurat/adapter/zigguratAdapter";
import {HEARTBEAT_INTERVAL_MS} from "../../../src/adapter/ziggurat/driver/client";
import {SAVE_DEBOUNCE_MS, STATE_FILE_NAME, type ZigguratState, ZigguratStateStore} from "../../../src/adapter/ziggurat/driver/state";
import type {ZigguratTransport} from "../../../src/adapter/ziggurat/driver/transport";
import {ZigguratWebSocket} from "../../../src/adapter/ziggurat/driver/websocket";
import {
    ChildDeviceType,
    type ChildEntry,
    type DeviceJoinedPayload,
    type DeviceLeftPayload,
    FrameType,
    type KeyEntry,
    KeyId,
    LeaveReason,
    type NetworkState,
    NodeRole,
    NotificationCommand,
    type ReceivedApsPayload,
    RequestCommand,
    SendStatus,
    Status,
    TclkFlavorId,
} from "../../../src/adapter/ziggurat/driver/wire";
import type * as Models from "../../../src/models";
import {toUnifiedBackup} from "../../../src/utils/backup";
import {logger} from "../../../src/utils/logger";
import * as ZSpec from "../../../src/zspec";
import * as Zcl from "../../../src/zspec/zcl";
import * as Zdo from "../../../src/zspec/zdo";
import type * as ZdoTypes from "../../../src/zspec/zdo/definition/tstypes";
import {FakeServer} from "./fakeServer";
import {notificationFrame, okResponse} from "./fakeTransport";

const PAN_ID = 0x1a62;
/** Zigbee2MQTT's form: little-endian. */
const EXT_PAN_ID_LE = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0xdd];
const EXT_PAN_ID = "0xdd07060504030201";
const NETWORK_KEY = Buffer.from("0102030405060708090a0b0c0d0e0f10", "hex");
const SERVER_IEEE = "0x00124b0011223344";
const DEFAULT_TC_LINK_KEY = Buffer.from("ZigBeeAlliance09", "ascii");

function makeNetworkOptions(): TsType.NetworkOptions {
    return {panID: PAN_ID, extendedPanID: [...EXT_PAN_ID_LE], channelList: [15, 20], networkKey: [...NETWORK_KEY], networkKeyDistribute: false};
}

/** A network matching {@link makeNetworkOptions}, with non-default values elsewhere. */
function makeNetwork(overrides: Partial<NetworkState> = {}): NetworkState {
    return {
        channel: 20,
        nwkUpdateId: 2,
        panId: PAN_ID,
        extendedPanId: EXT_PAN_ID,
        nwkAddress: 0x0000,
        ieeeAddress: SERVER_IEEE,
        networkKey: Buffer.from(NETWORK_KEY),
        networkKeySeq: 1,
        networkKeyTxCounter: 5000,
        tcLinkKey: Buffer.from("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf", "hex"),
        hasTclkSeed: false,
        tclkSeed: Buffer.alloc(16, 0x55),
        tclkFlavor: TclkFlavorId.Ezsp,
        txPower: 4,
        apsFrameCounter: 7000,
        ...overrides,
    };
}

function ieee(index: number): `0x${string}` {
    return `0x00158d0000${index.toString(16).padStart(6, "0")}`;
}

function makeKeys(count: number): KeyEntry[] {
    return Array.from({length: count}, (_, i) => ({
        key: Buffer.alloc(16, i + 1),
        txCounter: 10 + i,
        rxCounter: 20 + i,
        seq: 0,
        partnerIeee: ieee(i),
    }));
}

function makeChildren(count: number): ChildEntry[] {
    return Array.from({length: count}, (_, i) => ({
        ieee: ieee(i),
        nwk: 0x1000 + i,
        flags: {rxOnWhenIdle: i % 2 === 0, deviceType: i % 2 === 0 ? ChildDeviceType.Router : ChildDeviceType.EndDevice},
    }));
}

function makeState(overrides: Partial<NetworkState> = {}): ZigguratState {
    return {
        version: 1,
        network: makeNetwork(overrides),
        keys: makeKeys(2),
        children: makeChildren(2),
        addresses: [{ieee: ieee(7), nwk: 0x7777}],
    };
}

/** A herdsman backup matching {@link makeNetworkOptions}, with a coordinator IEEE other than the radio's. */
function makeBackup(overrides: Partial<Models.Backup["networkOptions"]> = {}): Models.Backup {
    return {
        networkOptions: {
            panId: PAN_ID,
            extendedPanId: Buffer.from(EXT_PAN_ID_LE),
            channelList: [15, 20],
            networkKey: Buffer.from(NETWORK_KEY),
            networkKeyDistribute: false,
            ...overrides,
        },
        logicalChannel: 20,
        networkKeyInfo: {sequenceNumber: 1, frameCounter: 3000},
        securityLevel: 5,
        networkUpdateId: 4,
        coordinatorIeeeAddress: Buffer.from("00124b00deadbeef", "hex"),
        devices: [
            {
                networkAddress: 0x2222,
                ieeeAddress: Buffer.from("00158d0000000022", "hex"),
                isDirectChild: true,
                linkKey: {key: Buffer.alloc(16, 0x22), rxCounter: 5, txCounter: 6},
            },
        ],
    };
}

class TestAdapter extends ZigguratAdapter {
    public readonly createTransportSpy = vi.fn<(path: string) => ZigguratTransport>();

    public constructor(
        public readonly server: FakeServer,
        dir: string,
        path = "ws://127.0.0.1:8765",
        adapterOptions: Partial<TsType.AdapterOptions> = {},
    ) {
        super(makeNetworkOptions(), {path, adapter: "ziggurat"}, join(dir, "coordinator_backup.json"), {
            disableLED: false,
            ...adapterOptions,
        });
        this.createTransportSpy.mockImplementation(() => server.transport);
    }

    protected override createTransport(path: string): ZigguratTransport {
        return this.createTransportSpy(path);
    }
}

describe("ZigguratAdapter", () => {
    let dir: string;
    let server: FakeServer;
    let adapter: TestAdapter;

    const statePath = (): string => join(dir, STATE_FILE_NAME);
    const writeState = (state: ZigguratState): void => new ZigguratStateStore(statePath()).save(state);
    const readState = (): ZigguratState | undefined => new ZigguratStateStore(statePath()).load();
    const writeBackup = (data: unknown): void => writeFileSync(join(dir, "coordinator_backup.json"), JSON.stringify(data));
    const configures = () => server.requestsOf(RequestCommand.Configure);
    const backupPath = (): string => join(dir, "coordinator_backup.json");
    /** Set the modification time of `path` to `ageSeconds` before `now`. */
    const age = (path: string, now: number, ageSeconds: number): void => {
        const mtime = new Date(now - ageSeconds * 1000);

        utimesSync(path, mtime, mtime);
    };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "ziggurat-adapter-"));
        server = new FakeServer();
        adapter = new TestAdapter(server, dir);
    });

    afterEach(async () => {
        await adapter.stop();
        vi.useRealTimers();
        vi.restoreAllMocks();
        rmSync(dir, {recursive: true, force: true});
    });

    it("loads tables in batches of 12", () => {
        expect(LOAD_BATCH_SIZE).toBe(12);
    });

    describe("start", () => {
        describe("port is not a ws:// or wss:// URL", () => {
            beforeEach(() => {
                adapter = new TestAdapter(server, dir, "/dev/ttyUSB0");
            });

            it("rejects with an error naming the port and the form ws://host:port", async () => {
                await expect(adapter.start()).rejects.toThrow(/'\/dev\/ttyUSB0'.*ws:\/\/host:port/);
            });

            it("opens no connection", async () => {
                await expect(adapter.start()).rejects.toThrow();
                expect(adapter.createTransportSpy).not.toHaveBeenCalled();
                expect(server.transport.openCalls).toBe(0);
            });
        });

        describe("No port configured", () => {
            it("rejects with an error asking for the form ws://host:port", async () => {
                const plain = new ZigguratAdapter(makeNetworkOptions(), {}, join(dir, "coordinator_backup.json"), {disableLED: false});

                await expect(plain.start()).rejects.toThrow("Ziggurat port '' is not a WebSocket URL: use the form ws://host:port");
            });
        });

        it("uses a WebSocket transport by default", () => {
            const plain = new ZigguratAdapter(makeNetworkOptions(), {path: "ws://127.0.0.1:8765"}, join(dir, "coordinator_backup.json"), {
                disableLED: false,
            });

            expect(plain["createTransport"]("ws://127.0.0.1:8765")).toBeInstanceOf(ZigguratWebSocket);
        });

        it("connects to the configured URL", async () => {
            await adapter.start();

            expect(adapter.createTransportSpy).toHaveBeenCalledWith("ws://127.0.0.1:8765");
        });

        describe("Server running a matching network", () => {
            beforeEach(() => {
                server.network = makeNetwork();
                server.started = true;
                server.keys = makeKeys(3);
                server.children = makeChildren(2);
                server.addresses = [{ieee: ieee(9), nwk: 0x9999}];
            });

            it("does not send Configure", async () => {
                await adapter.start();

                expect(configures()).toStrictEqual([]);
                expect(server.requestsOf(RequestCommand.StartNetwork)).toStrictEqual([]);
            });

            it("refreshes the state file from the server", async () => {
                writeState(makeState({networkKeyTxCounter: 1}));

                await adapter.start();

                expect(readState()).toStrictEqual({
                    version: 1,
                    network: server.network,
                    keys: server.keys,
                    children: server.children,
                    addresses: server.addresses,
                });
            });

            it("returns resumed", async () => {
                await expect(adapter.start()).resolves.toBe("resumed");
            });

            it("remembers each child's rx-on-when-idle by network address", async () => {
                await adapter.start();

                expect(adapter["rxOnWhenIdle"]).toStrictEqual(
                    new Map([
                        [0x1000, true],
                        [0x1001, false],
                    ]),
                );
            });
        });

        describe("Server configured but not started, matching network, matching state file", () => {
            beforeEach(() => {
                // the server holds a partial load of the network, as left by a start that died between Configure and the last Load*
                server.network = makeNetwork({networkKeyTxCounter: 1, apsFrameCounter: 1});
                server.keys = makeKeys(1);
                writeState({...makeState(), keys: makeKeys(13)});
            });

            it("configures again from the state file, with the counters bumped", async () => {
                await adapter.start();

                expect(configures()).toHaveLength(1);
                expect(configures()[0].state).toStrictEqual(makeNetwork({networkKeyTxCounter: 6000, apsFrameCounter: 8000}));
            });

            it("loads every table of the state file, then starts the network", async () => {
                await adapter.start();

                expect(server.commands()).toStrictEqual([
                    RequestCommand.GetNetworkInfo,
                    RequestCommand.Configure,
                    RequestCommand.LoadKeyTable,
                    RequestCommand.LoadKeyTable,
                    RequestCommand.LoadChildren,
                    RequestCommand.LoadAddressCache,
                    RequestCommand.StartNetwork,
                ]);
                expect(server.keys).toStrictEqual(makeKeys(13));
            });

            it("returns resumed", async () => {
                await expect(adapter.start()).resolves.toBe("resumed");
            });
        });

        describe("Server configured but not started, matching network, no state file but a matching unified backup", () => {
            beforeEach(() => {
                server.network = makeNetwork();
                writeBackup(toUnifiedBackup(makeBackup()));
            });

            it("configures again from the backup and starts the network", async () => {
                await adapter.start();

                expect(configures()).toHaveLength(1);
                expect(configures()[0].state).toMatchObject({channel: 20, nwkUpdateId: 4, networkKeyTxCounter: 4000});
                expect(server.commands().slice(-1)).toStrictEqual([RequestCommand.StartNetwork]);
            });

            it("returns restored", async () => {
                await expect(adapter.start()).resolves.toBe("restored");
            });
        });

        describe("Server configured but not started, matching network, neither state file nor backup", () => {
            beforeEach(() => {
                server.network = makeNetwork();
                server.keys = makeKeys(1);
            });

            it("sends StartNetwork without Configure", async () => {
                await adapter.start();

                expect(server.requestsOf(RequestCommand.StartNetwork)).toHaveLength(1);
                expect(configures()).toStrictEqual([]);
            });

            it("refreshes the state file from the server", async () => {
                await adapter.start();

                expect(readState()).toStrictEqual({version: 1, network: server.network, keys: server.keys, children: [], addresses: []});
            });

            it("returns resumed", async () => {
                await expect(adapter.start()).resolves.toBe("resumed");
            });
        });

        describe("Server not configured, matching state file", () => {
            beforeEach(() => {
                writeState({...makeState(), keys: makeKeys(13), children: makeChildren(13), addresses: []});
            });

            it("sends Configure with NWK and APS counters +1000", async () => {
                await adapter.start();

                expect(configures()).toHaveLength(1);
                expect(configures()[0].state).toStrictEqual(makeNetwork({networkKeyTxCounter: 6000, apsFrameCounter: 8000}));
                expect(configures()[0].role).toBe(NodeRole.Coordinator);
            });

            it("loads keys and children in batches of 12", async () => {
                await adapter.start();

                expect(server.requestsOf(RequestCommand.LoadKeyTable).map((r) => r.entries)).toStrictEqual([
                    makeKeys(13).slice(0, 12),
                    makeKeys(13).slice(12),
                ]);
                expect(server.requestsOf(RequestCommand.LoadChildren).map((r) => r.entries)).toStrictEqual([
                    makeChildren(13).slice(0, 12),
                    makeChildren(13).slice(12),
                ]);
            });

            it("sends no LoadAddressCache for an empty address cache", async () => {
                await adapter.start();

                expect(server.requestsOf(RequestCommand.LoadAddressCache)).toStrictEqual([]);
            });

            it("sends StartNetwork", async () => {
                await adapter.start();

                expect(server.commands().slice(-1)).toStrictEqual([RequestCommand.StartNetwork]);
            });

            it("returns resumed", async () => {
                await expect(adapter.start()).resolves.toBe("resumed");
            });

            it("saves the configured state", async () => {
                await adapter.start();

                expect(readState()?.network).toStrictEqual(makeNetwork({networkKeyTxCounter: 6000, apsFrameCounter: 8000}));
            });
        });

        describe("Server not configured, matching state file written an hour ago", () => {
            it("bumps the counters by 1000 plus 20 per second of the file's age", async () => {
                const now = Date.now();

                writeState(makeState());
                age(statePath(), now, 3600);
                vi.spyOn(Date, "now").mockReturnValue(now);

                await adapter.start();

                expect(configures()[0].state).toMatchObject({networkKeyTxCounter: 5000 + 73000, apsFrameCounter: 7000 + 73000});
            });
        });

        describe("Server not configured, no state file, matching unified backup written a day ago", () => {
            it("bumps the counters by 1000 plus 20 per second of the backup's age", async () => {
                const now = Date.now();

                writeBackup(toUnifiedBackup(makeBackup()));
                age(backupPath(), now, 86_400);
                vi.spyOn(Date, "now").mockReturnValue(now);

                await adapter.start();

                expect(configures()[0].state).toMatchObject({networkKeyTxCounter: 3000 + 1_729_000, apsFrameCounter: 1_729_000});
            });
        });

        describe("Server not configured, matching state file with an address cache", () => {
            it("sends LoadAddressCache with the cached entries", async () => {
                const addresses = Array.from({length: 13}, (_, i) => ({ieee: ieee(100 + i), nwk: 0x3000 + i}));

                writeState({...makeState(), addresses});

                await adapter.start();

                expect(server.requestsOf(RequestCommand.LoadAddressCache).map((r) => r.entries)).toStrictEqual([
                    addresses.slice(0, 12),
                    addresses.slice(12),
                ]);
            });
        });

        describe("State file exists but belongs to another network than the config", () => {
            it("ignores the state file and continues down the decision order", async () => {
                writeState(makeState({panId: 0x4242}));
                writeBackup(toUnifiedBackup(makeBackup()));

                await expect(adapter.start()).resolves.toBe("restored");
                expect(configures()[0].state.panId).toBe(PAN_ID);
            });

            it("moves the state file aside to ziggurat_state.json.bak before writing the new one", async () => {
                writeState(makeState({panId: 0x4242}));
                writeBackup(toUnifiedBackup(makeBackup()));

                await adapter.start();

                expect(new ZigguratStateStore(`${statePath()}.bak`).load()?.network.panId).toBe(0x4242);
                expect(readState()?.network.panId).toBe(PAN_ID);
            });
        });

        describe("Server not configured, no state file, matching unified backup", () => {
            beforeEach(() => {
                writeBackup(toUnifiedBackup(makeBackup()));
            });

            it("configures from the backup", async () => {
                await adapter.start();

                expect(configures()).toHaveLength(1);
                expect(configures()[0].state).toMatchObject({
                    channel: 20,
                    nwkUpdateId: 4,
                    panId: PAN_ID,
                    extendedPanId: EXT_PAN_ID,
                    networkKey: NETWORK_KEY,
                    networkKeySeq: 1,
                    networkKeyTxCounter: 4000,
                    apsFrameCounter: 1000,
                });
                expect(server.requestsOf(RequestCommand.LoadKeyTable)[0].entries).toStrictEqual([
                    {key: Buffer.alloc(16, 0x22), txCounter: 6, rxCounter: 5, seq: 0, partnerIeee: "0x00158d0000000022"},
                ]);
                expect(server.commands().slice(-1)).toStrictEqual([RequestCommand.StartNetwork]);
            });

            it("returns restored", async () => {
                await expect(adapter.start()).resolves.toBe("restored");
            });
        });

        describe("Matching unified backup whose coordinator IEEE differs from the radio's", () => {
            it("configures with the backup's IEEE", async () => {
                writeBackup(toUnifiedBackup(makeBackup()));

                await adapter.start();

                expect(configures()[0].state.ieeeAddress).toBe("0x00124b00deadbeef");
            });
        });

        describe("Matching unified backup written by the Ember adapter (IEEE addresses byte-reversed)", () => {
            const reversed = (address: string): Buffer => Buffer.from(address.slice(2), "hex").reverse();

            beforeEach(() => {
                const backup = makeBackup();

                writeBackup(
                    toUnifiedBackup({
                        ...backup,
                        coordinatorIeeeAddress: reversed(server.hwAddress),
                        devices: backup.devices.map((device) => ({...device, ieeeAddress: Buffer.from(device.ieeeAddress).reverse()})),
                    }),
                );
            });

            it("configures with the radio's IEEE address", async () => {
                await adapter.start();

                expect(configures()[0].state.ieeeAddress).toBe(server.hwAddress);
            });

            it("restores every device under its IEEE address in the usual byte order", async () => {
                await adapter.start();

                expect(server.requestsOf(RequestCommand.LoadKeyTable)[0].entries.map((entry) => entry.partnerIeee)).toStrictEqual([
                    "0x00158d0000000022",
                ]);
                expect(server.requestsOf(RequestCommand.LoadChildren)[0].entries.map((entry) => entry.ieee)).toStrictEqual(["0x00158d0000000022"]);
            });

            it("logs a warning", async () => {
                const warning = vi.spyOn(logger, "warning");

                await adapter.start();

                expect(warning).toHaveBeenCalledWith(expect.stringMatching(/byte-reversed/), "zh:ziggurat");
            });
        });

        describe("Unified backup for another network", () => {
            it("forms the configured network", async () => {
                writeBackup(toUnifiedBackup(makeBackup({panId: 0x4242})));

                await expect(adapter.start()).resolves.toBe("reset");
            });
        });

        describe("Backup file of an unsupported unified version", () => {
            it("rejects", async () => {
                writeBackup({...toUnifiedBackup(makeBackup()), metadata: {format: "zigpy/open-coordinator-backup", version: 2}});

                await expect(adapter.start()).rejects.toThrow("Unsupported open coordinator backup version (version=2)");
                expect(configures()).toStrictEqual([]);
            });
        });

        describe("Backup file in an unknown format", () => {
            it("rejects", async () => {
                writeBackup({foo: 1});

                await expect(adapter.start()).rejects.toThrow("Unknown backup format");
                expect(configures()).toStrictEqual([]);
            });
        });

        describe("Nothing usable", () => {
            it("forms the configured network on the first configured channel", async () => {
                await adapter.start();

                expect(configures()).toHaveLength(1);
                expect(configures()[0].state).toMatchObject({channel: 15, panId: PAN_ID, extendedPanId: EXT_PAN_ID, networkKey: NETWORK_KEY});
            });

            it("returns reset", async () => {
                await expect(adapter.start()).resolves.toBe("reset");
            });
        });

        describe("Forming a new network", () => {
            it("uses the first channel of channelList", async () => {
                await adapter.start();

                expect(configures()[0].state.channel).toBe(15);
            });

            it("uses the well-known global TC link key, which joining devices hold", async () => {
                await adapter.start();

                expect(configures()[0].state.tcLinkKey).toStrictEqual(DEFAULT_TC_LINK_KEY);
            });

            it("generates a random 16-byte TCLK seed and marks it unused", async () => {
                await adapter.start();

                const other = new FakeServer();
                const otherDir = mkdtempSync(join(tmpdir(), "ziggurat-adapter-"));
                const otherAdapter = new TestAdapter(other, otherDir);

                try {
                    await otherAdapter.start();
                } finally {
                    await otherAdapter.stop();
                    rmSync(otherDir, {recursive: true, force: true});
                }

                const first = configures()[0].state.tclkSeed;
                const second = other.requestsOf(RequestCommand.Configure)[0].state.tclkSeed;

                expect(configures()[0].state.hasTclkSeed).toBe(false);
                expect(first).toHaveLength(16);
                expect(second).toHaveLength(16);
                expect(first.equals(second)).toBe(false);
            });

            it("sends Configure with the fresh-network values of the reference implementation", async () => {
                await adapter.start();

                const [configure] = configures();

                expect(configure.role).toBe(NodeRole.Coordinator);
                expect(configure.sourceRouting).toBe(false);
                expect(configure.depth).toBe(0);
                expect(configure.state).toMatchObject({
                    nwkUpdateId: 0,
                    nwkAddress: 0x0000,
                    ieeeAddress: server.hwAddress,
                    networkKeySeq: 0,
                    networkKeyTxCounter: 0,
                    hasTclkSeed: false,
                    tclkFlavor: TclkFlavorId.Ezsp,
                    txPower: 8,
                    apsFrameCounter: 0,
                });
                expect(configure.state.tclkSeed).toHaveLength(16);
                expect(server.commands()).toStrictEqual([RequestCommand.GetHwAddress, RequestCommand.Configure, RequestCommand.StartNetwork]);
            });

            describe("The radio is still resetting when its address is asked for", () => {
                const failFirst = (failures: number): void => {
                    let calls = 0;

                    server.on(RequestCommand.GetHwAddress, (_request, _id, s) => {
                        calls += 1;

                        return calls <= failures ? {status: Status.RadioError} : {body: {ieee: s.hwAddress}};
                    });
                };

                beforeEach(() => {
                    vi.useFakeTimers();
                });

                it("asks again after a pause and forms the network", async () => {
                    failFirst(1);

                    const started = adapter.start();

                    await vi.advanceTimersByTimeAsync(RADIO_ADDRESS_RETRY_MS - 1);
                    expect(server.commands()).toStrictEqual([RequestCommand.GetHwAddress]);
                    await vi.advanceTimersByTimeAsync(1);

                    await expect(started).resolves.toBe("reset");
                    expect(configures()[0].state.ieeeAddress).toBe(server.hwAddress);
                });

                it("gives up after the last attempt", async () => {
                    failFirst(RADIO_ADDRESS_ATTEMPTS);

                    const started = adapter.start();
                    const outcome = expect(started).rejects.toThrow("Ziggurat GetHwAddress failed: RadioError");

                    await vi.advanceTimersByTimeAsync(RADIO_ADDRESS_RETRY_MS * RADIO_ADDRESS_ATTEMPTS);
                    await outcome;
                    expect(server.requestsOf(RequestCommand.GetHwAddress)).toHaveLength(RADIO_ADDRESS_ATTEMPTS);
                    expect(configures()).toHaveLength(0);
                });

                it("does not ask again after another refusal", async () => {
                    server.on(RequestCommand.GetHwAddress, () => ({status: Status.InvalidRequest}));

                    await expect(adapter.start()).rejects.toThrow("Ziggurat GetHwAddress failed: InvalidRequest");
                    expect(server.requestsOf(RequestCommand.GetHwAddress)).toHaveLength(1);
                });
            });

            it("writes the state file after StartNetwork", async () => {
                let existedAtStart: boolean | undefined;

                server.on(RequestCommand.StartNetwork, (_request, _id, s) => {
                    existedAtStart = existsSync(statePath());
                    s.started = true;

                    return {};
                });

                await adapter.start();

                expect(existedAtStart).toBe(false);
                expect(readState()).toStrictEqual({version: 1, network: configures()[0].state, keys: [], children: [], addresses: []});
            });
        });

        describe("Forming a new network while a state file for another network exists", () => {
            beforeEach(() => {
                writeState(makeState({panId: 0x4242}));
                writeFileSync(`${statePath()}.bak`, "older");
            });

            it("moves the old file to ziggurat_state.json.bak, replacing an older one", async () => {
                await expect(adapter.start()).resolves.toBe("reset");

                expect(new ZigguratStateStore(`${statePath()}.bak`).load()?.network.panId).toBe(0x4242);
            });

            it("writes the new network to ziggurat_state.json", async () => {
                await adapter.start();

                expect(readState()?.network).toStrictEqual(configures()[0].state);
            });

            it("logs a warning naming the .bak file", async () => {
                const warning = vi.spyOn(logger, "warning");

                await adapter.start();

                expect(warning).toHaveBeenCalledWith(expect.stringContaining(`${statePath()}.bak`), "zh:ziggurat");
            });
        });

        describe("Forming a new network while a state file for another network exists that cannot be moved aside", () => {
            it("logs a warning without a .bak file and forms the network", async () => {
                const warning = vi.spyOn(logger, "warning");

                writeState(makeState({panId: 0x4242}));
                vi.spyOn(ZigguratStateStore.prototype, "setAside").mockReturnValue(undefined);

                await expect(adapter.start()).resolves.toBe("reset");
                expect(warning).toHaveBeenCalledWith(expect.not.stringContaining(".bak"), "zh:ziggurat");
                expect(warning).toHaveBeenCalledWith(expect.stringContaining("it holds another network"), "zh:ziggurat");
            });
        });

        describe("Forming with transmitPower set", () => {
            it("sends Configure with tx_power equal to transmitPower", async () => {
                adapter = new TestAdapter(server, dir, undefined, {transmitPower: 13});

                await adapter.start();

                expect(configures()[0].state.txPower).toBe(13);
            });
        });

        describe("Server running a different network (even if the state file matches the config)", () => {
            beforeEach(() => {
                writeState(makeState());
                writeBackup(toUnifiedBackup(makeBackup()));
                server.network = makeNetwork({panId: 0x4242, extendedPanId: "0x1111111111111111"});
                server.started = true;
            });

            it("rejects with an error naming both network identities", async () => {
                const error = await adapter.start().catch((e: Error) => e);

                expect(error).toBeInstanceOf(Error);
                expect((error as Error).message).toMatch(/0x4242/);
                expect((error as Error).message).toMatch(/0x1111111111111111/);
                expect((error as Error).message).toMatch(/0x1a62/);
                expect((error as Error).message).toMatch(new RegExp(EXT_PAN_ID));
            });

            it("sends no Configure", async () => {
                await expect(adapter.start()).rejects.toThrow();

                expect(configures()).toStrictEqual([]);
                expect(server.commands()).toStrictEqual([RequestCommand.GetNetworkInfo]);
            });

            it("closes the connection", async () => {
                await expect(adapter.start()).rejects.toThrow();

                expect(server.transport.isOpen).toBe(false);
            });

            it.each([
                ["PAN ID", {panId: 0x4242}],
                ["extended PAN ID", {extendedPanId: "0x1111111111111111" as const}],
                ["network key", {networkKey: Buffer.alloc(16, 0xee)}],
            ])("treats a different %s as a different network", async (_name, overrides) => {
                server.network = makeNetwork(overrides);

                await expect(adapter.start()).rejects.toThrow(/different network/);
                expect(configures()).toStrictEqual([]);
            });

            it("says when only the network key differs, without printing either key", async () => {
                const otherKey = Buffer.alloc(16, 0xee);

                server.network = makeNetwork({networkKey: otherKey});

                const error = (await adapter.start().catch((e: Error) => e)) as Error;

                expect(error.message).toContain("same PAN ID and extended PAN ID but a different network key");
                expect(error.message).not.toContain(otherKey.toString("hex"));
                expect(error.message).not.toContain(NETWORK_KEY.toString("hex"));
            });
        });

        describe("Server speaks another protocol version", () => {
            it("rejects with an unsupported-version error", async () => {
                server.protocolVersion = 3;

                await expect(adapter.start()).rejects.toThrow("Unsupported Ziggurat protocol version 3");
            });
        });

        describe("The connection drops during start", () => {
            beforeEach(() => {
                vi.useFakeTimers();
                server.on(RequestCommand.Configure, (_request, _id, s) => {
                    void Promise.resolve().then(() => s.transport.drop());

                    return "none";
                });
            });

            it("rejects", async () => {
                await expect(adapter.start()).rejects.toThrow("Ziggurat link lost");
            });

            it("leaves no heartbeat or timers running", async () => {
                await expect(adapter.start()).rejects.toThrow();

                expect(vi.getTimerCount()).toBe(0);
            });

            it("does not emit disconnected", async () => {
                const disconnected = vi.fn();

                adapter.on("disconnected", disconnected);

                await expect(adapter.start()).rejects.toThrow();
                expect(disconnected).not.toHaveBeenCalled();
            });
        });

        describe("While already started", () => {
            it("rejects with Already started and opens no second connection", async () => {
                await adapter.start();

                await expect(adapter.start()).rejects.toThrow("Already started");
                expect(adapter.createTransportSpy).toHaveBeenCalledTimes(1);
                expect(server.transport.isOpen).toBe(true);
            });
        });

        describe("While a start is in progress", () => {
            it("rejects with Already started", async () => {
                const first = adapter.start();

                await expect(adapter.start()).rejects.toThrow("Already started");
                await expect(first).resolves.toBe("reset");
                expect(adapter.createTransportSpy).toHaveBeenCalledTimes(1);
            });
        });

        describe("After a successful start", () => {
            it("sends a heartbeat every 15 s", async () => {
                vi.useFakeTimers();
                await adapter.start();

                const before = server.requestsOf(RequestCommand.GetFirmwareInfo).length;

                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

                expect(server.requestsOf(RequestCommand.GetFirmwareInfo)).toHaveLength(before + 1);
            });

            it("emits disconnected when the link is lost", async () => {
                const disconnected = vi.fn();

                adapter.on("disconnected", disconnected);
                await adapter.start();

                server.transport.drop();

                expect(disconnected).toHaveBeenCalledTimes(1);
            });

            it("rejects requests once the link is lost, and stop still persists state", async () => {
                await adapter.start();

                server.transport.drop();

                await expect(adapter.getCoordinatorVersion()).rejects.toThrow("Ziggurat adapter not started");
                rmSync(statePath());
                await adapter.stop();
                expect(existsSync(statePath())).toBe(true);
            });
        });
    });

    describe("stop", () => {
        beforeEach(async () => {
            await adapter.start();
        });

        it("persists state", async () => {
            adapter["networkState"] = {...(adapter["networkState"] as NetworkState), networkKeyTxCounter: 4242};

            await adapter.stop();

            expect(readState()?.network.networkKeyTxCounter).toBe(4242);
        });

        it("closes the socket", async () => {
            await adapter.stop();

            expect(server.transport.isOpen).toBe(false);
            expect(server.transport.closeCalls).toBe(1);
        });

        it("does not emit disconnected", async () => {
            const disconnected = vi.fn();

            adapter.on("disconnected", disconnected);
            await adapter.stop();

            expect(disconnected).not.toHaveBeenCalled();
        });

        describe("Called twice", () => {
            it("the second call does nothing", async () => {
                await adapter.stop();
                rmSync(statePath());

                await expect(adapter.stop()).resolves.toBeUndefined();
                expect(server.transport.closeCalls).toBe(1);
                expect(existsSync(statePath())).toBe(false);
            });
        });
    });

    describe("getCoordinatorIEEE / getNetworkParameters / getCoordinatorVersion", () => {
        it("return values from GetNetworkInfo / GetFirmwareInfo in herdsman's formats", async () => {
            server.network = makeNetwork();
            server.started = true;

            await adapter.start();

            await expect(adapter.getCoordinatorIEEE()).resolves.toBe(SERVER_IEEE);
            await expect(adapter.getNetworkParameters()).resolves.toStrictEqual({
                panID: PAN_ID,
                extendedPanID: EXT_PAN_ID,
                channel: 20,
                nwkUpdateID: 2,
            });
            await expect(adapter.getCoordinatorVersion()).resolves.toStrictEqual({
                type: "Ziggurat",
                meta: {protocolVersion: 2, version: "0.9.0-test"},
            });
        });

        it("reject before start", async () => {
            await expect(adapter.getCoordinatorIEEE()).rejects.toThrow("Ziggurat adapter not started");
            await expect(adapter.getNetworkParameters()).rejects.toThrow("Ziggurat adapter not started");
            await expect(adapter.getCoordinatorVersion()).rejects.toThrow("Ziggurat adapter not started");
        });
    });

    describe("supportsBackup / backup", () => {
        it("returns true", async () => {
            await expect(adapter.supportsBackup()).resolves.toBe(true);
        });

        it("returns a Backup with devices, link keys and counters read from the server", async () => {
            await adapter.start();

            server.network = {...(server.network as NetworkState), networkKeyTxCounter: 9999};
            server.keys = [{key: Buffer.alloc(16, 0x33), txCounter: 77, rxCounter: 88, seq: 0, partnerIeee: "0x00158d0000000033"}];
            server.children = [{ieee: "0x00158d0000000033", nwk: 0x3333, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}];

            const backup = await adapter.backup([]);

            expect(backup.networkKeyInfo.frameCounter).toBe(9999);
            expect(backup.networkOptions.panId).toBe(PAN_ID);
            expect(backup.networkOptions.extendedPanId).toStrictEqual(Buffer.from(EXT_PAN_ID_LE));
            expect(backup.devices).toStrictEqual([
                {
                    networkAddress: 0x3333,
                    ieeeAddress: Buffer.from("00158d0000000033", "hex"),
                    isDirectChild: true,
                    linkKey: {key: Buffer.alloc(16, 0x33), rxCounter: 88, txCounter: 77},
                },
            ]);
        });

        it("rejects before start", async () => {
            await expect(adapter.backup([])).rejects.toThrow("Ziggurat adapter not started");
        });

        describe("After reading the server", () => {
            const scanned = {
                keys: [{key: Buffer.alloc(16, 0x33), txCounter: 77, rxCounter: 88, seq: 0, partnerIeee: "0x00158d0000000033" as const}],
                children: [{ieee: "0x00158d0000000033" as const, nwk: 0x3333, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}],
                addresses: [{ieee: "0x00158d0000000044" as const, nwk: 0x4444}],
            };

            beforeEach(async () => {
                await adapter.start();

                server.network = {...(server.network as NetworkState), networkKeyTxCounter: 9999};
                server.keys = scanned.keys;
                server.children = scanned.children;
                server.addresses = scanned.addresses;
            });

            it("adopts the scanned network state and tables", async () => {
                await adapter.backup([]);

                expect(adapter["networkState"]).toStrictEqual(server.network);
                expect(adapter["keys"]).toStrictEqual(scanned.keys);
                expect(adapter["children"]).toStrictEqual(scanned.children);
                expect(adapter["addresses"]).toStrictEqual(scanned.addresses);
            });

            it("keeps what Node_Desc responses taught about devices behind routers", async () => {
                adapter["rxOnWhenIdle"].set(0x5555, false);

                await adapter.backup([]);

                expect(adapter["rxOnWhenIdle"].get(0x5555)).toBe(false);
                expect(adapter["rxOnWhenIdle"].get(0x3333)).toBe(false);
            });

            it("schedules a state save with them", async () => {
                vi.useFakeTimers();

                await adapter.backup([]);
                await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

                expect(readState()).toStrictEqual({version: 1, network: server.network, ...scanned});
            });
        });
    });

    describe("reset", () => {
        it.each([
            ["soft", false],
            ["hard", true],
        ] as const)("sends Reset with hard set accordingly: %s", async (type, hard) => {
            await adapter.start();
            await adapter.reset(type);

            expect(server.requestsOf(RequestCommand.Reset)).toStrictEqual([{command: RequestCommand.Reset, hard}]);
        });
    });

    describe("requests", () => {
        const DEVICE_NWK = 0x4321;
        const DEVICE_IEEE = "0x00158d0000004321";

        const unicasts = () => server.requestsOf(RequestCommand.SendUnicast);
        const broadcasts = () => server.requestsOf(RequestCommand.SendBroadcast);

        /** Reply OK to SendUnicast with `apsSeq`, then confirm with `status` (and the APS ack if requested). */
        const unicastReply =
            (apsSeq: number, status = SendStatus.Success, ackStatus = SendStatus.Success) =>
            (request: {flags: {apsAck: boolean}}, id: number) => {
                const frames = [
                    okResponse(RequestCommand.SendUnicast, id, {apsSeq}),
                    notificationFrame(NotificationCommand.SendConfirm, {status}, id),
                ];

                if (request.flags.apsAck && status === SendStatus.Success) {
                    frames.push(notificationFrame(NotificationCommand.ApsAckConfirm, {status: ackStatus}, id));
                }

                return {frames};
            };

        /** Hand a ZDO response to the adapter as Task 10's inbound path will. */
        const resolveZdo = (address: number | string, clusterId: Zdo.ClusterId, payload: Buffer): boolean =>
            adapter["zdoWaitress"].resolve({
                address,
                clusterId,
                response: Zdo.Buffalo.readResponse(true, clusterId, payload),
                seqNum: payload[0],
            });

        /** Hand a ZCL frame to the adapter as Task 10's inbound path will. */
        const resolveZcl = (address: number, endpoint: number, frame: Zcl.Frame): boolean => {
            const data = frame.toBuffer();

            return adapter["zclWaitress"].resolve({
                clusterID: frame.cluster.ID,
                address,
                header: frame.header,
                data,
                endpoint,
                linkquality: 200,
                groupID: 0,
                wasBroadcast: false,
                destinationEndpoint: 1,
            });
        };

        const readAttr = (tsn = 10, disableDefaultResponse = false): Zcl.Frame =>
            Zcl.Frame.create(
                Zcl.FrameType.GLOBAL,
                Zcl.Direction.CLIENT_TO_SERVER,
                disableDefaultResponse,
                undefined,
                tsn,
                "read",
                "genBasic",
                [{attrId: 5}],
                {},
            );
        const readRsp = (tsn = 10): Zcl.Frame =>
            Zcl.Frame.create(
                Zcl.FrameType.GLOBAL,
                Zcl.Direction.SERVER_TO_CLIENT,
                true,
                undefined,
                tsn,
                "readRsp",
                "genBasic",
                [{attrId: 5, status: 0, dataType: Zcl.DataType.CHAR_STR, attrData: "lamp"}],
                {},
            );
        const onCommand = (): Zcl.Frame =>
            Zcl.Frame.create(Zcl.FrameType.SPECIFIC, Zcl.Direction.CLIENT_TO_SERVER, true, undefined, 11, "on", "genOnOff", {}, {});

        /** Whether `promise` is still unsettled after the fake server and client have run. */
        const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
            for (let i = 0; i < 10; i++) {
                await Promise.resolve();
            }

            return (
                (await Promise.race([
                    promise.then(
                        () => "settled",
                        () => "settled",
                    ),
                    Promise.resolve("pending"),
                ])) === "pending"
            );
        };

        beforeEach(async () => {
            server.network = makeNetwork();
            server.started = true;
            await adapter.start();
        });

        it("uses radius 30 and waits 15 s for ZDO responses", () => {
            expect(SEND_RADIUS).toBe(30);
            expect(ZDO_RESPONSE_TIMEOUT_MS).toBe(15000);
        });

        describe("before start", () => {
            it("reject as not started", async () => {
                await adapter.stop();

                await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(), 1000, false, false)).rejects.toThrow(
                    "Ziggurat adapter not started",
                );
                await expect(
                    adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, Buffer.from([1, 0x21, 0x43]), true),
                ).rejects.toThrow("Ziggurat adapter not started");
                await expect(adapter.permitJoin(60)).rejects.toThrow("Ziggurat adapter not started");
            });
        });

        describe("addInstallCode", () => {
            const code = Buffer.from("83fed3407a939723a5c639b26916d505c3b5", "hex");

            describe("With an unhashed code", () => {
                it("sends SetProvisionalKey with the AES-MMO-derived key", async () => {
                    await adapter.addInstallCode(DEVICE_IEEE, code, false);

                    expect(server.requestsOf(RequestCommand.SetProvisionalKey)).toStrictEqual([
                        {command: RequestCommand.SetProvisionalKey, ieee: DEVICE_IEEE, key: ZSpec.Utils.aes128MmoHash(code)},
                    ]);
                });
            });

            describe("With a hashed key", () => {
                it("sends SetProvisionalKey with the key as given", async () => {
                    const key = Buffer.alloc(16, 0x66);

                    await adapter.addInstallCode(DEVICE_IEEE, key, true);

                    expect(server.requestsOf(RequestCommand.SetProvisionalKey)).toStrictEqual([
                        {command: RequestCommand.SetProvisionalKey, ieee: DEVICE_IEEE, key},
                    ]);
                });
            });
        });

        describe("permitJoin", () => {
            describe("Network-wide", () => {
                it("broadcasts Mgmt_Permit_Joining_req to 0xFFFC", async () => {
                    await adapter.permitJoin(180);

                    expect(broadcasts()).toHaveLength(1);
                    expect(broadcasts()[0]).toMatchObject({
                        destination: 0xfffc,
                        profileId: 0,
                        clusterId: Zdo.ClusterId.PERMIT_JOINING_REQUEST,
                        srcEp: 0,
                        dstEp: 0,
                        radius: 30,
                    });
                    expect(broadcasts()[0].asdu.subarray(1)).toStrictEqual(Buffer.from([180, 1]));
                });

                it("sends PermitJoins with accept_direct_joins true", async () => {
                    await adapter.permitJoin(180);

                    expect(server.requestsOf(RequestCommand.PermitJoins)).toStrictEqual([
                        {command: RequestCommand.PermitJoins, duration: 180, acceptDirectJoins: true},
                    ]);
                });
            });

            describe("Coordinator only", () => {
                it("sends only PermitJoins with accept_direct_joins true", async () => {
                    await adapter.permitJoin(60, 0x0000);

                    expect(server.requestsOf(RequestCommand.PermitJoins)).toStrictEqual([
                        {command: RequestCommand.PermitJoins, duration: 60, acceptDirectJoins: true},
                    ]);
                    expect(broadcasts()).toHaveLength(0);
                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("Specific router", () => {
                const answerWith = (status: Zdo.Status): void => {
                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        void Promise.resolve().then(() =>
                            resolveZdo(request.destination, Zdo.ClusterId.PERMIT_JOINING_RESPONSE, Buffer.from([request.asdu[0], status])),
                        );

                        return unicastReply(3)(request, id);
                    });
                };

                it("unicasts Mgmt_Permit_Joining_req to the router", async () => {
                    answerWith(Zdo.Status.SUCCESS);

                    await adapter.permitJoin(60, DEVICE_NWK);

                    expect(unicasts()).toHaveLength(1);
                    expect(unicasts()[0]).toMatchObject({
                        destination: DEVICE_NWK,
                        profileId: 0,
                        clusterId: Zdo.ClusterId.PERMIT_JOINING_REQUEST,
                        radius: 30,
                    });
                    expect(unicasts()[0].asdu.subarray(1)).toStrictEqual(Buffer.from([60, 1]));
                });

                it("sends PermitJoins with accept_direct_joins false", async () => {
                    answerWith(Zdo.Status.SUCCESS);

                    await adapter.permitJoin(60, DEVICE_NWK);

                    expect(server.requestsOf(RequestCommand.PermitJoins)).toStrictEqual([
                        {command: RequestCommand.PermitJoins, duration: 60, acceptDirectJoins: false},
                    ]);
                });

                it("rejects if the router answers with a non-success status", async () => {
                    answerWith(Zdo.Status.NOT_AUTHORIZED);

                    await expect(adapter.permitJoin(60, DEVICE_NWK)).rejects.toThrow(new Zdo.StatusError(Zdo.Status.NOT_AUTHORIZED));
                });
            });

            describe("Duration 0", () => {
                it("closes joining on the coordinator", async () => {
                    await adapter.permitJoin(0, 0x0000);

                    expect(server.requestsOf(RequestCommand.PermitJoins)).toStrictEqual([
                        {command: RequestCommand.PermitJoins, duration: 0, acceptDirectJoins: true},
                    ]);
                });
            });

            describe("Network-wide with duration 0", () => {
                it("broadcasts the ZDO with duration 0", async () => {
                    await adapter.permitJoin(0);

                    expect(broadcasts()).toHaveLength(1);
                    expect(broadcasts()[0].asdu.subarray(1)).toStrictEqual(Buffer.from([0, 1]));
                });

                it("sends PermitJoins(0)", async () => {
                    await adapter.permitJoin(0);

                    expect(server.requestsOf(RequestCommand.PermitJoins)).toStrictEqual([
                        {command: RequestCommand.PermitJoins, duration: 0, acceptDirectJoins: true},
                    ]);
                });
            });
        });

        describe("sendZdo", () => {
            const activeEpReq = (tsn = 0x21, nwk = DEVICE_NWK): Buffer =>
                Buffer.from([tsn, ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, nwk)]);

            describe("To the coordinator", () => {
                it("answers locally and emits zdoResponse", async () => {
                    const zdoResponse = vi.fn();

                    adapter.on("zdoResponse", zdoResponse);

                    const result = await adapter.sendZdo(
                        ZSpec.BLANK_EUI64,
                        0x0000,
                        Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST,
                        activeEpReq(0x21, 0x0000),
                        false,
                    );

                    expect(result).toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: 0x0000, endpointList: [1, 242]}]);
                    expect(zdoResponse).toHaveBeenCalledWith(Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, result);
                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("To the coordinator with an unsupported cluster", () => {
                it('rejects with a "not supported" error', async () => {
                    const payload = Buffer.from([
                        0x22,
                        ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.LEAVE_REQUEST, SERVER_IEEE, Zdo.LeaveRequestFlags.WITHOUT_REJOIN),
                    ]);

                    await expect(adapter.sendZdo(SERVER_IEEE, 0x0000, Zdo.ClusterId.LEAVE_REQUEST, payload, false)).rejects.toThrow("not supported");
                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("Remote with response", () => {
                it("sends unicast with profile 0 and endpoints 0/0", async () => {
                    const payload = activeEpReq();

                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, payload, true);

                    expect(unicasts()).toHaveLength(1);
                    expect(unicasts()[0]).toMatchObject({
                        destination: DEVICE_NWK,
                        profileId: 0,
                        clusterId: Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST,
                        srcEp: 0,
                        dstEp: 0,
                        asdu: payload,
                        flags: {apsAck: true, apsEncryption: false, forceApsSeq: false},
                    });
                });

                it("resolves with the matching response", async () => {
                    const promise = adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(0x21), false);

                    expect(await isPending(promise)).toBe(true);

                    const seq = unicasts()[0].asdu[0];

                    // another sequence number or sender does not match
                    expect(
                        resolveZdo(DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, Buffer.from([(seq + 1) & 0xff, 0, 0x21, 0x43, 1, 1])),
                    ).toBe(false);
                    expect(resolveZdo(0x1111, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, Buffer.from([seq, 0, 0x21, 0x43, 1, 1]))).toBe(false);
                    expect(resolveZdo(DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, Buffer.from([seq, 0, 0x21, 0x43, 1, 1]))).toBe(true);

                    await expect(promise).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [1]}]);
                });

                it("accepts a response that arrives before the send confirm", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        resolveZdo(DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, Buffer.from([request.asdu[0], 0, 0x21, 0x43, 1, 1]));

                        return unicastReply(1)(request, id);
                    });

                    await expect(
                        adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), false),
                    ).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [1]}]);
                });

                it("resolves with a response received although the send failed (lost APS ack)", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        resolveZdo(DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, Buffer.from([request.asdu[0], 0, 0x21, 0x43, 1, 1]));

                        return unicastReply(1, SendStatus.Success, SendStatus.ApsAckTimeout)(request, id);
                    });

                    await expect(
                        adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), false),
                    ).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [1]}]);
                    expect(unicasts()).toHaveLength(1);
                });

                it("rejects when the send fails", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => unicastReply(1, SendStatus.NwkNoAck)(request, id));

                    await expect(
                        adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), false),
                    ).rejects.toThrow("delivery failed: NwkNoAck");
                });
            });

            describe("Remote request built by the controller (sequence byte left 0)", () => {
                const controllerRequest = (): Buffer => Zdo.Buffalo.buildRequest(true, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, DEVICE_NWK);
                const activeEpRsp = (seq: number, endpoint: number): ReceivedApsPayload => ({
                    source: DEVICE_NWK,
                    destination: 0x0000,
                    hasGroup: false,
                    apsEncrypted: false,
                    group: 0,
                    profileId: Zdo.ZDO_PROFILE_ID,
                    clusterId: Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE,
                    srcEp: 0,
                    dstEp: 0,
                    lqi: 200,
                    rssi: -50,
                    data: Buffer.from([seq, 0, DEVICE_NWK & 0xff, DEVICE_NWK >> 8, 1, endpoint]),
                });

                it("sends it with a ZDO sequence number of the adapter's own, one more each request", async () => {
                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, controllerRequest(), true);
                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, controllerRequest(), true);

                    const [first, second] = unicasts().map((unicast) => unicast.asdu[0]);

                    expect(first).not.toBe(0);
                    expect(second).toBe((first + 1) & 0xff);
                    expect(unicasts()[0].asdu.subarray(1)).toStrictEqual(controllerRequest().subarray(1));
                });

                it("wraps the sequence number after 0xFF", async () => {
                    adapter["zdoSequenceNumber"] = 0xff;

                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, controllerRequest(), true);

                    expect(unicasts()[0].asdu[0]).toBe(0);
                });

                it("resolves two concurrent requests of the same cluster to one device with their own responses", async () => {
                    const first = adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, controllerRequest(), false);
                    const second = adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, controllerRequest(), false);

                    expect(await isPending(first)).toBe(true);

                    const [firstSeq, secondSeq] = unicasts().map((unicast) => unicast.asdu[0]);

                    // answered in reverse order, through the inbound path
                    server.notify(NotificationCommand.ReceivedAps, activeEpRsp(secondSeq, 2));
                    server.notify(NotificationCommand.ReceivedAps, activeEpRsp(firstSeq, 1));

                    await expect(first).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [1]}]);
                    await expect(second).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [2]}]);
                });

                it("numbers the permit-join and channel-change broadcasts too", async () => {
                    await adapter.permitJoin(60);
                    await adapter.sendZdo(
                        ZSpec.BLANK_EUI64,
                        0xfffd,
                        Zdo.ClusterId.NWK_UPDATE_REQUEST,
                        Zdo.Buffalo.buildRequest(true, Zdo.ClusterId.NWK_UPDATE_REQUEST, [25], 0xfe, undefined, 3, undefined),
                        true,
                    );

                    const [permitJoin, channelChange] = broadcasts().map((broadcast) => broadcast.asdu[0]);

                    expect(permitJoin).not.toBe(0);
                    expect(channelChange).toBe((permitJoin + 1) & 0xff);
                });

                it("numbers a permit-join unicast to a router and matches its response by that number", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        void Promise.resolve().then(() =>
                            resolveZdo(
                                request.destination,
                                Zdo.ClusterId.PERMIT_JOINING_RESPONSE,
                                Buffer.from([request.asdu[0], Zdo.Status.SUCCESS]),
                            ),
                        );

                        return unicastReply(3)(request, id);
                    });

                    await adapter.permitJoin(60, DEVICE_NWK);

                    expect(unicasts()[0].asdu[0]).not.toBe(0);
                });
            });

            describe("Remote NWK_addr_req", () => {
                it("matches the response by the requested IEEE (as zoh does)", async () => {
                    const payload = Buffer.from([
                        0x30,
                        ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, DEVICE_IEEE, false, 0),
                    ]);
                    const promise = adapter.sendZdo(DEVICE_IEEE, 0xfffd, Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, payload, false);

                    expect(await isPending(promise)).toBe(true);

                    const response = Buffer.from([broadcasts()[0].asdu[0], 0, ...Buffer.from(DEVICE_IEEE.slice(2), "hex").reverse(), 0x21, 0x43]);

                    expect(resolveZdo(0xfffd, Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE, response)).toBe(false);
                    expect(resolveZdo(DEVICE_IEEE, Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE, response)).toBe(true);

                    await expect(promise).resolves.toStrictEqual([
                        Zdo.Status.SUCCESS,
                        {eui64: DEVICE_IEEE, nwkAddress: DEVICE_NWK, startIndex: 0, assocDevList: []},
                    ]);
                    expect(broadcasts()[0]).toMatchObject({destination: 0xfffd, profileId: 0, srcEp: 0, dstEp: 0, radius: 30});
                });
            });

            describe("Any remote request", () => {
                it("uses radius 30, profile 0, endpoints 0/0", async () => {
                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), true);
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), true);

                    for (const send of [...unicasts(), ...broadcasts()]) {
                        expect(send).toMatchObject({radius: 30, profileId: 0, srcEp: 0, dstEp: 0});
                    }
                });

                it("sets sleepy_destination for a device known to be sleepy", async () => {
                    adapter["rxOnWhenIdle"].set(DEVICE_NWK, false);

                    await adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), true);

                    expect(unicasts()[0].flags.sleepyDestination).toBe(true);
                });
            });

            describe("Remote, no response within timeout", () => {
                it("rejects with a timeout", async () => {
                    vi.useFakeTimers();

                    const promise = adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), false);
                    const settled = expect(promise).rejects.toThrow(`Timeout after ${ZDO_RESPONSE_TIMEOUT_MS}ms`);

                    await vi.advanceTimersByTimeAsync(ZDO_RESPONSE_TIMEOUT_MS);
                    await settled;
                });
            });

            describe("Broadcast NWK_UPDATE_REQUEST with a channel", () => {
                const channelChange = (channel = 25, nwkUpdateId = 3): Buffer =>
                    Buffer.from([
                        0x40,
                        ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.NWK_UPDATE_REQUEST, [channel], 0xfe, undefined, nwkUpdateId, undefined),
                    ]);
                const moves = () => [...server.requestsOf(RequestCommand.SetNwkUpdateId), ...server.requestsOf(RequestCommand.SetChannel)];

                beforeEach(() => {
                    vi.useFakeTimers();
                });

                it("moves the stack 9 s after the broadcast", () => {
                    expect(CHANNEL_CHANGE_DELAY_MS).toBe(9000);
                });

                it("broadcasts it", async () => {
                    const payload = channelChange();

                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, payload, true);

                    expect(broadcasts()).toHaveLength(1);
                    expect(broadcasts()[0]).toMatchObject({
                        destination: 0xfffd,
                        clusterId: Zdo.ClusterId.NWK_UPDATE_REQUEST,
                        asdu: payload,
                        radius: 30,
                    });
                });

                it("resolves after the broadcast without moving the stack yet", async () => {
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS - 1);

                    expect(moves()).toStrictEqual([]);
                    await expect(adapter.getNetworkParameters()).resolves.toMatchObject({channel: 20, nwkUpdateID: 2});
                });

                it("sends SetNwkUpdateId then SetChannel once the delay is over", async () => {
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    expect(server.commands().slice(-2)).toStrictEqual([RequestCommand.SetNwkUpdateId, RequestCommand.SetChannel]);
                    expect(server.requestsOf(RequestCommand.SetNwkUpdateId)).toStrictEqual([
                        {command: RequestCommand.SetNwkUpdateId, nwkUpdateId: 3},
                    ]);
                    expect(server.requestsOf(RequestCommand.SetChannel)).toStrictEqual([{command: RequestCommand.SetChannel, channel: 25}]);
                });

                it("updates the network parameters and the state file after both succeed", async () => {
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    await expect(adapter.getNetworkParameters()).resolves.toMatchObject({channel: 25, nwkUpdateID: 3});
                    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
                    expect(readState()?.network).toMatchObject({channel: 25, nwkUpdateId: 3});
                });

                it("replaces a pending change with a newer one", async () => {
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(25, 3), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS / 2);
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(26, 4), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    expect(server.requestsOf(RequestCommand.SetChannel)).toStrictEqual([{command: RequestCommand.SetChannel, channel: 26}]);
                    expect(server.requestsOf(RequestCommand.SetNwkUpdateId)).toStrictEqual([
                        {command: RequestCommand.SetNwkUpdateId, nwkUpdateId: 4},
                    ]);
                });

                it("drops a pending change on stop", async () => {
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, channelChange(), true);
                    await adapter.stop();
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    expect(moves()).toStrictEqual([]);
                    expect(vi.getTimerCount()).toBe(0);
                });
            });

            describe("Channel change refused by the server", () => {
                beforeEach(() => {
                    vi.useFakeTimers();
                    server.on(RequestCommand.SetChannel, () => ({status: Status.InvalidRequest}));
                });

                const payload = (): Buffer =>
                    Buffer.from([0x43, ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.NWK_UPDATE_REQUEST, [25], 0xfe, undefined, 3, undefined)]);

                it("logs the failure at error level", async () => {
                    const error = vi.spyOn(logger, "error");

                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, payload(), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    expect(error).toHaveBeenCalledWith(expect.stringMatching(/channel 25.*SetChannel failed/), "zh:ziggurat");
                });

                it("leaves the network state unchanged", async () => {
                    const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, payload(), true);
                    await vi.advanceTimersByTimeAsync(CHANNEL_CHANGE_DELAY_MS);

                    await expect(adapter.getNetworkParameters()).resolves.toMatchObject({channel: 20, nwkUpdateID: 2});
                    expect(scheduleSave).not.toHaveBeenCalled();
                });
            });

            describe("Other NWK_UPDATE_REQUEST forms", () => {
                it("are only sent", async () => {
                    const scan = Buffer.from([
                        0x41,
                        ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.NWK_UPDATE_REQUEST, [15, 20], 0x02, 1, undefined, undefined),
                    ]);
                    const multiChannel = Buffer.from([
                        0x42,
                        ...Zdo.Buffalo.buildRequest(false, Zdo.ClusterId.NWK_UPDATE_REQUEST, [15, 20], 0xfe, undefined, 3, undefined),
                    ]);

                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, scan, true);
                    await adapter.sendZdo(ZSpec.BLANK_EUI64, 0xfffd, Zdo.ClusterId.NWK_UPDATE_REQUEST, multiChannel, true);

                    expect(broadcasts()).toHaveLength(2);
                    expect(server.requestsOf(RequestCommand.SetChannel)).toHaveLength(0);
                    expect(server.requestsOf(RequestCommand.SetNwkUpdateId)).toHaveLength(0);
                    await expect(adapter.getNetworkParameters()).resolves.toMatchObject({channel: 20, nwkUpdateID: 2});
                });
            });

            describe("disableResponse", () => {
                it("resolves after the send confirm", async () => {
                    let requestId = 0;

                    server.on(RequestCommand.SendUnicast, (_request, id) => {
                        requestId = id;

                        return {frames: [okResponse(RequestCommand.SendUnicast, id, {apsSeq: 1})]};
                    });

                    const promise = adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), true);

                    expect(await isPending(promise)).toBe(true);

                    server.notify(NotificationCommand.SendConfirm, {status: SendStatus.Success}, requestId);
                    server.notify(NotificationCommand.ApsAckConfirm, {status: SendStatus.Success}, requestId);

                    await expect(promise).resolves.toBeUndefined();
                });

                it("rejects when the send fails", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => unicastReply(1, SendStatus.NwkNoAck)(request, id));

                    await expect(
                        adapter.sendZdo(DEVICE_IEEE, DEVICE_NWK, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, activeEpReq(), true),
                    ).rejects.toThrow("delivery failed: NwkNoAck");
                });
            });
        });

        describe("sendZdo to the coordinator, Mgmt_Lqi_req / Mgmt_Rtg_req", () => {
            it("answers with neighbours from ScanChildren (LQI 0)", async () => {
                server.children = [{ieee: ieee(5), nwk: 0x5555, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}];

                const result = await adapter.sendZdo(ZSpec.BLANK_EUI64, 0x0000, Zdo.ClusterId.LQI_TABLE_REQUEST, Buffer.from([0x50, 0]), false);

                expect(server.requestsOf(RequestCommand.ScanChildren).length).toBeGreaterThan(0);
                expect(result[0]).toBe(Zdo.Status.SUCCESS);
                expect(result[1]).toMatchObject({neighborTableEntries: 1, startIndex: 0});
                expect(result[1]?.entryList).toHaveLength(1);
                expect(result[1]?.entryList[0]).toMatchObject({eui64: ieee(5), nwkAddress: 0x5555, lqi: 0});
            });

            it("answers with routes from ScanRouteTable", async () => {
                server.routes = [{destination: 0x6666, nextHop: 0x7777, pathCost: 3}];

                const result = await adapter.sendZdo(ZSpec.BLANK_EUI64, 0x0000, Zdo.ClusterId.ROUTING_TABLE_REQUEST, Buffer.from([0x51, 0]), false);

                expect(server.requestsOf(RequestCommand.ScanRouteTable)).toHaveLength(1);
                expect(result[0]).toBe(Zdo.Status.SUCCESS);
                expect(result[1]).toMatchObject({routingTableEntries: 1, startIndex: 0});
                expect(result[1]?.entryList[0]).toMatchObject({destinationAddress: 0x6666, nextHopAddress: 0x7777});
            });
        });

        describe("sendZclFrameToEndpoint", () => {
            describe("Any send", () => {
                it("uses radius 30", async () => {
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false);

                    expect(unicasts()).toHaveLength(1);
                    expect(unicasts()[0]).toMatchObject({
                        destination: DEVICE_NWK,
                        clusterId: 6,
                        srcEp: 1,
                        dstEp: 1,
                        radius: 30,
                        asdu: onCommand().toBuffer(),
                        flags: {apsAck: true, apsEncryption: false, sleepyDestination: false, forceApsSeq: false},
                    });
                });
            });

            describe("To a device known to be sleepy", () => {
                it("sets sleepy_destination", async () => {
                    adapter["rxOnWhenIdle"].set(DEVICE_NWK, false);
                    adapter["rxOnWhenIdle"].set(0x1234, true);

                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false);
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, 0x1234, 1, onCommand(), 1000, false, false);

                    expect(unicasts().map((u) => u.flags.sleepyDestination)).toStrictEqual([true, false]);
                });
            });

            describe("To the coordinator itself", () => {
                it("resolves without sending", async () => {
                    await expect(adapter.sendZclFrameToEndpoint(SERVER_IEEE, 0x0000, 1, readAttr(), 1000, false, false)).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("Profile selection", () => {
                it("uses the given profile, else Green Power when both endpoints are 242, else HA", async () => {
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 242, onCommand(), 1000, false, false, 242);
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 242, onCommand(), 1000, false, false, 1);
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false, 1, 0xc05e);
                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 242, onCommand(), 1000, false, false, 242, 0xc05e);

                    expect(unicasts().map((u) => u.profileId)).toStrictEqual([ZSpec.GP_PROFILE_ID, ZSpec.HA_PROFILE_ID, 0xc05e, 0xc05e]);
                });
            });

            describe("On delivery and matching ZCL response", () => {
                it("resolves with the response payload", async () => {
                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, false);

                    expect(await isPending(promise)).toBe(true);
                    // wrong transaction sequence number
                    expect(resolveZcl(DEVICE_NWK, 1, readRsp(9))).toBe(false);
                    expect(resolveZcl(DEVICE_NWK, 1, readRsp(10))).toBe(true);

                    await expect(promise).resolves.toMatchObject({address: DEVICE_NWK, clusterID: 0, endpoint: 1, data: readRsp(10).toBuffer()});
                });

                it("waits for a default response when the command has no response", async () => {
                    const frame = Zcl.Frame.create(
                        Zcl.FrameType.SPECIFIC,
                        Zcl.Direction.CLIENT_TO_SERVER,
                        false,
                        undefined,
                        12,
                        "on",
                        "genOnOff",
                        {},
                        {},
                    );
                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, frame, 1000, false, false);
                    const defaultRsp = Zcl.Frame.create(
                        Zcl.FrameType.GLOBAL,
                        Zcl.Direction.SERVER_TO_CLIENT,
                        true,
                        undefined,
                        12,
                        "defaultRsp",
                        "genOnOff",
                        {cmdId: 1, statusCode: 0},
                        {},
                    );

                    expect(await isPending(promise)).toBe(true);
                    expect(resolveZcl(DEVICE_NWK, 1, defaultRsp)).toBe(true);

                    await expect(promise).resolves.toMatchObject({clusterID: 6});
                });
            });

            describe("Rate limited by the server", () => {
                it("waits retry_in_ms and sends again once", async () => {
                    vi.useFakeTimers();

                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        return calls === 1 ? {status: Status.RateLimited, retryInMs: 2000} : unicastReply(1)(request, id);
                    });

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, true);

                    await vi.advanceTimersByTimeAsync(1999);
                    expect(unicasts()).toHaveLength(1);

                    await vi.advanceTimersByTimeAsync(1);
                    await expect(promise).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(2);
                    expect(unicasts()[1].flags.forceApsSeq).toBe(false);
                });

                it("does not use up the recovery retry", async () => {
                    vi.useFakeTimers();

                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        if (calls === 1) {
                            return {status: Status.RateLimited, retryInMs: 100};
                        }

                        return unicastReply(4, calls === 2 ? SendStatus.NwkNoAck : SendStatus.Success)(request, id);
                    });

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false);

                    await vi.advanceTimersByTimeAsync(100);
                    await expect(promise).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(3);
                });
            });

            describe("Response received although the delivery failed (lost APS ack)", () => {
                const answerThenLoseAck = (): void => {
                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        resolveZcl(DEVICE_NWK, 1, readRsp(10));

                        return unicastReply(42, SendStatus.Success, SendStatus.ApsAckTimeout)(request, id);
                    });
                };

                it("resolves with the response and does not resend", async () => {
                    answerThenLoseAck();

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, false)).resolves.toMatchObject(
                        {
                            address: DEVICE_NWK,
                            data: readRsp(10).toBuffer(),
                        },
                    );
                    expect(unicasts()).toHaveLength(1);
                });

                it("resolves with the response with disableRecovery too", async () => {
                    answerThenLoseAck();

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, true)).resolves.toMatchObject({
                        data: readRsp(10).toBuffer(),
                    });
                    expect(unicasts()).toHaveLength(1);
                });
            });

            describe("Rate limited twice", () => {
                it("rejects with the second refusal", async () => {
                    vi.useFakeTimers();
                    server.on(RequestCommand.SendUnicast, () => ({status: Status.RateLimited, retryInMs: 100}));

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, true);
                    const settled = expect(promise).rejects.toThrow("RateLimited");

                    await vi.advanceTimersByTimeAsync(100);
                    await settled;
                    expect(unicasts()).toHaveLength(2);
                });
            });

            describe("Retry after a delivery failure", () => {
                it("sends force_aps_seq with the aps_seq returned by the first attempt", async () => {
                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        return unicastReply(
                            calls === 1 ? 42 : 43,
                            SendStatus.Success,
                            calls === 1 ? SendStatus.ApsAckTimeout : SendStatus.Success,
                        )(request, id);
                    });

                    await expect(
                        adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false),
                    ).resolves.toBeUndefined();

                    expect(unicasts()).toHaveLength(2);
                    expect(unicasts()[1]).toMatchObject({flags: {forceApsSeq: true}, apsSeq: 42, asdu: onCommand().toBuffer()});
                });

                it("rejects when the retry fails too", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) =>
                        unicastReply(5, SendStatus.Success, SendStatus.ApsAckTimeout)(request, id),
                    );

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false)).rejects.toThrow(
                        "delivery failed: ApsAckTimeout",
                    );
                    expect(unicasts()).toHaveLength(2);
                });
            });

            describe("Retry after a failure without an aps_seq", () => {
                it("resends normally after a delivery failure confirmed before the response", async () => {
                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        return calls === 1
                            ? {
                                  frames: [
                                      notificationFrame(NotificationCommand.SendConfirm, {status: SendStatus.NwkNoAck}, id),
                                      okResponse(RequestCommand.SendUnicast, id, {apsSeq: 42}),
                                  ],
                              }
                            : unicastReply(43)(request, id);
                    });

                    await expect(
                        adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false),
                    ).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(2);
                    expect(unicasts()[1]).toMatchObject({flags: {forceApsSeq: false}, apsSeq: 0});
                });

                it("resends normally after the server refused the send", async () => {
                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        return calls === 1 ? {status: Status.NoRoute} : unicastReply(43)(request, id);
                    });

                    await expect(
                        adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false),
                    ).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(2);
                    expect(unicasts()[1].flags.forceApsSeq).toBe(false);
                });
            });

            describe("Refused by the server for a transient reason", () => {
                it.each([
                    ["NoRoute", Status.NoRoute],
                    ["BudgetExhausted", Status.BudgetExhausted],
                    ["RadioError", Status.RadioError],
                ] as const)("resends once: %s", async (_name, status) => {
                    let calls = 0;

                    server.on(RequestCommand.SendUnicast, (request, id) => {
                        calls++;

                        return calls === 1 ? {status} : unicastReply(43)(request, id);
                    });

                    await expect(
                        adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false),
                    ).resolves.toBeUndefined();
                    expect(unicasts()).toHaveLength(2);
                });
            });

            describe("Refused by the server for a reason a resend cannot fix", () => {
                it.each([
                    ["PayloadTooLong", Status.PayloadTooLong],
                    ["SecurityUnavailable", Status.SecurityUnavailable],
                    ["NotStarted", Status.NotStarted],
                    ["NotConfigured", Status.NotConfigured],
                    ["InvalidRequest", Status.InvalidRequest],
                    ["MalformedPayload", Status.MalformedPayload],
                    ["UnknownCommand", Status.UnknownCommand],
                ] as const)("rejects without resending: %s", async (name, status) => {
                    server.on(RequestCommand.SendUnicast, () => ({status}));

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false)).rejects.toThrow(name);
                    expect(unicasts()).toHaveLength(1);
                });

                it("rejects without resending: a status this client does not know", async () => {
                    // status byte 0x7f: decoded as Status.Unknown
                    server.on(RequestCommand.SendUnicast, (_request, id) => ({
                        frames: [Buffer.from([RequestCommand.SendUnicast, ((id << 2) | FrameType.Response) & 0xff, (id << 2) >> 8, 0x7f])],
                    }));

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, false)).rejects.toThrow(
                        "Unknown",
                    );
                    expect(unicasts()).toHaveLength(1);
                });
            });

            describe("Delivered but no ZCL response within the timeout", () => {
                it("resends normally with a fresh APS counter", async () => {
                    vi.useFakeTimers();

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, false);

                    await vi.advanceTimersByTimeAsync(1000);
                    expect(unicasts()).toHaveLength(2);
                    expect(unicasts()[1].flags.forceApsSeq).toBe(false);
                    expect(resolveZcl(DEVICE_NWK, 1, readRsp(10))).toBe(true);
                    await expect(promise).resolves.toMatchObject({clusterID: 0});
                });

                it("rejects with a timeout when the retry gets no response either", async () => {
                    vi.useFakeTimers();

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, false);
                    const settled = expect(promise).rejects.toThrow("Timeout after 1000ms");

                    await vi.advanceTimersByTimeAsync(2000);
                    await settled;
                    expect(unicasts()).toHaveLength(2);
                });
            });

            describe("With disableRecovery", () => {
                it("does not retry", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => unicastReply(5, SendStatus.NwkNoAck)(request, id));

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand(), 1000, false, true)).rejects.toThrow(
                        "delivery failed: NwkNoAck",
                    );
                    expect(unicasts()).toHaveLength(1);
                });

                it("stops waiting for the response of a failed send", async () => {
                    server.on(RequestCommand.SendUnicast, (request, id) => unicastReply(5, SendStatus.NwkNoAck)(request, id));

                    await expect(adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10), 1000, false, true)).rejects.toThrow(
                        "delivery failed: NwkNoAck",
                    );
                    expect(resolveZcl(DEVICE_NWK, 1, readRsp(10))).toBe(false);
                });
            });

            describe("With disableResponse", () => {
                it("resolves after the send confirm", async () => {
                    let requestId = 0;

                    server.on(RequestCommand.SendUnicast, (_request, id) => {
                        requestId = id;

                        return {frames: [okResponse(RequestCommand.SendUnicast, id, {apsSeq: 1})]};
                    });

                    const promise = adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(), 1000, true, false);

                    expect(await isPending(promise)).toBe(true);

                    server.notify(NotificationCommand.SendConfirm, {status: SendStatus.Success}, requestId);
                    server.notify(NotificationCommand.ApsAckConfirm, {status: SendStatus.Success}, requestId);

                    // no readRsp, but the default response is still awaited unless disabled: read has disableDefaultResponse false
                    expect(await isPending(promise)).toBe(true);
                    expect(
                        resolveZcl(
                            DEVICE_NWK,
                            1,
                            Zcl.Frame.create(
                                Zcl.FrameType.GLOBAL,
                                Zcl.Direction.SERVER_TO_CLIENT,
                                true,
                                undefined,
                                10,
                                "defaultRsp",
                                "genBasic",
                                {cmdId: 0, statusCode: 0},
                                {},
                            ),
                        ),
                    ).toBe(true);
                    await expect(promise).resolves.toMatchObject({clusterID: 0});
                });

                it("does not wait for any response when the default response is disabled too", async () => {
                    await expect(
                        adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, readAttr(10, true), 1000, true, false),
                    ).resolves.toBeUndefined();
                });
            });
        });

        describe("sendZclFrameToGroup / sendZclFrameToAll", () => {
            it("send groupcast and resolve on BroadcastConfirm", async () => {
                await adapter.sendZclFrameToGroup(0x0101, onCommand());
                await adapter.sendZclFrameToGroup(0x0102, onCommand(), 2, 0xc05e);

                expect(server.requestsOf(RequestCommand.SendGroupcast)).toStrictEqual([
                    {
                        command: RequestCommand.SendGroupcast,
                        groupId: 0x0101,
                        profileId: ZSpec.HA_PROFILE_ID,
                        clusterId: 6,
                        srcEp: 1,
                        radius: 30,
                        priority: 0,
                        asdu: onCommand().toBuffer(),
                    },
                    {
                        command: RequestCommand.SendGroupcast,
                        groupId: 0x0102,
                        profileId: 0xc05e,
                        clusterId: 6,
                        srcEp: 2,
                        radius: 30,
                        priority: 0,
                        asdu: onCommand().toBuffer(),
                    },
                ]);
            });

            it("send broadcast and resolve on BroadcastConfirm", async () => {
                await adapter.sendZclFrameToAll(242, onCommand(), 242, ZSpec.BroadcastAddress.RX_ON_WHEN_IDLE);
                await adapter.sendZclFrameToAll(1, onCommand(), 1, ZSpec.BroadcastAddress.SLEEPY, 0xc05e);
                await adapter.sendZclFrameToAll(1, onCommand(), 1, ZSpec.BroadcastAddress.DEFAULT);

                expect(broadcasts()).toStrictEqual([
                    {
                        command: RequestCommand.SendBroadcast,
                        destination: 0xfffd,
                        profileId: ZSpec.GP_PROFILE_ID,
                        clusterId: 6,
                        srcEp: 242,
                        dstEp: 242,
                        radius: 30,
                        priority: 0,
                        asdu: onCommand().toBuffer(),
                    },
                    expect.objectContaining({destination: 0xffff, profileId: 0xc05e, srcEp: 1, dstEp: 1, radius: 30}),
                    expect.objectContaining({destination: 0xfffc, profileId: ZSpec.HA_PROFILE_ID, radius: 30}),
                ]);
            });

            it("reject when the broadcast is not confirmed", async () => {
                server.on(RequestCommand.SendGroupcast, (_r, id) => ({
                    frames: [
                        okResponse(RequestCommand.SendGroupcast, id),
                        notificationFrame(NotificationCommand.BroadcastConfirm, {status: SendStatus.CcaFailure}, id),
                    ],
                }));

                await expect(adapter.sendZclFrameToGroup(0x0101, onCommand())).rejects.toThrow("delivery failed: CcaFailure");
            });
        });

        describe("waitFor", () => {
            it("resolves with a matching ZCL frame", async () => {
                const waiter = adapter.waitFor(DEVICE_NWK, 1, Zcl.FrameType.GLOBAL, Zcl.Direction.SERVER_TO_CLIENT, 10, 0, 1, undefined, 1000);

                expect(resolveZcl(DEVICE_NWK, 1, readRsp(10))).toBe(true);
                await expect(waiter.promise).resolves.toMatchObject({address: DEVICE_NWK, clusterID: 0});
            });

            it("cancel stops waiting", () => {
                const waiter = adapter.waitFor(DEVICE_NWK, 1, Zcl.FrameType.GLOBAL, Zcl.Direction.SERVER_TO_CLIENT, 10, 0, 1, undefined, 1000);

                waiter.cancel();

                expect(resolveZcl(DEVICE_NWK, 1, readRsp(10))).toBe(false);
            });
        });

        describe("InterPAN methods", () => {
            it("reject as not supported", async () => {
                await expect(adapter.setChannelInterPAN(11)).rejects.toThrow("not supported");
                await expect(adapter.sendZclFrameInterPANToIeeeAddr(onCommand(), DEVICE_IEEE)).rejects.toThrow("not supported");
                await expect(adapter.sendZclFrameInterPANBroadcast(onCommand(), 1000, true)).rejects.toThrow("not supported");
                await expect(adapter.restoreChannelInterPAN()).rejects.toThrow("not supported");
            });
        });
    });

    describe("inbound notifications", () => {
        const DEVICE_NWK = 0x4321;
        const DEVICE_IEEE = "0x00158d0000004321";
        const LUMI_IEEE = "0x04cf8c0000004321";

        const unicasts = () => server.requestsOf(RequestCommand.SendUnicast);
        /** Let the fake server, the client and the adapter's background sends run. */
        const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
        const debugMessages = (spy: {mock: {calls: unknown[][]}}): string[] =>
            spy.mock.calls.map(([message]) => (typeof message === "function" ? (message as () => string)() : (message as string)));

        const eui64Le = (address: string): Buffer => Buffer.from(address.slice(2), "hex").reverse();

        const aps = (overrides: Partial<ReceivedApsPayload> = {}): ReceivedApsPayload => ({
            source: DEVICE_NWK,
            destination: 0x0000,
            hasGroup: false,
            apsEncrypted: false,
            group: 0,
            profileId: ZSpec.HA_PROFILE_ID,
            clusterId: 6,
            srcEp: 1,
            dstEp: 1,
            lqi: 180,
            rssi: -60,
            data: Buffer.alloc(0),
            ...overrides,
        });
        const zdo = (clusterId: number, data: Buffer, overrides: Partial<ReceivedApsPayload> = {}): ReceivedApsPayload =>
            aps({profileId: Zdo.ZDO_PROFILE_ID, clusterId, srcEp: 0, dstEp: 0, data, ...overrides});

        /** A successful Node_Desc_rsp for `nwk`, or one with `status` only. */
        const nodeDescRsp = (seq: number, nwk: number, rxOnWhenIdle: boolean, status = Zdo.Status.SUCCESS): Buffer => {
            if (status !== Zdo.Status.SUCCESS) {
                return Buffer.from([seq, status]);
            }

            const payload = Buffer.alloc(17);

            payload.writeUInt8(seq, 0);
            payload.writeUInt8(status, 1);
            payload.writeUInt16LE(nwk, 2);
            payload.writeUInt8(0x02, 4); // end device
            payload.writeUInt8(0x40, 5); // 2.4 GHz
            payload.writeUInt8(0x80 | (rxOnWhenIdle ? 0x08 : 0x00), 6);
            payload.writeUInt16LE(0x1234, 7);
            payload.writeUInt8(0x50, 9);
            payload.writeUInt16LE(0x50, 10);
            payload.writeUInt16LE(0x0000, 12);
            payload.writeUInt16LE(0x50, 14);
            payload.writeUInt8(0, 16);

            return payload;
        };
        const deviceAnnounce = (seq: number, nwk: number, address: string, capabilities = 0x80): Buffer =>
            Buffer.concat([Buffer.from([seq, nwk & 0xff, nwk >> 8]), eui64Le(address), Buffer.from([capabilities])]);
        const readRsp = (tsn = 10): Zcl.Frame =>
            Zcl.Frame.create(
                Zcl.FrameType.GLOBAL,
                Zcl.Direction.SERVER_TO_CLIENT,
                true,
                undefined,
                tsn,
                "readRsp",
                "genBasic",
                [{attrId: 5, status: 0, dataType: Zcl.DataType.CHAR_STR, attrData: "lamp"}],
                {},
            );
        const joined = (overrides: Partial<DeviceJoinedPayload> = {}): DeviceJoinedPayload => ({
            nwk: DEVICE_NWK,
            ieee: DEVICE_IEEE,
            parent: 0x0000,
            flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router},
            ...overrides,
        });
        const left = (overrides: Partial<DeviceLeftPayload> = {}): DeviceLeftPayload => ({
            nwk: DEVICE_NWK,
            hasIeee: true,
            rejoin: false,
            hasRouterIeee: false,
            ieee: DEVICE_IEEE,
            reason: LeaveReason.Announced,
            router: 0xffff,
            routerIeee: "0x0000000000000000",
            ...overrides,
        });

        beforeEach(async () => {
            server.network = makeNetwork();
            server.started = true;
            await adapter.start();
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        describe("inbound ReceivedAps", () => {
            describe("ZCL frame", () => {
                it("emits zclPayload with cluster, endpoints, LQI and group/broadcast flags", () => {
                    const zclPayload = vi.fn();
                    const data = readRsp().toBuffer();

                    adapter.on("zclPayload", zclPayload);
                    server.notify(NotificationCommand.ReceivedAps, aps({clusterId: 0, srcEp: 3, dstEp: 1, data}));
                    server.notify(NotificationCommand.ReceivedAps, aps({clusterId: 0, destination: 0x0101, hasGroup: true, group: 0x0101, data}));
                    server.notify(NotificationCommand.ReceivedAps, aps({clusterId: 0, destination: 0xfffd, data}));

                    expect(zclPayload).toHaveBeenCalledTimes(3);
                    expect(zclPayload.mock.calls[0][0]).toStrictEqual({
                        clusterID: 0,
                        header: readRsp().header,
                        address: DEVICE_NWK,
                        data,
                        endpoint: 3,
                        linkquality: 180,
                        groupID: 0,
                        wasBroadcast: false,
                        destinationEndpoint: 1,
                    });
                    expect(zclPayload.mock.calls[1][0]).toMatchObject({groupID: 0x0101, wasBroadcast: false});
                    expect(zclPayload.mock.calls[2][0]).toMatchObject({groupID: 0, wasBroadcast: true});
                });

                it("resolves a matching waitress", async () => {
                    const waiter = adapter.waitFor(DEVICE_NWK, 1, Zcl.FrameType.GLOBAL, Zcl.Direction.SERVER_TO_CLIENT, 10, 0, 1, undefined, 1000);

                    server.notify(NotificationCommand.ReceivedAps, aps({clusterId: 0, data: readRsp(10).toBuffer()}));

                    await expect(waiter.promise).resolves.toMatchObject({address: DEVICE_NWK, clusterID: 0, endpoint: 1});
                });
            });

            describe("ZCL frame whose header does not parse", () => {
                it("logs and drops the frame", () => {
                    const debug = vi.spyOn(logger, "debug");

                    server.notify(NotificationCommand.ReceivedAps, aps({data: Buffer.from([0x18])}));

                    expect(debugMessages(debug)).toContainEqual(expect.stringMatching(/ZCL header.*dropped/));
                });

                it("emits nothing", () => {
                    const zclPayload = vi.fn();

                    adapter.on("zclPayload", zclPayload);
                    server.notify(NotificationCommand.ReceivedAps, aps({data: Buffer.from([0x18])}));

                    expect(zclPayload).not.toHaveBeenCalled();
                });

                it("does not throw", () => {
                    expect(() => server.notify(NotificationCommand.ReceivedAps, aps({data: Buffer.alloc(0)}))).not.toThrow();
                });
            });

            describe("ZDO response", () => {
                const activeEpRsp = Buffer.from([0x21, Zdo.Status.SUCCESS, DEVICE_NWK & 0xff, DEVICE_NWK >> 8, 1, 1]);

                it("emits zdoResponse", () => {
                    const zdoResponse = vi.fn();

                    adapter.on("zdoResponse", zdoResponse);
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, activeEpRsp));

                    expect(zdoResponse).toHaveBeenCalledWith(Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, [
                        Zdo.Status.SUCCESS,
                        {nwkAddress: DEVICE_NWK, endpointList: [1]},
                    ]);
                });

                it("resolves the matching ZDO waitress", async () => {
                    const promise = adapter.sendZdo(
                        DEVICE_IEEE,
                        DEVICE_NWK,
                        Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST,
                        Buffer.from([0x21, DEVICE_NWK & 0xff, DEVICE_NWK >> 8]),
                        false,
                    );

                    await settle();

                    const response = Buffer.from(activeEpRsp);

                    response[0] = unicasts()[0].asdu[0];
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, response));

                    await expect(promise).resolves.toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: DEVICE_NWK, endpointList: [1]}]);
                });
            });

            describe("NWK_addr response", () => {
                it("resolves the waitress of the request for that IEEE address", async () => {
                    const request = Zdo.Buffalo.buildRequest(true, Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, DEVICE_IEEE, false, 0);
                    const promise = adapter.sendZdo(DEVICE_IEEE, 0xfffd, Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request, false);
                    const response = Buffer.concat([
                        Buffer.from([request[0], Zdo.Status.SUCCESS]),
                        eui64Le(DEVICE_IEEE),
                        Buffer.from([DEVICE_NWK & 0xff, DEVICE_NWK >> 8]),
                    ]);

                    await settle();
                    // an error status carries no IEEE address: nothing to match
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE, Buffer.from([request[0], Zdo.Status.DEVICE_NOT_FOUND])),
                    );
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE, response));

                    await expect(promise).resolves.toMatchObject([Zdo.Status.SUCCESS, {eui64: DEVICE_IEEE, nwkAddress: DEVICE_NWK}]);
                });
            });

            describe("ZDO payload that does not parse", () => {
                it("logs and drops it", () => {
                    const zdoResponse = vi.fn();
                    const debug = vi.spyOn(logger, "debug");

                    adapter.on("zdoResponse", zdoResponse);
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, Buffer.from([1, Zdo.Status.SUCCESS])));

                    expect(zdoResponse).not.toHaveBeenCalled();
                    expect(debugMessages(debug)).toContainEqual(expect.stringMatching(/ZDO cluster 32770.*dropped/));
                });
            });

            describe("ZDO request to the coordinator (Node_Desc, Power_Desc, Active_EP, Simple_Desc, NWK_addr, IEEE_addr, Match_Desc)", () => {
                const requests: [string, Zdo.ClusterId, Buffer, Zdo.ClusterId][] = [
                    ["Node_Desc", Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0, 0]), Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE],
                    ["Power_Desc", Zdo.ClusterId.POWER_DESCRIPTOR_REQUEST, Buffer.from([2, 0, 0]), Zdo.ClusterId.POWER_DESCRIPTOR_RESPONSE],
                    ["Active_EP", Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, Buffer.from([3, 0, 0]), Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE],
                    ["Simple_Desc", Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, Buffer.from([4, 0, 0, 1]), Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE],
                    [
                        "NWK_addr",
                        Zdo.ClusterId.NETWORK_ADDRESS_REQUEST,
                        Buffer.concat([Buffer.from([5]), eui64Le(SERVER_IEEE), Buffer.from([0, 0])]),
                        Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE,
                    ],
                    ["IEEE_addr", Zdo.ClusterId.IEEE_ADDRESS_REQUEST, Buffer.from([6, 0, 0, 0, 0]), Zdo.ClusterId.IEEE_ADDRESS_RESPONSE],
                    // broadcast form: NWK address of interest 0xFFFD, HA profile, one input cluster (OTA), no output clusters
                    [
                        "Match_Desc",
                        Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST,
                        Buffer.from([7, 0xfd, 0xff, 0x04, 0x01, 1, 0x19, 0x00, 0]),
                        Zdo.ClusterId.MATCH_DESCRIPTORS_RESPONSE,
                    ],
                ];

                it.each(requests)(
                    "sends the matching response with the request's APS encryption (%s)",
                    async (_name, clusterId, request, responseId) => {
                        const destination = clusterId === Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST ? 0xfffd : 0x0000;

                        server.notify(NotificationCommand.ReceivedAps, zdo(clusterId, request, {destination, apsEncrypted: true}));
                        server.notify(NotificationCommand.ReceivedAps, zdo(clusterId, request, {destination, apsEncrypted: false}));
                        await settle();

                        const expected = buildCoordinatorZdoResponse(clusterId, Buffer.from(request), {
                            ieee: SERVER_IEEE,
                            children: makeChildren(0),
                            routes: [],
                            endpoints: COORDINATOR_ENDPOINTS,
                        });

                        expect(unicasts()).toHaveLength(2);
                        expect(unicasts()[0]).toMatchObject({
                            destination: DEVICE_NWK,
                            profileId: Zdo.ZDO_PROFILE_ID,
                            clusterId: responseId,
                            srcEp: 0,
                            dstEp: 0,
                            radius: 30,
                            asdu: expected?.payload,
                            flags: {apsEncryption: true},
                        });
                        expect(unicasts()[1].flags.apsEncryption).toBe(false);
                    },
                );
            });

            describe("Node_Desc request from a Xiaomi/Lumi OUI", () => {
                const manufacturerCode = (): number => {
                    const [status, descriptor] = Zdo.Buffalo.readResponse(true, Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, unicasts()[0].asdu);

                    expect(status).toBe(Zdo.Status.SUCCESS);

                    return (descriptor as ZdoTypes.NodeDescriptorResponse).manufacturerCode;
                };

                it("answers with manufacturer code 0x115F", async () => {
                    adapter["addresses"] = [{ieee: LUMI_IEEE, nwk: DEVICE_NWK}];

                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0, 0])));
                    await settle();

                    expect(manufacturerCode()).toBe(0x115f);
                });

                it("answers with manufacturer code 0x115F when known only as a child", async () => {
                    adapter["children"] = [{ieee: LUMI_IEEE, nwk: DEVICE_NWK, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}];

                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0, 0])));
                    await settle();

                    expect(manufacturerCode()).toBe(0x115f);
                });
            });

            describe("Mgmt_Lqi / Mgmt_Rtg request from a device (the stack answers these itself)", () => {
                it.each([
                    ["Mgmt_Lqi", Zdo.ClusterId.LQI_TABLE_REQUEST],
                    ["Mgmt_Rtg", Zdo.ClusterId.ROUTING_TABLE_REQUEST],
                ])("sends nothing and scans nothing (%s)", async (_name, clusterId) => {
                    const scansBefore =
                        server.requestsOf(RequestCommand.ScanChildren).length + server.requestsOf(RequestCommand.ScanRouteTable).length;

                    server.children = makeChildren(2);
                    server.notify(NotificationCommand.ReceivedAps, zdo(clusterId, Buffer.from([9, 0])));
                    await settle();

                    expect(unicasts()).toHaveLength(0);
                    expect(server.requestsOf(RequestCommand.ScanChildren).length + server.requestsOf(RequestCommand.ScanRouteTable).length).toBe(
                        scansBefore,
                    );
                });
            });

            describe("ZDO request to the coordinator that zdoServer does not answer", () => {
                it("sends nothing", async () => {
                    // NWK_addr_req for another device
                    const request = Buffer.concat([Buffer.from([5]), eui64Le(DEVICE_IEEE), Buffer.from([0, 0])]);

                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request));
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.BIND_REQUEST, Buffer.from([6])));
                    await settle();

                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("ZDO request about another device, to another device or truncated", () => {
                it("sends nothing", async () => {
                    // Node_Desc_req broadcast for another device's descriptor
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0x34, 0x12]), {destination: 0xfffd}),
                    );
                    // unicast to another node (not routed to us in practice)
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0, 0]), {destination: 0x1234}),
                    );
                    // no NWK address of interest
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1])));
                    await settle();

                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("Answer to a ZDO request that cannot be delivered", () => {
                it("logs at debug level and does not surface the error", async () => {
                    const debug = vi.spyOn(logger, "debug");

                    server.on(RequestCommand.SendUnicast, () => ({status: Status.NoRoute}));
                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.from([1, 0, 0])));
                    await settle();

                    expect(unicasts()).toHaveLength(1);
                    expect(debugMessages(debug)).toContainEqual(expect.stringMatching(/Answer to ZDO cluster 2 from 17185 failed/));
                });
            });

            describe("Device_annce", () => {
                it("emits zdoResponse", () => {
                    const zdoResponse = vi.fn();

                    adapter.on("zdoResponse", zdoResponse);
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.END_DEVICE_ANNOUNCE, deviceAnnounce(1, DEVICE_NWK, DEVICE_IEEE), {destination: 0xfffd}),
                    );

                    expect(zdoResponse).toHaveBeenCalledWith(Zdo.ClusterId.END_DEVICE_ANNOUNCE, [
                        Zdo.Status.SUCCESS,
                        expect.objectContaining({nwkAddress: DEVICE_NWK, eui64: DEVICE_IEEE}),
                    ]);
                    expect(unicasts()).toHaveLength(0);
                });
            });

            describe("Node_Desc response from a device", () => {
                it("records its rx-on-when-idle flag for later sends", async () => {
                    const onCommand = Zcl.Frame.create(
                        Zcl.FrameType.SPECIFIC,
                        Zcl.Direction.CLIENT_TO_SERVER,
                        true,
                        undefined,
                        11,
                        "on",
                        "genOnOff",
                        {},
                        {},
                    );

                    server.notify(NotificationCommand.ReceivedAps, zdo(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, nodeDescRsp(1, DEVICE_NWK, false)));
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, nodeDescRsp(2, 0x1234, true), {source: 0x1234}),
                    );

                    expect(adapter["rxOnWhenIdle"].get(DEVICE_NWK)).toBe(false);
                    expect(adapter["rxOnWhenIdle"].get(0x1234)).toBe(true);

                    await adapter.sendZclFrameToEndpoint(DEVICE_IEEE, DEVICE_NWK, 1, onCommand, 1000, false, false);

                    expect(unicasts()[0].flags.sleepyDestination).toBe(true);
                });
            });

            describe("Node_Desc response with an error status", () => {
                it("leaves the rx-on-when-idle flag as it was", () => {
                    adapter["rxOnWhenIdle"].set(DEVICE_NWK, true);

                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, nodeDescRsp(1, DEVICE_NWK, false, Zdo.Status.DEVICE_NOT_FOUND)),
                    );

                    expect(adapter["rxOnWhenIdle"].get(DEVICE_NWK)).toBe(true);
                });
            });
        });

        describe("inbound DeviceJoined", () => {
            describe("Router or rx-on device", () => {
                it("emits deviceJoined immediately", () => {
                    const deviceJoined = vi.fn();

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined());

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("Sleepy device", () => {
                it("emits deviceJoined after up to 5 s", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));

                    await vi.advanceTimersByTimeAsync(4999);
                    expect(deviceJoined).not.toHaveBeenCalled();

                    await vi.advanceTimersByTimeAsync(1);
                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("Sleepy device that announces within the delay", () => {
                it("emits deviceJoined once", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();
                    const annce = zdo(Zdo.ClusterId.END_DEVICE_ANNOUNCE, deviceAnnounce(1, DEVICE_NWK, DEVICE_IEEE), {destination: 0xfffd});

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    await vi.advanceTimersByTimeAsync(1000);
                    server.notify(NotificationCommand.ReceivedAps, annce);

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});

                    await vi.advanceTimersByTimeAsync(SLEEPY_JOIN_DELAY_MS);
                    server.notify(NotificationCommand.ReceivedAps, annce);

                    expect(deviceJoined).toHaveBeenCalledTimes(1);
                });
            });

            describe("Sleepy device, adapter stopped within the delay", () => {
                it("emits nothing", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    await adapter.stop();
                    await vi.advanceTimersByTimeAsync(SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).not.toHaveBeenCalled();
                });
            });

            describe("Any join", () => {
                it("records rx-on-when-idle and schedules a state save", () => {
                    const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));

                    expect(adapter["rxOnWhenIdle"].get(DEVICE_NWK)).toBe(false);
                    expect(adapter["children"]).toContainEqual({
                        ieee: DEVICE_IEEE,
                        nwk: DEVICE_NWK,
                        flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice},
                    });
                    expect(adapter["addresses"]).toContainEqual({ieee: DEVICE_IEEE, nwk: DEVICE_NWK});
                    expect(scheduleSave).toHaveBeenCalledTimes(1);
                    expect(scheduleSave.mock.calls[0][0]().children).toContainEqual(expect.objectContaining({ieee: DEVICE_IEEE}));
                });
            });

            describe("Known device rejoining under a new network address", () => {
                it("replaces its entries", () => {
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    server.notify(
                        NotificationCommand.DeviceJoined,
                        joined({nwk: 0x5555, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}),
                    );

                    expect(adapter["children"].filter((child) => child.ieee === DEVICE_IEEE)).toStrictEqual([
                        {ieee: DEVICE_IEEE, nwk: 0x5555, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}},
                    ]);
                    expect(adapter["addresses"].filter((entry) => entry.ieee === DEVICE_IEEE)).toStrictEqual([{ieee: DEVICE_IEEE, nwk: 0x5555}]);
                    expect(adapter["rxOnWhenIdle"].has(DEVICE_NWK)).toBe(false);
                    expect(adapter["rxOnWhenIdle"].get(0x5555)).toBe(false);
                });

                it("emits deviceJoined once, with the new address, when it was still held back", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();
                    const sleepy = {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice};

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: sleepy}));
                    await vi.advanceTimersByTimeAsync(1000);
                    server.notify(NotificationCommand.DeviceJoined, joined({nwk: 0x5555, flags: sleepy}));
                    await vi.advanceTimersByTimeAsync(2 * SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: 0x5555, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("Two joins under the same network address within the delay", () => {
                it("emits deviceJoined once for the same device", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();
                    const sleepy = {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice};

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: sleepy}));
                    await vi.advanceTimersByTimeAsync(1000);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: sleepy}));
                    await vi.advanceTimersByTimeAsync(2 * SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });

                it("emits deviceJoined only for the device that now holds the address", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();
                    const sleepy = {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice};

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: sleepy}));
                    server.notify(NotificationCommand.DeviceJoined, joined({ieee: ieee(0x77), flags: sleepy}));
                    await vi.advanceTimersByTimeAsync(SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: ieee(0x77)});
                });
            });

            describe("Device_annce arriving before DeviceJoined", () => {
                it("emits deviceJoined once", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.END_DEVICE_ANNOUNCE, deviceAnnounce(1, DEVICE_NWK, DEVICE_IEEE), {destination: 0xfffd}),
                    );
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    await vi.advanceTimersByTimeAsync(2 * SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("Known child missing from the address cache rejoining through a router", () => {
                it("keeps its rx-on-when-idle flag under the new address and no longer lists it as a child", () => {
                    adapter["addresses"] = [];
                    adapter["children"] = [{ieee: DEVICE_IEEE, nwk: DEVICE_NWK, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}];
                    adapter["rxOnWhenIdle"].set(DEVICE_NWK, false);

                    server.notify(
                        NotificationCommand.DeviceJoined,
                        joined({nwk: 0x5555, parent: 0x1234, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Unknown}}),
                    );

                    expect(adapter["rxOnWhenIdle"].get(0x5555)).toBe(false);
                    expect(adapter["rxOnWhenIdle"].has(DEVICE_NWK)).toBe(false);
                    expect(adapter["children"]).toStrictEqual([]);
                });
            });

            describe("Network address taken over from another device", () => {
                it("replaces the other device's entries", () => {
                    adapter["addresses"] = [{ieee: ieee(9), nwk: DEVICE_NWK}];
                    adapter["children"] = [{ieee: ieee(9), nwk: DEVICE_NWK, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router}}];

                    server.notify(NotificationCommand.DeviceJoined, joined());

                    expect(adapter["addresses"]).toStrictEqual([{ieee: DEVICE_IEEE, nwk: DEVICE_NWK}]);
                    expect(adapter["children"]).toStrictEqual([
                        {ieee: DEVICE_IEEE, nwk: DEVICE_NWK, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router}},
                    ]);
                });
            });

            describe("Join through a router of a device of unknown capability", () => {
                it("emits deviceJoined after up to 5 s, or at its Device_annce", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();
                    const unknown = {rxOnWhenIdle: true, deviceType: ChildDeviceType.Unknown};

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({parent: 0x1234, flags: unknown}));
                    server.notify(NotificationCommand.DeviceJoined, joined({nwk: 0x6666, ieee: ieee(0x66), parent: 0x1234, flags: unknown}));
                    server.notify(
                        NotificationCommand.ReceivedAps,
                        zdo(Zdo.ClusterId.END_DEVICE_ANNOUNCE, deviceAnnounce(1, 0x6666, ieee(0x66)), {source: 0x6666, destination: 0xfffd}),
                    );

                    expect(deviceJoined).toHaveBeenCalledExactlyOnceWith({networkAddress: 0x6666, ieeeAddr: ieee(0x66)});

                    await vi.advanceTimersByTimeAsync(4999);
                    expect(deviceJoined).toHaveBeenCalledTimes(1);

                    await vi.advanceTimersByTimeAsync(1);
                    expect(deviceJoined).toHaveBeenCalledTimes(2);
                    expect(deviceJoined).toHaveBeenLastCalledWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("Join through a router (capability unknown)", () => {
                it("records the address but not as a child, and keeps a known rx-on-when-idle flag", () => {
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    server.notify(
                        NotificationCommand.DeviceJoined,
                        joined({nwk: 0x5555, parent: 0x1234, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Unknown}}),
                    );
                    server.notify(
                        NotificationCommand.DeviceJoined,
                        joined({nwk: 0x6666, ieee: ieee(0x66), parent: 0x1234, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Unknown}}),
                    );

                    expect(adapter["children"].some((child) => child.ieee === DEVICE_IEEE || child.ieee === ieee(0x66))).toBe(false);
                    expect(adapter["addresses"]).toContainEqual({ieee: DEVICE_IEEE, nwk: 0x5555});
                    expect(adapter["addresses"]).toContainEqual({ieee: ieee(0x66), nwk: 0x6666});
                    expect(adapter["rxOnWhenIdle"].get(0x5555)).toBe(false);
                    expect(adapter["rxOnWhenIdle"].has(0x6666)).toBe(false);
                });
            });
        });

        describe("inbound DeviceLeft", () => {
            describe("Without rejoin", () => {
                it("emits deviceLeave", () => {
                    const deviceLeave = vi.fn();

                    adapter.on("deviceLeave", deviceLeave);
                    server.notify(NotificationCommand.DeviceLeft, left());

                    expect(deviceLeave).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("With a leave reason this client does not know", () => {
                it("emits deviceLeave", () => {
                    const deviceLeave = vi.fn();

                    adapter.on("deviceLeave", deviceLeave);
                    server.notify(NotificationCommand.DeviceLeft, left({reason: LeaveReason.Unknown}));

                    expect(deviceLeave).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK, ieeeAddr: DEVICE_IEEE});
                });
            });

            describe("With rejoin", () => {
                it("emits nothing", () => {
                    const deviceLeave = vi.fn();
                    const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                    adapter["children"] = [{ieee: DEVICE_IEEE, nwk: DEVICE_NWK, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router}}];
                    adapter.on("deviceLeave", deviceLeave);
                    server.notify(NotificationCommand.DeviceLeft, left({rejoin: true}));

                    expect(deviceLeave).not.toHaveBeenCalled();
                    expect(adapter["children"]).toHaveLength(1);
                    expect(scheduleSave).not.toHaveBeenCalled();
                });
            });

            describe("Without an IEEE address", () => {
                it("emits deviceLeave with the network address only", () => {
                    const deviceLeave = vi.fn();

                    adapter.on("deviceLeave", deviceLeave);
                    server.notify(NotificationCommand.DeviceLeft, left({hasIeee: false, ieee: "0x0000000000000000"}));

                    expect(deviceLeave).toHaveBeenCalledExactlyOnceWith({networkAddress: DEVICE_NWK});
                });
            });

            describe("For a known child", () => {
                it("removes it from the children and schedules a state save", () => {
                    const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                    server.notify(NotificationCommand.DeviceJoined, joined());
                    scheduleSave.mockClear();
                    server.notify(NotificationCommand.DeviceLeft, left());

                    expect(adapter["children"].some((child) => child.ieee === DEVICE_IEEE)).toBe(false);
                    expect(adapter["rxOnWhenIdle"].has(DEVICE_NWK)).toBe(false);
                    expect(scheduleSave).toHaveBeenCalledTimes(1);
                });
            });

            describe("Sleepy device that leaves within the join delay", () => {
                it("emits no deviceJoined, also when the leave carries no IEEE address", async () => {
                    vi.useFakeTimers();

                    const deviceJoined = vi.fn();

                    adapter.on("deviceJoined", deviceJoined);
                    server.notify(NotificationCommand.DeviceJoined, joined({flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}));
                    server.notify(
                        NotificationCommand.DeviceJoined,
                        joined({nwk: 0x6666, ieee: ieee(0x66), flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}}),
                    );
                    server.notify(NotificationCommand.DeviceLeft, left());
                    server.notify(NotificationCommand.DeviceLeft, left({nwk: 0x6666, hasIeee: false, ieee: "0x0000000000000000"}));
                    await vi.advanceTimersByTimeAsync(SLEEPY_JOIN_DELAY_MS);

                    expect(deviceJoined).not.toHaveBeenCalled();
                });
            });
        });

        describe("inbound FrameCounter / ApsFrameCounter / LinkKey", () => {
            it("updates the in-memory state and schedules a state save (FrameCounter)", () => {
                const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                server.notify(NotificationCommand.FrameCounter, {frameCounter: 123456});

                expect(adapter["networkState"]?.networkKeyTxCounter).toBe(123456);
                expect(scheduleSave).toHaveBeenCalledTimes(1);
                expect(scheduleSave.mock.calls[0][0]().network.networkKeyTxCounter).toBe(123456);
            });

            describe("Counter update arriving during start, before the network is known", () => {
                it("is dropped with a debug log, not an error", async () => {
                    await adapter.stop();
                    adapter = new TestAdapter(server, dir);

                    const debug = vi.spyOn(logger, "debug");
                    const error = vi.spyOn(logger, "error");

                    server.on(RequestCommand.GetNetworkInfo, (_request, _id, s) => {
                        s.notify(NotificationCommand.FrameCounter, {frameCounter: 1});
                        s.notify(NotificationCommand.ApsFrameCounter, {frameCounter: 2});

                        return {body: {state: makeNetwork(), keyCount: 0, started: true}};
                    });
                    await adapter.start();

                    expect(error).not.toHaveBeenCalled();
                    expect(debugMessages(debug).filter((message) => /before the network is known, dropped/.test(message))).toHaveLength(2);
                    expect(adapter["networkState"]?.networkKeyTxCounter).toBe(makeNetwork().networkKeyTxCounter);
                });
            });

            it("updates the in-memory state and schedules a state save (ApsFrameCounter)", () => {
                const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                server.notify(NotificationCommand.ApsFrameCounter, {frameCounter: 654321});

                expect(adapter["networkState"]?.apsFrameCounter).toBe(654321);
                expect(scheduleSave).toHaveBeenCalledTimes(1);
            });

            it("updates the in-memory state and schedules a state save (LinkKey)", () => {
                const scheduleSave = vi.spyOn(adapter["store"], "scheduleSave");

                adapter["keys"] = [
                    {key: Buffer.alloc(16, 1), txCounter: 10, rxCounter: 20, seq: 0, partnerIeee: ieee(1)},
                    {key: Buffer.alloc(16, 2), txCounter: 30, rxCounter: 40, seq: 0, partnerIeee: ieee(2)},
                ];

                // a new partner, a changed key and an unchanged key
                server.notify(NotificationCommand.LinkKey, {ieee: ieee(3), key: Buffer.alloc(16, 3)});
                server.notify(NotificationCommand.LinkKey, {ieee: ieee(1), key: Buffer.alloc(16, 9)});
                server.notify(NotificationCommand.LinkKey, {ieee: ieee(2), key: Buffer.alloc(16, 2)});

                expect(adapter["keys"]).toStrictEqual([
                    {key: Buffer.alloc(16, 9), txCounter: 0, rxCounter: 0, seq: 0, partnerIeee: ieee(1)},
                    {key: Buffer.alloc(16, 2), txCounter: 30, rxCounter: 40, seq: 0, partnerIeee: ieee(2)},
                    {key: Buffer.alloc(16, 3), txCounter: 0, rxCounter: 0, seq: 0, partnerIeee: ieee(3)},
                ]);
                expect(scheduleSave).toHaveBeenCalledTimes(3);
            });
        });

        describe("inbound ReceivedGpdf / RouteRecord / ApsDecryptFailure / LastReset", () => {
            const notifications: [string, () => void][] = [
                [
                    "ReceivedGpdf",
                    () =>
                        server.notify(NotificationCommand.ReceivedGpdf, {
                            macSequenceNumber: 1,
                            hasSourceIeee: false,
                            sourceIeee: "0x0000000000000000",
                            lqi: 100,
                            rssi: -70,
                            data: Buffer.from([1, 2, 3]),
                        }),
                ],
                ["RouteRecord", () => server.notify(NotificationCommand.RouteRecord, {destination: DEVICE_NWK, relays: [0x1234]})],
                [
                    "ApsDecryptFailure",
                    () =>
                        server.notify(NotificationCommand.ApsDecryptFailure, {
                            source: DEVICE_NWK,
                            sourceIeee: DEVICE_IEEE,
                            frameCounter: 5,
                            keyId: KeyId.Data,
                        }),
                ],
                ["LastReset", () => server.notify(NotificationCommand.LastReset, {message: "watchdog"})],
            ];

            it.each(notifications)("logs at debug level and emits nothing (%s)", (name, notify) => {
                const debug = vi.spyOn(logger, "debug");
                const emit = vi.spyOn(adapter, "emit");

                notify();

                expect(debugMessages(debug)).toContainEqual(expect.stringContaining(name));
                expect(emit).not.toHaveBeenCalled();
            });
        });

        describe("A notification whose handling fails", () => {
            it("logs the error and does not throw into the client", () => {
                const error = vi.spyOn(logger, "error").mockImplementation(() => {});

                adapter.on("deviceJoined", () => {
                    throw new Error("listener failed");
                });

                expect(() => server.notify(NotificationCommand.DeviceJoined, joined())).not.toThrow();
                expect(error).toHaveBeenCalledWith(expect.stringContaining("listener failed"), "zh:ziggurat");
            });
        });

        describe("link loss", () => {
            it("emits disconnected once", () => {
                const disconnected = vi.fn();

                adapter.on("disconnected", disconnected);
                server.transport.drop();
                server.transport.drop();

                expect(disconnected).toHaveBeenCalledTimes(1);
            });
        });

        describe("link loss after stop", () => {
            it("emits nothing", async () => {
                const disconnected = vi.fn();

                adapter.on("disconnected", disconnected);
                await adapter.stop();
                server.transport.drop();

                expect(disconnected).not.toHaveBeenCalled();
            });
        });
    });
});
