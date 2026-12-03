import type {Mock} from "vitest";
import {vi} from "vitest";
import type {ExternalAdapterDefinition, ExternalAdapterFactory} from "../../src/adapter/tstype";

/** The nineteen operations an adapter definition must provide. */
export const DEFINITION_METHODS = [
    "start",
    "stop",
    "getCoordinatorIEEE",
    "getCoordinatorVersion",
    "reset",
    "supportsBackup",
    "backup",
    "getNetworkParameters",
    "addInstallCode",
    "waitFor",
    "sendZdo",
    "permitJoin",
    "sendZclFrameToEndpoint",
    "sendZclFrameToGroup",
    "sendZclFrameToAll",
    "setChannelInterPAN",
    "sendZclFrameInterPANToIeeeAddr",
    "sendZclFrameInterPANBroadcast",
    "restoreChannelInterPAN",
] as const;

export type DefinitionMethod = (typeof DEFINITION_METHODS)[number];

/** A complete definition whose methods are stubs, plus the stubs themselves for assertions. */
export interface DefinitionFixture {
    definition: ExternalAdapterDefinition;
    stubs: Record<DefinitionMethod, Mock>;
}

export function createDefinition(): DefinitionFixture {
    const stubs = Object.fromEntries(DEFINITION_METHODS.map((name) => [name, vi.fn()])) as Record<DefinitionMethod, Mock>;

    // the stubs are untyped on purpose: tests give each one the return value it needs
    return {definition: {...stubs} as unknown as ExternalAdapterDefinition, stubs};
}

/** A factory that resolves to a complete stub definition. */
export const fixtureFactory: ExternalAdapterFactory = () => Promise.resolve(createDefinition().definition);
