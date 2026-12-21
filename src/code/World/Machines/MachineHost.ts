/**
 * A movable machine host: a boat (or any future moving base) whose block grid
 * travels through the world.
 *
 * Machines on a host live in the host's local block grid, so their identity
 * cannot be a world position - the world position changes as the host moves.
 * The runtime addresses them with synthetic coordinates from a reserved
 * region (one Y slice per host), which keeps the numeric tracked-set keys,
 * belt graph and adjacency logic exactly the same as for world machines; the
 * host translates between local blocks, synthetic runtime coordinates and
 * real world space.
 *
 * Machine records of a host are owned by the host (and saved with it), not by
 * the global machine store.
 */

import type { MachineKind, MachineRecord } from "./MachineTypes";

export type MachinePoint = { x: number; y: number; z: number };

export interface MachineHost {
	getBlockLocal(x: number, y: number, z: number): number;
	getBlockStateLocal(x: number, y: number, z: number): number;
	isInsideLocalBounds(x: number, y: number, z: number): boolean;
	/** Block-local point -> real world space (writes into `ref`). */
	localToWorldCenterToRef(
		x: number,
		y: number,
		z: number,
		ref: MachinePoint,
	): void;
	/** Host block edits (machine placed/broken) that the runtime must see. */
	subscribeBlockChanges(
		listener: (
			localX: number,
			localY: number,
			localZ: number,
			blockId: number,
			blockState: number,
		) => void,
	): () => void;
	getHostMachineRecord(
		x: number,
		y: number,
		z: number,
		kind: MachineKind,
	): MachineRecord;
	saveHostMachineRecord(
		x: number,
		y: number,
		z: number,
		record: MachineRecord,
	): void;
	forgetHostMachineRecord(x: number, y: number, z: number): void;
	setBlockLocal(
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState?: number,
	): void;
}

/**
 * One addressable machine: either a world block or a block inside a host.
 * `x,y,z` are always the runtime coordinates (what the tracked set is keyed
 * by); `lx,ly,lz` are the host-local block coordinates.
 */
export type MachineAddress = {
	host: MachineHost | null;
	x: number;
	y: number;
	z: number;
	lx: number;
	ly: number;
	lz: number;
};

// ─── Host registry ───
// Each host owns a 32-block Y slice of a coordinate region far above the
// finite world (the world is generated around sea level; nothing builds at
// y = 8000). X/Z are the host-local block coordinates. packPos covers this:
// Y +-16384, X/Z +-262144.

const HOST_BASE_Y = 8000;
const HOST_STRIDE = 32;

const hostsBySlot: (MachineHost | null)[] = [];
const slotByHost = new WeakMap<MachineHost, number>();
let nextSlot = 0;

export function registerMachineHost(host: MachineHost): void {
	if (slotByHost.has(host)) return;
	const slot = nextSlot++;
	hostsBySlot[slot] = host;
	slotByHost.set(host, slot);
}

export function unregisterMachineHost(host: MachineHost): void {
	const slot = slotByHost.get(host);
	if (slot === undefined) return;
	hostsBySlot[slot] = null;
	slotByHost.delete(host);
}

/** Every live host (the runtime registers new ones as they appear). */
export function getMachineHosts(): readonly MachineHost[] {
	const result: MachineHost[] = [];
	for (const host of hostsBySlot) if (host !== null) result.push(host);
	return result;
}

export function isMachineHostRegistered(host: MachineHost): boolean {
	return slotByHost.has(host);
}

/** Whether a runtime Y is in the host region (never a real world block). */
export function isHostRuntimeY(y: number): boolean {
	return y >= HOST_BASE_Y;
}

/** Runtime coordinates of a host-local block. */
export function hostRuntimeCoords(
	host: MachineHost,
	lx: number,
	ly: number,
	lz: number,
	out: MachineAddress,
): MachineAddress {
	const slot = slotByHost.get(host) ?? 0;
	out.host = host;
	out.x = lx;
	out.y = HOST_BASE_Y + slot * HOST_STRIDE + ly;
	out.z = lz;
	out.lx = lx;
	out.ly = ly;
	out.lz = lz;
	return out;
}

/** A world block address (no host). */
export function worldMachineAddress(
	x: number,
	y: number,
	z: number,
	out: MachineAddress,
): MachineAddress {
	out.host = null;
	out.x = x;
	out.y = y;
	out.z = z;
	out.lx = x;
	out.ly = y;
	out.lz = z;
	return out;
}

const scratchAddress: MachineAddress = {
	host: null,
	x: 0,
	y: 0,
	z: 0,
	lx: 0,
	ly: 0,
	lz: 0,
};

/**
 * Resolve runtime coordinates to their address: a host machine when the
 * coordinates fall in a live host's slice, a world block otherwise.
 *
 * Returns a shared scratch object - read the fields immediately, do not
 * retain the reference across another resolve.
 */
export function resolveMachineAddress(
	x: number,
	y: number,
	z: number,
): MachineAddress {
	if (y >= HOST_BASE_Y) {
		const dy = y - HOST_BASE_Y;
		const slot = Math.floor(dy / HOST_STRIDE);
		const host = hostsBySlot[slot];
		if (host) {
			const ly = dy - slot * HOST_STRIDE;
			if (host.isInsideLocalBounds(x, ly, z)) {
				scratchAddress.host = host;
				scratchAddress.x = x;
				scratchAddress.y = y;
				scratchAddress.z = z;
				scratchAddress.lx = x;
				scratchAddress.ly = ly;
				scratchAddress.lz = z;
				return scratchAddress;
			}
		}
	}
	return worldMachineAddress(x, y, z, scratchAddress);
}
