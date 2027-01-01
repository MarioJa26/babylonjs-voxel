import {
	type Facing,
	facingDelta,
	type ItemStack,
	packPos,
} from "./MachineTypes";

export type BeltNode = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	facing: Facing;
	record: {
		carried: ItemStack | null;
		carriedProgress: number;
		progress?: number;
		targetId?: number;
	};
	next?: BeltNode | null;
	nextAlt?: BeltNode | null;
	altOffset?: readonly [number, number];
	aliasPos?: readonly [number, number];
	progressPerTick?: number;
	owner?: object;
};

export function beltKey(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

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

export function downstreamFirstOrder(
	belts: ReadonlyMap<string, BeltNode>,
): string[] {
	return compileBelts(belts.values(), () => 1).map((node) =>
		beltKey(node.x, node.y, node.z),
	);
}

const HOP_EPSILON = 1e-6;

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

export function stepBeltsCompiled(
	order: readonly BeltNode[],
	ticks: number,
	handOff: (node: BeltNode, stack: ItemStack, outputIndex: number) => number,
	onHop?: (
		stack: ItemStack,
		target: BeltNode,
		source: BeltNode,
		outputIndex: number,
	) => void,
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

		const isSplitter = node.altOffset !== undefined;
		const lane = isSplitter ? (record.targetId ?? 0) & 1 : 0;
		const parity = isSplitter ? ((record.progress ?? 0) >> lane) & 1 : 0;
		for (let attempt = 0; attempt < (isSplitter ? 2 : 1); attempt++) {
			const outputIndex = isSplitter ? (parity + attempt) & 1 : 0;
			const next = outputIndex === 0 ? node.next : node.nextAlt;
			if (next !== null && next !== undefined) {
				const target = next.record;
				if (target.carried !== null) continue;
				if (next.next === node) continue;
				target.carried = carried;
				target.carriedProgress = 0;
				if (next.altOffset !== undefined) {
					target.targetId = splitterEntryLane(node, next, outputIndex);
				}
				onHop?.(carried, next, node, outputIndex);
				record.carried = null;
				record.carriedProgress = 0;
				if (isSplitter) {
					record.progress =
						((record.progress ?? 0) & ~(1 << lane)) |
						((outputIndex ^ 1) << lane);
				}
				break;
			}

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
		}
	}
}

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
