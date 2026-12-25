
import { CHUNK_SIZE } from "@/code/Lib/VoxelMath";


export const OCTREE_GROUP_SIZE = 4;
export const OCTREE_GROUP_EXTENT = OCTREE_GROUP_SIZE * CHUNK_SIZE;

export const OCTREE_LEAF_SIZE = OCTREE_GROUP_EXTENT;
export const OCTREE_ROOT_CELL_SIZE = 1024;
export const OCTREE_MAX_DEPTH = 3;

const CHILD_COUNT = 8;


export interface OctreeGroupLike {
	groupKey: number;
	gridX: number;
	gridY: number;
	gridZ: number;
}

export enum FrustumHint {
	OUTSIDE = 0,
	INSIDE = 1,
	INTERSECT = 2,
}

export interface OctreeTraverseStats {
	visitedGroups: number;
	culledSubtrees: number;
	insideFastPath: number;
	skippedCulledGroups: number;
}


interface OctreeNode {
	minX: number;
	minY: number;
	minZ: number;

	size: number;
	depth: number;

	children: (OctreeNode | null)[] | null;
	group: OctreeGroupLike | null;
	more: OctreeGroupLike[] | null;

	subtreeCount: number;

	appliedHint: number;
	dirty: boolean;

	_insideMask: number;
}


const _roots = new Map<number, OctreeNode>();

let _groupCount = 0;

const _traversalStack: OctreeNode[] = [];
const _collectStack: OctreeNode[] = [];

let _traversalActive = false;

const _pathNodes: OctreeNode[] = new Array(4);
const _pathIndices: number[] = new Array(3);

const _nodePool: OctreeNode[] = [];
const _childArrayPool: (OctreeNode | null)[][] = [];
const MAX_POOLED_OCTREE_NODES = 1024;
const MAX_POOLED_CHILD_ARRAYS = 1024;


export function getOctreeGroupCount(): number {
	return _groupCount;
}

export function getOctreeRootCount(): number {
	return _roots.size;
}


export function groupMinX(gridX: number): number {
	return gridX * OCTREE_GROUP_EXTENT;
}

export function groupMinY(gridY: number): number {
	return gridY * OCTREE_GROUP_EXTENT;
}

export function groupMinZ(gridZ: number): number {
	return gridZ * OCTREE_GROUP_EXTENT;
}

function rootKeyFor(rootX: number, rootY: number, rootZ: number): number {
	return (
		((rootX + 65536) * 131072 + (rootY + 65536)) * 131072 + (rootZ + 65536)
	);
}

function childIndexFor(
	minX: number,
	minY: number,
	minZ: number,
	half: number,
	x: number,
	y: number,
	z: number,
): number {
	let index = 0;

	if (x >= minX + half) {
		index |= 1;
	}

	if (y >= minY + half) {
		index |= 2;
	}

	if (z >= minZ + half) {
		index |= 4;
	}

	return index;
}

function makeNode(
	minX: number,
	minY: number,
	minZ: number,
	size: number,
	depth: number,
): OctreeNode {
	const node = _nodePool.pop();

	if (node === undefined) {
		return {
			minX,
			minY,
			minZ,
			size,
			depth,
			children: null,
			group: null,
			more: null,
			subtreeCount: 0,
			appliedHint: -1,
			dirty: false,
			_insideMask: 0,
		};
	}

	node.minX = minX;
	node.minY = minY;
	node.minZ = minZ;
	node.size = size;
	node.depth = depth;
	node.children = null;
	node.group = null;
	node.more = null;
	node.subtreeCount = 0;
	node.appliedHint = -1;
	node.dirty = false;
	node._insideMask = 0;
	return node;
}

function createChildren(): (OctreeNode | null)[] {
	const existing = _childArrayPool.pop();

	if (existing !== undefined) {
		return existing;
	}

	return [null, null, null, null, null, null, null, null];
}

function releaseNode(node: OctreeNode): void {
	node.group = null;
	node.more = null;

	const children = node.children;

	if (children !== null) {
		releaseChildArray(children);
		node.children = null;
	}

	if (_nodePool.length < MAX_POOLED_OCTREE_NODES) {
		_nodePool.push(node);
	}
}

function releaseChildArray(children: (OctreeNode | null)[]): void {
	for (let index = 0; index < CHILD_COUNT; index++) {
		children[index] = null;
	}

	if (_childArrayPool.length < MAX_POOLED_CHILD_ARRAYS) {
		_childArrayPool.push(children);
	}
}


