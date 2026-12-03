import {describe, expect, it} from "vitest";
import {
    buildCoordinatorZdoResponse,
    COORDINATOR_ENDPOINTS,
    type CoordinatorContext,
    isLumiOui,
    MANUFACTURER_CODE_DEFAULT,
    MANUFACTURER_CODE_LUMI,
    NODE_DESC_SERVER_MASK,
} from "../../../src/adapter/ziggurat/adapter/zdoServer";
import {ChildDeviceType, type ChildEntry} from "../../../src/adapter/ziggurat/driver/wire";
import * as Zdo from "../../../src/zspec/zdo";
import type {
    ActiveEndpointsResponse,
    IEEEAddressResponse,
    LQITableResponse,
    NetworkAddressResponse,
    NodeDescriptorResponse,
    PowerDescriptorResponse,
    RoutingTableResponse,
    SimpleDescriptorResponse,
} from "../../../src/zspec/zdo/definition/tstypes";

const COORDINATOR_IEEE = "0x00124b0012345678";
const SEQ = 0x5a;

function child(index: number, deviceType: ChildDeviceType, rxOnWhenIdle: boolean): ChildEntry {
    return {ieee: `0x00124b00000000${index.toString(16).padStart(2, "0")}`, nwk: 0x1000 + index, flags: {rxOnWhenIdle, deviceType}};
}

function context(overrides: Partial<CoordinatorContext> = {}): CoordinatorContext {
    return {ieee: COORDINATOR_IEEE, children: [], routes: [], endpoints: COORDINATOR_ENDPOINTS, ...overrides};
}

/** A request payload: the sequence byte followed by the given bytes. */
function request(...bytes: number[]): Buffer {
    return Buffer.from([SEQ, ...bytes]);
}

function ieeeBytes(ieee: string): number[] {
    return [...Buffer.from(ieee.slice(2), "hex")].reverse();
}

function respond(clusterId: Zdo.ClusterId, req: Buffer, ctx: CoordinatorContext = context(), requester?: `0x${string}`) {
    const response = buildCoordinatorZdoResponse(clusterId, req, ctx, requester);

    expect(response).toBeDefined();

    return response as NonNullable<typeof response>;
}

function decode(response: {clusterId: Zdo.ClusterId; payload: Buffer}, expectedClusterId: Zdo.ClusterId) {
    expect(response.clusterId).toStrictEqual(expectedClusterId);

    return Zdo.Buffalo.readResponse(true, expectedClusterId, response.payload);
}

