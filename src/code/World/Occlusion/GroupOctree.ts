/**
 * GroupOctree: dynamic loose octree over merged 4x4x4 chunk groups.
 *
 * The world is split into sparse 1024-unit root cells. Each root contains an
 * octree whose leaves correspond exactly to one merged terrain-group cell
 * (one group per leaf: OCTREE_MAX_DEPTH 3 × 128-unit halves = 128 = one 4×4×4
 * group at CHUNK_SIZE 32).
 *
 * This module intentionally has no Babylon.js dependency.
 */

import { CHUNK_SIZE } from "@/code/Lib/VoxelMath";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OCTREE_GROUP_SIZE = 4;
export const OCTREE_GROUP_EXTENT = OCTREE_GROUP_SIZE * CHUNK_SIZE;

export const OCTREE_LEAF_SIZE = OCTREE_GROUP_EXTENT;
export const OCTREE_ROOT_CELL_SIZE = 1024;
export const OCTREE_MAX_DEPTH = 3;

const CHILD_COUNT = 8;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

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
	/**
	 * Groups inside culled subtrees that were SKIPPED (not emitted) because
	 * their cull cache was still valid. The culler folds this into its total/
	 * culled counts (every group in a culled subtree is culled) so the
	 * "X/Y culled" HUD stays accurate while the skip avoids re-emitting them.
	 */
	skippedCulledGroups: number;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface OctreeNode {
	minX: number;
	minY: number;
	minZ: number;

	size: number;
	depth: number;

	children: (OctreeNode | null)[] | null;
	/**
	 * Primary group slot for a leaf, or null on internal nodes. A leaf's grid
	 * cell can host several groups with the SAME gridX/Y/Z but different
	 * groupKeys (makeGroupKey packs lodBucket into the key), so overflow goes
	 * into `more`. Looked up by groupKey, never by reference.
	 */
	group: OctreeGroupLike | null;
	more: OctreeGroupLike[] | null;

	subtreeCount: number;

	/*
	 * Cull cache. A node is skipped by the frustum traversal when it is
	 * classified OUTSIDE under the current frustum, was emitted as culled
	 * (appliedHint === OUTSIDE), and no group was created/destroyed under it
	 * since (dirty === false).
	 *
	 * OUTSIDE subtrees are ALWAYS fully culled by the culler (its processGroup
	 * short-circuits to "culled" for hint === OUTSIDE before any BFS check),
	 * so their cull state is independent of BFS reachability. That means a
	 * culled subtree can be skipped on a later sweep without re-emitting its
	 * groups — their meshes are already culled and a fresh OUTSIDE
	 * classification leaves them culled anyway. This turns a stationary
	 * camera's per-sweep cost from O(all groups) into O(visible + boundary
	 * groups).
	 *
	 * The cache self-consists on frustum moves because every node is
	 * re-classified on every sweep: a node that transitions OUTSIDE→INSIDE is
	 * emitted as INSIDE (overwriting appliedHint), and INSIDE→OUTSIDE is
	 * emitted as OUTSIDE. `dirty` is set on group create/destroy (octreeInsert/
	 * octreeRemove) so a new group's fresh (visible) mesh inside a
	 * previously-cached-culled subtree still gets culled, and the per-group
	 * culled state the culler tracks is re-applied.
	 */
	appliedHint: number;
	dirty: boolean;

	/*
	 * Plane-coherency hint propagated from parent to child during traversal.
	 * Bit i = 1 when the node's AABB is already known to be fully inside plane
	 * i, so classifyAabbAgainstPlanes can skip that plane's fully-inside test.
	 * Initialized in makeNode (not added dynamically) so all nodes share one
	 * hidden-class shape from the start.
	 */
	_insideMask: number;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/**
 * Roots keyed by a packed integer. Each of rootX/Y/Z is offset by 65536 so it
 * is non-negative, then packed with 17 bits per axis. 51 bits total — exact in
 * a double, valid as a Map<number, …> key. This avoids the template-string
 * allocation per insert/remove (which churned the GC while chunks streamed).
 */
const _roots = new Map<number, OctreeNode>();

let _groupCount = 0;

/**
 * Traversal stacks are shared to avoid per-frame allocations. Reentrant
 * traversal is rejected because nested traversal would corrupt these stacks.
 */
const _traversalStack: OctreeNode[] = [];
const _collectStack: OctreeNode[] = [];

let _traversalActive = false;

/*
 * Fixed-size scratch for the descent path (depth 3 means at most 4 nodes:
 * root, depth 1, depth 2, leaf) and the 3 child-indices between them. Shared
 * by octreeInsert and octreeRemove (they are never nested). Avoids per-call
 * array allocation.
 */
const _pathNodes: OctreeNode[] = new Array(4);
const _pathIndices: number[] = new Array(3);

/*
 * Node + child-array pools. Octree nodes are allocated on insert (a new
 * chunk's descent) and freed on prune (octreeRemove) / octreeClear, so they
 * churn with chunk streaming. Pooling both the node objects and their
 * 8-slot child arrays cuts that allocation. Pooled nodes keep their
 * hidden-class shape (all fields present) but their `group`/`more` refs are
 * nulled on release so a pooled node never pins a dead group object. Capped
 * like the other pools — steady state is ~1 node per group, so 1024 (one
 * root's worth, ~160 KB) is generous without growing unbounded.
 */
const _nodePool: OctreeNode[] = [];
const _childArrayPool: (OctreeNode | null)[][] = [];
const MAX_POOLED_OCTREE_NODES = 1024;
const MAX_POOLED_CHILD_ARRAYS = 1024;

// ---------------------------------------------------------------------------
// Public counters
// ---------------------------------------------------------------------------

export function getOctreeGroupCount(): number {
	return _groupCount;
}

export function getOctreeRootCount(): number {
	return _roots.size;
}

// ---------------------------------------------------------------------------
// Coordinate helpers
// ---------------------------------------------------------------------------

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
	// Reuse a pooled node if one is available; the fields below reset every
	// slot so a pooled node is indistinguishable from a fresh one.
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
	// 8-slot child arrays are a fixed shape, so they pool well. Reuse one when
	// available; the slots are already all-null (release clears them).
	const existing = _childArrayPool.pop();

	if (existing !== undefined) {
		return existing;
	}

	return [null, null, null, null, null, null, null, null];
}

