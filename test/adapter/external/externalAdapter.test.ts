import {describe, expect, it, vi} from "vitest";
import {Adapter} from "../../../src/adapter/adapter";
import {ExternalAdapter} from "../../../src/adapter/external/adapter/externalAdapter";
import type {ExternalAdapterDefinition, ExternalAdapterEmit, ExternalAdapterFactory} from "../../../src/adapter/tstype";
import * as Zcl from "../../../src/zspec/zcl";
import {createDefinition, DEFINITION_METHODS, type DefinitionMethod} from "../externalAdapterFixture";

const networkOptions = {panID: 0x1a62, channelList: [11]};
const transportOptions = {path: "/dev/ttyUSB0"};
const backupPath = "test.db.backup";
const adapterOptions = {disableLED: false};

const create = (factory: ExternalAdapterFactory): Promise<ExternalAdapter> =>
    ExternalAdapter.fromFactory(factory, networkOptions, transportOptions, backupPath, adapterOptions);

const resolvesTo =
    (value: unknown): ExternalAdapterFactory =>
    () =>
        Promise.resolve(value as ExternalAdapterDefinition);

/** Calls a method by name the way the controller does: as a method of the adapter. */
const callMethod = (adapter: ExternalAdapter, name: DefinitionMethod, args: unknown[]): unknown =>
    (adapter as unknown as Record<DefinitionMethod, (...a: unknown[]) => unknown>)[name](...args);

const frame = {} as Zcl.Frame;

// sample arguments per method; the wrapper must pass them through untouched
const CALLS: [DefinitionMethod, unknown[]][] = [
    ["start", []],
    ["stop", []],
    ["getCoordinatorIEEE", []],
    ["getCoordinatorVersion", []],
    ["reset", ["soft"]],
    ["supportsBackup", []],
    ["backup", [["0x00124b0001020304"]]],
    ["getNetworkParameters", []],
    ["addInstallCode", ["0x00124b0001020304", Buffer.alloc(16), true]],
    ["waitFor", [0x1234, 1, Zcl.FrameType.SPECIFIC, Zcl.Direction.SERVER_TO_CLIENT, 7, 6, 0, undefined, 1000]],
    ["sendZdo", ["0x00124b0001020304", 0x1234, 0x0000, Buffer.alloc(2), false]],
    ["sendZdo", ["0x00124b0001020304", 0x1234, 0x0000, Buffer.alloc(2), true]],
    ["permitJoin", [60, 0x1234]],
    ["sendZclFrameToEndpoint", ["0x00124b0001020304", 0x1234, 1, frame, 10000, false, false, 1, 0x0104]],
    ["sendZclFrameToGroup", [1, frame, 1, 0x0104]],
    ["sendZclFrameToAll", [255, frame, 1, 0xfffd, 0x0104]],
    ["setChannelInterPAN", [12]],
    ["sendZclFrameInterPANToIeeeAddr", [frame, "0x00124b0001020304"]],
    ["sendZclFrameInterPANBroadcast", [frame, 10000, false]],
    ["sendZclFrameInterPANBroadcast", [frame, 10000, true]],
    ["restoreChannelInterPAN", []],
];

