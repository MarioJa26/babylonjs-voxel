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

/** A stack of item ids, matching the station model. */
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
	/** Ticks of work done on the current cycle. */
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
 * Move up to `maxStack` items from `source` into `target`.
 *
 * Returns the updated pair; the caller writes them back. An empty source
 * becomes null, and a target holding a different item is refused.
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

	const nextTarget: ItemStack =
		target === null
			? { itemId: source.itemId, stackSize: moved }
			: { itemId: target.itemId, stackSize: target.stackSize + moved };
	const remaining = source.stackSize - moved;
	const nextSource =
		remaining > 0 ? { itemId: source.itemId, stackSize: remaining } : null;

	return { source: nextSource, target: nextTarget, moved };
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
