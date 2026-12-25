
export enum MachineKind {
	Drill,
	Belt,
	Loader,
	Assembler,
	Generator,
	Cable,
}

export type ItemStack = { itemId: number; stackSize: number };

export type Facing = 0 | 1 | 2 | 3;

export const FACING_DELTAS: ReadonlyArray<readonly [number, number]> = [
	[0, -1],
	[1, 0],
	[0, 1],
	[-1, 0],
];

export function facingDelta(facing: Facing): readonly [number, number] {
	return FACING_DELTAS[facing & 3];
}

const POS_XZ_OFFSET = 262144;
const POS_Y_OFFSET = 16384;
const POS_Z_RANGE = 524288;
const POS_Y_RANGE = 32768;

export function packPos(x: number, y: number, z: number): number {
	return (
		((x + POS_XZ_OFFSET) * POS_Z_RANGE + (z + POS_XZ_OFFSET)) * POS_Y_RANGE +
		(y + POS_Y_OFFSET)
	);
}

export const MACHINE_TICKS_PER_SECOND = 20;

export const GENERATOR_POWER = 100;

export const MACHINE_POWER_DEMAND: Readonly<Record<MachineKind, number>> = {
	[MachineKind.Drill]: 30,
	[MachineKind.Belt]: 0,
	[MachineKind.Loader]: 5,
	[MachineKind.Assembler]: 50,
	[MachineKind.Generator]: 0,
	[MachineKind.Cable]: 0,
};

export function powerFactor(supply: number, demand: number): number {
	if (!(demand > 0)) return 1;
	if (!(supply > 0)) return 0;
	return Math.min(1, supply / demand);
}

export type MachineRecord = {
	v: 1;
	kind: MachineKind;
	facing: Facing;
	carried: ItemStack | null;
	carriedProgress: number;
	fuel: ItemStack | null;
	burnRemaining: number;
	inputs: (ItemStack | null)[];
	output: ItemStack | null;
	progress: number;
	targetId: number;
};

export function createMachineRecord(
	kind: MachineKind,
	facing: Facing = 0,
): MachineRecord {
	return {
		v: 1,
		kind,
		facing,
		carried: null,
		carriedProgress: 0,
		fuel: null,
		burnRemaining: 0,
		inputs: [null, null, null, null],
		output: null,
		progress: 0,
		targetId: 0,
	};
}

export function moveStack(
	source: ItemStack | null,
	target: ItemStack | null,
	maxStack: number,
): { source: ItemStack | null; target: ItemStack | null; moved: number } {
	if (source === null) return { source, target, moved: 0 };

	const sameItem = target === null || target.itemId === source.itemId;
	const room = sameItem ? maxStack - (target?.stackSize ?? 0) : 0;
	const moved = Math.min(source.stackSize, Math.max(0, room));
	if (moved <= 0) return { source, target, moved: 0 };

	const remaining = source.stackSize - moved;
	if (target === null && remaining === 0) {
		return { source: null, target: source, moved };
	}

	let nextTarget = target;
	if (nextTarget === null) {
		nextTarget = { itemId: source.itemId, stackSize: moved };
	} else {
		nextTarget.stackSize += moved;
	}
	source.stackSize = remaining;

	return {
		source: remaining > 0 ? source : null,
		target: nextTarget,
		moved,
	};
}


function stackSignature(value: ItemStack | null | undefined): string {
	return value === null || value === undefined
		? "-"
		: `${value.itemId}x${value.stackSize}`;
}

export function machineSignature(record: MachineRecord): string {
	let inputs = "";
	const list = record.inputs;
	for (let i = 0; i < list.length; i++) {
		if (i > 0) inputs += ",";
		inputs += stackSignature(list[i]);
	}
	return `${record.facing}|${record.burnRemaining}|${record.progress}|${record.targetId}|${stackSignature(record.carried)}|${stackSignature(record.output)}|${stackSignature(record.fuel)}|${inputs}`;
}


export const FINGERPRINT_LENGTH = 18;

function put(snap: Float64Array, i: number, value: number): number {
	if (snap[i] === value) return 0;
	snap[i] = value;
	return 1;
}

function putStack(
	snap: Float64Array,
	i: number,
	stack: ItemStack | null,
): number {
	return (
		put(snap, i, stack === null ? -1 : stack.itemId) |
		put(snap, i + 1, stack === null ? 0 : stack.stackSize)
	);
}

export function syncFingerprint(
	record: MachineRecord,
	snap: Float64Array,
): boolean {
	let changed =
		put(snap, 0, record.facing) |
		put(snap, 1, record.burnRemaining) |
		put(snap, 2, record.progress) |
		put(snap, 3, record.targetId);
	changed |= putStack(snap, 4, record.carried);
	changed |= putStack(snap, 6, record.output);
	changed |= putStack(snap, 8, record.fuel);
	const inputs = record.inputs;
	for (let i = 0; i < 4; i++)
		changed |= putStack(snap, 10 + i * 2, inputs[i] ?? null);
	return changed !== 0;
}

export function createFingerprint(): Float64Array {
	return new Float64Array(FINGERPRINT_LENGTH).fill(Number.NaN);
}
