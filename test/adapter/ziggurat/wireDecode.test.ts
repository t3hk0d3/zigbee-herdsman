import {describe, expect, it} from "vitest";
import {
    FrameType,
    KeyId,
    LeaveReason,
    MAX_REQUEST_ID,
    NotificationCommand,
    RequestCommand,
    SendStatus,
    Status,
} from "../../../src/adapter/ziggurat/driver/wire";
import {decodeFrame, ZigguratDecodeError} from "../../../src/adapter/ziggurat/driver/wireDecode";
import {FIXTURE, revive} from "./wireFixture";

const RESPONSE_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "response");
const EVENT_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "event");
const NOTIFICATION_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "notification");
const REQUEST_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "request");
const DECODABLE_VECTORS = [...RESPONSE_VECTORS, ...EVENT_VECTORS, ...NOTIFICATION_VECTORS];

/** Build a frame by hand: header (command, then `requestId << 2 | frameType` little-endian) followed by `payloadHex`. */
function frame(command: number, frameType: FrameType, requestId: number, payloadHex = ""): Buffer {
    const header = Buffer.alloc(3);
    header.writeUInt8(command, 0);
    header.writeUInt16LE((requestId << 2) | frameType, 1);

    return Buffer.concat([header, Buffer.from(payloadHex, "hex")]);
}

