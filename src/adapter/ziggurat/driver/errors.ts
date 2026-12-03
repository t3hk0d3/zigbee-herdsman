import {RequestCommand, SendStatus, Status} from "./wire";

/** A request the server answered with a status other than OK. */
export class ZigguratStatusError extends Error {
    /** The response status; {@link Status.Unknown} for a code this client does not know. */
    public readonly status: Status;
    /** How long to wait before retrying, for {@link Status.RateLimited}. */
    public readonly retryInMs?: number;

    public constructor(command: RequestCommand, status: Status, retryInMs?: number) {
        super(`Ziggurat ${RequestCommand[command]} failed: ${Status[status]}${retryInMs === undefined ? "" : ` (retry in ${retryInMs} ms)`}`);
        this.name = "ZigguratStatusError";
        this.status = status;

        if (retryInMs !== undefined) {
            this.retryInMs = retryInMs;
        }
    }
}

/** A send the server accepted but could not deliver: its terminal confirm carried a status other than SUCCESS. */
export class ZigguratDeliveryError extends Error {
    public readonly sendStatus: SendStatus;
    /** The APS counter the unicast was sent with, when its OK response came before the failed confirm. */
    public readonly apsSeq?: number;

    public constructor(command: RequestCommand, sendStatus: SendStatus, apsSeq?: number) {
        super(`Ziggurat ${RequestCommand[command]} delivery failed: ${SendStatus[sendStatus]}`);
        this.name = "ZigguratDeliveryError";
        this.sendStatus = sendStatus;

        if (apsSeq !== undefined) {
            this.apsSeq = apsSeq;
        }
    }
}

/** The link to the server is gone (or was never up, or the client was closed), so the request cannot complete. */
export class ZigguratDisconnectedError extends Error {
    public constructor(message = "Ziggurat link lost") {
        super(message);
        this.name = "ZigguratDisconnectedError";
    }
}