/**
 * Returns a single node to the pool, fully cleaning it: group/more refs are
 * nulled (so a pooled node never pins a dead group object) and any child
 * array it owns is pooled and detached (so a pooled node never pins node
 * objects). Callers must detach the node from its PARENT's array before
 * calling this — that array still holds sibling nodes and is the parent's
 * to pool, not this node's.
 *
 * In practice (octreeRemove's prune loop) a node only reaches release with
 * subtreeCount === 0 and thus children === null (the cascade nulls a
 * parent's array as it climbs), so the children branch here is a safety net
 * used only by releaseTree, which clears the parent's array first.
 */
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

/**
 * Pools a child array: every slot is nulled so a pooled array never pins a
 * node object, and the next consumer sees an all-null (fresh) array without
 * re-clearing. Pooled at most once per array — callers guarantee that.
 */
function releaseChildArray(children: (OctreeNode | null)[]): void {
	for (let index = 0; index < CHILD_COUNT; index++) {
		children[index] = null;
	}

	if (_childArrayPool.length < MAX_POOLED_CHILD_ARRAYS) {
		_childArrayPool.push(children);
	}
}

// ---------------------------------------------------------------------------
// AABB helpers
// ---------------------------------------------------------------------------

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

/**
 * Classifies an AABB against packed, normalized frustum planes.
 *
 * `insideMask` is a 6-bit hint: bit i is 1 when the AABB is already known to
 * be fully inside plane i (from its parent), so plane i's fully-inside test
 * can be skipped. This is the plane-coherency optimization: deep nodes
 * typically test only 0–2 planes instead of all 6.
 *
 * The frustum interior is n*x + d >= 0.
 */
/**
 * Classify results are packed into a single int — hint in the low bits, the
 * propagated insideMask in the high bits — instead of a per-node result object
 * (which would allocate once per classified node per sweep).
 */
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

		// Die Parent-AABB war bereits vollständig innerhalb dieser Ebene.
		// Für Kind-AABBs gilt dies ebenfalls.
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

/**
 * Emits every group held by a leaf (primary slot plus any lod-bucket overflow
 * in `more`).
 */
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

/**
 * Returns true when the AABB is fully outside at least one plane.
 */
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

/**
 * Returns true only when the AABB is fully inside every plane.
 */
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

// ---------------------------------------------------------------------------
// Insert
// ---------------------------------------------------------------------------

