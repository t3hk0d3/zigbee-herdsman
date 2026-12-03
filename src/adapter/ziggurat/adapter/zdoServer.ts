import {Buffalo} from "../../../buffalo";
import type {Eui64} from "../../../zspec/tstypes";
import {eui64LEBufferToHex} from "../../../zspec/utils";
import * as Zdo from "../../../zspec/zdo";
import {ChildDeviceType, type ChildEntry, type RouteEntry} from "../driver/wire";

/** An endpoint the coordinator exposes. */
export interface CoordinatorEndpoint {
    endpoint: number;
    profileId: number;
    deviceId: number;
    inputClusters: number[];
    outputClusters: number[];
}

/** What the coordinator knows about itself and its network, read when a request is answered. */
export interface CoordinatorContext {
    ieee: Eui64;
    children: ChildEntry[];
    routes: RouteEntry[];
    endpoints: CoordinatorEndpoint[];
}

/** Primary trust center (bit 0), stack compliance revision 22 (bits 9-15). */
export const NODE_DESC_SERVER_MASK = 0x2c01;
/** Open Home Foundation. */
export const MANUFACTURER_CODE_DEFAULT = 0x134b;
/** Xiaomi/Lumi devices only finish joining when the coordinator reports this code. */
export const MANUFACTURER_CODE_LUMI = 0x115f;

/** Xiaomi and Lumi OUIs, as the first three bytes of the lowercase hex EUI64. */
const LUMI_OUIS = ["04cf8c", "54ef44"];

const HA_PROFILE_ID = 0x0104;
const GP_PROFILE_ID = 0xa1e0;
const HA_ENDPOINT = 1;
const GP_ENDPOINT = 242;
const DEVICE_VERSION = 1;

/** Endpoints 1 (Home Automation) and 242 (Green Power), with the cluster lists zigbee-on-host registers. */
export const COORDINATOR_ENDPOINTS: CoordinatorEndpoint[] = [
    {
        endpoint: HA_ENDPOINT,
        profileId: HA_PROFILE_ID,
        deviceId: 0x65,
        inputClusters: [
            0x0000, // Basic
            0x0003, // Identify
            0x0006, // On/off
            0x0008, // Level Control
            0x000a, // Time
            0x0019, // Over the Air Bootloading
            0x001a, // Power Profile
            0x0300, // Color Control
        ],
        outputClusters: [
            0x0000, // Basic
            0x0003, // Identify
            0x0004, // Groups
            0x0005, // Scenes
            0x0006, // On/off
            0x0008, // Level Control
            0x0020, // Poll Control
            0x0300, // Color Control
            0x0400, // Illuminance Measurement
            0x0402, // Temperature Measurement
            0x0405, // Relative Humidity Measurement
            0x0406, // Occupancy Sensing
            0x0500, // IAS Zone
            0x0702, // Simple Metering
            0x0b01, // Meter Identification
            0x0b03, // Appliance Statistics
            0x0b04, // Electrical Measurement
            0x1000, // touchlink
        ],
    },
    {
        endpoint: GP_ENDPOINT,
        profileId: GP_PROFILE_ID,
        deviceId: 0x66,
        inputClusters: [0x0021], // Green Power
        outputClusters: [0x0021], // Green Power
    },
];

/**
 * Neighbour entries per Mgmt_Lqi_rsp: 5 header bytes + 3 * 22 bytes = 71 bytes, which fits an APS payload with security.
 * (zigbee-on-host does not cap the entries and relies on its own fragmentation-free limit of 255.)
 */
const LQI_ENTRIES_PER_RESPONSE = 3;
/** Route entries per Mgmt_Rtg_rsp: 5 header bytes + 10 * 5 bytes = 55 bytes. */
const ROUTE_ENTRIES_PER_RESPONSE = 10;

