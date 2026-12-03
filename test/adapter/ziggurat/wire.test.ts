import {describe, expect, it} from "vitest";
import {
    ChildDeviceType,
    encodeRequest,
    FrameType,
    GpdfTargetKind,
    MAX_FRAME_SIZE,
    NodeRole,
    PROTOCOL_VERSION,
    type Request,
    RequestCommand,
    RouteControl,
} from "../../../src/adapter/ziggurat/driver/wire";
import {FIXTURE, revive} from "./wireFixture";

const REQUEST_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "request");

/** The SendUnicast frame minus its asdu has this many bytes (header 3, fixed fields 21, asdu length 2). */
const SEND_UNICAST_OVERHEAD = 26;

function sendUnicast(asduLength: number): Request {
    return {
        command: RequestCommand.SendUnicast,
        flags: {hasEui64: true, apsAck: true, apsEncryption: false, sleepyDestination: false, forceApsSeq: false},
        destination: 0x1234,
        destinationEui64: "0x00124b0012345678",
        profileId: 0x0104,
        clusterId: 0x0006,
        srcEp: 1,
        dstEp: 1,
        apsSeq: 0,
        radius: 30,
        priority: 0,
        route: RouteControl.StackDecides,
        asdu: Buffer.alloc(asduLength, 0xaa),
    };
}

