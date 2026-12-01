import { BlockType } from "../../Texture/BlockType";

export const FIRE_RANDOM_EXTINGUISH_CHANCE = 0.5;
export const FIRE_RANDOM_SPREAD_CHANCE = 0.5;
export const FIRE_SPREAD_RADIUS = 2;

export type FireSpreadReader = (
	worldX: number,
	worldY: number,
	worldZ: number,
) => number | undefined;

export type FireSpreadWriter = (
	worldX: number,
	worldY: number,
	worldZ: number,
	blockId: number,
	blockState: number,
) => void;

export interface FireSpreadTarget {
	x: number;
	y: number;
	z: number;
}

const BOX_SIZE = FIRE_SPREAD_RADIUS * 2 + 1; // 5
const BOX_SLICE = BOX_SIZE * BOX_SIZE; // 25
const CELL_COUNT = BOX_SLICE * BOX_SIZE; // 125

/** Sentinel for unloaded chunks in the local voxel cache. */
const UNLOADED_VOXEL = -1;
/** Sentinel for unvisited cells in the local voxel cache. */
const UNREAD_VOXEL = -2;

// Preallocated module-level scratch buffers (zero per-tick heap allocations)
const BFS_QUEUE = new Uint8Array(CELL_COUNT);
const VISITED = new Uint8Array(CELL_COUNT);
const VOXEL_CACHE = new Int32Array(CELL_COUNT);
const TARGET_INDICES = new Uint8Array(CELL_COUNT);

// Flat stride table: [dx, dy, dz, indexDelta] for the 6 face neighbors
const OFFSET_DX = new Int8Array([1, -1, 0, 0, 0, 0]);
const OFFSET_DY = new Int8Array([0, 0, 1, -1, 0, 0]);
const OFFSET_DZ = new Int8Array([0, 0, 0, 0, 1, -1]);
const OFFSET_STRIDE = new Int8Array([
	BOX_SLICE,
	-BOX_SLICE,
	BOX_SIZE,
	-BOX_SIZE,
	1,
	-1,
]);

// Reusable return object for single-target rolls (caller must consume synchronously)
const SHARED_TARGET: FireSpreadTarget = { x: 0, y: 0, z: 0 };

function cellIndex(dx: number, dy: number, dz: number): number {
	return (
		(dx + FIRE_SPREAD_RADIUS) * BOX_SLICE +
		(dy + FIRE_SPREAD_RADIUS) * BOX_SIZE +
		(dz + FIRE_SPREAD_RADIUS)
	);
}

const CENTER_IDX = cellIndex(0, 0, 0);

/**
 * Reads a voxel from the 5x5x5 scratch cache, populating it lazily from `getBlock`.
 * Avoids redundant world/chunk lookups when checking neighbor support.
 */
function getCachedVoxel(
	idx: number,
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
): number {
	let block = VOXEL_CACHE[idx];
	if (block === UNREAD_VOXEL) {
		const raw = getBlock(worldX, worldY, worldZ);
		block = raw === undefined ? UNLOADED_VOXEL : raw;
		VOXEL_CACHE[idx] = block;
	}
	return block;
}

/**
 * Checks support using the 5x5x5 local cache. Only queries `getBlock` for
 * cells on the outer shell (|coord| === radius) that fall outside the 5x5x5 box.
 */
function isCachedCellSupported(
	idx: number,
	dx: number,
	dy: number,
	dz: number,
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
): boolean {
	const r = FIRE_SPREAD_RADIUS;

	// +X / -X
	const bPosX =
		dx < r
			? getCachedVoxel(idx + BOX_SLICE, worldX + 1, worldY, worldZ, getBlock)
			: (getBlock(worldX + 1, worldY, worldZ) ?? UNLOADED_VOXEL);
	if (bPosX !== BlockType.Air && bPosX !== BlockType.Fire) return true;

	const bNegX =
		dx > -r
			? getCachedVoxel(idx - BOX_SLICE, worldX - 1, worldY, worldZ, getBlock)
			: (getBlock(worldX - 1, worldY, worldZ) ?? UNLOADED_VOXEL);
	if (bNegX !== BlockType.Air && bNegX !== BlockType.Fire) return true;

	// +Y / -Y
	const bPosY =
		dy < r
			? getCachedVoxel(idx + BOX_SIZE, worldX, worldY + 1, worldZ, getBlock)
			: (getBlock(worldX, worldY + 1, worldZ) ?? UNLOADED_VOXEL);
	if (bPosY !== BlockType.Air && bPosY !== BlockType.Fire) return true;

	const bNegY =
		dy > -r
			? getCachedVoxel(idx - BOX_SIZE, worldX, worldY - 1, worldZ, getBlock)
			: (getBlock(worldX, worldY - 1, worldZ) ?? UNLOADED_VOXEL);
	if (bNegY !== BlockType.Air && bNegY !== BlockType.Fire) return true;

	// +Z / -Z
	const bPosZ =
		dz < r
			? getCachedVoxel(idx + 1, worldX, worldY, worldZ + 1, getBlock)
			: (getBlock(worldX, worldY, worldZ + 1) ?? UNLOADED_VOXEL);
	if (bPosZ !== BlockType.Air && bPosZ !== BlockType.Fire) return true;

	const bNegZ =
		dz > -r
			? getCachedVoxel(idx - 1, worldX, worldY, worldZ - 1, getBlock)
			: (getBlock(worldX, worldY, worldZ - 1) ?? UNLOADED_VOXEL);
	if (bNegZ !== BlockType.Air && bNegZ !== BlockType.Fire) return true;

	return false;
}