function nodeContainsEye(
	node: OctreeNode,
	eyeX: number,
	eyeY: number,
	eyeZ: number,
): boolean {
	return (
		eyeX >= node.minX &&
		eyeX <= node.minX + node.size &&
		eyeY >= node.minY &&
		eyeY <= node.minY + node.size &&
		eyeZ >= node.minZ &&
		eyeZ <= node.minZ + node.size
	);
}

function packClassify(hint: number, insideMask: number): number {
	return hint | (insideMask << 2);
}

function classifyAabbAgainstPlanes(
	minX: number,
	minY: number,
	minZ: number,
	maxX: number,
	maxY: number,
	maxZ: number,
	packed: Float32Array,
	negativeMargin: number,
	insideMask: number,
): number {
	let newInsideMask = insideMask;

	for (let plane = 0; plane < 6; plane++) {
		const offset = plane << 2;
		const nx = packed[offset];
		const ny = packed[offset + 1];
		const nz = packed[offset + 2];
		const d = packed[offset + 3];

		const positiveX = nx >= 0 ? maxX : minX;
		const positiveY = ny >= 0 ? maxY : minY;
		const positiveZ = nz >= 0 ? maxZ : minZ;

		if (nx * positiveX + ny * positiveY + nz * positiveZ + d < negativeMargin) {
			return packClassify(FrustumHint.OUTSIDE, 0);
		}

		const planeBit = 1 << plane;

		if ((insideMask & planeBit) !== 0) {
			continue;
		}

		const negativeX = nx >= 0 ? minX : maxX;
		const negativeY = ny >= 0 ? minY : maxY;
		const negativeZ = nz >= 0 ? minZ : maxZ;

		if (
			nx * negativeX + ny * negativeY + nz * negativeZ + d >=
			negativeMargin
		) {
			newInsideMask |= planeBit;
		}
	}

	return packClassify(
		newInsideMask === 0b111111 ? FrustumHint.INSIDE : FrustumHint.INTERSECT,
		newInsideMask,
	);
}

function classifyNode(
	node: OctreeNode,
	packedPlanes: Float32Array,
	negativeMargin: number,
	eyeX: number,
	eyeY: number,
	eyeZ: number,
	insideMask: number,
): number {
	if (nodeContainsEye(node, eyeX, eyeY, eyeZ)) {
		return packClassify(FrustumHint.INTERSECT, 0);
	}

	return classifyAabbAgainstPlanes(
		node.minX,
		node.minY,
		node.minZ,
		node.minX + node.size,
		node.minY + node.size,
		node.minZ + node.size,
		packedPlanes,
		negativeMargin,
		insideMask,
	);
}

function emitLeafGroups(
	node: OctreeNode,
	hint: FrustumHint,
	visit: (group: OctreeGroupLike, hint: FrustumHint) => void,
): void {
	const primary = node.group;

	if (primary !== null) {
		visit(primary, hint);
	}

	const more = node.more;

	if (more !== null) {
		for (let index = 0; index < more.length; index++) {
			visit(more[index], hint);
		}
	}
}

export function aabbOutsidePlanes(
	minX: number,
	minY: number,
	minZ: number,
	maxX: number,
	maxY: number,
	maxZ: number,
	packed: Float32Array,
	margin: number,
): boolean {
	const negativeMargin = -margin;

	for (let offset = 0; offset < 24; offset += 4) {
		const nx = packed[offset];
		const ny = packed[offset + 1];
		const nz = packed[offset + 2];

		const positiveX = nx >= 0 ? maxX : minX;
		const positiveY = ny >= 0 ? maxY : minY;
		const positiveZ = nz >= 0 ? maxZ : minZ;

		if (
			nx * positiveX + ny * positiveY + nz * positiveZ + packed[offset + 3] <
			negativeMargin
		) {
			return true;
		}
	}

	return false;
}

export function aabbInsidePlanes(
	minX: number,
	minY: number,
	minZ: number,
	maxX: number,
	maxY: number,
	maxZ: number,
	packed: Float32Array,
	margin: number,
): boolean {
	const negativeMargin = -margin;

	for (let offset = 0; offset < 24; offset += 4) {
		const nx = packed[offset];
		const ny = packed[offset + 1];
		const nz = packed[offset + 2];

		const negativeX = nx >= 0 ? minX : maxX;
		const negativeY = ny >= 0 ? minY : maxY;
		const negativeZ = nz >= 0 ? minZ : maxZ;

		if (
			nx * negativeX + ny * negativeY + nz * negativeZ + packed[offset + 3] <
			negativeMargin
		) {
			return false;
		}
	}

	return true;
}