const COORDINATOR_NWK = 0x0000;
/** The extended PAN ID is not part of the context: report "unknown" (all zero). */
const UNKNOWN_EXTENDED_PAN_ID = Buffer.alloc(8);
const NEIGHBOR_DEPTH = 1;
/** Neighbour relationship "child". */
const RELATIONSHIP_CHILD = 1;
/** Neighbour "permit joining" value "unknown". */
const PERMIT_JOINING_UNKNOWN = 2;
/** Routing table entry status "active". */
const ROUTE_STATUS_ACTIVE = 0;
const NEIGHBOR_DEVICE_TYPE_ROUTER = 1;
const NEIGHBOR_DEVICE_TYPE_END_DEVICE = 2;
const NEIGHBOR_DEVICE_TYPE_UNKNOWN = 3;

/** Whether the EUI64 belongs to Xiaomi or Lumi. */
export function isLumiOui(ieee: Eui64): boolean {
    return LUMI_OUIS.includes(ieee.slice(2, 8).toLowerCase());
}

function newBuffalo(seq: number): Buffalo {
    const buffalo = new Buffalo(Buffer.alloc(128));

    buffalo.writeUInt8(seq);

    return buffalo;
}

function nodeDescriptor(requester: Eui64 | undefined): Buffer {
    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt16(COORDINATOR_NWK);
    buffalo.writeUInt8(0x00); // logical type coordinator, no fragmentation
    buffalo.writeUInt8(0x08 << 3); // APS flags 0, 2.4 GHz band
    // FFD (0x02) | mains powered (0x04) | rx on when idle (0x08) | allocate address (0x80)
    buffalo.writeUInt8(0x02 | 0x04 | 0x08 | 0x80);
    buffalo.writeUInt16(requester !== undefined && isLumiOui(requester) ? MANUFACTURER_CODE_LUMI : MANUFACTURER_CODE_DEFAULT);
    buffalo.writeUInt8(82); // maximum buffer size
    buffalo.writeUInt16(128); // maximum incoming transfer size
    buffalo.writeUInt16(NODE_DESC_SERVER_MASK);
    buffalo.writeUInt16(128); // maximum outgoing transfer size
    buffalo.writeUInt8(0x00); // descriptor capability field

    return buffalo.getWritten();
}

function powerDescriptor(): Buffer {
    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt16(COORDINATOR_NWK);
    // current power mode "receiver on when idle" (0) | available power sources "mains" (1) << 4
    buffalo.writeUInt8(0x10);
    // current power source "mains" (1) | current power source level 100 % (0b1100) << 4
    buffalo.writeUInt8(0xc1);

    return buffalo.getWritten();
}

function activeEndpoints(endpoints: CoordinatorEndpoint[]): Buffer {
    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt16(COORDINATOR_NWK);
    buffalo.writeUInt8(endpoints.length);
    buffalo.writeListUInt8(endpoints.map((e) => e.endpoint));

    return buffalo.getWritten();
}

/** Simple_Desc_rsp with a failure status: status and NWK address only. */
function simpleDescriptorFailure(status: Zdo.Status): Buffer {
    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(status);
    buffalo.writeUInt16(COORDINATOR_NWK);
    buffalo.writeUInt8(0); // descriptor length

    return buffalo.getWritten();
}

function simpleDescriptor(endpoint: CoordinatorEndpoint): Buffer {
    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt16(COORDINATOR_NWK);
    buffalo.writeUInt8(8 + (endpoint.inputClusters.length + endpoint.outputClusters.length) * 2);
    buffalo.writeUInt8(endpoint.endpoint);
    buffalo.writeUInt16(endpoint.profileId);
    buffalo.writeUInt16(endpoint.deviceId);
    buffalo.writeUInt8(DEVICE_VERSION);
    buffalo.writeUInt8(endpoint.inputClusters.length);
    buffalo.writeListUInt16(endpoint.inputClusters);
    buffalo.writeUInt8(endpoint.outputClusters.length);
    buffalo.writeListUInt16(endpoint.outputClusters);

    return buffalo.getWritten();
}

/** NWK_addr_rsp / IEEE_addr_rsp: always the single-device form, no associated device list. */
function addressResponse(ieee: Eui64, requestType: number): Buffer {
    const buffalo = newBuffalo(0);

    // 0 is a single device request, 1 an extended one; the extended list is not provided
    buffalo.writeUInt8(requestType > 1 ? Zdo.Status.INV_REQUESTTYPE : Zdo.Status.SUCCESS);
    buffalo.writeIeeeAddr(ieee);
    buffalo.writeUInt16(COORDINATOR_NWK);

    return buffalo.getWritten();
}

