import { BlockType } from "@/code/World/Texture/BlockType";
import {
	createMachineRecord,
	type Facing,
	MachineKind,
	type MachineRecord,
} from "./MachineTypes";

/**
 * Per-position machine state and its persistence.
 *
 * Mirrors `StationManager` (localStorage, version-tagged records, tolerant
 * validation). Singleplayer-first: the server has no machine simulation yet,
 * so the client owns the state. Breaking a machine should call
 * `forgetMachine` so no stale record lingers.
 */

const STORAGE_KEY = "b102.machines.v1";

export type DrillSpec = { level: number; ticksPerOre: number };

/** Machine kind per block id, for the interaction switch and the runtime. */
export const MACHINE_KIND_BY_BLOCK: Readonly<
	Partial<Record<BlockType, MachineKind>>
> = {
	[BlockType.BurnerDrill]: MachineKind.Drill,
	[BlockType.IronDrill]: MachineKind.Drill,
	[BlockType.DeepDrill]: MachineKind.Drill,
	[BlockType.WoodenBelt]: MachineKind.Belt,
	[BlockType.IronBelt]: MachineKind.Belt,
	[BlockType.WoodenBeltNorth]: MachineKind.Belt,
	[BlockType.WoodenBeltEast]: MachineKind.Belt,
	[BlockType.WoodenBeltSouth]: MachineKind.Belt,
	[BlockType.WoodenBeltWest]: MachineKind.Belt,
	[BlockType.IronBeltNorth]: MachineKind.Belt,
	[BlockType.IronBeltEast]: MachineKind.Belt,
	[BlockType.IronBeltSouth]: MachineKind.Belt,
	[BlockType.IronBeltWest]: MachineKind.Belt,
	[BlockType.Loader]: MachineKind.Loader,
	[BlockType.Assembler]: MachineKind.Assembler,
	[BlockType.BurnerGenerator]: MachineKind.Generator,
	[BlockType.Cable]: MachineKind.Cable,
};

/** Mining level and cycle time per drill block. */
export const DRILL_SPECS: Readonly<Partial<Record<BlockType, DrillSpec>>> = {
	[BlockType.BurnerDrill]: { level: 2, ticksPerOre: 40 },
	[BlockType.IronDrill]: { level: 4, ticksPerOre: 20 },
	[BlockType.DeepDrill]: { level: 8, ticksPerOre: 10 },
};

/** Ticks per belt hop per belt block (20 ticks = 1 s). */
export const BELT_HOP_TICKS: Readonly<Partial<Record<BlockType, number>>> = {
	[BlockType.WoodenBelt]: 10, // 2 items/s
	[BlockType.IronBelt]: 5, // 4 items/s
	[BlockType.WoodenBeltNorth]: 10,
	[BlockType.WoodenBeltEast]: 10,
	[BlockType.WoodenBeltSouth]: 10,
	[BlockType.WoodenBeltWest]: 10,
	[BlockType.IronBeltNorth]: 5,
	[BlockType.IronBeltEast]: 5,
	[BlockType.IronBeltSouth]: 5,
	[BlockType.IronBeltWest]: 5,
};

/** Whether a belt block belongs to the iron tier (legacy or directional). */
export function isIronBelt(blockId: number): boolean {
	return (
		blockId === BlockType.IronBelt ||
		(blockId >= BlockType.IronBeltNorth && blockId <= BlockType.IronBeltWest)
	);
}

/** Facing encoded in a belt block. Universal belts are always facing 0. */
export function beltFacingForBlock(blockId: number): Facing | null {
	if (
		blockId >= BlockType.WoodenBeltNorth &&
		blockId <= BlockType.WoodenBeltWest
	) {
		return (blockId - BlockType.WoodenBeltNorth) as Facing;
	}
	if (blockId >= BlockType.IronBeltNorth && blockId <= BlockType.IronBeltWest) {
		return (blockId - BlockType.IronBeltNorth) as Facing;
	}
	// The universal belt has no baked direction: its top arrow is the facing-0
	// one, and the first rotate turns it into a directional variant.
	if (blockId === BlockType.WoodenBelt || blockId === BlockType.IronBelt) {
		return 0;
	}
	return null;
}

/** Block id for a belt tier at a facing (arrow baked into that direction). */
export function beltBlockFor(iron: boolean, facing: Facing): number {
	const first = iron ? BlockType.IronBeltNorth : BlockType.WoodenBeltNorth;
	return first + facing;
}

