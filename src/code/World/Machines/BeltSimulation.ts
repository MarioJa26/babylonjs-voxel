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
	/**
	 * The live record fields a belt uses. `progress` is the splitter
	 * alternation parity (0 = try primary output first, 1 = try the alt
	 * output first); plain belts never touch it (see MachineTypes).
	 */
	record: {
		carried: ItemStack | null;
		carriedProgress: number;
		progress?: number;
		/**
		 * Splitter only: entry lane of the carried stack (0 = behind the
		 * anchor cell, 1 = behind the partner cell), set on entry. The
		 * alternation parity in `progress` is kept per lane (bit 0/1), so
		 * items arriving on one lane flip-flop outputs independently of
		 * the other lane instead of phase-locking to it in a chain.
		 */
		targetId?: number;
	};
	/** Set by compileBelts: the belt this one feeds (null = line end). */
	next?: BeltNode | null;
	/**
	 * Set by compileBelts: a splitter's second (partner-cell) output belt.
	 * Null for plain belts and when no belt sits at the alt output.
	 */
	nextAlt?: BeltNode | null;
	/**
	 * Splitter only: offset from this node to the second output cell.
	 * Presence marks the node as a splitter (two candidate outputs).
	 */
	altOffset?: readonly [number, number];
	/**
	 * Splitter only: offset to the partner cell. compileBelts registers
	 * that position in its index pointing at this node, so a belt behind
	 * the partner cell also feeds this splitter.
	 */
	aliasPos?: readonly [number, number];
	/** Set by compileBelts: hop progress gained per tick. */
	progressPerTick?: number;
	/**
	 * Opaque back-reference to whatever owns this belt in the runtime (the
	 * tracked machine). The sim never reads it; the hop callback forwards
	 * it so the marker layer can follow a stack to its exact new belt.
	 */
	owner?: object;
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
	// A splitter's partner cell aliases to the splitter node itself, so a
	// belt behind the partner feeds the splitter. Never shadow a real node.
	for (let i = 0; i < list.length; i++) {
		const node = list[i];
		if (node.aliasPos === undefined) continue;
		const aliasKey = packPos(
			node.x + node.aliasPos[0],
			node.y,
			node.z + node.aliasPos[1],
		);
		if (!index.has(aliasKey)) index.set(aliasKey, i);
	}

	const n = list.length;
	// Reverse adjacency as intrusive linked lists: head[j] is the first belt
	// feeding j, link[i] the next belt feeding the same target as i. A
	// splitter has a second edge, so it needs a second pair of lists:
	// one link slot per node cannot put it in two targets' lists at once.
	const head = new Int32Array(n).fill(-1);
	const link = new Int32Array(n).fill(-1);
	const headAlt = new Int32Array(n).fill(-1);
	const linkAlt = new Int32Array(n).fill(-1);
	const queue = new Int32Array(n);
	let tail = 0;

	for (let i = 0; i < n; i++) {
		const node = list[i];
		const [dx, dz] = facingDelta(node.facing);
		const j = index.get(packPos(node.x + dx, node.y, node.z + dz)) ?? -1;
		node.next = j < 0 ? null : list[j];
		node.nextAlt = null;
		let k = -1;
		if (node.altOffset !== undefined) {
			k =
				index.get(
					packPos(
						node.x + node.altOffset[0],
						node.y,
						node.z + node.altOffset[1],
					),
				) ?? -1;
			node.nextAlt = k < 0 ? null : list[k];
		}
		node.progressPerTick = 1 / Math.max(1, hopTicksFor(node.blockId));
		if (j < 0 && k < 0) {
			queue[tail++] = i;
		} else {
			if (j >= 0) {
				link[i] = head[j];
				head[j] = i;
			}
			if (k >= 0 && k !== j) {
				linkAlt[i] = headAlt[k];
				headAlt[k] = i;
			}
		}
	}

	// dist[i] = hops to the nearest line end (-1 = on a loop, never reached).
	// Both of a splitter's edges enqueue it, so its distance is the minimum
	// over its outputs.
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
		for (let u = headAlt[i]; u >= 0; u = linkAlt[u]) {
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
 * Entry lane for an item moving from `source` into splitter `target`:
 * 1 when the item lands on the partner cell, 0 when it lands on the
 * anchor. The landing cell is derived from the source's output (its
 * front cell, or its alt-offset cell for a splitter feeder) — NOT from
 * the source's own position, since a directly-chained splitter feeder
 * sits behind the anchor yet delivers onto the partner cell.
 */