export function octreeInsert(group: OctreeGroupLike): void {
	const minX = group.gridX * OCTREE_GROUP_EXTENT;
	const minY = group.gridY * OCTREE_GROUP_EXTENT;
	const minZ = group.gridZ * OCTREE_GROUP_EXTENT;

	const rootX = Math.floor(minX / OCTREE_ROOT_CELL_SIZE);
	const rootY = Math.floor(minY / OCTREE_ROOT_CELL_SIZE);
	const rootZ = Math.floor(minZ / OCTREE_ROOT_CELL_SIZE);
	const rootKey = rootKeyFor(rootX, rootY, rootZ);

	let root = _roots.get(rootKey);

	if (root === undefined) {
		root = makeNode(
			rootX * OCTREE_ROOT_CELL_SIZE,
			rootY * OCTREE_ROOT_CELL_SIZE,
			rootZ * OCTREE_ROOT_CELL_SIZE,
			OCTREE_ROOT_CELL_SIZE,
			0,
		);

		_roots.set(rootKey, root);
	}

	let node = root;

	let pathLength = 0;
	_pathNodes[pathLength++] = node;

	while (node.depth < OCTREE_MAX_DEPTH) {
		const half = node.size * 0.5;

		const childIndex = childIndexFor(
			node.minX,
			node.minY,
			node.minZ,
			half,
			minX,
			minY,
			minZ,
		);

		let children = node.children;

		if (children === null) {
			children = createChildren();
			node.children = children;
		}

		let child = children[childIndex];

		if (child === null) {
			child = makeNode(
				node.minX + ((childIndex & 1) !== 0 ? half : 0),
				node.minY + ((childIndex & 2) !== 0 ? half : 0),
				node.minZ + ((childIndex & 4) !== 0 ? half : 0),
				half,
				node.depth + 1,
			);

			children[childIndex] = child;
		}

		node = child;

		_pathNodes[pathLength++] = node;
	}

	const key = group.groupKey;

	if (node.group !== null && node.group.groupKey === key) {
		if (node.group === group) {
			return;
		}
		node.group = group;
		return;
	}

	const more = node.more;

	if (more !== null) {
		for (let index = 0; index < more.length; index++) {
			if (more[index].groupKey === key) {
				if (more[index] === group) {
					return;
				}
				more[index] = group;
				return;
			}
		}
	}

	if (node.group === null) {
		node.group = group;
	} else {
		const overflow = node.more;

		if (overflow !== null) {
			overflow.push(group);
		} else {
			node.more = [group];
		}
	}

	for (let index = 0; index < pathLength; index++) {
		_pathNodes[index].subtreeCount++;
	}

	_groupCount++;

	for (let index = 0; index < pathLength; index++) {
		_pathNodes[index].dirty = true;
	}
}


export function octreeRemove(group: OctreeGroupLike): void {
	const minX = group.gridX * OCTREE_GROUP_EXTENT;
	const minY = group.gridY * OCTREE_GROUP_EXTENT;
	const minZ = group.gridZ * OCTREE_GROUP_EXTENT;

	const rootX = Math.floor(minX / OCTREE_ROOT_CELL_SIZE);
	const rootY = Math.floor(minY / OCTREE_ROOT_CELL_SIZE);
	const rootZ = Math.floor(minZ / OCTREE_ROOT_CELL_SIZE);

	const rootKey = rootKeyFor(rootX, rootY, rootZ);
	const root = _roots.get(rootKey);

	if (root === undefined) {
		return;
	}

	let node = root;

	let pathLength = 1;
	_pathNodes[0] = root;

	while (node.depth < OCTREE_MAX_DEPTH) {
		const children = node.children;

		if (children === null) {
			return;
		}

		const half = node.size * 0.5;

		const childIndex = childIndexFor(
			node.minX,
			node.minY,
			node.minZ,
			half,
			minX,
			minY,
			minZ,
		);

		const child = children[childIndex];

		if (child === null) {
			return;
		}

		_pathIndices[pathLength - 1] = childIndex;
		_pathNodes[pathLength++] = child;
		node = child;
	}

	const key = group.groupKey;

	let removed = false;

	if (node.group !== null && node.group.groupKey === key) {
		const more = node.more;

		if (more !== null && more.length !== 0) {
			node.group = more.pop() as OctreeGroupLike;
		} else {
			node.group = null;
		}

		if (more !== null && more.length === 0) {
			node.more = null;
		}

		removed = true;
	} else if (node.more !== null) {
		const more = node.more;

		for (let index = 0; index < more.length; index++) {
			if (more[index].groupKey === key) {
				more[index] = more[more.length - 1];
				more.pop();

				if (more.length === 0) {
					node.more = null;
				}

				removed = true;
				break;
			}
		}
	}

	if (!removed) {
		return;
	}

	_groupCount--;

	for (let index = 0; index < pathLength; index++) {
		_pathNodes[index].subtreeCount--;
		_pathNodes[index].dirty = true;
	}

	for (let pathIndex = pathLength - 1; pathIndex >= 1; pathIndex--) {
		const child = _pathNodes[pathIndex];

		if (child.subtreeCount !== 0) {
			break;
		}

		const parent = _pathNodes[pathIndex - 1];
		const children = parent.children;

		if (children === null) {
			break;
		}

		const childIdx = _pathIndices[pathIndex - 1];

		children[childIdx] = null;
		releaseNode(child);

		let hasRemaining = false;

		for (let childIndex = 0; childIndex < CHILD_COUNT; childIndex++) {
			if (childIndex !== childIdx && children[childIndex] !== null) {
				hasRemaining = true;
				break;
			}
		}

		if (hasRemaining) {
			break;
		}

		releaseChildArray(children);
		parent.children = null;
	}

	if (root.subtreeCount === 0) {
		_roots.delete(rootKey);
		releaseNode(root);
	}
}


