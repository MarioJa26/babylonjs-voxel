/**
 * Factory machine model: drills, belts, loaders, assemblers, generators and
 * cables.
 *
 * Kept dependency-free (no DOM, no block registry, no `Item`) so the tick maths
 * can be tested under node - `MachineManager` and `MachineRuntime` need all
 * three and are therefore not loadable in a bare test.
 *
 * Machines are per-position records, like stations: the world block says WHAT
 * is there, the record says what it holds and how far it has got.
 */

/** Machine kinds. Values match the persisted record format. */
export enum MachineKind {
	Drill,
	Belt,
	Loader,
	Assembler,
	Generator,
	Cable,
}

/**
 * A stack of item ids, matching the station model.
 *
 * Ownership: a stack is a token owned by exactly one record field at a time
 * (a belt's `carried`, a machine's `output`, a loader's `carried`, ...).
 * Transfers HAND OVER the object itself - assign it to the new owner and
 * null the old owner in the same step - never copy it. Belt markers key on
 * stack identity, so a copy would dispose and recreate their mesh (GPU
 * buffers included) at every boundary. Copies are only legitimate at real
 * boundaries: spawning a stack, slicing a partial amount off one, merging
 * into an existing stack, and persistence (`cloneRecord` in MachineManager).
 */
export type ItemStack = { itemId: number; stackSize: number };

/**
 * 0 = North (-Z), 1 = East (+X), 2 = South (+Z), 3 = West (-X), clockwise seen
 * from above. Matches the mesher's rotateY direction for the machine shape, so
 * state & 3 is the facing and the red front face points where the block works.
 */
export type Facing = 0 | 1 | 2 | 3;

/** [dx, dz] for each facing. */
export const FACING_DELTAS: ReadonlyArray<readonly [number, number]> = [
	[0, -1],
	[1, 0],
	[0, 1],
	[-1, 0],
];

export function facingDelta(facing: Facing): readonly [number, number] {
	return FACING_DELTAS[facing & 3];
}

/**
 * Numeric position key: no string allocation, usable as a Map/Set key.
 *
 * A double holds 53 bits exactly: x and z get 19 bits each (+-262,144), y gets
 * 15 bits (+-16,384), 53 in total. Positions outside that range would alias.
 * To trade range between axes, change the three offsets/strides together
 * (offset = half the axis range; strides are the product of the ranges after
 * it) and keep the bit total <= 53.
 */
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

/** Ticks per second, matching BlockTickScheduler's 20 Hz ring. */
export const MACHINE_TICKS_PER_SECOND = 20;

/** Power units a burning generator supplies per second. */
export const GENERATOR_POWER = 100;

/** Power a machine draws per second when it wants to run on the network. */
export const MACHINE_POWER_DEMAND: Readonly<Record<MachineKind, number>> = {
	[MachineKind.Drill]: 30,
	[MachineKind.Belt]: 0,
	[MachineKind.Loader]: 5,
	[MachineKind.Assembler]: 50,
	[MachineKind.Generator]: 0,
	[MachineKind.Cable]: 0,
};

/**
 * Fraction of full speed a network can support.
 *
 * No demand means nothing to slow down (1). With demand but no supply the
 * factor is 0, so machines visibly stop rather than stutter.
 */
export function powerFactor(supply: number, demand: number): number {
	if (!(demand > 0)) return 1;
	if (!(supply > 0)) return 0;
	return Math.min(1, supply / demand);
}

/** One machine block's persistent state. */
export type MachineRecord = {
	v: 1;
	kind: MachineKind;
	facing: Facing;
	/** Belt/loader payload - one stack per block. */
	carried: ItemStack | null;
	/** 0..1 progress toward the next belt hop. */
	carriedProgress: number;
	fuel: ItemStack | null;
	burnRemaining: number;
	/** Assembler input buffer. */
	inputs: (ItemStack | null)[];
	/** Drill/assembler output buffer. */
	output: ItemStack | null;
	/**
	 * Ticks of work done on the current cycle. On splitter belts this field
	 * is reused as the per-entry-lane output-alternation parity (bit 0 =
	 * items entering behind the anchor, bit 1 = behind the partner; the
	 * carried stack's lane is in targetId): plain belts are excluded from
	 * the per-machine tick, so nothing else writes it, and the existing
	 * fingerprint/clone plumbing persists it for free.
	 */
	progress: number;
	/** Assembler target result item id (0 = unset). */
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

/**
 * Move up to `maxStack` items from `source` into `target`, in place.
 *
 * Ownership hands over, never copies (see `ItemStack`): a full move into an
 * empty target returns the source object itself as the target, a merge
 * mutates both existing objects, and the only allocation is the target of a
 * partial move into an empty slot. Returns the updated pair; the caller
 * writes them back. An empty source becomes null, and a target holding a
 * different item is refused.
 */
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
	// Whole stack into an empty target: the object itself changes owner.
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

// ─── Record fingerprints ───

function stackSignature(value: ItemStack | null | undefined): string {
	return value === null || value === undefined
		? "-"
		: `${value.itemId}x${value.stackSize}`;
}

/**
 * Cheap fingerprint of the persisted parts of a record.
 *
 * Progress fractions and carried progress are excluded on purpose: they
 * change every tick but are not worth a localStorage write. Anything that
 * changes what a save would restore is included.
 */
export function machineSignature(record: MachineRecord): string {
	let inputs = "";
	const list = record.inputs;
	for (let i = 0; i < list.length; i++) {
		if (i > 0) inputs += ",";
		inputs += stackSignature(list[i]);
	}
	return `${record.facing}|${record.burnRemaining}|${record.progress}|${record.targetId}|${stackSignature(record.carried)}|${stackSignature(record.output)}|${stackSignature(record.fuel)}|${inputs}`;
}

// ─── Allocation-free change detection ───

/** Number of numbers in a record fingerprint (see syncFingerprint). */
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

/**
 * Compare the persisted parts of `record` with `snap` and update `snap` in
 * place; true when anything differed. Same fields as machineSignature, but
 * with no string building: a fresh snapshot (NaN-filled) always reports a
 * change. Float64 because assembler progress is fractional under brownout.
 */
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
	// Inputs are a fixed four slots (createMachineRecord); 10..17.
	for (let i = 0; i < 4; i++)
		changed |= putStack(snap, 10 + i * 2, inputs[i] ?? null);
	return changed !== 0;
}

export function createFingerprint(): Float64Array {
	return new Float64Array(FINGERPRINT_LENGTH).fill(Number.NaN);
}