/**
 * Machine facing for a player looking along `yaw`.
 *
 * Camera forward is (sin yaw, cos yaw); facing 0 = -Z, 1 = +X, 2 = +Z,
 * 3 = -X. So yaw 0 is facing 2 and each quarter turn steps clockwise.
 */
export function facingFromYaw(yaw: number): Facing {
	const quarter = Math.round(yaw / (Math.PI / 2)) & 3;
	return ((2 - quarter + 4) & 3) as Facing;
}

export function machineKindForBlock(blockId: number): MachineKind | undefined {
	return MACHINE_KIND_BY_BLOCK[blockId as BlockType];
}

export function isMachineBlock(blockId: number): boolean {
	return machineKindForBlock(blockId) !== undefined;
}

// ─── Store ───

let allMachines: Map<string, MachineRecord> | null = null;

function posKey(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

function isStack(value: unknown): boolean {
	if (value === null) return true;
	if (typeof value !== "object") return false;
	const stack = value as { itemId?: unknown; stackSize?: unknown };
	return Number.isInteger(stack.itemId) && Number.isInteger(stack.stackSize);
}

function isValidRecord(value: unknown): value is MachineRecord {
	if (value === null || typeof value !== "object") return false;
	const record = value as Partial<MachineRecord>;

	if (record.v !== 1) return false;
	if (typeof record.kind !== "string") return false;
	if (!Number.isInteger(record.facing)) return false;
	if (!Number.isInteger(record.burnRemaining)) return false;
	if (!Number.isInteger(record.progress)) return false;
	if (!Number.isInteger(record.targetId)) return false;
	if (typeof record.carriedProgress !== "number") return false;

	if (
		!isStack(record.carried) ||
		!isStack(record.fuel) ||
		!isStack(record.output)
	) {
		return false;
	}
	if (!Array.isArray(record.inputs) || !record.inputs.every(isStack)) {
		return false;
	}

	return true;
}

function loadAll(): Map<string, MachineRecord> {
	if (allMachines !== null) return allMachines;
	allMachines = new Map();
	if (typeof window === "undefined") return allMachines;

	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (raw === null) return allMachines;

		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object") return allMachines;

		for (const [key, value] of Object.entries(
			parsed as Record<string, unknown>,
		)) {
			if (isValidRecord(value)) allMachines.set(key, value);
		}
	} catch (error) {
		console.warn("MachineManager: failed to load saved machines.", error);
	}

	return allMachines;
}

/** True when in-memory records have not been written to localStorage yet. */
let storageDirty = false;

function saveAll(): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify(Object.fromEntries(loadAll())),
		);
	} catch (error) {
		console.warn("MachineManager: failed to save machines.", error);
	}
}

/** Discard cached state. Test-only. */
export function resetMachineStoreForTests(): void {
	allMachines = null;
	storageDirty = false;
}

/** Read-through, creating an empty record if none exists. */
export function getMachineRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	const saved = loadAll().get(posKey(x, y, z));
	if (saved === undefined) return createMachineRecord(kind);
	// Copy so callers never mutate the store in place.
	return structuredClone(saved);
}

/**
 * Update one record IN MEMORY only; call flushMachineStore to persist.
 *
 * Separated because saving each record individually serializes the whole
 * store per record - O(N^2) work for N records on every save cadence.
 */
export function updateMachineRecord(
	x: number,
	y: number,
	z: number,
	record: MachineRecord,
): void {
	loadAll().set(posKey(x, y, z), structuredClone(record));
	storageDirty = true;
}

/** Write every pending record update to localStorage in one pass. */
export function flushMachineStore(): void {
	if (!storageDirty) return;
	storageDirty = false;
	saveAll();
}

/** Update and persist immediately (interaction paths). */
export function saveMachineRecord(
	x: number,
	y: number,
	z: number,
	record: MachineRecord,
): void {
	updateMachineRecord(x, y, z, record);
	flushMachineStore();
}

/** Rotate a machine's facing and persist it. */
export function rotateMachine(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): Facing {
	const record = getMachineRecord(x, y, z, kind);
	record.facing = ((record.facing + 1) & 3) as Facing;
	saveMachineRecord(x, y, z, record);
	return record.facing;
}

/** Called when a machine block is broken, so its record does not linger. */
export function forgetMachine(x: number, y: number, z: number): void {
	if (loadAll().delete(posKey(x, y, z))) saveAll();
}