function releaseTree(node: OctreeNode): void {
	const children = node.children;

	if (children !== null) {
		for (let childIndex = 0; childIndex < CHILD_COUNT; childIndex++) {
			const child = children[childIndex];

			if (child !== null) {
				children[childIndex] = null;
				releaseTree(child);
			}
		}

		releaseChildArray(children);
		node.children = null;
	}

	releaseNode(node);
}

export function octreeClear(): void {
	for (const root of _roots.values()) {
		releaseTree(root);
	}

	_roots.clear();
	_groupCount = 0;

	_traversalStack.length = 0;
	_collectStack.length = 0;
}

export function octreeForEach(visit: (group: OctreeGroupLike) => void): void {
	const stack = _collectStack;

	if (_traversalActive) {
		throw new Error("GroupOctree traversal is not reentrant.");
	}

	_traversalActive = true;
	stack.length = 0;

	try {
		for (const root of _roots.values()) {
			stack.push(root);

			while (stack.length !== 0) {
				const node = stack.pop();

				if (node === undefined) {
					break;
				}

				if (node.depth === OCTREE_MAX_DEPTH) {
					if (node.group !== null || node.more !== null) {
						emitLeafGroups(node, FrustumHint.INTERSECT, visit);
					}

					continue;
				}

				const children = node.children;

				if (children === null) {
					continue;
				}

				for (let index = 0; index < CHILD_COUNT; index++) {
					const child = children[index];

					if (child !== null && child.subtreeCount !== 0) {
						stack.push(child);
					}
				}
			}
		}
	} finally {
		stack.length = 0;
		_traversalActive = false;
	}
}


function emitCulledSubtree(
	root: OctreeNode,
	visit: (group: OctreeGroupLike, hint: FrustumHint) => void,
): void {
	const stack = _collectStack;
	stack.length = 0;
	stack.push(root);

	while (stack.length !== 0) {
		const node = stack.pop();

		if (node === undefined) {
			break;
		}

		node.appliedHint = FrustumHint.OUTSIDE;
		node.dirty = false;

		if (node.depth === OCTREE_MAX_DEPTH) {
			if (node.group !== null || node.more !== null) {
				emitLeafGroups(node, FrustumHint.OUTSIDE, visit);
			}

			continue;
		}

		const children = node.children;

		if (children === null) {
			continue;
		}

		for (let index = 0; index < CHILD_COUNT; index++) {
			const child = children[index];

			if (child !== null && child.subtreeCount !== 0) {
				stack.push(child);
			}
		}
	}
}

