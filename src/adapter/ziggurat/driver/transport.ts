import type {EventEmitter} from "node:events";

export interface ZigguratTransportEventMap {
    /** One complete protocol frame (one transport message). */
    frame: [data: Buffer];
    /** The transport is gone. Emitted exactly once; carries the error when the loss was not requested by the owner. */
    close: [error?: Error];
}

/** Message-oriented transport carrying one Ziggurat protocol frame per message. */
export interface ZigguratTransport extends EventEmitter<ZigguratTransportEventMap> {
    /** Connect. Rejects when the connection cannot be established. */
    open(): Promise<void>;
    /** Send one frame. Throws when not connected. */
    send(frame: Buffer): void;
    /** Close the transport. Resolves once closed. */
    close(): Promise<void>;
}
