/**
 * Pure belt transport: moving items along a line of belts.
 *
 * Extracted from `MachineRuntime` so the queue behaviour is testable under
 * node: extending a line, pulling a belt out of it, and items being inserted
 * or removed while the line runs. The runtime feeds it the live machine
 * records, so the tests cover the same code the game runs.
 *
 * Two layers:
 * - `compileBelts` + `stepBeltsCompiled` are the engine path. The graph is
 *   linked ONCE per topology change (each node points at the belt it feeds,
 *   progress-per-tick is precomputed, the order is built by a single BFS with
 *   typed arrays). The 20 Hz step is then a flat loop over an array with no
 *   map lookups, no string keys and no allocation.
 * - `downstreamFirstOrder` / `stepBelts` keep the original map-based API as
 *   thin wrappers over the same code.
 */
import {
	type Facing,
	facingDelta,
	type ItemStack,
	packPos,
} from "./MachineTypes";

/** One belt block, backed by its live machine record. */
export type BeltNode = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	facing: Facing;
	/** The live record fields a belt uses. */
	record: { carried: ItemStack | null; carriedProgress: number };
	/** Set by compileBelts: the belt this one feeds (null = line end). */
	next?: BeltNode | null;
	/** Set by compileBelts: hop progress gained per tick. */
	progressPerTick?: number;
};

export function beltKey(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

/**
 * Link the belts to their successors and return them downstream-first: the
 * belt nearest a line's end moves before the one feeding it, so a full line
 * advances as a queue instead of shifting one item per step.
 *
 * Distance is hops to the nearest line end (reverse BFS), ordered with a
 * stable counting sort: identical to sorting by distance, in O(n). Belts on a
 * loop are never reached and go last (a loop jams anyway). Runs on topology
 * change only.
 */
export function compileBelts(
	nodes: Iterable<BeltNode>,
	hopTicksFor: (blockId: number) => number,
): BeltNode[] {
	const list: BeltNode[] = [];
	const index = new Map<number, number>();
	for (const node of nodes) {
		index.set(packPos(node.x, node.y, node.z), list.length);
		list.push(node);
	}

	const n = list.length;
	// Reverse adjacency as intrusive linked lists: head[j] is the first belt
	// feeding j, link[i] the next belt feeding the same target as i.
	const head = new Int32Array(n).fill(-1);
	const link = new Int32Array(n).fill(-1);
	const queue = new Int32Array(n);
	let tail = 0;

	for (let i = 0; i < n; i++) {
		const node = list[i];
		const [dx, dz] = facingDelta(node.facing);
		const j = index.get(packPos(node.x + dx, node.y, node.z + dz)) ?? -1;
		node.next = j < 0 ? null : list[j];
		node.progressPerTick = 1 / Math.max(1, hopTicksFor(node.blockId));
		if (j < 0) {
			queue[tail++] = i;
		} else {
			link[i] = head[j];
			head[j] = i;
		}
	}

	// dist[i] = hops to the nearest line end (-1 = on a loop, never reached).
	const dist = new Int32Array(n).fill(-1);
	for (let h = 0; h < tail; h++) dist[queue[h]] = 0;
	let maxDist = 0;
	for (let h = 0; h < tail; h++) {
		const i = queue[h];
		for (let u = head[i]; u >= 0; u = link[u]) {
			if (dist[u] >= 0) continue;
			dist[u] = dist[i] + 1;
			if (dist[u] > maxDist) maxDist = dist[u];
			queue[tail++] = u;
		}
	}

	// Stable counting sort by distance (loops last), so belts at equal
	// distance keep their list order: merges resolve the same way every run.
	const start = new Int32Array(maxDist + 3);
	for (let i = 0; i < n; i++)
		start[(dist[i] < 0 ? maxDist + 1 : dist[i]) + 1]++;
	for (let d = 1; d < start.length; d++) start[d] += start[d - 1];
	const order: BeltNode[] = new Array(n);
	for (let i = 0; i < n; i++) {
		order[start[dist[i] < 0 ? maxDist + 1 : dist[i]]++] = list[i];
	}
	return order;
}

/** Original API: belt keys ordered downstream-first. */
export function downstreamFirstOrder(
	belts: ReadonlyMap<string, BeltNode>,
): string[] {
	return compileBelts(belts.values(), () => 1).map((node) =>
		beltKey(node.x, node.y, node.z),
	);
}

// Progress is a fraction accumulated per tick; 10 x 0.1 is 0.999... in
// floating point, so a hop must compare with an epsilon or it lands one
// tick late.
const HOP_EPSILON = 1e-6;

/**
 * One simulation step over a compiled line (see compileBelts).
 *
 * @param order   belts, downstream-first, already linked
 * @param ticks   simulation ticks this step (20 Hz)
 * @param handOff pushes a stack out of the line (machine, chest, ...);
 *                returns how many items were accepted (0 when refused)
 */
export function stepBeltsCompiled(
	order: readonly BeltNode[],
	ticks: number,
	handOff: (node: BeltNode, stack: ItemStack) => number,
): void {
	for (let i = 0; i < order.length; i++) {
		const node = order[i];
		const record = node.record;
		const carried = record.carried;
		if (carried === null) {
			if (record.carriedProgress !== 0) record.carriedProgress = 0;
			continue;
		}

		const progress =
			record.carriedProgress + ticks * (node.progressPerTick as number);
		record.carriedProgress = progress;
		if (progress < 1 - HOP_EPSILON) continue;

		const next = node.next;
		if (next !== null && next !== undefined) {
			const target = next.record;
			// The next belt is the only path: wait when it is occupied.
			if (target.carried !== null) continue;
			// Move the stack object itself: the source is cleared in the same
			// step, so no two belts ever share it, and the item keeps its
			// identity across the hop. Belt markers key on that identity, so
			// a marker follows its item instead of resetting to the back of
			// the next belt.
			target.carried = carried;
			target.carriedProgress = 0;
			record.carried = null;
			record.carriedProgress = 0;
			continue;
		}

		// Partial acceptance must never delete the rest: the sink reports how
		// many items it took and the remainder stays on the belt.
		const accepted = handOff(node, carried);
		if (accepted >= carried.stackSize) {
			record.carried = null;
			record.carriedProgress = 0;
		} else if (accepted > 0) {
			carried.stackSize -= accepted;
		}
	}
}

/**
 * Original API: one step over a keyed map. Compiles on every call, so the
 * runtime uses compileBelts + stepBeltsCompiled instead; this stays for tests
 * and tools.
 *
 * @param hopTicksFor ticks a belt needs per block (tier speed)
 * @param order       precomputed downstream-first keys (optional)
 */
export function stepBelts(
	belts: ReadonlyMap<string, BeltNode>,
	ticks: number,
	hopTicksFor: (blockId: number) => number,
	handOff: (node: BeltNode, stack: ItemStack) => number,
	order?: readonly string[],
): void {
	const compiled = compileBelts(belts.values(), hopTicksFor);
	if (order === undefined) {
		stepBeltsCompiled(compiled, ticks, handOff);
		return;
	}
	const sequence: BeltNode[] = [];
	for (const k of order) {
		const node = belts.get(k);
		if (node !== undefined) sequence.push(node);
	}
	stepBeltsCompiled(sequence, ticks, handOff);
}