function emitSubtree(
	root: OctreeNode,
	hint: FrustumHint,
	visit: (group: OctreeGroupLike, hint: FrustumHint) => void,
): void {
	const stack = _collectStack;
	stack.length = 0;
	stack.push(root);

	while (stack.length !== 0) {
		const node = stack.pop();

		if (node === undefined) {
			break;
		}

		node.appliedHint = hint;
		node.dirty = false;

		if (node.depth === OCTREE_MAX_DEPTH) {
			if (node.group !== null || node.more !== null) {
				emitLeafGroups(node, hint, visit);
			}

			continue;
		}

		const children = node.children;

		if (children === null) {
			continue;
		}

		for (let index = 0; index < CHILD_COUNT; index++) {
			const child = children[index];

			if (child !== null && child.subtreeCount !== 0) {
				stack.push(child);
			}
		}
	}
}


export function traverseGroupOctree(
	packedPlanes: Float32Array,
	margin: number,
	eyeX: number,
	eyeY: number,
	eyeZ: number,
	visit: (group: OctreeGroupLike, hint: FrustumHint) => void,
	skipCulled: boolean,
	stats?: OctreeTraverseStats | null,
): void {
	if (_traversalActive) {
		throw new Error("GroupOctree traversal is not reentrant.");
	}

	let visitedGroups = 0;
	let culledSubtrees = 0;
	let insideFastPath = 0;
	let skippedCulledGroups = 0;

	const negativeMargin = -margin;
	const stack = _traversalStack;

	_traversalActive = true;
	stack.length = 0;
	_collectStack.length = 0;

	try {
		for (const root of _roots.values()) {
			if (root.subtreeCount === 0) {
				continue;
			}

			const rootResult = classifyNode(
				root,
				packedPlanes,
				negativeMargin,
				eyeX,
				eyeY,
				eyeZ,
				0,
			);
			const rootHint = rootResult & 3;

			if (rootHint === FrustumHint.OUTSIDE) {
				culledSubtrees++;

				if (
					skipCulled &&
					!root.dirty &&
					root.appliedHint === FrustumHint.OUTSIDE
				) {
					skippedCulledGroups += root.subtreeCount;
					continue;
				}

				visitedGroups += root.subtreeCount;
				emitCulledSubtree(root, visit);
				continue;
			}

			if (rootHint === FrustumHint.INSIDE) {
				insideFastPath += root.subtreeCount;
				visitedGroups += root.subtreeCount;
				emitSubtree(root, FrustumHint.INSIDE, visit);
				continue;
			}

			root.appliedHint = FrustumHint.INTERSECT;
			root.dirty = false;
			root._insideMask = rootResult >>> 2;

			stack.push(root);

			while (stack.length !== 0) {
				const node = stack.pop();

				if (node === undefined) {
					break;
				}

				const parentMask = node._insideMask;

				if (node.depth === OCTREE_MAX_DEPTH) {
					if (node.group !== null || node.more !== null) {
						visitedGroups +=
							(node.group !== null ? 1 : 0) +
							(node.more !== null ? node.more.length : 0);
						emitLeafGroups(node, FrustumHint.INTERSECT, visit);
					}

					node.appliedHint = FrustumHint.INTERSECT;
					node.dirty = false;

					continue;
				}

				const children = node.children;

				if (children === null) {
					continue;
				}

				for (let index = 0; index < CHILD_COUNT; index++) {
					const child = children[index];

					if (child === null || child.subtreeCount === 0) {
						continue;
					}

					const childResult = classifyNode(
						child,
						packedPlanes,
						negativeMargin,
						eyeX,
						eyeY,
						eyeZ,
						parentMask,
					);
					const childHint = childResult & 3;

					if (childHint === FrustumHint.INTERSECT) {
						child._insideMask = childResult >>> 2;
						child.appliedHint = FrustumHint.INTERSECT;
						child.dirty = false;
						stack.push(child);
						continue;
					}

					if (childHint === FrustumHint.OUTSIDE) {
						culledSubtrees++;

						if (
							skipCulled &&
							!child.dirty &&
							child.appliedHint === FrustumHint.OUTSIDE
						) {
							skippedCulledGroups += child.subtreeCount;
							continue;
						}

						visitedGroups += child.subtreeCount;
						emitCulledSubtree(child, visit);
						continue;
					}

					insideFastPath += child.subtreeCount;
					visitedGroups += child.subtreeCount;
					emitSubtree(child, FrustumHint.INSIDE, visit);
				}
			}
		}
	} finally {
		stack.length = 0;
		_collectStack.length = 0;
		_traversalActive = false;
	}

	if (stats !== undefined && stats !== null) {
		stats.visitedGroups = visitedGroups;
		stats.culledSubtrees = culledSubtrees;
		stats.insideFastPath = insideFastPath;
		stats.skippedCulledGroups = skippedCulledGroups;
	}
}