function splitterEntryLane(
	source: BeltNode,
	target: BeltNode,
	outputIndex: number,
): number {
	if (target.aliasPos === undefined) return 0;
	let landedX: number;
	let landedZ: number;
	if (outputIndex === 1 && source.altOffset !== undefined) {
		landedX = source.x + source.altOffset[0];
		landedZ = source.z + source.altOffset[1];
	} else {
		const [dx, dz] = facingDelta(source.facing);
		landedX = source.x + dx;
		landedZ = source.z + dz;
	}
	return landedX === target.x + target.aliasPos[0] &&
		landedZ === target.z + target.aliasPos[1]
		? 1
		: 0;
}

/**
 * One simulation step over a compiled line (see compileBelts).
 *
 * @param order   belts, downstream-first, already linked
 * @param ticks   simulation ticks this step (20 Hz)
 * @param handOff pushes a stack out of the line (machine, chest, ...);
 *                returns how many items were accepted (0 when refused).
 *                `outputIndex` is 0 for the primary output, 1 for a
 *                splitter's alt output (only differs when the front cell
 *                in that direction is not a belt).
 */
export function stepBeltsCompiled(
	order: readonly BeltNode[],
	ticks: number,
	handOff: (node: BeltNode, stack: ItemStack, outputIndex: number) => number,
	onHop?: (stack: ItemStack, target: BeltNode) => void,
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

		// A splitter tries its outputs in parity order and falls through to
		// the other when the preferred one refuses; a plain belt has just
		// the primary candidate. Parity lives in record.progress, one bit
		// per ENTRY lane (bit 0 = items that entered behind the anchor,
		// bit 1 = behind the partner; record.targetId holds the carried
		// stack's lane), and a lane's bit is set to the OTHER output after
		// a complete move. Per-lane parity matters in chains: with a
		// single global bit, a splitter fed from both lines by an upstream
		// splitter phase-locks — anchor-lane items always exit primary
		// and partner-lane items always exit alt, never flip-flopping
		// within their own line.
		const isSplitter = node.altOffset !== undefined;
		const lane = isSplitter ? (record.targetId ?? 0) & 1 : 0;
		const parity = isSplitter ? ((record.progress ?? 0) >> lane) & 1 : 0;
		for (let attempt = 0; attempt < (isSplitter ? 2 : 1); attempt++) {
			const outputIndex = isSplitter ? (parity + attempt) & 1 : 0;
			const next = outputIndex === 0 ? node.next : node.nextAlt;
			if (next !== null && next !== undefined) {
				const target = next.record;
				// Occupied output belt: wait — or, on a splitter, fall
				// through to the other output this same tick.
				if (target.carried !== null) continue;
				// Two belts facing each other would bounce the stack back
				// and forth forever (two belts is no circulation). Refuse
				// the hand-off: the item jams at the border, visibly, until
				// the player fixes the facing.
				if (next.next === node) continue;
				// Move the stack object itself: the source is cleared in the
				// same step, so no two belts ever share it, and the item
				// keeps its identity across the hop. Belt markers key on
				// that identity, so a marker follows its item instead of
				// resetting to the back of the next belt.
				target.carried = carried;
				target.carriedProgress = 0;
				// Arriving on a splitter: stamp the entry lane (behind the
				// anchor vs behind its partner cell) for its parity bit.
				if (next.altOffset !== undefined) {
					target.targetId = splitterEntryLane(node, next, outputIndex);
				}
				// Report the exact destination so visual markers can rebind
				// the same frame instead of inferring it from geometry.
				onHop?.(carried, next);
				record.carried = null;
				record.carriedProgress = 0;
				if (isSplitter) {
					record.progress =
						((record.progress ?? 0) & ~(1 << lane)) |
						((outputIndex ^ 1) << lane);
				}
				break;
			}

			// Line end in that direction: push out of the line.
			// Partial acceptance must never delete the rest: the sink
			// reports how many items it took and the remainder stays.
			// A partial accept ends this node's step (no fall-through, no
			// parity flip) so one stack never splits across two sinks in
			// a single tick.
			const accepted = handOff(node, carried, outputIndex);
			if (accepted >= carried.stackSize) {
				record.carried = null;
				record.carriedProgress = 0;
				if (isSplitter) {
					record.progress =
						((record.progress ?? 0) & ~(1 << lane)) |
						((outputIndex ^ 1) << lane);
				}
				break;
			}
			if (accepted > 0) {
				carried.stackSize -= accepted;
				break;
			}
			// Refused: fall through to the splitter's other output.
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
	handOff: (node: BeltNode, stack: ItemStack, outputIndex: number) => number,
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
