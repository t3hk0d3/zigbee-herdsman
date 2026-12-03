import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {CLOSE_TIMEOUT_MS, isWebSocketPath, ZigguratWebSocket} from "../../../src/adapter/ziggurat/driver/websocket";
import {logger} from "../../../src/utils/logger";

type Listener = (event: Record<string, unknown>) => void;

class FakeWebSocket {
    public static instances: FakeWebSocket[] = [];

    public binaryType = "blob";
    public readyState = 0;
    public readonly sent: Buffer[] = [];
    public closeCalls = 0;
    /** When set, `close()` only records the call; the test fires `close` itself. */
    public deferClose = false;
    private readonly listeners = new Map<string, Listener[]>();

    constructor(public readonly url: string) {
        FakeWebSocket.instances.push(this);
    }

    public addEventListener(type: string, listener: Listener): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    public send(data: Buffer): void {
        this.sent.push(data);
    }

    public close(): void {
        this.closeCalls += 1;

        if (!this.deferClose) {
            this.fire("close", {});
        }
    }

    public fire(type: string, event: Record<string, unknown> = {}): void {
        if (type === "open") {
            this.readyState = 1;
        } else if (type === "close") {
            this.readyState = 3;
        }

        for (const listener of this.listeners.get(type) ?? []) {
            listener(event);
        }
    }
}

const URL = "ws://host:1234/ziggurat";