describe("zdoServer", () => {
    describe("isLumiOui", () => {
        it("matches the Xiaomi and Lumi OUIs", () => {
            expect(isLumiOui("0x04cf8c1234567890")).toStrictEqual(true);
            expect(isLumiOui("0x54ef44abcdef0123")).toStrictEqual(true);
        });

        it("does not match other OUIs", () => {
            expect(isLumiOui("0x00124b0012345678")).toStrictEqual(false);
        });
    });

    describe("buildCoordinatorZdoResponse", () => {
        describe("Node_Desc_req", () => {
            it("returns a coordinator node descriptor with server mask 0x2C01 and manufacturer 0x134B", () => {
                const response = respond(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, request(0x00, 0x00));
                const [status, desc] = decode(response, Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE) as [Zdo.Status, NodeDescriptorResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(desc.nwkAddress).toStrictEqual(0);
                expect(desc.logicalType).toStrictEqual(0); // coordinator
                expect(desc.frequencyBand).toStrictEqual(8); // 2.4 GHz
                expect(desc.manufacturerCode).toStrictEqual(MANUFACTURER_CODE_DEFAULT);
                expect(MANUFACTURER_CODE_DEFAULT).toStrictEqual(0x134b);
                expect(NODE_DESC_SERVER_MASK).toStrictEqual(0x2c01);
                expect(desc.serverMask).toStrictEqual({
                    primaryTrustCenter: 1,
                    backupTrustCenter: 0,
                    deprecated1: 0,
                    deprecated2: 0,
                    deprecated3: 0,
                    deprecated4: 0,
                    networkManager: 0,
                    reserved1: 0,
                    reserved2: 0,
                    stackComplianceRevision: 22,
                });
                expect(desc.capabilities).toMatchObject({deviceType: 1, powerSource: 1, rxOnWhenIdle: 1, allocateAddress: 1});
                expect(desc.maxBufSize).toStrictEqual(82);
                expect(desc.maxIncTxSize).toStrictEqual(128);
                expect(desc.maxOutTxSize).toStrictEqual(128);
                expect(desc.tlvs).toStrictEqual([]);
            });

            it("echoes the request's sequence byte", () => {
                const response = respond(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, request(0x00, 0x00));

                expect(response.payload[0]).toStrictEqual(SEQ);
            });
        });

        describe("Node_Desc_req from a Xiaomi/Lumi OUI", () => {
            it("uses manufacturer 0x115F", () => {
                const response = respond(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, request(0x00, 0x00), context(), "0x04cf8c0000000001");
                const [, desc] = decode(response, Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE) as [Zdo.Status, NodeDescriptorResponse];

                expect(desc.manufacturerCode).toStrictEqual(MANUFACTURER_CODE_LUMI);
                expect(MANUFACTURER_CODE_LUMI).toStrictEqual(0x115f);
            });
        });

        describe("Power_Desc_req", () => {
            it("returns a mains-powered descriptor", () => {
                const response = respond(Zdo.ClusterId.POWER_DESCRIPTOR_REQUEST, request(0x00, 0x00));
                const [status, desc] = decode(response, Zdo.ClusterId.POWER_DESCRIPTOR_RESPONSE) as [Zdo.Status, PowerDescriptorResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(desc).toStrictEqual({
                    nwkAddress: 0,
                    currentPowerMode: 0, // receiver on when idle
                    availPowerSources: 1, // mains
                    currentPowerSource: 1, // mains
                    currentPowerSourceLevel: 0b1100, // 100 %
                });
            });
        });

        describe("Active_EP_req", () => {
            it("lists endpoints 1 and 242", () => {
                const response = respond(Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, request(0x00, 0x00));
                const [status, result] = decode(response, Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE) as [Zdo.Status, ActiveEndpointsResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(result).toStrictEqual({nwkAddress: 0, endpointList: [1, 242]});
            });
        });

        describe("Simple_Desc_req for a known endpoint", () => {
            it("returns that endpoint's profile, device id and clusters", () => {
                const ha = respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00, 1));
                const [haStatus, haDesc] = decode(ha, Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE) as [Zdo.Status, SimpleDescriptorResponse];
                const gp = respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00, 242));
                const [gpStatus, gpDesc] = decode(gp, Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE) as [Zdo.Status, SimpleDescriptorResponse];

                expect(haStatus).toStrictEqual(Zdo.Status.SUCCESS);
                expect(ha.payload[0]).toStrictEqual(SEQ);
                expect(haDesc).toStrictEqual({
                    nwkAddress: 0,
                    length: 8 + (8 + 18) * 2,
                    endpoint: 1,
                    profileId: 0x0104,
                    deviceId: 0x65,
                    deviceVersion: 1,
                    inClusterList: COORDINATOR_ENDPOINTS[0].inputClusters,
                    outClusterList: COORDINATOR_ENDPOINTS[0].outputClusters,
                });
                expect(gpStatus).toStrictEqual(Zdo.Status.SUCCESS);
                expect(gpDesc).toStrictEqual({
                    nwkAddress: 0,
                    length: 12,
                    endpoint: 242,
                    profileId: 0xa1e0,
                    deviceId: 0x66,
                    deviceVersion: 1,
                    inClusterList: [0x0021],
                    outClusterList: [0x0021],
                });
            });
        });

        describe("Simple_Desc_req for an unknown endpoint", () => {
            it("returns status NOT_ACTIVE for a valid but inactive endpoint", () => {
                const response = respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00, 2));
                const [status, result] = decode(response, Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE);

                expect(status).toStrictEqual(Zdo.Status.NOT_ACTIVE);
                expect(result).toBeUndefined();
                expect(response.payload[0]).toStrictEqual(SEQ);
            });

            it("returns status INVALID_EP for endpoint 0", () => {
                const response = respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00, 0));

                expect(decode(response, Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE)[0]).toStrictEqual(Zdo.Status.INVALID_EP);
            });

            it("returns status INVALID_EP for an endpoint above 254", () => {
                const response = respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00, 255));

                expect(decode(response, Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE)[0]).toStrictEqual(Zdo.Status.INVALID_EP);
            });

            it("returns undefined for a truncated request", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST, request(0x00, 0x00), context())).toBeUndefined();
            });
        });

        describe("NWK_addr_req for the coordinator's IEEE", () => {
            it("returns 0x0000", () => {
                const response = respond(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request(...ieeeBytes(COORDINATOR_IEEE), 0x00, 0x00));
                const [status, result] = decode(response, Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE) as [Zdo.Status, NetworkAddressResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(result).toStrictEqual({eui64: COORDINATOR_IEEE, nwkAddress: 0, startIndex: 0, assocDevList: []});
            });

            it("answers an extended request in the single-device form", () => {
                const response = respond(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request(...ieeeBytes(COORDINATOR_IEEE), 0x01, 0x00));
                const [status, result] = decode(response, Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE) as [Zdo.Status, NetworkAddressResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(result.assocDevList).toStrictEqual([]);
            });

            it("returns INV_REQUESTTYPE for an unknown request type", () => {
                const response = respond(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request(...ieeeBytes(COORDINATOR_IEEE), 0x02, 0x00));

                expect(decode(response, Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE)[0]).toStrictEqual(Zdo.Status.INV_REQUESTTYPE);
            });
        });

        describe("IEEE_addr_req for 0x0000", () => {
            it("returns the coordinator's IEEE", () => {
                const response = respond(Zdo.ClusterId.IEEE_ADDRESS_REQUEST, request(0x00, 0x00, 0x00, 0x00));
                const [status, result] = decode(response, Zdo.ClusterId.IEEE_ADDRESS_RESPONSE) as [Zdo.Status, IEEEAddressResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(result).toStrictEqual({eui64: COORDINATOR_IEEE, nwkAddress: 0, startIndex: 0, assocDevList: []});
            });
        });

        describe("NWK_addr_req / IEEE_addr_req for another device", () => {
            it("returns undefined for a NWK_addr_req naming another IEEE", () => {
                const req = request(...ieeeBytes("0x00124b0000000001"), 0x00, 0x00);

                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, req, context())).toBeUndefined();
            });

            it("returns undefined for an IEEE_addr_req naming another NWK address", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.IEEE_ADDRESS_REQUEST, request(0x34, 0x12, 0x00, 0x00), context())).toBeUndefined();
            });

            it("returns undefined for truncated requests", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.NETWORK_ADDRESS_REQUEST, request(0x01), context())).toBeUndefined();
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.IEEE_ADDRESS_REQUEST, request(0x00), context())).toBeUndefined();
            });
        });

        describe("Match_Desc_req matching a coordinator endpoint", () => {
            it("returns the matching endpoints", () => {
                // HA profile, input cluster On/off (matches endpoint 1's inputs), no outputs
                const ha = respond(Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST, request(0xfd, 0xff, 0x04, 0x01, 1, 0x06, 0x00, 0));
                // Green Power profile, output cluster Green Power
                const gp = respond(Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST, request(0xfd, 0xff, 0xe0, 0xa1, 0, 1, 0x21, 0x00));
                // wildcard profile, output cluster Green Power
                const wildcard = respond(Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST, request(0xfd, 0xff, 0xff, 0xff, 0, 1, 0x21, 0x00));

                expect(decode(ha, Zdo.ClusterId.MATCH_DESCRIPTORS_RESPONSE)).toStrictEqual([Zdo.Status.SUCCESS, {nwkAddress: 0, endpointList: [1]}]);
                expect(ha.payload[0]).toStrictEqual(SEQ);
                expect(decode(gp, Zdo.ClusterId.MATCH_DESCRIPTORS_RESPONSE)).toStrictEqual([
                    Zdo.Status.SUCCESS,
                    {nwkAddress: 0, endpointList: [242]},
                ]);
                expect(decode(wildcard, Zdo.ClusterId.MATCH_DESCRIPTORS_RESPONSE)).toStrictEqual([
                    Zdo.Status.SUCCESS,
                    {nwkAddress: 0, endpointList: [242]},
                ]);
            });
        });

        describe("Match_Desc_req matching nothing", () => {
            it("returns undefined (no response is sent for a broadcast miss)", () => {
                // HA profile with a cluster no endpoint has
                expect(
                    buildCoordinatorZdoResponse(
                        Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST,
                        request(0xfd, 0xff, 0x04, 0x01, 1, 0xfc, 0x00, 0),
                        context(),
                    ),
                ).toBeUndefined();
                // right cluster, wrong profile
                expect(
                    buildCoordinatorZdoResponse(
                        Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST,
                        request(0xfd, 0xff, 0x05, 0xc0, 1, 0x06, 0x00, 0),
                        context(),
                    ),
                ).toBeUndefined();
                // no clusters requested
                expect(
                    buildCoordinatorZdoResponse(Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST, request(0xfd, 0xff, 0x04, 0x01, 0, 0), context()),
                ).toBeUndefined();
            });

            it("returns undefined for truncated requests", () => {
                const truncated = [
                    request(0xfd, 0xff, 0x04),
                    request(0xfd, 0xff, 0x04, 0x01, 1, 0x06, 0x00), // output count missing
                    request(0xfd, 0xff, 0x04, 0x01, 0, 1, 0x06), // output cluster cut short
                ];

                for (const req of truncated) {
                    expect(buildCoordinatorZdoResponse(Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST, req, context())).toBeUndefined();
                }
            });
        });

        describe("Mgmt_Lqi_req", () => {
            const children = [
                child(1, ChildDeviceType.EndDevice, false),
                child(2, ChildDeviceType.Router, true),
                child(3, ChildDeviceType.Unknown, true),
                child(4, ChildDeviceType.EndDevice, true),
                child(5, ChildDeviceType.EndDevice, false),
            ];

            it("returns the children as neighbours with LQI 0", () => {
                const response = respond(Zdo.ClusterId.LQI_TABLE_REQUEST, request(0), context({children}));
                const [status, result] = decode(response, Zdo.ClusterId.LQI_TABLE_RESPONSE) as [Zdo.Status, LQITableResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(result.neighborTableEntries).toStrictEqual(5);
                expect(result.startIndex).toStrictEqual(0);
                expect(result.entryList).toStrictEqual([
                    {
                        extendedPanId: [0, 0, 0, 0, 0, 0, 0, 0],
                        eui64: children[0].ieee,
                        nwkAddress: children[0].nwk,
                        deviceType: 2,
                        rxOnWhenIdle: 0,
                        relationship: 1,
                        reserved1: 0,
                        permitJoining: 2,
                        reserved2: 0,
                        depth: 1,
                        lqi: 0,
                    },
                    expect.objectContaining({eui64: children[1].ieee, nwkAddress: children[1].nwk, deviceType: 1, rxOnWhenIdle: 1, lqi: 0}),
                    expect.objectContaining({eui64: children[2].ieee, nwkAddress: children[2].nwk, deviceType: 3, rxOnWhenIdle: 1, lqi: 0}),
                ]);
            });

            it("honours the start index", () => {
                const response = respond(Zdo.ClusterId.LQI_TABLE_REQUEST, request(3), context({children}));
                const [, result] = decode(response, Zdo.ClusterId.LQI_TABLE_RESPONSE) as [Zdo.Status, LQITableResponse];

                expect(result.neighborTableEntries).toStrictEqual(5);
                expect(result.startIndex).toStrictEqual(3);
                expect(result.entryList.map((e) => e.nwkAddress)).toStrictEqual([children[3].nwk, children[4].nwk]);
            });

            it("returns no entries past the end of the table", () => {
                const response = respond(Zdo.ClusterId.LQI_TABLE_REQUEST, request(9), context({children}));
                const [, result] = decode(response, Zdo.ClusterId.LQI_TABLE_RESPONSE) as [Zdo.Status, LQITableResponse];

                expect(result).toStrictEqual({neighborTableEntries: 5, startIndex: 9, entryList: []});
            });

            it("returns undefined for a truncated request", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.LQI_TABLE_REQUEST, request(), context({children}))).toBeUndefined();
            });
        });

        describe("Mgmt_Rtg_req", () => {
            const routes = Array.from({length: 12}, (_, i) => ({destination: 0x2000 + i, nextHop: 0x3000 + i, pathCost: 1}));

            it("returns the route table entries", () => {
                const response = respond(Zdo.ClusterId.ROUTING_TABLE_REQUEST, request(0), context({routes}));
                const [status, result] = decode(response, Zdo.ClusterId.ROUTING_TABLE_RESPONSE) as [Zdo.Status, RoutingTableResponse];

                expect(status).toStrictEqual(Zdo.Status.SUCCESS);
                expect(response.payload[0]).toStrictEqual(SEQ);
                expect(result.routingTableEntries).toStrictEqual(12);
                expect(result.startIndex).toStrictEqual(0);
                expect(result.entryList).toHaveLength(10);
                expect(result.entryList[0]).toStrictEqual({
                    destinationAddress: 0x2000,
                    status: "ACTIVE",
                    memoryConstrained: 0,
                    manyToOne: 0,
                    routeRecordRequired: 0,
                    reserved1: 0,
                    nextHopAddress: 0x3000,
                });
            });

            it("honours the start index", () => {
                const response = respond(Zdo.ClusterId.ROUTING_TABLE_REQUEST, request(10), context({routes}));
                const [, result] = decode(response, Zdo.ClusterId.ROUTING_TABLE_RESPONSE) as [Zdo.Status, RoutingTableResponse];

                expect(result.routingTableEntries).toStrictEqual(12);
                expect(result.startIndex).toStrictEqual(10);
                expect(result.entryList.map((e) => [e.destinationAddress, e.nextHopAddress])).toStrictEqual([
                    [0x200a, 0x300a],
                    [0x200b, 0x300b],
                ]);
            });

            it("returns undefined for a truncated request", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.ROUTING_TABLE_REQUEST, request(), context({routes}))).toBeUndefined();
            });
        });

        describe("Any other cluster", () => {
            it("returns undefined", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.BINDING_TABLE_REQUEST, request(0), context())).toBeUndefined();
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, request(0), context())).toBeUndefined();
            });

            it("returns undefined for an empty request", () => {
                expect(buildCoordinatorZdoResponse(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.alloc(0), context())).toBeUndefined();
            });
        });
    });
});
