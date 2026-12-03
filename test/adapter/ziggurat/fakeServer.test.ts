import {describe, expect, it} from "vitest";
import {decodeRequest} from "./fakeServer";
import {FIXTURE, revive} from "./wireFixture";

const REQUEST_VECTORS = FIXTURE.vectors.filter((vector) => vector.kind === "request");

describe("FakeServer", () => {
    describe("decodeRequest", () => {
        it.each(REQUEST_VECTORS)("returns the request a reference vector was built from: $name", (vector) => {
            expect(decodeRequest(Buffer.from(vector.hex, "hex"))).toStrictEqual(revive(vector.fields));
        });
    });
});
