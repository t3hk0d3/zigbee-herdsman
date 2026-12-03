import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
    CONFIRM_TIMEOUT_MS,
    HANDSHAKE_TIMEOUT_MS,
    HEARTBEAT_INTERVAL_MS,
    MAX_CONCURRENT_SENDS,
    REQUEST_TIMEOUT_MS,
    ZigguratClient,
    type ZigguratClientEventMap,
} from "../../../src/adapter/ziggurat/driver/client";
import {ZigguratDeliveryError, ZigguratDisconnectedError, ZigguratStatusError} from "../../../src/adapter/ziggurat/driver/errors";
import {
    ChildDeviceType,
    type ChildEntry,
    encodeRequest,
    FrameType,
    MAX_REQUEST_ID,
    NotificationCommand,
    RequestCommand,
    RouteControl,
    type SendBroadcastPayload,
    type SendGroupcastPayload,
    SendStatus,
    type SendUnicastPayload,
    Status,
} from "../../../src/adapter/ziggurat/driver/wire";
import {logger} from "../../../src/utils/logger";
import {
    encodeServerFrame,
    eventFrame,
    FakeTransport,
    helloFrame,
    notificationFrame,
    okResponse,
    requestHeader,
    statusResponse,
} from "./fakeTransport";
import {FIXTURE, revive} from "./wireFixture";

const NS = "zh:ziggurat:client";

const CHILD_A: ChildEntry = {ieee: "0x0102030405060708", nwk: 0x1001, flags: {rxOnWhenIdle: true, deviceType: ChildDeviceType.Router}};
const CHILD_B: ChildEntry = {ieee: "0x1112131415161718", nwk: 0x1002, flags: {rxOnWhenIdle: false, deviceType: ChildDeviceType.EndDevice}};

const UNICAST: SendUnicastPayload = {
    flags: {hasEui64: false, apsAck: false, apsEncryption: false, sleepyDestination: false, forceApsSeq: false},
    destination: 0x1234,
    destinationEui64: "0x0000000000000000",
    profileId: 0x0104,
    clusterId: 0x0006,
    srcEp: 1,
    dstEp: 1,
    apsSeq: 0,
    radius: 30,
    priority: 0,
    asdu: Buffer.from("011000", "hex"),
    route: RouteControl.StackDecides,
};
const UNICAST_ACKED: SendUnicastPayload = {...UNICAST, flags: {...UNICAST.flags, apsAck: true}};
const BROADCAST: SendBroadcastPayload = {
    destination: 0xfffc,
    profileId: 0,
    clusterId: 0x0036,
    srcEp: 0,
    dstEp: 0,
    radius: 30,
    priority: 0,
    asdu: Buffer.from("01fe01", "hex"),
};
const GROUPCAST: SendGroupcastPayload = {
    groupId: 0x0001,
    profileId: 0x0104,
    clusterId: 0x0006,
    srcEp: 1,
    radius: 30,
    priority: 0,
    asdu: Buffer.from("011001", "hex"),
};

describe("FakeTransport server frames", () => {
    it.each(FIXTURE.vectors.filter((vector) => vector.kind !== "request").map((vector) => [vector.name, vector] as const))(
        "encodes %s like the reference",
        (_name, vector) => {
            expect(encodeServerFrame(revive(vector.fields)).toString("hex")).toBe(vector.hex);
        },
    );

    it("refuses to encode Status.Unknown", () => {
        expect(() => statusResponse(RequestCommand.Reset, 1, Status.Unknown)).toThrow("no wire value");
    });

    it("refuses a body for a command without one", () => {
        expect(() => okResponse(RequestCommand.Reset, 1, {count: 1})).toThrow("No response body");
    });

    it("writes 0 when RATE_LIMITED has no retry time", () => {
        expect(statusResponse(RequestCommand.SendUnicast, 1, Status.RateLimited).toString("hex")).toBe("30050020" + "00000000");
    });
});

describe("FakeTransport", () => {
    it("refuses to send before it is open", () => {
        expect(() => new FakeTransport().send(Buffer.alloc(3))).toThrow("Not connected");
    });

    it("has no last request before anything is sent", () => {
        expect(() => new FakeTransport().lastRequest()).toThrow("Nothing sent");
    });

    it("emits close only once when closed twice", async () => {
        const transport = new FakeTransport();
        const close = vi.fn();

        transport.on("close", close);
        await transport.open();
        await transport.close();
        await transport.close();

        expect(close).toHaveBeenCalledTimes(1);
    });
});

