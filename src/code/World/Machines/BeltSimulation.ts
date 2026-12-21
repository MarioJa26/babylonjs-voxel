/**
 * Pure belt transport: moving items along a line of belts.
 *
 * Extracted from `MachineRuntime` so the queue behaviour is testable under
 * node: extending a line, pulling a belt out of it, and items being inserted
 * or removed while the line runs. The runtime feeds it the live machine
 * records, so the tests cover the same code the game runs.
 */
import { type Facing, facingDelta, type ItemStack } from "./MachineTypes";

/** One belt block, backed by its live machine record. */
export type BeltNode = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	facing: Facing;
	/** The live record fields a belt uses. */
	record: { carried: ItemStack | null; carriedProgress: number };
};

export function beltKey(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

/**
 * Belt keys ordered downstream-first: the belt nearest a line's end moves
 * before the one feeding it, so a full line advances as a queue instead of
 * shifting one item per step.
 *
 * Distance is hops to the nearest sink, found by a reverse BFS from belts whose
 * front cell is not a belt. Cells that are part of a loop keep the fallback
 * distance and are still processed (a loop jams anyway).
 */
export function downstreamFirstOrder(
	belts: ReadonlyMap<string, BeltNode>,
): string[] {
	const next = new Map<string, string | null>();
	const reverse = new Map<string, string[]>();

	for (const [key, node] of belts) {
		const [dx, dz] = facingDelta(node.facing);
		const nextKey = beltKey(node.x + dx, node.y, node.z + dz);
		if (belts.has(nextKey)) {
			next.set(key, nextKey);
			const list = reverse.get(nextKey);
			if (list === undefined) reverse.set(nextKey, [key]);
			else list.push(key);
		} else {
			next.set(key, null);
		}
	}

	const distance = new Map<string, number>();
	const queue: string[] = [];
	for (const [key, nextKey] of next) {
		if (nextKey === null) {
			distance.set(key, 0);
			queue.push(key);
		}
	}
	for (let head = 0; head < queue.length; head++) {
		const key = queue[head];
		const upstreamDistance = (distance.get(key) ?? 0) + 1;
		for (const upstream of reverse.get(key) ?? []) {
			if (distance.has(upstream)) continue;
			distance.set(upstream, upstreamDistance);
			queue.push(upstream);
		}
	}

	const keys = [...belts.keys()];
	keys.sort(
		(a, b) =>
			(distance.get(a) ?? Number.MAX_SAFE_INTEGER) -
			(distance.get(b) ?? Number.MAX_SAFE_INTEGER),
	);
	return keys;
}

/**
 * One simulation step over a set of belts.
 *
 * @param ticks      simulation ticks this step (20 Hz)
 * @param hopTicksFor ticks a belt needs per block (tier speed)
 * @param handOff    pushes a stack out of the line (machine, chest, ...);
 *                   returns how many items were accepted (0 when refused)
 * @param order      precomputed downstream-first order (optional)
 */
export function stepBelts(
	belts: ReadonlyMap<string, BeltNode>,
	ticks: number,
	hopTicksFor: (blockId: number) => number,
	handOff: (node: BeltNode, stack: ItemStack) => number,
	order?: readonly string[],
): void {
	const sequence = order ?? downstreamFirstOrder(belts);

	// Progress is a fraction accumulated per tick; 10 x 0.1 is 0.999... in
	// floating point, so a hop must compare with an epsilon or it lands one
	// tick late.
	const HOP_EPSILON = 1e-6;

	for (const key of sequence) {
		const node = belts.get(key);
		if (node === undefined) continue;

		const carried = node.record.carried;
		if (carried === null) {
			node.record.carriedProgress = 0;
			continue;
		}

		node.record.carriedProgress +=
			ticks / Math.max(1, hopTicksFor(node.blockId));
		if (node.record.carriedProgress < 1 - HOP_EPSILON) continue;

		const [dx, dz] = facingDelta(node.facing);
		const next = belts.get(beltKey(node.x + dx, node.y, node.z + dz));

		if (next !== undefined) {
			// The next belt is the only path: wait when it is occupied.
			if (next.record.carried !== null) continue;
			// Move the stack object itself: the source is cleared in the same
			// step, so no two belts ever share it, and the item keeps its
			// identity across the hop. Belt markers key on that identity, so
			// a marker follows its item instead of resetting to the back of
			// the next belt.
			next.record.carried = carried;
			next.record.carriedProgress = 0;
			node.record.carried = null;
			node.record.carriedProgress = 0;
			continue;
		}

		// Partial acceptance must never delete the rest: the sink reports how
		// many items it took and the remainder stays on the belt.
		const accepted = handOff(node, carried);
		if (accepted >= carried.stackSize) {
			node.record.carried = null;
			node.record.carriedProgress = 0;
		} else if (accepted > 0) {
			carried.stackSize -= accepted;
		}
	}
}