function matchDescriptors(request: Buffer, endpoints: CoordinatorEndpoint[]): Buffer | undefined {
    // seq, nwk (2), profile (2), input cluster count, input clusters, output cluster count, output clusters
    if (request.length < 6) {
        return undefined;
    }

    const profileId = request.readUInt16LE(3);
    const inputCount = request.readUInt8(5);
    const outputCountOffset = 6 + inputCount * 2;

    if (request.length < outputCountOffset + 1) {
        return undefined;
    }

    const outputCount = request.readUInt8(outputCountOffset);

    if (request.length < outputCountOffset + 1 + outputCount * 2) {
        return undefined;
    }

    const inputs: number[] = [];
    const outputs: number[] = [];

    for (let i = 0; i < inputCount; i++) {
        inputs.push(request.readUInt16LE(6 + i * 2));
    }

    for (let i = 0; i < outputCount; i++) {
        outputs.push(request.readUInt16LE(outputCountOffset + 1 + i * 2));
    }

    // an endpoint matches when the profile fits (0xFFFF is a wildcard) and any requested input cluster is one of its
    // input clusters or any requested output cluster is one of its output clusters
    const matches = endpoints
        .filter(
            (e) =>
                (profileId === 0xffff || e.profileId === profileId) &&
                (inputs.some((c) => e.inputClusters.includes(c)) || outputs.some((c) => e.outputClusters.includes(c))),
        )
        .map((e) => e.endpoint);

    if (matches.length === 0) {
        return undefined;
    }

    const buffalo = newBuffalo(0);

    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt16(COORDINATOR_NWK);
    buffalo.writeUInt8(matches.length);
    buffalo.writeListUInt8(matches);

    return buffalo.getWritten();
}

function lqiTable(children: ChildEntry[], startIndex: number): Buffer {
    const entries = children.slice(startIndex, startIndex + LQI_ENTRIES_PER_RESPONSE);
    const buffalo = new Buffalo(Buffer.alloc(5 + LQI_ENTRIES_PER_RESPONSE * 22));

    buffalo.writeUInt8(0);
    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt8(Math.min(children.length, 0xff));
    buffalo.writeUInt8(startIndex);
    buffalo.writeUInt8(entries.length);

    for (const child of entries) {
        const type =
            child.flags.deviceType === ChildDeviceType.Router
                ? NEIGHBOR_DEVICE_TYPE_ROUTER
                : child.flags.deviceType === ChildDeviceType.EndDevice
                  ? NEIGHBOR_DEVICE_TYPE_END_DEVICE
                  : NEIGHBOR_DEVICE_TYPE_UNKNOWN;

        buffalo.writeBuffer(UNKNOWN_EXTENDED_PAN_ID, 8);
        buffalo.writeIeeeAddr(child.ieee);
        buffalo.writeUInt16(child.nwk);
        buffalo.writeUInt8(type | ((child.flags.rxOnWhenIdle ? 1 : 0) << 2) | (RELATIONSHIP_CHILD << 4));
        buffalo.writeUInt8(PERMIT_JOINING_UNKNOWN);
        buffalo.writeUInt8(NEIGHBOR_DEPTH);
        buffalo.writeUInt8(0); // LQI: not tracked for children
    }

    return buffalo.getWritten();
}

function routingTable(routes: RouteEntry[], startIndex: number): Buffer {
    const entries = routes.slice(startIndex, startIndex + ROUTE_ENTRIES_PER_RESPONSE);
    const buffalo = new Buffalo(Buffer.alloc(5 + ROUTE_ENTRIES_PER_RESPONSE * 5));

    buffalo.writeUInt8(0);
    buffalo.writeUInt8(Zdo.Status.SUCCESS);
    buffalo.writeUInt8(Math.min(routes.length, 0xff));
    buffalo.writeUInt8(startIndex);
    buffalo.writeUInt8(entries.length);

    for (const route of entries) {
        buffalo.writeUInt16(route.destination);
        buffalo.writeUInt8(ROUTE_STATUS_ACTIVE);
        buffalo.writeUInt16(route.nextHop);
    }

    return buffalo.getWritten();
}

