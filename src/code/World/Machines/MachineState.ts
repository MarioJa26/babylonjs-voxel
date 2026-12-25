
import type { MachineHost } from "./MachineHost";
import { type MachineKind, type MachineRecord, packPos } from "./MachineTypes";

export interface TrackedMachine {
	x: number;
	y: number;
	z: number;
	blockId: number;
	kind: MachineKind;
	record: MachineRecord;
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	saved: Float64Array | null;
	key: number;
	power: number;
	sleep: number;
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

export const tracked = new Map<number, TrackedMachine>();

export const key = packPos;

export const activeMachines: TrackedMachine[] = [];


let beltTopologyDirty = true;
let powerStructureDirty = true;
let trackedVersion = 0;

export function isBeltTopologyDirty(): boolean {
	return beltTopologyDirty;
}

export function clearBeltTopologyDirty(): void {
	beltTopologyDirty = false;
}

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

export function markTrackedSetChanged(): void {
	beltTopologyDirty = true;
	powerStructureDirty = true;
	trackedVersion++;
}

export function clearMachineState(): void {
	tracked.clear();
	activeMachines.length = 0;
	beltTopologyDirty = true;
	powerStructureDirty = true;
	trackedVersion++;
}
