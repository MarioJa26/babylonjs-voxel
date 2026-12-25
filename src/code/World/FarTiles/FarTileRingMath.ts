
export const FAR_TILE_UNLOAD_MARGIN_CHUNKS = 16;

export interface FarTileWindow {
	inner: number;

	outer: number;
}

export function farTileLoadWindow(
	innerChunks: number,
	outerChunks: number,
): FarTileWindow {
	return { inner: innerChunks, outer: outerChunks };
}

export function farTileRetentionWindow(
	innerChunks: number,
	outerChunks: number,
): FarTileWindow {
	return {
		inner: Math.max(0, innerChunks - FAR_TILE_UNLOAD_MARGIN_CHUNKS),
		outer: outerChunks + FAR_TILE_UNLOAD_MARGIN_CHUNKS,
	};
}

export function tileChebyshevDistanceChunks(
	playerChunkX: number,
	playerChunkZ: number,
	tileX: number,
	tileZ: number,
	tileSizeChunks: number,
): number {
	const minWidth = tileX * tileSizeChunks;
	const minZ = tileZ * tileSizeChunks;
	const maxX = minWidth + tileSizeChunks - 1;
	const maxZ = minZ + tileSizeChunks - 1;

	const dx =
		playerChunkX < minWidth
			? minWidth - playerChunkX
			: playerChunkX > maxX
				? playerChunkX - maxX
				: 0;

	const dz =
		playerChunkZ < minZ
			? minZ - playerChunkZ
			: playerChunkZ > maxZ
				? playerChunkZ - maxZ
				: 0;

	return dx > dz ? dx : dz;
}


export const FAR_TILE_KEY_LEVEL_BITS = 4;
export const FAR_TILE_MAX_LEVEL_INDEX = 2 ** FAR_TILE_KEY_LEVEL_BITS - 1;
export const FAR_TILE_KEY_AXIS_BITS = 24;
const FAR_TILE_KEY_AXIS_SIZE = 2 ** FAR_TILE_KEY_AXIS_BITS;
const FAR_TILE_KEY_AXIS_MASK = FAR_TILE_KEY_AXIS_SIZE - 1;
const FAR_TILE_KEY_LEVEL_MULTIPLIER = 2 ** (FAR_TILE_KEY_AXIS_BITS * 2);
const FAR_TILE_KEY_X_MULTIPLIER = FAR_TILE_KEY_AXIS_SIZE;

export function packTileKey(
	levelIndex: number,
	tx: number,
	tz: number,
): number {
	const packedX = tx & FAR_TILE_KEY_AXIS_MASK;
	const packedZ = tz & FAR_TILE_KEY_AXIS_MASK;

	return (
		levelIndex * FAR_TILE_KEY_LEVEL_MULTIPLIER +
		packedX * FAR_TILE_KEY_X_MULTIPLIER +
		packedZ
	);
}

export function farTileKeyLevel(key: number): number {
	return Math.floor(key / FAR_TILE_KEY_LEVEL_MULTIPLIER);
}

export function farTileKeyTileX(key: number): number {
	return Math.floor(key / FAR_TILE_KEY_AXIS_SIZE) & FAR_TILE_KEY_AXIS_MASK;
}

export function farTileKeyTileZ(key: number): number {
	return (
		((key % FAR_TILE_KEY_AXIS_SIZE) + FAR_TILE_KEY_AXIS_SIZE) %
		FAR_TILE_KEY_AXIS_SIZE
	);
}


export function farTileRingTileCount(
	innerChunks: number,
	outerChunks: number,
	tileSizeChunks: number,
): number {
	const span = Math.floor(tileSizeChunks);

	if (span <= 0) {
		return 0;
	}

	const inner = Math.max(0, Math.floor(innerChunks));
	const outer = Math.max(inner, Math.floor(outerChunks));

	if (outer <= inner) {
		return 0;
	}

	const area = outer * outer - inner * inner;

	return Math.ceil(area / (span * span));
}

export function estimateFarTileFaceCapacity(
	innerChunks: number,
	outerChunks: number,
	tileSizeChunks: number,
	cellsPerAxis: number,
	facesPerCell: number,
): number {
	const tiles = farTileRingTileCount(innerChunks, outerChunks, tileSizeChunks);
	const cells = Math.max(0, Math.floor(cellsPerAxis));
	const ratio = Math.max(0, facesPerCell);
	const estimate = tiles * cells * cells * ratio;

	const CAPACITY_FACES_CAP = 1 << 21;
	const CAPACITY_FACES_FLOOR = 1 << 12;

	let seeded = CAPACITY_FACES_FLOOR;

	while (seeded < estimate && seeded < CAPACITY_FACES_CAP) {
		seeded <<= 1;
	}

	return seeded;
}
