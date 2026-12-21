import { BlockType } from "@/code/World/Texture/BlockType";
import {
	createMachineRecord,
	FACING_DELTAS,
	type Facing,
	type ItemStack,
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
	[BlockType.Splitter]: MachineKind.Belt,
	[BlockType.SplitterNorth]: MachineKind.Belt,
	[BlockType.SplitterEast]: MachineKind.Belt,
	[BlockType.SplitterSouth]: MachineKind.Belt,
	[BlockType.SplitterWest]: MachineKind.Belt,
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
	// Splitters run at the wooden tier speed in v1.
	[BlockType.Splitter]: 10,
	[BlockType.SplitterNorth]: 10,
	[BlockType.SplitterEast]: 10,
	[BlockType.SplitterSouth]: 10,
	[BlockType.SplitterWest]: 10,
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

/** Whether a block is any splitter form (universal or directional). */
export function isSplitterBlock(blockId: number): boolean {
	return (
		blockId === BlockType.Splitter ||
		(blockId >= BlockType.SplitterNorth && blockId <= BlockType.SplitterWest)
	);
}

/** Facing encoded in a splitter block. The universal splitter always faces 0. */
export function splitterFacingForBlock(blockId: number): Facing | null {
	if (
		blockId >= BlockType.SplitterNorth &&
		blockId <= BlockType.SplitterWest
	) {
		return (blockId - BlockType.SplitterNorth) as Facing;
	}
	if (blockId === BlockType.Splitter) return 0;
	return null;
}

/** Block id for a splitter at a facing. */
export function splitterBlockFor(facing: Facing): number {
	return BlockType.SplitterNorth + facing;
}

/**
 * Anchor cell of the splitter pair containing (x, y, z): a cell is the
 * partner when the cell to its left (relative to facing) is a same-facing
 * splitter, and the anchor otherwise. `blockIdAt` abstracts the lookup
 * (tracked map in the runtime/transfer paths, world blocks in UI paths).
 * Returns the position itself for non-splitter blocks.
 */
export function splitterAnchorPos(
	x: number,
	y: number,
	z: number,
	blockId: number,
	blockIdAt: (x: number, y: number, z: number) => number | undefined,
): { x: number; y: number; z: number } {
	const facing = splitterFacingForBlock(blockId);
	if (facing === null) return { x, y, z };
	const [rdx, rdz] = FACING_DELTAS[(facing + 1) & 3];
	const leftId = blockIdAt(x - rdx, y, z - rdz);
	if (
		leftId !== undefined &&
		splitterFacingForBlock(leftId) === facing
	) {
		return { x: x - rdx, y, z: z - rdz };
	}
	return { x, y, z };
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

/**
 * Block id -> machine kind as a flat typed array (-1 = not a machine).
 * Scanning reads this once per cell; an indexed load beats a keyed object
 * lookup there.
 */
const KIND_TABLE = (() => {
	let maxId = 0;
	for (const id of Object.keys(MACHINE_KIND_BY_BLOCK)) {
		maxId = Math.max(maxId, Number(id));
	}
	const table = new Int8Array(maxId + 1).fill(-1);
	for (const [id, kind] of Object.entries(MACHINE_KIND_BY_BLOCK)) {
		table[Number(id)] = kind as number;
	}
	return table;
})();

export function machineKindForBlock(blockId: number): MachineKind | undefined {
	const kind = KIND_TABLE[blockId];
	if (kind === undefined || kind < 0) return undefined;
	return kind as MachineKind;
}

export function isMachineBlock(blockId: number): boolean {
	return machineKindForBlock(blockId) !== undefined;
}

// ─── Store ───

let allMachines: Map<string, MachineRecord> | null = null;

/**
 * Serialized `"key":{...}` fragment per record. A flush re-stringifies only
 * records that changed since the last one; everything else is reused as-is.
 */
const recordJson = new Map<string, string>();

function cloneStack(stack: ItemStack | null): ItemStack | null {
	return stack === null
		? null
		: { itemId: stack.itemId, stackSize: stack.stackSize };
}

/** Plain-field clone; much cheaper than structuredClone for this shape. */
function cloneRecord(record: MachineRecord): MachineRecord {
	const inputs: (ItemStack | null)[] = new Array(record.inputs.length);
	for (let i = 0; i < inputs.length; i++)
		inputs[i] = cloneStack(record.inputs[i]);
	return {
		v: 1,
		kind: record.kind,
		facing: record.facing,
		carried: cloneStack(record.carried),
		carriedProgress: record.carriedProgress,
		fuel: cloneStack(record.fuel),
		burnRemaining: record.burnRemaining,
		inputs,
		output: cloneStack(record.output),
		progress: record.progress,
		targetId: record.targetId,
	};
}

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

function serializeStore(): string {
	let out = "{";
	let first = true;
	for (const [k, record] of loadAll()) {
		let json = recordJson.get(k);
		if (json === undefined) {
			json = `${JSON.stringify(k)}:${JSON.stringify(record)}`;
			recordJson.set(k, json);
		}
		if (!first) out += ",";
		first = false;
		out += json;
	}
	return `${out}}`;
}

function saveAll(): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(STORAGE_KEY, serializeStore());
	} catch (error) {
		console.warn("MachineManager: failed to save machines.", error);
	}
}

/** Discard cached state. Test-only. */
export function resetMachineStoreForTests(): void {
	allMachines = null;
	recordJson.clear();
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
	return cloneRecord(saved);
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
	const k = posKey(x, y, z);
	loadAll().set(k, cloneRecord(record));
	recordJson.delete(k);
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
	const k = posKey(x, y, z);
	if (loadAll().delete(k)) {
		recordJson.delete(k);
		// Persisted with the next flush (runtime cadence / pagehide) instead of
		// re-serializing the whole store per broken block.
		storageDirty = true;
	}
}

// ─── Machine index ───
//
// A flat list of every known machine position. Restored at startup so a
// factory comes back without a chunk scan; the belt graph and power networks
// are derived from it. Kept separate from the records so it stays tiny.

const INDEX_KEY = "b102.machineIndex.v1";

export type SavedMachineIndexEntry = {
	x: number;
	y: number;
	z: number;
	blockId: number;
};

/** Read a record without knowing its kind (used by the index restore). */
export function peekMachineRecord(
	x: number,
	y: number,
	z: number,
): MachineRecord | undefined {
	const saved = loadAll().get(posKey(x, y, z));
	return saved === undefined ? undefined : structuredClone(saved);
}

export function saveMachineIndex(
	entries: Iterable<SavedMachineIndexEntry>,
): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(INDEX_KEY, JSON.stringify([...entries]));
	} catch (error) {
		console.warn("MachineManager: failed to save the machine index.", error);
	}
}

export function loadMachineIndex(): SavedMachineIndexEntry[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(INDEX_KEY);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const entries: SavedMachineIndexEntry[] = [];
		for (const value of parsed) {
			if (value === null || typeof value !== "object") continue;
			const entry = value as Partial<SavedMachineIndexEntry>;
			if (
				!Number.isInteger(entry.x) ||
				!Number.isInteger(entry.y) ||
				!Number.isInteger(entry.z) ||
				!Number.isInteger(entry.blockId)
			) {
				continue;
			}
			entries.push({
				x: entry.x as number,
				y: entry.y as number,
				z: entry.z as number,
				blockId: entry.blockId as number,
			});
		}
		return entries;
	} catch (error) {
		console.warn("MachineManager: failed to load the machine index.", error);
		return [];
	}
}