/**
 * Inserts a group.
 *
 * Several groups can occupy the same grid cell — makeGroupKey packs lodBucket
 * into the key, so up to 8 LOD buckets can share one 4×4×4 cell. The leaf
 * holds the first in its primary slot and the rest in `more`; both are
 * looked up by groupKey (not reference), so re-inserting a same-key group
 * refreshes the stored reference without changing subtree counts.
 */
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

	// Record the descent path (root..leaf) so subtree counts and the cull cache
	// can be updated after a successful insert. Max length 4 (depth 3).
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

	/*
	 * Match by groupKey, not by reference: the same key can arrive as a
	 * different object on refresh (the manager only replaces a group object
	 * for a key at destroy, where the octree entry is removed first — but
	 * key comparison is the safe invariant either way).
	 */
	const key = group.groupKey;

	if (node.group !== null && node.group.groupKey === key) {
		if (node.group === group) {
			return; // already present, same reference — nothing changed
		}
		node.group = group;
		return;
	}

	const more = node.more;

	if (more !== null) {
		for (let index = 0; index < more.length; index++) {
			if (more[index].groupKey === key) {
				if (more[index] === group) {
					return; // already present, same reference — nothing changed
				}
				more[index] = group;
				return;
			}
		}
	}

	/*
	 * A genuinely new group — every same-key path above returned early, so
	 * reaching this point always means the leaf's group set is changing. This
	 * holds whether the leaf is empty (first group) or already holds other
	 * LOD-bucket groups (overflow): a new group in an occupied leaf is a
	 * topology change just like a new group in an empty one.
	 */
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

	/*
	 * A newly created group starts with a VISIBLE mesh (created on the next
	 * flush). If it sits under a subtree the cull cache has stamped as culled,
	 * that cache would otherwise skip re-emitting it and the new mesh would
	 * stay visible outside the frustum. Mark the path dirty so the next sweep
	 * re-emits (and culls) it. A same-reference refresh returned above and
	 * never reaches this code, so an unconditional mark is correct here.
	 */
	for (let index = 0; index < pathLength; index++) {
		_pathNodes[index].dirty = true;
	}
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

/**
 * Removes a group and prunes empty branches.
 */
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

	/*
	 * Mirror of octreeInsert: locate by groupKey (primary slot first, then
	 * overflow). Removing the primary promotes the last overflow entry into
	 * the primary slot; removing an overflow entry swaps in the last one.
	 * `more` is dropped back to null when it empties (the leaf is empty or
	 * single-group again).
	 */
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

	/*
	 * Prune from the leaf toward the root. The child index is retained from the
	 * initial descent, avoiding repeated coordinate classification.
	 *
	 * Pooling invariant: a node is only released (returned to the pool) AFTER
	 * it has been detached from its still-live parent (children[idx] = null).
	 * We never release a node whose parent array is still active in the tree,
	 * so a live node can never reference a pooled (reused) node. A parent's
	 * child array is pooled only when the parent itself is about to be pruned
	 * (no remaining children); otherwise the array stays with the live parent.
	 */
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

		// Detach first, so the parent no longer points at the node we release.
		children[childIdx] = null;
		releaseNode(child);

		// If the parent has no other children, it is pruned too: pool its
		// child array and let the loop continue up to free the parent.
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

// ---------------------------------------------------------------------------
// Lifecycle and validation
// ---------------------------------------------------------------------------

/**
 * Recursively releases a node and its whole subtree to the pools. Bounded
 * recursion: the tree depth is OCTREE_MAX_DEPTH (3), so at most 4 frames.
 */
function releaseTree(node: OctreeNode): void {
	const children = node.children;

	if (children !== null) {
		// Detach the node from this array first so releaseNode(child) does not
		// re-pool the same array the loop is about to pool.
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

// ---------------------------------------------------------------------------
// Classified subtree emission
// ---------------------------------------------------------------------------

/**
 * Emits every group in a culled subtree to the visit callback, then stamps the
 * node's cull cache (appliedHint = OUTSIDE, dirty = false) so it can be skipped
 * on a later sweep (until the frustum re-classifies it differently or a group
 * is created/destroyed under it). Used when a node is OUTSIDE: all its groups
 * are culled, so we apply culled to each and record the decision.
 */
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

/**
 * Emits every group in a subtree with the given (INSIDE/INTERSECT) hint, then
 * stamps the node's cull cache (appliedHint = hint, dirty = false) so a later
 * re-classification as OUTSIDE still re-emits (appliedHint mismatch).
 */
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

// ---------------------------------------------------------------------------
// Frustum traversal
// ---------------------------------------------------------------------------

export function traverseGroupOctree(
	packedPlanes: Float32Array,
	margin: number,
	eyeX: number,
	eyeY: number,
	eyeZ: number,
	visit: (group: OctreeGroupLike, hint: FrustumHint) => void,
	/**
	 * When true, OUTSIDE subtrees whose cull cache is still valid (appliedHint
	 * === OUTSIDE, not dirty) are SKIPPED instead of re-emitted. This is only
	 * safe when the BFS is not actively growing: during an in-flight BFS a
	 * currently-culled group may become reachable later in the same frame and
	 * must be re-emitted so it un-culls. The culler passes `!bfsInProgress`.
	 * Topology changes are still handled per-node via the `dirty` flag.
	 */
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

				// Skip if the culled-skip is allowed (BFS not growing), this
				// root is still OUTSIDE, was emitted as culled, and no group was
				// created/destroyed under it since. The culler folds the skipped
				// count into its total/culled stats.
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

				// _insideMask is initialized in makeNode, so it is always a
				// number here — no nullish fallback needed.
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

						// Skip if the culled-skip is allowed (BFS not growing),
						// this child is still OUTSIDE, was emitted as culled, and
						// nothing changed under it since.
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

					// INSIDE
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