/**
 * Answer a ZDO request addressed to the coordinator, which the Ziggurat firmware has no ZDO server for.
 *
 * Requests are answered whatever NWK address they carry for the device of interest: the caller decides whether the
 * request concerns the coordinator. NWK_addr_req and IEEE_addr_req are only answered when they name the coordinator
 * and always in the single-device form (no associated device list, whatever the request type asks for).
 *
 * @param clusterId The request's ZDO cluster ID
 * @param request The request payload, led by the ZDO sequence byte
 * @param context What the coordinator knows about itself
 * @param requester The requester's EUI64, when known (Xiaomi/Lumi devices get their own manufacturer code)
 * @returns The response cluster ID and payload (led by the request's sequence byte), or undefined when no response is due
 */
export function buildCoordinatorZdoResponse(
    clusterId: Zdo.ClusterId,
    request: Buffer,
    context: CoordinatorContext,
    requester?: Eui64,
): {clusterId: Zdo.ClusterId; payload: Buffer} | undefined {
    if (request.length < 1) {
        return undefined;
    }

    const respond = (responseClusterId: Zdo.ClusterId, payload: Buffer | undefined) => {
        if (payload === undefined) {
            return undefined;
        }

        payload[0] = request[0];

        return {clusterId: responseClusterId, payload};
    };

    switch (clusterId) {
        case Zdo.ClusterId.NETWORK_ADDRESS_REQUEST: {
            // seq, IEEE (8), request type, start index
            if (request.length < 11) {
                return undefined;
            }

            const ieee = eui64LEBufferToHex(request.subarray(1, 9));

            return ieee === context.ieee.toLowerCase()
                ? respond(Zdo.ClusterId.NETWORK_ADDRESS_RESPONSE, addressResponse(context.ieee, request[9]))
                : undefined;
        }
        case Zdo.ClusterId.IEEE_ADDRESS_REQUEST: {
            // seq, NWK (2), request type, start index
            if (request.length < 5 || request.readUInt16LE(1) !== COORDINATOR_NWK) {
                return undefined;
            }

            return respond(Zdo.ClusterId.IEEE_ADDRESS_RESPONSE, addressResponse(context.ieee, request[3]));
        }
        case Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST:
            return respond(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE, nodeDescriptor(requester));
        case Zdo.ClusterId.POWER_DESCRIPTOR_REQUEST:
            return respond(Zdo.ClusterId.POWER_DESCRIPTOR_RESPONSE, powerDescriptor());
        case Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST:
            return respond(Zdo.ClusterId.ACTIVE_ENDPOINTS_RESPONSE, activeEndpoints(context.endpoints));
        case Zdo.ClusterId.SIMPLE_DESCRIPTOR_REQUEST: {
            // seq, NWK (2), endpoint
            if (request.length < 4) {
                return undefined;
            }

            const endpointId = request[3];
            const endpoint = context.endpoints.find((e) => e.endpoint === endpointId);

            if (endpoint) {
                return respond(Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE, simpleDescriptor(endpoint));
            }

            // endpoint 0 and above 254 are never valid; any other one is simply not active
            return respond(
                Zdo.ClusterId.SIMPLE_DESCRIPTOR_RESPONSE,
                simpleDescriptorFailure(endpointId === 0 || endpointId > 254 ? Zdo.Status.INVALID_EP : Zdo.Status.NOT_ACTIVE),
            );
        }
        case Zdo.ClusterId.MATCH_DESCRIPTORS_REQUEST:
            return respond(Zdo.ClusterId.MATCH_DESCRIPTORS_RESPONSE, matchDescriptors(request, context.endpoints));
        case Zdo.ClusterId.LQI_TABLE_REQUEST:
            // seq, start index
            return request.length < 2 ? undefined : respond(Zdo.ClusterId.LQI_TABLE_RESPONSE, lqiTable(context.children, request[1]));
        case Zdo.ClusterId.ROUTING_TABLE_REQUEST:
            return request.length < 2 ? undefined : respond(Zdo.ClusterId.ROUTING_TABLE_RESPONSE, routingTable(context.routes, request[1]));
        default:
            return undefined;
    }
}