export function shouldExtinguishFireOnRandomTick(
	blockId: number,
	random: () => number = Math.random,
): boolean {
	return blockId === BlockType.Fire && random() < FIRE_RANDOM_EXTINGUISH_CHANCE;
}

export function isFireSupported(
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
): boolean {
	for (let i = 0; i < 6; i++) {
		const neighbour = getBlock(
			worldX + OFFSET_DX[i],
			worldY + OFFSET_DY[i],
			worldZ + OFFSET_DZ[i],
		);
		if (neighbour === undefined) return true;
		if (neighbour !== BlockType.Air && neighbour !== BlockType.Fire) {
			return true;
		}
	}
	return false;
}

/**
 * Internal zero-allocation BFS. Populates `TARGET_INDICES[0..count)` and
 * returns the number of valid spread targets.
 */
function scanFireSpreadTargets(
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
): number {
	const r = FIRE_SPREAD_RADIUS;
	VISITED.fill(0);
	VOXEL_CACHE.fill(UNREAD_VOXEL);

	VISITED[CENTER_IDX] = 1;
	VOXEL_CACHE[CENTER_IDX] = BlockType.Fire;
	BFS_QUEUE[0] = CENTER_IDX;

	let head = 0;
	let tail = 1;
	let targetCount = 0;

	while (head < tail) {
		const idx = BFS_QUEUE[head++];
		const dx = ((idx / BOX_SLICE) | 0) - r;
		const rem = idx % BOX_SLICE;
		const dy = ((rem / BOX_SIZE) | 0) - r;
		const dz = (rem % BOX_SIZE) - r;

		for (let i = 0; i < 6; i++) {
			const nx = dx + OFFSET_DX[i];
			const ny = dy + OFFSET_DY[i];
			const nz = dz + OFFSET_DZ[i];

			if (nx < -r || nx > r || ny < -r || ny > r || nz < -r || nz > r) {
				continue;
			}

			const nextIdx = idx + OFFSET_STRIDE[i];
			if (VISITED[nextIdx] !== 0) continue;
			VISITED[nextIdx] = 1;

			const tx = worldX + nx;
			const ty = worldY + ny;
			const tz = worldZ + nz;
			const blockId = getCachedVoxel(nextIdx, tx, ty, tz, getBlock);

			if (blockId === UNLOADED_VOXEL) continue;

			if (
				blockId === BlockType.Air &&
				isCachedCellSupported(nextIdx, nx, ny, nz, tx, ty, tz, getBlock)
			) {
				TARGET_INDICES[targetCount++] = nextIdx;
			}

			if (blockId === BlockType.Air || blockId === BlockType.Fire) {
				BFS_QUEUE[tail++] = nextIdx;
			}
		}
	}

	return targetCount;
}

/**
 * Allocates and returns all reachable spread targets.
 * Prefer `rollFireSpreadTarget` or `tickFireOnRandomTick` on hot paths.
 */
export function collectFireSpreadTargets(
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
): FireSpreadTarget[] {
	const count = scanFireSpreadTargets(worldX, worldY, worldZ, getBlock);
	const targets = new Array<FireSpreadTarget>(count);
	const r = FIRE_SPREAD_RADIUS;

	for (let i = 0; i < count; i++) {
		const idx = TARGET_INDICES[i];
		const rem = idx % BOX_SLICE;
		targets[i] = {
			x: worldX + ((idx / BOX_SLICE) | 0) - r,
			y: worldY + ((rem / BOX_SIZE) | 0) - r,
			z: worldZ + (rem % BOX_SIZE) - r,
		};
	}

	return targets;
}

/**
 * Picks one reachable empty cell with zero heap allocations.
 * Note: Returns a shared scratch object whose coordinates are overwritten on the next call.
 */
export function rollFireSpreadTarget(
	worldX: number,
	worldY: number,
	worldZ: number,
	getBlock: FireSpreadReader,
	random: () => number = Math.random,
): FireSpreadTarget | null {
	if (random() >= FIRE_RANDOM_SPREAD_CHANCE) return null;

	const count = scanFireSpreadTargets(worldX, worldY, worldZ, getBlock);
	if (count === 0) return null;

	const pick = Math.min(count - 1, (random() * count) | 0);
	const idx = TARGET_INDICES[pick];
	const r = FIRE_SPREAD_RADIUS;
	const rem = idx % BOX_SLICE;

	SHARED_TARGET.x = worldX + ((idx / BOX_SLICE) | 0) - r;
	SHARED_TARGET.y = worldY + ((rem / BOX_SIZE) | 0) - r;
	SHARED_TARGET.z = worldZ + (rem % BOX_SIZE) - r;
	return SHARED_TARGET;
}

export function tickFireOnRandomTick(
	worldX: number,
	worldY: number,
	worldZ: number,
	blockId: number,
	getBlock: FireSpreadReader,
	setBlock: FireSpreadWriter,
	random: () => number = Math.random,
): void {
	if (blockId !== BlockType.Fire) return;

	if (!isFireSupported(worldX, worldY, worldZ, getBlock)) {
		setBlock(worldX, worldY, worldZ, BlockType.Air, 0);
		return;
	}

	const target = rollFireSpreadTarget(worldX, worldY, worldZ, getBlock, random);
	if (target !== null) {
		setBlock(target.x, target.y, target.z, BlockType.Fire, 0);
	}

	if (shouldExtinguishFireOnRandomTick(blockId, random)) {
		setBlock(worldX, worldY, worldZ, BlockType.Air, 0);
	}
}