describe("ZigguratWire", () => {
    it("is generated from protocol version 2 of a pinned upstream commit", () => {
        expect(PROTOCOL_VERSION).toBe(2);
        expect(FIXTURE.protocolVersion).toBe(PROTOCOL_VERSION);
        expect(FIXTURE.zigguratCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(MAX_FRAME_SIZE).toBe(512);
    });

    describe("encodeRequest", () => {
        describe("For every request command", () => {
            it("has a reference vector", () => {
                const covered = new Set(REQUEST_VECTORS.map((vector) => vector.fields.request.command));
                const commands = Object.values(RequestCommand).filter((value): value is number => typeof value === "number");

                expect(commands.length).toBeGreaterThan(0);
                expect([...covered].sort()).toStrictEqual(commands.sort());
            });

            it.each(REQUEST_VECTORS)("writes the 3-byte header with command, request id and REQUEST frame type: $name", (vector) => {
                const {requestId, request} = revive(vector.fields);
                const frame = encodeRequest(requestId, request);

                expect(frame[0]).toStrictEqual(request.command);
                expect(frame.readUInt16LE(1)).toStrictEqual((requestId << 2) | FrameType.Request);
            });

            it.each(REQUEST_VECTORS)("writes the payload byte-identical to wire.rs for a reference vector: $name", (vector) => {
                const {requestId, request} = revive(vector.fields);

                expect(encodeRequest(requestId, request).toString("hex")).toStrictEqual(vector.hex);
            });
        });

        describe("With SendUnicast force_aps_seq set", () => {
            const vector = REQUEST_VECTORS.find((entry) => entry.name.includes("force_aps_seq"));

            it("sets bit 4 of the flags byte and writes aps_seq", () => {
                expect(vector).toBeDefined();

                const {requestId, request} = revive(vector?.fields);
                const frame = encodeRequest(requestId, request);

                expect(request.flags.forceApsSeq).toStrictEqual(true);
                // flags is the first payload byte, aps_seq follows destination, EUI64, profile, cluster and both endpoints
                expect(frame[3] & 0b0001_0000).toStrictEqual(0b0001_0000);
                expect(frame[3 + 1 + 2 + 8 + 2 + 2 + 1 + 1]).toStrictEqual(0x77);
            });

            it("leaves bit 4 clear when it is not set", () => {
                const frame = encodeRequest(1, sendUnicast(0));

                expect(frame[3] & 0b0001_0000).toStrictEqual(0);
            });
        });

        describe("With a payload that would exceed 512 bytes", () => {
            it("throws a 'payload too large' error", () => {
                expect(() => encodeRequest(1, sendUnicast(MAX_FRAME_SIZE - SEND_UNICAST_OVERHEAD + 1))).toThrow(/payload too large/);
            });

            it("produces no buffer", () => {
                let frame: Buffer | undefined;

                try {
                    frame = encodeRequest(1, sendUnicast(MAX_FRAME_SIZE));
                } catch {
                    // expected
                }

                expect(frame).toBeUndefined();
            });

            it("accepts a frame of exactly 512 bytes", () => {
                const frame = encodeRequest(1, sendUnicast(MAX_FRAME_SIZE - SEND_UNICAST_OVERHEAD));

                expect(frame).toHaveLength(MAX_FRAME_SIZE);
            });

            it("rejects overruns in list payloads too", () => {
                const entries = Array.from({length: 20}, () => ({
                    key: Buffer.alloc(16),
                    txCounter: 1,
                    rxCounter: 2,
                    seq: 3,
                    partnerIeee: "0x00124b0012345678" as const,
                }));

                expect(() => encodeRequest(1, {command: RequestCommand.LoadKeyTable, entries})).toThrow(/payload too large/);
                expect(() =>
                    encodeRequest(1, {
                        command: RequestCommand.SetManufacturerCodes,
                        entries: Array.from({length: 255}, () => ({prefix: Buffer.alloc(8), code: 1})),
                    }),
                ).toThrow(/payload too large/);
            });
        });

        describe("With a request id of 0 or above 0x3FFF", () => {
            it.each([0, 0x4000, 0xffff, -1])("throws a range error for %i", (requestId) => {
                expect(() => encodeRequest(requestId, {command: RequestCommand.GetFirmwareInfo})).toThrow(RangeError);
            });

            it("accepts the largest id", () => {
                expect(encodeRequest(0x3fff, {command: RequestCommand.GetFirmwareInfo}).toString("hex")).toStrictEqual("01fcff");
            });
        });

        describe("With a value that does not fit its bit field", () => {
            it("throws a range error for a Configure depth above 15", () => {
                const configure = REQUEST_VECTORS.find((entry) => entry.name === "request/Configure");
                const {request} = revive(configure?.fields);

                expect(() => encodeRequest(1, {...request, depth: 16, role: NodeRole.Router})).toThrow(RangeError);
            });

            it("throws a range error for an AddEndpoint device version above 15", () => {
                expect(() =>
                    encodeRequest(1, {
                        command: RequestCommand.AddEndpoint,
                        endpoint: 1,
                        profileId: 0x0104,
                        deviceId: 0,
                        deviceVersion: 16,
                        inputClusters: [],
                        outputClusters: [],
                    }),
                ).toThrow(RangeError);
            });
        });

        describe("With a Configure for a coordinator", () => {
            it("packs source_routing in bit 0 and depth in bits 1-4 of the second payload byte", () => {
                const configure = REQUEST_VECTORS.find((entry) => entry.name === "request/Configure");
                const {request} = revive(configure?.fields);
                const router = encodeRequest(1, request);
                const coordinator = encodeRequest(1, {...request, role: NodeRole.Coordinator, sourceRouting: false, depth: 0});

                expect(router[4]).toStrictEqual(0b0001011); // depth 5, source routing on
                expect(coordinator[4]).toStrictEqual(0);
                expect(coordinator.subarray(5)).toStrictEqual(router.subarray(5));
            });
        });

        describe("With a Green Power target", () => {
            it("writes only the fields its target kind carries", () => {
                const base = {command: RequestCommand.SendGpdf as const, channel: 11, lifetimeMs: 1, commandId: 2, payload: Buffer.from([3])};
                const srcId = encodeRequest(1, {...base, target: GpdfTargetKind.SrcId, srcId: 5});
                const ieee = encodeRequest(1, {...base, target: GpdfTargetKind.Ieee, gpdIeee: "0x00124b0012345678", endpoint: 1});
                const maintenance = encodeRequest(1, {...base, target: GpdfTargetKind.Maintenance});

                expect(srcId).toHaveLength(3 + 1 + 4 + 1 + 4 + 1 + 1 + 1);
                expect(ieee).toHaveLength(3 + 1 + 8 + 1 + 1 + 4 + 1 + 1 + 1);
                expect(maintenance).toHaveLength(3 + 1 + 1 + 4 + 1 + 1 + 1);
            });
        });

        describe("With a child of an unknown device type", () => {
            it("packs rx_on_when_idle in bit 0 and the device type in bits 1-2", () => {
                const frame = encodeRequest(1, {
                    command: RequestCommand.LoadChildren,
                    entries: [{ieee: "0x00124b0012345678", nwk: 1, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.EndDevice}}],
                });

                expect(frame[frame.length - 1]).toStrictEqual(0b101);
            });
        });
    });
});