describe("ZigguratWire", () => {
    describe("decodeFrame", () => {
        describe("For every response, event and notification kind", () => {
            it("has a reference vector", () => {
                const events = new Set(EVENT_VECTORS.map((vector) => vector.fields.command));
                const notifications = new Set(NOTIFICATION_VECTORS.map((vector) => vector.fields.command));
                const responseBodies = new Set(RESPONSE_VECTORS.filter((vector) => vector.fields.body).map((vector) => vector.fields.command));

                expect([...events].sort()).toStrictEqual([
                    RequestCommand.ScanKeyTable,
                    RequestCommand.ScanChildren,
                    RequestCommand.ScanAddressCache,
                    RequestCommand.ScanRouteTable,
                    RequestCommand.EnergyScan,
                    RequestCommand.NetworkScan,
                    RequestCommand.PacketCapture,
                ]);
                expect([...notifications].sort()).toStrictEqual(
                    Object.values(NotificationCommand)
                        .filter((value): value is number => typeof value === "number")
                        .sort(),
                );
                expect([...responseBodies].sort()).toStrictEqual(
                    [
                        RequestCommand.GetFirmwareInfo,
                        RequestCommand.GetHwAddress,
                        RequestCommand.ScanChildren,
                        RequestCommand.SendUnicast,
                        RequestCommand.CancelRequest,
                        RequestCommand.GetNetworkInfo,
                    ].sort((a, b) => a - b),
                );
            });

            it.each(DECODABLE_VECTORS)("returns the frame of the reference vector: $name", (vector) => {
                expect(decodeFrame(Buffer.from(vector.hex, "hex"))).toStrictEqual(revive(vector.fields));
            });

            it.each(DECODABLE_VECTORS)("ignores bytes after the payload: $name", (vector) => {
                const data = Buffer.concat([Buffer.from(vector.hex, "hex"), Buffer.from("deadbeef", "hex")]);

                expect(decodeFrame(data)).toStrictEqual(revive(vector.fields));
            });

            it.each(DECODABLE_VECTORS)("throws ZigguratDecodeError for every truncation: $name", (vector) => {
                const data = Buffer.from(vector.hex, "hex");

                for (let length = 0; length < data.length; length++) {
                    expect(() => decodeFrame(data.subarray(0, length))).toThrow(ZigguratDecodeError);
                }
            });

            it("does not alias the received buffer", () => {
                const data = Buffer.from(FIXTURE.vectors.find((vector) => vector.name === "notification/LinkKey")!.hex, "hex");
                const decoded = decodeFrame(data);
                data.fill(0);

                expect(decoded).toMatchObject({body: {key: Buffer.from("9192939495969798999a9b9c9d9e9fa0", "hex")}});
            });
        });

        describe("With the highest request id", () => {
            it("decodes it from the 14 bits of the header", () => {
                expect(decodeFrame(frame(RequestCommand.Reset, FrameType.Response, MAX_REQUEST_ID, "00"))).toStrictEqual({
                    frameType: FrameType.Response,
                    command: RequestCommand.Reset,
                    requestId: MAX_REQUEST_ID,
                    status: Status.Ok,
                });
            });
        });

        describe("For a response with a status other than OK", () => {
            it("carries the status and no body, ignoring a tail the codec does not know", () => {
                expect(decodeFrame(frame(RequestCommand.GetNetworkInfo, FrameType.Response, 7, "10aabb"))).toStrictEqual({
                    frameType: FrameType.Response,
                    command: RequestCommand.GetNetworkInfo,
                    requestId: 7,
                    status: Status.NotConfigured,
                });
            });
        });

        describe("For a RATE_LIMITED response", () => {
            it("carries the retry delay in milliseconds", () => {
                expect(decodeFrame(frame(RequestCommand.SendBroadcast, FrameType.Response, 8, "20e8030000"))).toStrictEqual({
                    frameType: FrameType.Response,
                    command: RequestCommand.SendBroadcast,
                    requestId: 8,
                    status: Status.RateLimited,
                    retryInMs: 1000,
                });
            });

            it("throws ZigguratDecodeError when the retry delay is cut short", () => {
                expect(() => decodeFrame(frame(RequestCommand.SendBroadcast, FrameType.Response, 8, "20e80300"))).toThrow(ZigguratDecodeError);
            });
        });

        describe("For a response with a status byte this codec does not know", () => {
            it.each([0x7f, 0xff])("reports Status.Unknown as a generic failure without a body: 0x%s", (status) => {
                expect(decodeFrame(frame(RequestCommand.SendUnicast, FrameType.Response, 9, `${status.toString(16)}0102`))).toStrictEqual({
                    frameType: FrameType.Response,
                    command: RequestCommand.SendUnicast,
                    requestId: 9,
                    status: Status.Unknown,
                });
            });
        });

        describe("For an OK response to a table scan", () => {
            it.each([RequestCommand.ScanKeyTable, RequestCommand.ScanChildren, RequestCommand.ScanAddressCache, RequestCommand.ScanRouteTable])(
                "carries the number of streamed events: command %i",
                (command) => {
                    expect(decodeFrame(frame(command, FrameType.Response, 11, "000300"))).toStrictEqual({
                        frameType: FrameType.Response,
                        command,
                        requestId: 11,
                        status: Status.Ok,
                        body: {count: 3},
                    });
                },
            );
        });

        describe("For an OK response whose command has no body", () => {
            it.each([RequestCommand.Reset, RequestCommand.SendBroadcast, RequestCommand.EnergyScan, RequestCommand.PacketCaptureChannel])(
                "returns the status alone, even with trailing bytes: command 0x%s",
                (command) => {
                    expect(decodeFrame(frame(command, FrameType.Response, 10, "00ff"))).toStrictEqual({
                        frameType: FrameType.Response,
                        command,
                        requestId: 10,
                        status: Status.Ok,
                    });
                },
            );
        });

        describe("For a response to an unknown request command", () => {
            it("throws ZigguratDecodeError naming the command byte", () => {
                expect(() => decodeFrame(frame(0x7e, FrameType.Response, 1, "00"))).toThrow(ZigguratDecodeError);
                expect(() => decodeFrame(frame(0x7e, FrameType.Response, 1, "00"))).toThrow(/0x7e/);
            });
        });

        describe("For an event whose command streams no events", () => {
            it("throws ZigguratDecodeError naming the command byte", () => {
                expect(() => decodeFrame(frame(RequestCommand.Reset, FrameType.Event, 1, "00"))).toThrow(ZigguratDecodeError);
                expect(() => decodeFrame(frame(0x7e, FrameType.Event, 1, "00"))).toThrow(/0x7e/);
            });
        });

        describe("For a REQUEST frame type (never sent by a server)", () => {
            it.each(REQUEST_VECTORS.slice(0, 3))("throws ZigguratDecodeError: $name", (vector) => {
                expect(() => decodeFrame(Buffer.from(vector.hex, "hex"))).toThrow(ZigguratDecodeError);
            });
        });

        describe("For an unknown notification command", () => {
            it("throws ZigguratDecodeError naming the command byte", () => {
                expect(() => decodeFrame(frame(0x7f, FrameType.Notification, 0, "00"))).toThrow(ZigguratDecodeError);
                expect(() => decodeFrame(frame(0x7f, FrameType.Notification, 0, "00"))).toThrow(/0x7f/);
            });
        });

        describe("For a value outside an enum a newer server may extend", () => {
            it.each([NotificationCommand.SendConfirm, NotificationCommand.ApsAckConfirm, NotificationCommand.BroadcastConfirm])(
                "reports an unknown send status as SendStatus.Unknown: command %i",
                (command) => {
                    expect(decodeFrame(frame(command, FrameType.Notification, 5, "63"))).toStrictEqual({
                        frameType: FrameType.Notification,
                        command,
                        requestId: 5,
                        body: {status: SendStatus.Unknown},
                    });
                },
            );

            it("reports an unknown leave reason as LeaveReason.Unknown", () => {
                const payload = `3412${"01"}${"0102030405060708"}${"63"}${"0000"}${"00".repeat(8)}`;
                const decoded = decodeFrame(frame(NotificationCommand.DeviceLeft, FrameType.Notification, 0, payload));

                expect(decoded).toMatchObject({command: NotificationCommand.DeviceLeft, body: {nwk: 0x1234, reason: LeaveReason.Unknown}});
            });

            it("reports an unknown key id as KeyId.Unknown", () => {
                const payload = `3412${"0102030405060708"}${"01000000"}${"63"}`;
                const decoded = decodeFrame(frame(NotificationCommand.ApsDecryptFailure, FrameType.Notification, 0, payload));

                expect(decoded).toMatchObject({command: NotificationCommand.ApsDecryptFailure, body: {source: 0x1234, keyId: KeyId.Unknown}});
            });
        });

        describe("For a value outside an enum the payload uses", () => {
            it("throws ZigguratDecodeError for a child device type", () => {
                expect(() =>
                    decodeFrame(frame(NotificationCommand.DeviceJoined, FrameType.Notification, 0, `0180${"00".repeat(8)}0280${"06"}`)),
                ).toThrow(ZigguratDecodeError);
            });
        });

        describe("For an empty buffer", () => {
            it("throws ZigguratDecodeError", () => {
                expect(() => decodeFrame(Buffer.alloc(0))).toThrow(ZigguratDecodeError);
            });
        });
    });
});
