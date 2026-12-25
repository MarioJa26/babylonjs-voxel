import { BlockType } from "@/code/World/Texture/BlockType";
import {
	createMachineRecord,
	FACING_DELTAS,
	type Facing,
	type ItemStack,
	MachineKind,
	type MachineRecord,
} from "./MachineTypes";


const STORAGE_KEY = "b102.machines.v1";

export type DrillSpec = { level: number; ticksPerOre: number };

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

export const DRILL_SPECS: Readonly<Partial<Record<BlockType, DrillSpec>>> = {
	[BlockType.BurnerDrill]: { level: 2, ticksPerOre: 40 },
	[BlockType.IronDrill]: { level: 4, ticksPerOre: 20 },
	[BlockType.DeepDrill]: { level: 8, ticksPerOre: 10 },
};

export const BELT_HOP_TICKS: Readonly<Partial<Record<BlockType, number>>> = {
	[BlockType.WoodenBelt]: 10,
	[BlockType.IronBelt]: 5,
	[BlockType.WoodenBeltNorth]: 10,
	[BlockType.WoodenBeltEast]: 10,
	[BlockType.WoodenBeltSouth]: 10,
	[BlockType.WoodenBeltWest]: 10,
	[BlockType.IronBeltNorth]: 5,
	[BlockType.IronBeltEast]: 5,
	[BlockType.IronBeltSouth]: 5,
	[BlockType.IronBeltWest]: 5,
	[BlockType.Splitter]: 10,
	[BlockType.SplitterNorth]: 10,
	[BlockType.SplitterEast]: 10,
	[BlockType.SplitterSouth]: 10,
	[BlockType.SplitterWest]: 10,
};

export function isIronBelt(blockId: number): boolean {
	return (
		blockId === BlockType.IronBelt ||
		(blockId >= BlockType.IronBeltNorth && blockId <= BlockType.IronBeltWest)
	);
}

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
	if (blockId === BlockType.WoodenBelt || blockId === BlockType.IronBelt) {
		return 0;
	}
	return null;
}

export function beltBlockFor(iron: boolean, facing: Facing): number {
	const first = iron ? BlockType.IronBeltNorth : BlockType.WoodenBeltNorth;
	return first + facing;
}

export function isSplitterBlock(blockId: number): boolean {
	return (
		blockId === BlockType.Splitter ||
		(blockId >= BlockType.SplitterNorth && blockId <= BlockType.SplitterWest)
	);
}

export function splitterFacingForBlock(blockId: number): Facing | null {
	if (blockId >= BlockType.SplitterNorth && blockId <= BlockType.SplitterWest) {
		return (blockId - BlockType.SplitterNorth) as Facing;
	}
	if (blockId === BlockType.Splitter) return 0;
	return null;
}

export function splitterBlockFor(facing: Facing): number {
	return BlockType.SplitterNorth + facing;
}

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
	if (leftId !== undefined && splitterFacingForBlock(leftId) === facing) {
		return { x: x - rdx, y, z: z - rdz };
	}
	return { x, y, z };
}

export function facingFromYaw(yaw: number): Facing {
	const quarter = Math.round(yaw / (Math.PI / 2)) & 3;
	return ((2 - quarter + 4) & 3) as Facing;
}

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


let allMachines: Map<string, MachineRecord> | null = null;

const recordJson = new Map<string, string>();

function cloneStack(stack: ItemStack | null): ItemStack | null {
	return stack === null
		? null
		: { itemId: stack.itemId, stackSize: stack.stackSize };
}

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

export function resetMachineStoreForTests(): void {
	allMachines = null;
	recordJson.clear();
	storageDirty = false;
}

export function getMachineRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	const saved = loadAll().get(posKey(x, y, z));
	if (saved === undefined) return createMachineRecord(kind);
	return cloneRecord(saved);
}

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

export function flushMachineStore(): void {
	if (!storageDirty) return;
	storageDirty = false;
	saveAll();
}

export function saveMachineRecord(
	x: number,
	y: number,
	z: number,
	record: MachineRecord,
): void {
	updateMachineRecord(x, y, z, record);
	flushMachineStore();
}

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

export function forgetMachine(x: number, y: number, z: number): void {
	const k = posKey(x, y, z);
	if (loadAll().delete(k)) {
		recordJson.delete(k);
		storageDirty = true;
	}
}


const INDEX_KEY = "b102.machineIndex.v1";

export type SavedMachineIndexEntry = {
	x: number;
	y: number;
	z: number;
	blockId: number;
};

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