describe("ExternalAdapter", () => {
    it("covers every method of the definition", () => {
        expect([...new Set(CALLS.map(([name]) => name))].sort()).toStrictEqual([...DEFINITION_METHODS].sort());
    });

    describe.each(CALLS)("%s", (name, args) => {
        it("calls the definition's method once with the same arguments", async () => {
            const {definition, stubs} = createDefinition();
            const adapter = await create(() => Promise.resolve(definition));

            callMethod(adapter, name, args);

            expect(stubs[name]).toHaveBeenCalledOnce();
            expect(stubs[name]).toHaveBeenCalledWith(...args);
        });

        it("calls it with the definition as `this`", async () => {
            const {definition, stubs} = createDefinition();
            const adapter = await create(() => Promise.resolve(definition));

            callMethod(adapter, name, args);

            expect(stubs[name]!.mock.contexts[0]).toBe(definition);
        });

        it("returns what the definition's method returned", async () => {
            const {definition, stubs} = createDefinition();
            const result = {sentinel: name};
            stubs[name].mockReturnValue(result);
            const adapter = await create(() => Promise.resolve(definition));

            expect(callMethod(adapter, name, args)).toBe(result);
        });

        it("lets the definition's error reach the caller as it is", async () => {
            const {definition, stubs} = createDefinition();
            const error = new RangeError("boom");
            stubs[name].mockImplementation(() => {
                throw error;
            });
            const adapter = await create(() => Promise.resolve(definition));
            let thrown: unknown;

            try {
                callMethod(adapter, name, args);
            } catch (e) {
                thrown = e;
            }

            expect(thrown).toBe(error);
        });
    });

    describe("emit given to the factory", () => {
        const EVENTS: [string, unknown[]][] = [
            ["deviceJoined", [{networkAddress: 0x1234, ieeeAddr: "0x00124b0001020304"}]],
            ["zclPayload", [{clusterID: 6, endpoint: 1}]],
            ["zdoResponse", [0x8000, [0, {}]]],
            ["disconnected", []],
            ["deviceLeave", [{networkAddress: 0x1234, ieeeAddr: "0x00124b0001020304"}]],
        ];

        it.each(EVENTS)("emits %s on the adapter with the same arguments", async (event, args) => {
            let emit: ExternalAdapterEmit | undefined;
            const adapter = await create((e) => {
                emit = e;

                return Promise.resolve(createDefinition().definition);
            });
            const listener = vi.fn();
            adapter.on(event as "disconnected", listener);

            (emit as unknown as (event: string, ...a: unknown[]) => void)(event, ...args);

            expect(listener).toHaveBeenCalledOnce();
            expect(listener).toHaveBeenCalledWith(...args);
        });

        it("does not throw when called while the factory is still running", async () => {
            const adapter = await create((emit) => {
                emit("disconnected");

                return Promise.resolve(createDefinition().definition);
            });

            expect(adapter).toBeInstanceOf(ExternalAdapter);
        });
    });

    describe("optional fields", () => {
        it("keep the base defaults when the definition does not set them", async () => {
            const adapter = await create(() => Promise.resolve(createDefinition().definition));

            expect(adapter.hasZdoMessageOverhead).toBe(true);
            expect(adapter.manufacturerID).toBe(Zcl.ManufacturerCode.RESERVED_10);
        });

        it.each([
            ["false", false],
            ["true", true],
        ])("take the definition's hasZdoMessageOverhead when it is %s", async (_title, value) => {
            const adapter = await create(() => Promise.resolve({...createDefinition().definition, hasZdoMessageOverhead: value}));

            expect(adapter.hasZdoMessageOverhead).toBe(value);
        });

        it("take the definition's manufacturerID", async () => {
            const adapter = await create(() =>
                Promise.resolve({...createDefinition().definition, manufacturerID: Zcl.ManufacturerCode.SILICON_LABORATORIES}),
            );

            expect(adapter.manufacturerID).toBe(Zcl.ManufacturerCode.SILICON_LABORATORIES);
        });
    });

    describe("fromFactory", () => {
        it("calls the factory once with emit and the four arguments, unchanged", async () => {
            const factory = vi.fn<ExternalAdapterFactory>(() => Promise.resolve(createDefinition().definition));

            await create(factory);

            expect(factory).toHaveBeenCalledOnce();
            expect(factory.mock.calls[0]![0]).toBeTypeOf("function");
            expect(factory.mock.calls[0]![1]).toBe(networkOptions);
            expect(factory.mock.calls[0]![2]).toBe(transportOptions);
            expect(factory.mock.calls[0]![3]).toBe(backupPath);
            expect(factory.mock.calls[0]![4]).toBe(adapterOptions);
        });

        it("returns an ExternalAdapter, which is an Adapter", async () => {
            const adapter = await create(() => Promise.resolve(createDefinition().definition));

            expect(adapter).toBeInstanceOf(ExternalAdapter);
            expect(adapter).toBeInstanceOf(Adapter);
        });

        it.each([
            ["undefined", undefined],
            ["null", null],
            ["a number", 1],
            ["a string", "adapter"],
        ])("throws when the factory resolves to %s", async (_title, value) => {
            await expect(create(resolvesTo(value))).rejects.toThrow(/must resolve to an adapter definition/);
        });

        it("throws one error naming every missing or non-function method, and none that are present", async () => {
            const bad: Record<string, unknown> = {...createDefinition().definition, waitFor: "nope", reset: 5};
            delete bad.backup;
            delete bad.restoreChannelInterPAN;

            const error = await create(resolvesTo(bad)).catch((e: Error) => e);

            expect(error).toBeInstanceOf(Error);
            expect((error as Error).message.split(": ").at(-1)!.split(", ")).toStrictEqual(["reset", "backup", "waitFor", "restoreChannelInterPAN"]);
        });

        it("rejects with the error the factory threw synchronously, not wrapped", async () => {
            const error = new RangeError("boom");

            await expect(
                create(() => {
                    throw error;
                }),
            ).rejects.toBe(error);
        });

        it("rejects with the error of a rejected promise, not wrapped", async () => {
            const error = new RangeError("later");

            await expect(create(() => Promise.reject(error))).rejects.toBe(error);
        });
    });
});