describe("ZigguratClient", () => {
    let transport: FakeTransport;
    let client: ZigguratClient;
    let disconnected: ReturnType<typeof vi.fn<(...args: ZigguratClientEventMap["disconnected"]) => void>>;
    let notification: ReturnType<typeof vi.fn<(...args: ZigguratClientEventMap["notification"]) => void>>;

    /** Keep a promise that is expected to reject from being reported as unhandled; the test checks it later. */
    const settle = <T>(promise: Promise<T>): Promise<T> => {
        promise.catch(() => {});

        return promise;
    };

    const connect = async (configured = false): Promise<void> => {
        const promise = client.connect();

        await vi.advanceTimersByTimeAsync(0);
        transport.receive(helloFrame(configured));
        await promise;
    };

    /** Let the client run until it has sent its frame. */
    const flush = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(0);
    };

    beforeEach(() => {
        vi.useFakeTimers();
        transport = new FakeTransport();
        client = new ZigguratClient(transport);
        disconnected = vi.fn();
        notification = vi.fn();
        client.on("disconnected", disconnected);
        client.on("notification", notification);
    });

    afterEach(async () => {
        await client.close();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe("constants", () => {
        it("uses the agreed timeouts", () => {
            expect([HANDSHAKE_TIMEOUT_MS, REQUEST_TIMEOUT_MS, HEARTBEAT_INTERVAL_MS]).toStrictEqual([5000, 15000, 15000]);
        });

        it("uses the agreed send limits", () => {
            expect([CONFIRM_TIMEOUT_MS, MAX_CONCURRENT_SENDS]).toStrictEqual([30000, 128]);
        });
    });

    describe("errors", () => {
        it("names the status and command of a ZigguratStatusError", () => {
            const error = new ZigguratStatusError(RequestCommand.SendUnicast, Status.RateLimited, 1500);

            expect(error).toMatchObject({name: "ZigguratStatusError", status: Status.RateLimited, retryInMs: 1500});
            expect(error.message).toBe("Ziggurat SendUnicast failed: RateLimited (retry in 1500 ms)");
        });

        it("names the send status of a ZigguratDeliveryError", () => {
            const error = new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.NwkNoAck);

            expect(error).toMatchObject({name: "ZigguratDeliveryError", sendStatus: SendStatus.NwkNoAck});
            expect(error.message).toBe("Ziggurat SendUnicast delivery failed: NwkNoAck");
            expect(error.apsSeq).toBeUndefined();
        });

        it("keeps the APS counter of a ZigguratDeliveryError", () => {
            const error = new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.ApsAckTimeout, 12);

            expect(error).toMatchObject({sendStatus: SendStatus.ApsAckTimeout, apsSeq: 12});
            expect(error.message).toBe("Ziggurat SendUnicast delivery failed: ApsAckTimeout");
        });

        it("gives ZigguratDisconnectedError a default message", () => {
            expect(new ZigguratDisconnectedError()).toMatchObject({name: "ZigguratDisconnectedError", message: "Ziggurat link lost"});
        });
    });

    describe("handshake", () => {
        describe("On Hello with protocol_version 2", () => {
            it("resolves with the configured flag", async () => {
                const promise = client.connect();

                await flush();
                transport.receive(helloFrame(true));

                await expect(promise).resolves.toStrictEqual({protocolVersion: 2, configured: true});
            });

            it("opens the transport", async () => {
                await connect();

                expect(transport.openCalls).toBe(1);
            });

            it("does not emit the Hello as a notification", async () => {
                await connect();

                expect(notification).not.toHaveBeenCalled();
            });

            it("does not time out afterwards", async () => {
                await connect();
                await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS * 2);

                expect(transport.closeCalls).toBe(0);
                expect(disconnected).not.toHaveBeenCalled();
            });
        });

        describe("On Hello with another protocol version", () => {
            it("rejects start with an unsupported-version error", async () => {
                const promise = settle(client.connect());

                await flush();
                transport.receive(helloFrame(false, 3));

                await expect(promise).rejects.toThrow("Unsupported Ziggurat protocol version 3 (expected 2)");
            });

            it("closes the transport", async () => {
                const promise = settle(client.connect());

                await flush();
                transport.receive(helloFrame(false, 1));
                await promise.catch(() => {});

                expect(transport.closeCalls).toBe(1);
                expect(transport.isOpen).toBe(false);
            });
        });

        describe("On no Hello within 5 s", () => {
            it("rejects with a timeout", async () => {
                const promise = settle(client.connect());

                await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);

                await expect(promise).rejects.toThrow("No Ziggurat Hello within 5000 ms");
            });

            it("closes the transport", async () => {
                const promise = settle(client.connect());

                await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);
                await promise.catch(() => {});

                expect(transport.closeCalls).toBe(1);
            });
        });

        describe("On transport open failure", () => {
            it("rejects with the transport error", async () => {
                transport.openError = new Error("ECONNREFUSED");

                await expect(client.connect()).rejects.toThrow("ECONNREFUSED");
            });

            it("does not emit disconnected", async () => {
                transport.openError = new Error("ECONNREFUSED");

                await client.connect().catch(() => {});

                expect(disconnected).not.toHaveBeenCalled();
            });
        });

        describe("On transport close before Hello", () => {
            it("rejects with the transport error", async () => {
                const promise = settle(client.connect());

                await flush();
                transport.drop(new Error("reset by peer"));

                await expect(promise).rejects.toThrow("reset by peer");
                expect(disconnected).not.toHaveBeenCalled();
            });

            it("rejects with a disconnected error when the close carries none", async () => {
                const promise = settle(client.connect());

                await flush();
                transport.isOpen = false;
                transport.emit("close");

                await expect(promise).rejects.toBeInstanceOf(ZigguratDisconnectedError);
            });
        });

        describe("On close() before Hello", () => {
            it("rejects with ZigguratDisconnectedError", async () => {
                const promise = settle(client.connect());

                await flush();
                await client.close();

                await expect(promise).rejects.toBeInstanceOf(ZigguratDisconnectedError);
            });
        });

        describe("When already connecting or connected", () => {
            it("rejects", async () => {
                await connect();

                await expect(client.connect()).rejects.toThrow("Already connected");
            });
        });
    });

    describe("request", () => {
        describe("On OK", () => {
            it("sends the encoded request", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.PermitJoins, duration: 60, acceptDirectJoins: true}));

                await flush();

                expect(transport.sent).toStrictEqual([
                    encodeRequest(1, {command: RequestCommand.PermitJoins, duration: 60, acceptDirectJoins: true}),
                ]);
                transport.receive(okResponse(RequestCommand.PermitJoins, 1));
                await promise;
            });

            it("resolves with the typed body", async () => {
                await connect();
                const promise = client.request({command: RequestCommand.GetFirmwareInfo});

                await flush();
                transport.receive(okResponse(RequestCommand.GetFirmwareInfo, 1, {protocolVersion: 2, version: "ziggurat/0.9.1"}));

                await expect(promise).resolves.toStrictEqual({protocolVersion: 2, version: "ziggurat/0.9.1"});
            });

            it("resolves with undefined for a command without a body", async () => {
                await connect();
                const promise = client.request({command: RequestCommand.StartNetwork});

                await flush();
                transport.receive(okResponse(RequestCommand.StartNetwork, 1));

                await expect(promise).resolves.toBeUndefined();
            });
        });

        describe("On error status", () => {
            it("rejects with ZigguratStatusError carrying the status", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await flush();
                transport.receive(statusResponse(RequestCommand.GetNetworkInfo, 1, Status.NotConfigured));

                await expect(promise).rejects.toStrictEqual(new ZigguratStatusError(RequestCommand.GetNetworkInfo, Status.NotConfigured));
                await expect(promise).rejects.toMatchObject({status: Status.NotConfigured});
            });

            it("carries retryInMs for RATE_LIMITED", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.SetChannel, channel: 15}));

                await flush();
                transport.receive(statusResponse(RequestCommand.SetChannel, 1, Status.RateLimited, 1500));

                await expect(promise).rejects.toMatchObject({status: Status.RateLimited, retryInMs: 1500});
            });

            it("reports an unknown status as Status.Unknown", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.StartNetwork}));

                await flush();
                transport.receive(Buffer.from([RequestCommand.StartNetwork, (1 << 2) | FrameType.Response, 0x00, 0x7f]));

                await expect(promise).rejects.toMatchObject({status: Status.Unknown});
            });
        });

        describe("On link loss while pending", () => {
            it("rejects with a disconnected error", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await flush();
                transport.drop();

                await expect(promise).rejects.toBeInstanceOf(ZigguratDisconnectedError);
            });
        });

        describe("Request ids", () => {
            it("starts at 1 and counts up", async () => {
                await connect();
                void settle(client.request({command: RequestCommand.GetHwAddress}));
                void settle(client.request({command: RequestCommand.GetHwAddress}));
                await flush();

                expect(transport.sent.map((frame) => requestHeader(frame).requestId)).toStrictEqual([1, 2]);
            });

            it("skips 0, wraps after 0x3FFF, never reuses an in-flight id", async () => {
                await connect();

                for (let i = 0; i < MAX_REQUEST_ID; i++) {
                    void settle(client.request({command: RequestCommand.GetHwAddress}));
                }

                await flush();
                expect(transport.lastRequest().requestId).toBe(MAX_REQUEST_ID);

                // free ids 1 and 3; 2 stays in flight
                transport.receive(okResponse(RequestCommand.GetHwAddress, 1, {ieee: "0x0000000000000001"}));
                transport.receive(okResponse(RequestCommand.GetHwAddress, 3, {ieee: "0x0000000000000003"}));
                void settle(client.request({command: RequestCommand.GetHwAddress}));
                void settle(client.request({command: RequestCommand.GetHwAddress}));
                await flush();

                expect(transport.sent.slice(-2).map((frame) => requestHeader(frame).requestId)).toStrictEqual([1, 3]);
            });

            it("rejects when every id is in flight", async () => {
                await connect();

                for (let i = 0; i < MAX_REQUEST_ID; i++) {
                    void settle(client.request({command: RequestCommand.GetHwAddress}));
                }

                await expect(client.request({command: RequestCommand.GetHwAddress})).rejects.toThrow("No free Ziggurat request id");
                expect(transport.sent).toHaveLength(MAX_REQUEST_ID);
            });

            it("reuses the last id when it is the only free one", async () => {
                await connect();

                for (let i = 0; i < MAX_REQUEST_ID; i++) {
                    void settle(client.request({command: RequestCommand.GetHwAddress}));
                }

                await flush();
                transport.receive(okResponse(RequestCommand.GetHwAddress, MAX_REQUEST_ID, {ieee: "0x0000000000000001"}));
                void settle(client.request({command: RequestCommand.GetHwAddress}));
                await flush();

                expect(transport.lastRequest().requestId).toBe(MAX_REQUEST_ID);
            });
        });

        describe("No response within REQUEST_TIMEOUT_MS", () => {
            it("rejects with a timeout naming the command", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
                await expect(Promise.race([promise, "pending"])).resolves.toBe("pending");
                await vi.advanceTimersByTimeAsync(1);

                await expect(promise).rejects.toThrow("Ziggurat GetNetworkInfo (request 1) timed out after 15000 ms");
            });

            it("frees the request id", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
                await promise.catch(() => {});
                const debug = vi.spyOn(logger, "debug");

                transport.receive(statusResponse(RequestCommand.GetNetworkInfo, 1, Status.NotConfigured));

                expect(debug).toHaveBeenCalledWith("Ignoring GetNetworkInfo response for request 1: nobody is waiting", NS);
            });
        });

        describe("When not connected", () => {
            it("rejects with ZigguratDisconnectedError without sending", async () => {
                await expect(client.request({command: RequestCommand.GetHwAddress})).rejects.toBeInstanceOf(ZigguratDisconnectedError);
                expect(transport.sent).toHaveLength(0);
            });
        });

        describe("When the request cannot be encoded", () => {
            it("rejects with the encoding error", async () => {
                await connect();
                const entries = Array.from({length: 60}, () => ({ieee: "0x0102030405060708" as const, nwk: 1}));

                await expect(client.request({command: RequestCommand.LoadAddressCache, entries})).rejects.toThrow("payload too large");
                expect(transport.sent).toHaveLength(0);
            });
        });

        describe("When the transport fails to send", () => {
            it("rejects with the transport error", async () => {
                await connect();
                transport.sendError = new Error("socket gone");

                await expect(client.request({command: RequestCommand.GetHwAddress})).rejects.toThrow("socket gone");
            });

            it("does not time out later", async () => {
                await connect();
                transport.sendError = new Error("socket gone");
                await client.request({command: RequestCommand.GetHwAddress}).catch(() => {});
                const debug = vi.spyOn(logger, "debug");

                transport.receive(okResponse(RequestCommand.GetHwAddress, 1, {ieee: "0x0000000000000001"}));

                expect(debug).toHaveBeenCalledWith("Ignoring GetHwAddress response for request 1: nobody is waiting", NS);
            });
        });
    });

    describe("requestStream", () => {
        describe("On events followed by the count response", () => {
            it("resolves with all events in order", async () => {
                await connect();
                const promise = client.requestStream({command: RequestCommand.ScanChildren});

                await flush();
                transport.receive(eventFrame(RequestCommand.ScanChildren, 1, CHILD_A));
                transport.receive(eventFrame(RequestCommand.ScanChildren, 1, CHILD_B));
                transport.receive(okResponse(RequestCommand.ScanChildren, 1, {count: 2}));

                await expect(promise).resolves.toStrictEqual({events: [CHILD_A, CHILD_B], response: {count: 2}});
            });
        });

        describe("On no events", () => {
            it("resolves with an empty list", async () => {
                await connect();
                const promise = client.requestStream({command: RequestCommand.ScanKeyTable});

                await flush();
                transport.receive(okResponse(RequestCommand.ScanKeyTable, 1, {count: 0}));

                await expect(promise).resolves.toStrictEqual({events: [], response: {count: 0}});
            });
        });

        describe("On error status", () => {
            it("rejects with ZigguratStatusError carrying the status", async () => {
                await connect();
                const promise = settle(client.requestStream({command: RequestCommand.NetworkScan, channels: [11], durationPerChannelMs: 100}));

                await flush();
                transport.receive(statusResponse(RequestCommand.NetworkScan, 1, Status.ScanFailed));

                await expect(promise).rejects.toMatchObject({name: "ZigguratStatusError", status: Status.ScanFailed});
            });
        });

        describe("On events after the response", () => {
            it("ignores them with a debug log", async () => {
                await connect();
                const promise = client.requestStream({command: RequestCommand.PacketCapture, channel: 15});

                await flush();
                transport.receive(okResponse(RequestCommand.PacketCapture, 1));
                await promise;
                const debug = vi.spyOn(logger, "debug");

                transport.receive(eventFrame(RequestCommand.PacketCapture, 1, {channel: 15, rssi: -60, lqi: 200, psdu: Buffer.from("0102", "hex")}));

                expect(debug).toHaveBeenCalledWith("Ignoring PacketCapture event for request 1: no stream is waiting", NS);
            });
        });
    });

    describe("send", () => {
        /** Play the server's verdict on a send. */
        const confirm = (command: NotificationCommand, requestId: number, status = SendStatus.Success): void => {
            transport.receive(notificationFrame(command, {status}, requestId));
        };

        /** Whether `promise` is still unsettled once the client has run. */
        const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
            await flush();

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

        describe("Unicast without APS ack, SendConfirm SUCCESS", () => {
            it("sends the encoded SendUnicast", async () => {
                await connect();
                void settle(client.sendUnicast(UNICAST));
                await flush();

                expect(transport.sent).toStrictEqual([encodeRequest(1, {command: RequestCommand.SendUnicast, ...UNICAST})]);
            });

            it("resolves with the APS counter", async () => {
                await connect();
                const promise = client.sendUnicast(UNICAST);

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 7}));
                confirm(NotificationCommand.SendConfirm, 1);

                await expect(promise).resolves.toStrictEqual({apsSeq: 7});
            });

            it("does not emit the confirm as a notification", async () => {
                await connect();
                const promise = client.sendUnicast(UNICAST);

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 7}));
                confirm(NotificationCommand.SendConfirm, 1);
                await promise;

                expect(notification).not.toHaveBeenCalled();
            });
        });

        describe("Unicast without APS ack, SendConfirm failure", () => {
            it("rejects with ZigguratDeliveryError", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 7}));
                confirm(NotificationCommand.SendConfirm, 1, SendStatus.NwkNoAck);

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.NwkNoAck, 7));
            });
        });

        describe("Unicast without APS ack, SendConfirm with a status this client does not know", () => {
            it("rejects with ZigguratDeliveryError carrying SendStatus.Unknown", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 7}));
                confirm(NotificationCommand.SendConfirm, 1, SendStatus.Unknown);

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.Unknown, 7));
            });
        });

        describe("Unicast with APS ack, SendConfirm SUCCESS then ApsAckConfirm SUCCESS", () => {
            it("resolves on ApsAckConfirm only", async () => {
                await connect();
                const promise = client.sendUnicast(UNICAST_ACKED);

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 9}));
                confirm(NotificationCommand.SendConfirm, 1);

                expect(await isPending(promise)).toBe(true);

                confirm(NotificationCommand.ApsAckConfirm, 1);

                await expect(promise).resolves.toStrictEqual({apsSeq: 9});
            });
        });

        describe("Unicast with APS ack, ApsAckConfirm failure", () => {
            it("rejects with ZigguratDeliveryError carrying the response's APS counter", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST_ACKED));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 9}));
                confirm(NotificationCommand.SendConfirm, 1);
                confirm(NotificationCommand.ApsAckConfirm, 1, SendStatus.ApsAckTimeout);

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.ApsAckTimeout, 9));
            });
        });

        describe("Unicast with APS ack, SendConfirm failure", () => {
            it("rejects with ZigguratDeliveryError without waiting for ApsAckConfirm", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST_ACKED));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 9}));
                confirm(NotificationCommand.SendConfirm, 1, SendStatus.RouteDiscoveryTimeout);

                await expect(promise).rejects.toStrictEqual(
                    new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.RouteDiscoveryTimeout, 9),
                );
            });
        });

        describe("Confirm arrives before the response", () => {
            it("still resolves", async () => {
                await connect();
                const promise = client.sendUnicast(UNICAST);

                await flush();
                confirm(NotificationCommand.SendConfirm, 1);
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 3}));

                await expect(promise).resolves.toStrictEqual({apsSeq: 3});
            });

            it("rejects after the response when the confirm failed", async () => {
                await connect();
                const promise = settle(client.sendBroadcast(BROADCAST));

                await flush();
                confirm(NotificationCommand.BroadcastConfirm, 1, SendStatus.CcaFailure);

                expect(await isPending(promise)).toBe(true);

                transport.receive(okResponse(RequestCommand.SendBroadcast, 1));

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(RequestCommand.SendBroadcast, SendStatus.CcaFailure));
            });

            it("rejects a failed unicast without an APS counter", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                confirm(NotificationCommand.SendConfirm, 1, SendStatus.NwkNoAck);
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 3}));

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(RequestCommand.SendUnicast, SendStatus.NwkNoAck));
                await expect(promise).rejects.toMatchObject({apsSeq: undefined});
            });
        });

        describe("Response rejected (e.g. NO_ROUTE)", () => {
            it("rejects with ZigguratStatusError and stops waiting for a confirm", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(statusResponse(RequestCommand.SendUnicast, 1, Status.NoRoute));

                await expect(promise).rejects.toStrictEqual(new ZigguratStatusError(RequestCommand.SendUnicast, Status.NoRoute));

                const debug = vi.spyOn(logger, "debug");

                confirm(NotificationCommand.SendConfirm, 1);
                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS);

                expect(debug).toHaveBeenCalledWith("Ignoring SendConfirm for request 1: nobody is waiting", NS);
                expect(transport.sent).toHaveLength(1);
            });

            it("carries retryInMs for RATE_LIMITED", async () => {
                await connect();
                const promise = settle(client.sendGroupcast(GROUPCAST));

                await flush();
                transport.receive(statusResponse(RequestCommand.SendGroupcast, 1, Status.RateLimited, 250));

                await expect(promise).rejects.toMatchObject({name: "ZigguratStatusError", status: Status.RateLimited, retryInMs: 250});
            });

            it("ignores a confirm that arrived before the rejection", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                confirm(NotificationCommand.SendConfirm, 1, SendStatus.NwkNoAck);
                transport.receive(statusResponse(RequestCommand.SendUnicast, 1, Status.BudgetExhausted));

                await expect(promise).rejects.toStrictEqual(new ZigguratStatusError(RequestCommand.SendUnicast, Status.BudgetExhausted));
            });
        });

        describe("Broadcast / groupcast with BroadcastConfirm", () => {
            it.each([
                ["broadcast", RequestCommand.SendBroadcast, (c: ZigguratClient) => c.sendBroadcast(BROADCAST)],
                ["groupcast", RequestCommand.SendGroupcast, (c: ZigguratClient) => c.sendGroupcast(GROUPCAST)],
            ] as const)("resolves a %s on SUCCESS", async (_name, command, send) => {
                await connect();
                const promise = send(client);

                await flush();
                transport.receive(okResponse(command, 1));
                confirm(NotificationCommand.BroadcastConfirm, 1);

                await expect(promise).resolves.toBeUndefined();
            });

            it.each([
                ["broadcast", RequestCommand.SendBroadcast, (c: ZigguratClient) => c.sendBroadcast(BROADCAST)],
                ["groupcast", RequestCommand.SendGroupcast, (c: ZigguratClient) => c.sendGroupcast(GROUPCAST)],
            ] as const)("rejects a %s otherwise", async (_name, command, send) => {
                await connect();
                const promise = settle(send(client));

                await flush();
                transport.receive(okResponse(command, 1));
                confirm(NotificationCommand.BroadcastConfirm, 1, SendStatus.BroadcastQuorumNotReached);

                await expect(promise).rejects.toStrictEqual(new ZigguratDeliveryError(command, SendStatus.BroadcastQuorumNotReached));
            });

            it("sends the encoded requests", async () => {
                await connect();
                void settle(client.sendBroadcast(BROADCAST));
                void settle(client.sendGroupcast(GROUPCAST));
                await flush();

                expect(transport.sent).toStrictEqual([
                    encodeRequest(1, {command: RequestCommand.SendBroadcast, ...BROADCAST}),
                    encodeRequest(2, {command: RequestCommand.SendGroupcast, ...GROUPCAST}),
                ]);
            });
        });

        describe("A confirm of another kind than the send waits for", () => {
            it.each([
                ["unicast", NotificationCommand.BroadcastConfirm, (c: ZigguratClient) => c.sendUnicast(UNICAST)],
                ["unicast without APS ack", NotificationCommand.ApsAckConfirm, (c: ZigguratClient) => c.sendUnicast(UNICAST)],
                ["broadcast", NotificationCommand.SendConfirm, (c: ZigguratClient) => c.sendBroadcast(BROADCAST)],
            ] as const)("is ignored with a debug log by a %s", async (_name, command, send) => {
                await connect();
                const promise = settle<unknown>(send(client));

                await flush();
                const debug = vi.spyOn(logger, "debug");

                confirm(command, 1, SendStatus.TransmitFailed);

                expect(debug).toHaveBeenCalledWith(`Ignoring ${NotificationCommand[command]} for request 1: nobody is waiting`, NS);
                expect(await isPending(promise)).toBe(true);
                expect(notification).not.toHaveBeenCalled();
            });
        });

        describe("No confirm within 30 s", () => {
            /** Let a unicast's confirm time out; the send's promise is wrapped so awaiting the helper does not adopt it. */
            const timeOut = async (): Promise<{promise: Promise<unknown>}> => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));
                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS - 1);
                expect(await isPending(promise)).toBe(true);
                await vi.advanceTimersByTimeAsync(1);

                return {promise};
            };

            it("sends CancelRequest for the id", async () => {
                await timeOut();

                expect(transport.sent.slice(1)).toStrictEqual([encodeRequest(2, {command: RequestCommand.CancelRequest, requestId: 1})]);
            });

            it("rejects with a timeout", async () => {
                const {promise} = await timeOut();

                await expect(promise).rejects.toThrow("Ziggurat SendUnicast (request 1) not confirmed within 30000 ms");
            });

            it.each([
                [true, "cancelled"],
                [false, "already finished"],
            ])("logs the CancelRequest result (cancelled: %s)", async (cancelled, text) => {
                await timeOut();
                const debug = vi.spyOn(logger, "debug");

                transport.receive(okResponse(RequestCommand.CancelRequest, 2, {cancelled}));
                await flush();

                expect(debug).toHaveBeenCalledWith(`Cancelling request 1: ${text}`, NS);
            });

            it("frees the slot", async () => {
                await connect();

                for (let i = 0; i < MAX_CONCURRENT_SENDS + 1; i++) {
                    void settle(client.sendBroadcast(BROADCAST));
                }

                await flush();
                transport.receive(okResponse(RequestCommand.SendBroadcast, 1));
                await vi.advanceTimersByTimeAsync(1000);

                // the others are accepted later, so only send 1's confirm times out
                for (let id = 2; id <= MAX_CONCURRENT_SENDS; id++) {
                    transport.receive(okResponse(RequestCommand.SendBroadcast, id));
                }

                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS - 1000);

                // the CancelRequest for 1, then the queued send
                expect(transport.sent.slice(MAX_CONCURRENT_SENDS).map((frame) => requestHeader(frame))).toStrictEqual([
                    {command: RequestCommand.CancelRequest, requestId: MAX_CONCURRENT_SENDS + 1},
                    {command: RequestCommand.SendBroadcast, requestId: MAX_CONCURRENT_SENDS + 2},
                ]);
            });
        });

        describe("CancelRequest itself fails", () => {
            it("the original timeout error is still what the caller sees", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));
                transport.sendError = new Error("socket gone");
                const debug = vi.spyOn(logger, "debug");

                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS);

                await expect(promise).rejects.toThrow("Ziggurat SendUnicast (request 1) not confirmed within 30000 ms");
                expect(debug).toHaveBeenCalledWith("Cancelling request 1 failed: socket gone", NS);
            });
        });

        describe("A confirm for an id nobody is waiting on (late, after a timeout)", () => {
            it("is ignored with a debug log", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));
                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS);
                await promise.catch(() => {});
                const debug = vi.spyOn(logger, "debug");

                confirm(NotificationCommand.SendConfirm, 1, SendStatus.Cancelled);

                expect(debug).toHaveBeenCalledWith("Ignoring SendConfirm for request 1: nobody is waiting", NS);
                expect(notification).not.toHaveBeenCalled();
            });
        });

        describe("Link loss while waiting for a confirm", () => {
            it("rejects with ZigguratDisconnectedError", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));
                transport.drop();

                await expect(promise).rejects.toBeInstanceOf(ZigguratDisconnectedError);
            });

            it("does not send CancelRequest", async () => {
                await connect();
                const promise = settle(client.sendUnicast(UNICAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));
                transport.drop();
                await promise.catch(() => {});
                await vi.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS);

                expect(transport.sent).toHaveLength(1);
            });
        });

        describe("On close() while waiting for a confirm", () => {
            it("rejects with ZigguratDisconnectedError", async () => {
                await connect();
                const promise = settle(client.sendBroadcast(BROADCAST));

                await flush();
                transport.receive(okResponse(RequestCommand.SendBroadcast, 1));
                await client.close();

                await expect(promise).rejects.toThrow("Ziggurat client closed");
            });
        });

        describe("While a send waits for its confirm", () => {
            it("does not reuse its request id", async () => {
                await connect();
                void settle(client.sendUnicast(UNICAST));
                await flush();
                transport.receive(okResponse(RequestCommand.SendUnicast, 1, {apsSeq: 5}));

                // run the ids round once: the next allocation after MAX_REQUEST_ID must skip 1
                for (let i = 2; i <= MAX_REQUEST_ID; i++) {
                    const promise = client.request({command: RequestCommand.StartNetwork});

                    await flush();
                    transport.receive(okResponse(RequestCommand.StartNetwork, i));
                    await promise;
                }

                void settle(client.request({command: RequestCommand.StartNetwork}));
                await flush();

                expect(transport.lastRequest().requestId).toBe(2);
            });
        });

        describe("More than 128 sends in flight", () => {
            it("queues the excess until one completes", async () => {
                await connect();
                const first = client.sendBroadcast(BROADCAST);

                for (let i = 1; i < MAX_CONCURRENT_SENDS + 1; i++) {
                    void settle(client.sendBroadcast(BROADCAST));
                }

                await flush();
                expect(transport.sent).toHaveLength(MAX_CONCURRENT_SENDS);

                transport.receive(okResponse(RequestCommand.SendBroadcast, 1));
                confirm(NotificationCommand.BroadcastConfirm, 1);
                await first;
                await flush();

                expect(transport.sent).toHaveLength(MAX_CONCURRENT_SENDS + 1);
                expect(transport.lastRequest()).toStrictEqual({command: RequestCommand.SendBroadcast, requestId: MAX_CONCURRENT_SENDS + 1});
            });

            it("does not hold back plain requests", async () => {
                await connect();

                for (let i = 0; i < MAX_CONCURRENT_SENDS + 1; i++) {
                    void settle(client.sendBroadcast(BROADCAST));
                }

                void settle(client.request({command: RequestCommand.GetHwAddress}));
                await flush();

                expect(transport.lastRequest()).toStrictEqual({command: RequestCommand.GetHwAddress, requestId: MAX_CONCURRENT_SENDS + 1});
            });
        });

        describe("Payload too large for one frame", () => {
            const OVERSIZED: SendUnicastPayload = {...UNICAST, asdu: Buffer.alloc(600)};

            it('rejects with "payload too large"', async () => {
                await connect();

                await expect(client.sendUnicast(OVERSIZED)).rejects.toThrow("payload too large");
            });

            it("writes nothing to the transport", async () => {
                await connect();
                await client.sendUnicast(OVERSIZED).catch(() => {});
                await flush();

                expect(transport.sent).toHaveLength(0);
            });

            it("does not occupy a send slot", async () => {
                await connect();

                for (let i = 0; i < MAX_CONCURRENT_SENDS; i++) {
                    void settle(client.sendBroadcast(BROADCAST));
                }

                // rejected at once although every slot is taken: it never queued
                await expect(client.sendUnicast(OVERSIZED)).rejects.toThrow("payload too large");
            });

            it("does not consume a request id", async () => {
                await connect();
                await client.sendUnicast(OVERSIZED).catch(() => {});
                void settle(client.sendUnicast(UNICAST));
                await flush();

                expect(transport.lastRequest().requestId).toBe(1);
            });
        });

        describe("When not connected", () => {
            it("rejects with ZigguratDisconnectedError without sending", async () => {
                await expect(client.sendUnicast(UNICAST)).rejects.toBeInstanceOf(ZigguratDisconnectedError);
                expect(transport.sent).toHaveLength(0);
            });
        });

        describe("When the transport fails to send", () => {
            it("rejects with the transport error and frees the id", async () => {
                await connect();
                transport.sendError = new Error("socket gone");

                await expect(client.sendUnicast(UNICAST)).rejects.toThrow("socket gone");

                const debug = vi.spyOn(logger, "debug");

                confirm(NotificationCommand.SendConfirm, 1);

                expect(debug).toHaveBeenCalledWith("Ignoring SendConfirm for request 1: nobody is waiting", NS);
            });
        });
    });

    describe("receiving", () => {
        describe("A response or event for an id nobody is waiting on", () => {
            it("is ignored with a debug log", async () => {
                await connect();
                const debug = vi.spyOn(logger, "debug");

                transport.receive(okResponse(RequestCommand.GetHwAddress, 999, {ieee: "0x0000000000000001"}));
                transport.receive(eventFrame(RequestCommand.ScanChildren, 998, CHILD_A));

                expect(debug).toHaveBeenCalledWith("Ignoring GetHwAddress response for request 999: nobody is waiting", NS);
                expect(debug).toHaveBeenCalledWith("Ignoring ScanChildren event for request 998: no stream is waiting", NS);
            });

            it("does not affect other pending requests", async () => {
                await connect();
                const first = client.request({command: RequestCommand.GetHwAddress});
                const second = client.requestStream({command: RequestCommand.ScanChildren});

                await flush();
                transport.receive(okResponse(RequestCommand.GetHwAddress, 999, {ieee: "0x0000000000000009"}));
                transport.receive(eventFrame(RequestCommand.ScanChildren, 998, CHILD_B));
                transport.receive(eventFrame(RequestCommand.ScanChildren, 2, CHILD_A));
                transport.receive(okResponse(RequestCommand.ScanChildren, 2, {count: 1}));
                transport.receive(okResponse(RequestCommand.GetHwAddress, 1, {ieee: "0x0000000000000001"}));

                await expect(first).resolves.toStrictEqual({ieee: "0x0000000000000001"});
                await expect(second).resolves.toStrictEqual({events: [CHILD_A], response: {count: 1}});
            });

            it("is ignored when the frame's command does not match the request with that id", async () => {
                await connect();
                const promise = client.requestStream({command: RequestCommand.ScanChildren});
                const debug = vi.spyOn(logger, "debug");

                await flush();
                transport.receive(okResponse(RequestCommand.GetHwAddress, 1, {ieee: "0x0000000000000001"}));
                transport.receive(eventFrame(RequestCommand.ScanAddressCache, 1, {ieee: "0x0000000000000001", nwk: 1}));
                transport.receive(okResponse(RequestCommand.ScanChildren, 1, {count: 0}));

                await expect(promise).resolves.toStrictEqual({events: [], response: {count: 0}});
                expect(debug).toHaveBeenCalledWith("Ignoring GetHwAddress response for request 1: nobody is waiting", NS);
                expect(debug).toHaveBeenCalledWith("Ignoring ScanAddressCache event for request 1: no stream is waiting", NS);
            });

            it("ignores events for a request that does not stream", async () => {
                await connect();
                const promise = client.request({command: RequestCommand.ScanChildren});

                await flush();
                transport.receive(eventFrame(RequestCommand.ScanChildren, 1, CHILD_A));
                transport.receive(okResponse(RequestCommand.ScanChildren, 1, {count: 1}));

                await expect(promise).resolves.toStrictEqual({count: 1});
            });
        });

        describe("A frame that fails to decode", () => {
            it("is logged and dropped", async () => {
                await connect();
                const warning = vi.spyOn(logger, "warning");

                transport.receive(Buffer.from([NotificationCommand.FrameCounter, FrameType.Notification, 0x00, 0x01]));

                expect(warning).toHaveBeenCalledWith(expect.stringMatching(/^Dropping undecodable frame 30030001: .*truncated/), NS);
                expect(notification).not.toHaveBeenCalled();
            });

            it("keeps the link and pending requests", async () => {
                await connect();
                const promise = client.request({command: RequestCommand.GetHwAddress});

                await flush();
                transport.receive(Buffer.from([0x7e, (1 << 2) | FrameType.Response, 0x00, 0x00]));
                transport.receive(okResponse(RequestCommand.GetHwAddress, 1, {ieee: "0x0000000000000001"}));

                await expect(promise).resolves.toStrictEqual({ieee: "0x0000000000000001"});
                expect(disconnected).not.toHaveBeenCalled();
                expect(transport.closeCalls).toBe(0);
            });
        });
    });

    describe("notifications", () => {
        it("emits every notification with id 0 to listeners", async () => {
            await connect();

            transport.receive(notificationFrame(NotificationCommand.FrameCounter, {frameCounter: 1234}));
            transport.receive(notificationFrame(NotificationCommand.LastReset, {message: "watchdog"}));

            expect(notification.mock.calls).toStrictEqual([
                [{frameType: FrameType.Notification, command: NotificationCommand.FrameCounter, requestId: 0, body: {frameCounter: 1234}}],
                [{frameType: FrameType.Notification, command: NotificationCommand.LastReset, requestId: 0, body: {message: "watchdog"}}],
            ]);
        });

        describe("On a second Hello", () => {
            it("rejects all pending requests and emits disconnected once", async () => {
                await connect();
                const first = settle(client.request({command: RequestCommand.GetNetworkInfo}));
                const second = settle(client.requestStream({command: RequestCommand.ScanChildren}));

                await flush();
                transport.receive(helloFrame(false));
                await flush();

                await expect(first).rejects.toBeInstanceOf(ZigguratDisconnectedError);
                await expect(second).rejects.toThrow("Ziggurat server restarted");
                expect(disconnected).toHaveBeenCalledTimes(1);
            });

            it("closes the transport", async () => {
                await connect();

                transport.receive(helloFrame(true));
                await flush();

                expect(transport.closeCalls).toBe(1);
                expect(notification).not.toHaveBeenCalled();
            });

            it("still emits disconnected once when closing the transport fails", async () => {
                await connect();
                const debug = vi.spyOn(logger, "debug");

                vi.spyOn(transport, "close").mockRejectedValueOnce(new Error("already gone"));
                transport.receive(helloFrame(true));
                await flush();

                expect(disconnected).toHaveBeenCalledTimes(1);
                expect(debug).toHaveBeenCalledWith("Closing the transport failed: already gone", NS);
            });
        });

        describe("On transport close", () => {
            it("rejects with a plain disconnected error when the close carries no error", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await flush();
                transport.isOpen = false;
                transport.emit("close");

                await expect(promise).rejects.toStrictEqual(new ZigguratDisconnectedError("Ziggurat link lost"));
                expect(disconnected).toHaveBeenCalledTimes(1);
            });

            it("rejects all pending requests and emits disconnected once", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                await flush();
                transport.drop(new Error("reset by peer"));

                await expect(promise).rejects.toThrow("Ziggurat link lost: reset by peer");
                expect(disconnected).toHaveBeenCalledTimes(1);
            });

            it("rejects later requests until connected again", async () => {
                await connect();
                transport.drop();

                await expect(client.request({command: RequestCommand.GetHwAddress})).rejects.toBeInstanceOf(ZigguratDisconnectedError);
            });

            it("can connect again", async () => {
                await connect();
                transport.drop();
                await connect(true);
                const promise = client.request({command: RequestCommand.StartNetwork});

                await flush();
                transport.receive(okResponse(RequestCommand.StartNetwork, transport.lastRequest().requestId));

                await expect(promise).resolves.toBeUndefined();
                expect(transport.openCalls).toBe(2);
            });

            it("ignores frames that arrive after the loss", async () => {
                await connect();
                transport.drop();

                transport.receive(notificationFrame(NotificationCommand.FrameCounter, {frameCounter: 1}));

                expect(notification).not.toHaveBeenCalled();
            });
        });
    });

    describe("heartbeat", () => {
        it("sends GetFirmwareInfo every HEARTBEAT_INTERVAL_MS", async () => {
            await connect();
            client.startHeartbeat();

            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS - 1);
            expect(transport.sent).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(1);
            expect(transport.lastRequest()).toStrictEqual({command: RequestCommand.GetFirmwareInfo, requestId: 1});

            transport.receive(okResponse(RequestCommand.GetFirmwareInfo, 1, {protocolVersion: 2, version: "z"}));
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

            expect(transport.sent).toHaveLength(2);
            expect(transport.lastRequest()).toStrictEqual({command: RequestCommand.GetFirmwareInfo, requestId: 2});
            expect(disconnected).not.toHaveBeenCalled();
        });

        it("starts only once when asked twice", async () => {
            await connect();
            client.startHeartbeat();
            client.startHeartbeat();

            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

            expect(transport.sent).toHaveLength(1);
        });

        it("refuses to start when not connected", () => {
            expect(() => client.startHeartbeat()).toThrow(ZigguratDisconnectedError);
        });

        describe("On GetFirmwareInfo failure", () => {
            it("emits disconnected", async () => {
                await connect();
                client.startHeartbeat();
                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

                transport.receive(statusResponse(RequestCommand.GetFirmwareInfo, 1, Status.RadioError));
                await flush();

                expect(disconnected).toHaveBeenCalledTimes(1);
                expect(transport.closeCalls).toBe(1);
            });

            it("emits disconnected when it times out", async () => {
                await connect();
                const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

                client.startHeartbeat();
                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS + REQUEST_TIMEOUT_MS);

                expect(disconnected).toHaveBeenCalledTimes(1);
                await expect(promise).rejects.toThrow("timed out");
            });

            it("stops beating", async () => {
                await connect();
                client.startHeartbeat();
                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
                transport.receive(statusResponse(RequestCommand.GetFirmwareInfo, 1, Status.RadioError));

                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);

                expect(transport.sent).toHaveLength(1);
            });
        });

        describe("On link loss while a beat is in flight", () => {
            it("emits disconnected once", async () => {
                await connect();
                client.startHeartbeat();
                await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

                transport.drop();
                await flush();

                expect(disconnected).toHaveBeenCalledTimes(1);
            });
        });
    });

    describe("close", () => {
        it("stops the heartbeat", async () => {
            await connect();
            client.startHeartbeat();
            await client.close();

            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);

            expect(transport.sent).toHaveLength(0);
        });

        it("stops the heartbeat when a beat's response is still being handled", async () => {
            await connect();
            client.startHeartbeat();
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

            transport.receive(okResponse(RequestCommand.GetFirmwareInfo, 1, {protocolVersion: 2, version: "z"}));
            await client.close();
            await connect();
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);

            expect(transport.sent).toHaveLength(1);
        });

        it("rejects pending requests with ZigguratDisconnectedError", async () => {
            await connect();
            const promise = settle(client.request({command: RequestCommand.GetNetworkInfo}));

            await flush();
            await client.close();

            await expect(promise).rejects.toStrictEqual(new ZigguratDisconnectedError("Ziggurat client closed"));
        });

        it("does not emit disconnected", async () => {
            await connect();
            client.startHeartbeat();
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
            await client.close();
            await flush();

            expect(disconnected).not.toHaveBeenCalled();
        });

        it("closes the transport", async () => {
            await connect();
            await client.close();

            expect(transport.closeCalls).toBe(1);
            expect(transport.isOpen).toBe(false);
        });

        it("ignores frames received afterwards", async () => {
            await connect();
            await client.close();
            const debug = vi.spyOn(logger, "debug");

            transport.receive(notificationFrame(NotificationCommand.FrameCounter, {frameCounter: 1}));

            expect(notification).not.toHaveBeenCalled();
            expect(debug).toHaveBeenCalledWith("Ignoring frame received while not connected", NS);
        });
    });
});
