/**
 * Shared mutable state of the machine runtime.
 *
 * The runtime is split by concern (scan, power, tick, transfer), but all of
 * them operate on one tracked set and one set of derived caches. Keeping that
 * state here - instead of inside any one of those modules - lets each concern
 * import it without creating a cycle through the orchestrator.
 */

import type { MachineKind, MachineRecord } from "./MachineTypes";

export interface TrackedMachine {
	x: number;
	y: number;
	z: number;
	blockId: number;
	kind: MachineKind;
	record: MachineRecord;
	/** Signature of the record as last persisted ("" = never). */
	savedSignature: string;
	/** Position key, computed once so hot paths never rebuild the string. */
	key: string;
	/** Network power factor, refreshed once a second (0 = unpowered). */
	power: number;
}

/** Every machine discovered this session, by position key. */
export const tracked = new Map<string, TrackedMachine>();

export function key(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

/** Machines that run through tickMachine: everything but belts and cables. */
export const activeMachines: TrackedMachine[] = [];

// ─── Derived-cache dirty flags ───
// The belt graph, the machine lists and the power structure are derived from
// the tracked set. They change only when a machine is added/removed/rotated,
// so the flags say when a rebuild is due.

let beltTopologyDirty = true;
let powerStructureDirty = true;

export function isBeltTopologyDirty(): boolean {
	return beltTopologyDirty;
}

export function clearBeltTopologyDirty(): void {
	beltTopologyDirty = false;
}

/** The belt graph / lists need a rebuild (rotation, player chunk change). */
export function markBeltTopologyDirty(): void {
	beltTopologyDirty = true;
}

export function isPowerStructureDirty(): boolean {
	return powerStructureDirty;
}

export function clearPowerStructureDirty(): void {
	powerStructureDirty = false;
}

/** A machine entered or left the tracked set: everything derived is stale. */
export function markTrackedSetChanged(): void {
	beltTopologyDirty = true;
	powerStructureDirty = true;
}

/** Drop the tracked set and everything derived from it. */
export function clearMachineState(): void {
	tracked.clear();
	activeMachines.length = 0;
	beltTopologyDirty = true;
	powerStructureDirty = true;
}
