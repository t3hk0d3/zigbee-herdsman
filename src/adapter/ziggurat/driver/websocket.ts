import {EventEmitter} from "node:events";
import {logger} from "../../../utils/logger";
import type {ZigguratTransport, ZigguratTransportEventMap} from "./transport";

const NS = "zh:ziggurat:ws";

/** Time allowed for the connection to be established. */
const OPEN_TIMEOUT_MS = 5000;
/** Time allowed for the server to complete a close the owner asked for; after it the socket is given up. */
export const CLOSE_TIMEOUT_MS = 3000;

/** `WebSocket.OPEN` */
const READY_STATE_OPEN = 1;

/** Whether `path` is a `ws://` or `wss://` URL. */
export function isWebSocketPath(path: string): boolean {
    return /^wss?:\/\//.test(path);
}

/** Ziggurat transport over a WebSocket: one protocol frame per binary message. */
export class ZigguratWebSocket extends EventEmitter<ZigguratTransportEventMap> implements ZigguratTransport {
    private readonly url: string;
    private socket: WebSocket | undefined;
    private lastError: Error | undefined;
    private finished = false;
    private closing = false;

    constructor(url: string) {
        super();

        this.url = url;
    }

    public open(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (this.socket && !this.finished) {
                reject(new Error(`Already open: ${this.url}`));

                return;
            }

            const socket = new WebSocket(this.url);
            let opened = false;

            socket.binaryType = "arraybuffer";

            this.socket = socket;
            this.lastError = undefined;
            this.finished = false;
            this.closing = false;

            const timeout = setTimeout(() => {
                const error = new Error(`Timeout opening ${this.url}`);

                reject(error);
                this.finish(error);

                socket.close();
            }, OPEN_TIMEOUT_MS);

            socket.addEventListener("open", () => {
                if (this.socket !== socket || this.finished) {
                    return;
                }

                opened = true;

                clearTimeout(timeout);
                logger.debug(`Connected to ${this.url}`, NS);
                resolve();
            });
            socket.addEventListener("message", (event) => {
                if (this.socket !== socket || this.finished) {
                    return;
                }

                if (typeof event.data === "string") {
                    logger.warning("Ignoring text message", NS);

                    return;
                }

                this.emit("frame", Buffer.from(event.data as ArrayBuffer));
            });
            socket.addEventListener("error", (event) => {
                // an owner-requested close is not an error
                if (this.socket !== socket || this.closing) {
                    return;
                }

                const detail = (event as {message?: string}).message;

                this.lastError = new Error(`WebSocket error on ${this.url}${detail ? `: ${detail}` : ""}`);

                logger.debug(this.lastError.message, NS);
            });
            socket.addEventListener("close", () => {
                clearTimeout(timeout);

                if (this.socket !== socket) {
                    return;
                }

                if (!opened) {
                    reject(this.lastError ?? new Error(`Could not open ${this.url}`));
                }

                this.finish(this.lastError);
            });
        });
    }

    public send(frame: Buffer): void {
        if (this.socket?.readyState !== READY_STATE_OPEN) {
            throw new Error("Not connected");
        }

        this.socket.send(frame);
    }

    public async close(): Promise<void> {
        const socket = this.socket;

        if (!socket || this.finished) {
            return;
        }

        await new Promise<void>((resolve) => {
            // a peer that ignores the close frame never completes it, and the global WebSocket has no close timeout
            const timeout = setTimeout(() => {
                logger.debug(`Close of ${this.url} not completed after ${CLOSE_TIMEOUT_MS} ms, giving it up`, NS);
                this.finish();
            }, CLOSE_TIMEOUT_MS);

            this.once("close", () => {
                clearTimeout(timeout);
                resolve();
            });
            this.closing = true;
            this.lastError = undefined;
            socket.close();
        });
    }

    /** Emit `close` exactly once, however the socket went away. */
    private finish(error?: Error): void {
        if (this.finished) {
            return;
        }

        this.finished = true;

        if (error) {
            this.emit("close", error);
        } else {
            this.emit("close");
        }
    }
}