describe("ZigguratWebSocket", () => {
    let socket: FakeWebSocket;
    let ws: ZigguratWebSocket;
    let closeListener: ReturnType<typeof vi.fn>;

    const latest = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

    const deferNextSocket = (): void => {
        const original = FakeWebSocket.prototype.close;

        vi.spyOn(FakeWebSocket.prototype, "close").mockImplementation(function (this: FakeWebSocket) {
            this.deferClose = true;
            original.call(this);
        });
    };

    const openConnected = async (): Promise<void> => {
        const promise = ws.open();

        socket = latest();
        socket.fire("open");
        await promise;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal("WebSocket", FakeWebSocket);
        FakeWebSocket.instances = [];
        ws = new ZigguratWebSocket(URL);
        closeListener = vi.fn();
        ws.on("close", closeListener);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe("open", () => {
        describe("On success", () => {
            it("connects to the given URL", async () => {
                await openConnected();

                expect(socket.url).toBe(URL);
            });

            it("requests binary messages as ArrayBuffer", async () => {
                await openConnected();

                expect(socket.binaryType).toBe("arraybuffer");
            });

            it("resolves once the socket is open", async () => {
                const promise = ws.open();
                const resolved = vi.fn();

                void promise.then(resolved);
                await vi.advanceTimersByTimeAsync(0);
                expect(resolved).not.toHaveBeenCalled();

                latest().fire("open");
                await promise;
                expect(resolved).toHaveBeenCalled();
            });

            it("does not time out afterwards", async () => {
                await openConnected();
                await vi.advanceTimersByTimeAsync(10000);

                expect(socket.closeCalls).toBe(0);
                expect(closeListener).not.toHaveBeenCalled();
            });
        });

        describe("On refused connection", () => {
            it("rejects with an error naming the URL", async () => {
                const promise = ws.open();

                latest().fire("error", {message: "ECONNREFUSED"});
                latest().fire("close");

                await expect(promise).rejects.toThrow(URL);
            });

            it("rejects with an error naming the URL when closed without an error event", async () => {
                const promise = ws.open();

                latest().fire("close");

                await expect(promise).rejects.toThrow(URL);
            });

            it("emits close exactly once", async () => {
                const promise = ws.open();

                latest().fire("error", {});
                latest().fire("close");
                await expect(promise).rejects.toThrow();

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener.mock.calls[0][0]).toBeInstanceOf(Error);
            });
        });

        describe("On timeout", () => {
            it("rejects after 5 seconds with an error naming the URL", async () => {
                const promise = ws.open();
                const assertion = expect(promise).rejects.toThrow(URL);

                await vi.advanceTimersByTimeAsync(4999);
                expect(latest().closeCalls).toBe(0);

                await vi.advanceTimersByTimeAsync(1);
                await assertion;
            });

            it("closes the socket", async () => {
                const promise = ws.open().catch(() => undefined);

                await vi.advanceTimersByTimeAsync(5000);
                await promise;

                expect(latest().closeCalls).toBe(1);
            });

            it("emits close exactly once", async () => {
                deferNextSocket();
                const promise = ws.open().catch(() => undefined);

                await vi.advanceTimersByTimeAsync(5000);
                await promise;
                latest().fire("close");

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener.mock.calls[0][0]).toBeInstanceOf(Error);
            });

            it("ignores an open event arriving after the timeout", async () => {
                deferNextSocket();
                const promise = ws.open().catch(() => undefined);

                await vi.advanceTimersByTimeAsync(5000);
                await promise;
                latest().fire("open");

                expect(closeListener).toHaveBeenCalledTimes(1);
            });
        });
    });

    describe("open again", () => {
        describe("While a connection is pending or open", () => {
            it("rejects with an already open error and keeps the first socket", async () => {
                await openConnected();

                await expect(ws.open()).rejects.toThrow("Already open");
                expect(FakeWebSocket.instances).toHaveLength(1);
            });
        });

        describe("Before the stale socket of a timed out open reports close", () => {
            it("ignores the stale socket's events", async () => {
                deferNextSocket();
                const first = ws.open().catch(() => undefined);

                await vi.advanceTimersByTimeAsync(5000);
                await first;
                const stale = latest();

                expect(closeListener).toHaveBeenCalledTimes(1);

                const onFrame = vi.fn();

                ws.on("frame", onFrame);
                const second = ws.open();
                const fresh = latest();

                stale.fire("open");
                stale.fire("error", {message: "late"});
                stale.fire("message", {data: new Uint8Array([1]).buffer});
                stale.fire("close");
                fresh.fire("open");
                await second;

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(onFrame).not.toHaveBeenCalled();
                expect(() => ws.send(Buffer.from([1]))).not.toThrow();

                fresh.fire("close");
                expect(closeListener).toHaveBeenCalledTimes(2);
            });
        });
    });

    describe("send", () => {
        describe("When the socket is open", () => {
            it("sends the frame as one binary message", async () => {
                await openConnected();
                const frame = Buffer.from([1, 2, 3]);

                ws.send(frame);

                expect(socket.sent).toStrictEqual([frame]);
            });
        });

        describe("When the socket is not open", () => {
            it("throws a not connected error before open", () => {
                expect(() => ws.send(Buffer.from([1]))).toThrow("Not connected");
            });

            it("throws a not connected error after close", async () => {
                await openConnected();
                socket.fire("close");

                expect(() => ws.send(Buffer.from([1]))).toThrow("Not connected");
            });
        });
    });

    describe("frame", () => {
        describe("On a binary message", () => {
            it("emits the payload as a Buffer", async () => {
                const onFrame = vi.fn();

                ws.on("frame", onFrame);
                await openConnected();
                socket.fire("message", {data: new Uint8Array([9, 8, 7]).buffer});

                expect(onFrame).toHaveBeenCalledTimes(1);
                expect(onFrame.mock.calls[0][0]).toStrictEqual(Buffer.from([9, 8, 7]));
            });
        });

        describe("On a text message", () => {
            it("ignores it and logs a warning", async () => {
                const onFrame = vi.fn();
                const warning = vi.spyOn(logger, "warning");

                ws.on("frame", onFrame);
                await openConnected();
                socket.fire("message", {data: "hello"});

                expect(onFrame).not.toHaveBeenCalled();
                expect(warning).toHaveBeenCalledWith(expect.any(String), "zh:ziggurat:ws");
            });
        });
    });

    describe("close", () => {
        describe("Called by the owner", () => {
            it("closes the socket", async () => {
                await openConnected();
                await ws.close();

                expect(socket.closeCalls).toBe(1);
            });

            it("emits close exactly once, without an error", async () => {
                await openConnected();
                await ws.close();

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener).toHaveBeenCalledWith();
            });
        });

        describe("Called while connecting, with an error event before close", () => {
            it("emits close once, without an error", async () => {
                const promise = ws.open();
                const connecting = latest();

                connecting.deferClose = true;
                const closed = ws.close();

                connecting.fire("error", {message: "closed before open"});
                connecting.fire("close");
                await closed;

                await expect(promise).rejects.toThrow(URL);
                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener).toHaveBeenCalledWith();
            });
        });

        describe("Called by the owner when the server never completes the close", () => {
            it("resolves after 3 seconds, not before", async () => {
                await openConnected();
                socket.deferClose = true;
                const resolved = vi.fn();

                void ws.close().then(resolved);
                await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS - 1);
                expect(resolved).not.toHaveBeenCalled();

                await vi.advanceTimersByTimeAsync(1);
                expect(resolved).toHaveBeenCalled();
            });

            it("emits close exactly once, without an error", async () => {
                await openConnected();
                socket.deferClose = true;
                const closed = ws.close();

                await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
                await closed;

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener).toHaveBeenCalledWith();
            });

            it("ignores the socket's later events", async () => {
                const onFrame = vi.fn();

                ws.on("frame", onFrame);
                await openConnected();
                socket.deferClose = true;
                const closed = ws.close();

                await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
                await closed;
                socket.fire("message", {data: new Uint8Array([1]).buffer});
                socket.fire("error", {message: "late"});
                socket.fire("close");

                expect(onFrame).not.toHaveBeenCalled();
                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener).toHaveBeenCalledWith();
            });

            it("can be opened again", async () => {
                await openConnected();
                socket.deferClose = true;
                const closed = ws.close();

                await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
                await closed;
                await openConnected();

                expect(FakeWebSocket.instances).toHaveLength(2);
            });
        });

        describe("Called by the owner when the server completes the close in time", () => {
            it("leaves no close timer behind", async () => {
                await openConnected();
                await ws.close();

                expect(vi.getTimerCount()).toBe(0);
            });
        });

        describe("Called when never opened or already closed", () => {
            it("resolves without emitting close", async () => {
                await ws.close();

                expect(closeListener).not.toHaveBeenCalled();
            });

            it("does not close twice", async () => {
                await openConnected();
                await ws.close();
                await ws.close();

                expect(socket.closeCalls).toBe(1);
                expect(closeListener).toHaveBeenCalledTimes(1);
            });
        });

        describe("Closed by the server", () => {
            it("emits close once, without an error", async () => {
                await openConnected();
                socket.fire("close");
                socket.fire("close");

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener).toHaveBeenCalledWith();
            });
        });

        describe("Socket error after open", () => {
            it("emits close once with the error", async () => {
                await openConnected();
                socket.fire("error", {message: "reset"});
                socket.fire("close");

                expect(closeListener).toHaveBeenCalledTimes(1);
                expect(closeListener.mock.calls[0][0]).toBeInstanceOf(Error);
                expect(closeListener.mock.calls[0][0].message).toContain("reset");
            });
        });
    });
});

describe("isWebSocketPath", () => {
    it("returns true for ws:// and wss:// URLs", () => {
        expect(isWebSocketPath("ws://host:1234")).toBe(true);
        expect(isWebSocketPath("wss://host/path")).toBe(true);
    });

    it("returns false for serial paths, tcp://, socket://, mdns:// and unix: paths", () => {
        for (const path of [
            "/dev/ttyUSB0",
            "COM3",
            "tcp://1.2.3.4:6638",
            "socket://1.2.3.4:6638",
            "mdns://device",
            "unix:/run/z.sock",
            "http://host",
        ]) {
            expect(isWebSocketPath(path)).toBe(false);
        }
    });
});
