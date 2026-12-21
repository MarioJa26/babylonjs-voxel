/**
 * Shared mutable state of the machine runtime.
 *
 * The runtime is split by concern (scan, power, tick, transfer), but all of
 * them operate on one tracked set and one set of derived caches. Keeping that
 * state here - instead of inside any one of those modules - lets each concern
 * import it without creating a cycle through the orchestrator.
 */

import type { MachineHost } from "./MachineHost";
import { type MachineKind, type MachineRecord, packPos } from "./MachineTypes";

export interface TrackedMachine {
	x: number;
	y: number;
	z: number;
	blockId: number;
	kind: MachineKind;
	record: MachineRecord;
	/**
	 * Movable base owning this machine (null = the world). `x,y,z` are the
	 * runtime coordinates (a synthetic slice for a host); `lx,ly,lz` are the
	 * block coordinates inside the host (equal to x,y,z in the world).
	 */
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	/** Fingerprint of the record as last persisted (null = never). */
	saved: Float64Array | null;
	/** Numeric position key, computed once (see packPos). */
	key: number;
	/** Network power factor, refreshed once a second (0 = unpowered). */
	power: number;
	/**
	 * Ticks left to skip while the machine is blocked (no fuel, output full,
	 * nothing to do). Reset by anything that could unblock it: an item inserted
	 * or extracted, a power refresh, an external record write.
	 */
	sleep: number;
	/** Packed chunk id, filled lazily by the validation pass. */
	chunkId: bigint | null;
}

export function createTracked(
	x: number,
	y: number,
	z: number,
	blockId: number,
	kind: MachineKind,
	record: MachineRecord,
	host: MachineHost | null = null,
	lx = x,
	ly = y,
	lz = z,
): TrackedMachine {
	return {
		x,
		y,
		z,
		blockId,
		kind,
		record,
		host,
		lx,
		ly,
		lz,
		saved: null,
		key: packPos(x, y, z),
		power: 0,
		sleep: 0,
		chunkId: null,
	};
}

/** Every machine discovered this session, by numeric position key. */
export const tracked = new Map<number, TrackedMachine>();

export const key = packPos;

/** Machines that run through tickMachine: everything but belts and cables. */
export const activeMachines: TrackedMachine[] = [];

// ─── Derived-cache dirty flags ───
// The belt graph, the machine lists and the power structure are derived from
// the tracked set. They change only when a machine is added/removed/rotated,
// so the flags say when a rebuild is due.

let beltTopologyDirty = true;
let powerStructureDirty = true;
/** Bumped whenever the tracked set changes; lets the index save skip no-ops. */
let trackedVersion = 0;

export function isBeltTopologyDirty(): boolean {
	return beltTopologyDirty;
}

export function clearBeltTopologyDirty(): void {
	beltTopologyDirty = false;
}

/** The belt graph / lists need a rebuild (rotation, record replaced). */
export function markBeltTopologyDirty(): void {
	beltTopologyDirty = true;
}

export function isPowerStructureDirty(): boolean {
	return powerStructureDirty;
}

export function clearPowerStructureDirty(): void {
	powerStructureDirty = false;
}

export function getTrackedVersion(): number {
	return trackedVersion;
}

/** A machine entered or left the tracked set: everything derived is stale. */
export function markTrackedSetChanged(): void {
	beltTopologyDirty = true;
	powerStructureDirty = true;
	trackedVersion++;
}

/** Drop the tracked set and everything derived from it. */
export function clearMachineState(): void {
	tracked.clear();
	activeMachines.length = 0;
	beltTopologyDirty = true;
	powerStructureDirty = true;
	trackedVersion++;
}
