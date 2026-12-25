export const CHUNK_SIZE = 32;

export const CHUNK_SHIFT = 5;

if (CHUNK_SIZE <= 0 || (CHUNK_SIZE & (CHUNK_SIZE - 1)) !== 0) {
	throw new Error(
		`CHUNK_SIZE must be a positive power of two, got ${CHUNK_SIZE}`,
	);
}
if (CHUNK_SHIFT !== Math.log2(CHUNK_SIZE)) {
	throw new Error("CHUNK_SHIFT must equal log2(CHUNK_SIZE)");
}

export const CHUNK_MASK = CHUNK_SIZE - 1;

export const CHUNK_SIZE2 = CHUNK_SIZE * CHUNK_SIZE;

export const CHUNK_SIZE3 = CHUNK_SIZE2 * CHUNK_SIZE;

export const CHUNK_AREA = CHUNK_SIZE2;
export const CHUNK_VOLUME = CHUNK_SIZE3;

export function worldToChunkCoord(value: number): number {
	return Math.floor(value / CHUNK_SIZE);
}

export function worldToBlockCoord(value: number): number {
	const block = Math.floor(value);
	const chunk = Math.floor(block / CHUNK_SIZE);
	return block - chunk * CHUNK_SIZE;
}

export function worldToLocalIndex(
	worldX: number,
	worldY: number,
	worldZ: number,
): number {
	const localX = worldToBlockCoord(worldX);
	const localY = worldToBlockCoord(worldY);
	const localZ = worldToBlockCoord(worldZ);

	return localX + localY * CHUNK_SIZE + localZ * CHUNK_SIZE2;
}

export function chunkIndex(x: number, y: number, z: number): number {
	return x + y * CHUNK_SIZE + z * CHUNK_SIZE2;
}

export function idx3(x: number, y: number, z: number, size: number): number {
	return x + y * size + z * size * size;
}

export function idx2(x: number, z: number, size: number): number {
	return x + z * size;
}

export function chunkColumnIndex(x: number, z: number): number {
	return x + z * CHUNK_SIZE;
}

export const LIGHT_NIBBLE_SHIFT = 4;

export const LIGHT_NIBBLE_MASK = 0x0f;

export const SKY_LIGHT_SHIFT = LIGHT_NIBBLE_SHIFT;

export const BLOCK_LIGHT_MASK = LIGHT_NIBBLE_MASK;

export const SKY_LIGHT_MASK = LIGHT_NIBBLE_MASK << SKY_LIGHT_SHIFT;

export function getSkyLight(packed: number): number {
	return (packed >>> SKY_LIGHT_SHIFT) & LIGHT_NIBBLE_MASK;
}

export function getBlockLight(packed: number): number {
	return packed & BLOCK_LIGHT_MASK;
}

export function packLight(sky: number, block: number): number {
	return (
		((sky & LIGHT_NIBBLE_MASK) << SKY_LIGHT_SHIFT) | (block & BLOCK_LIGHT_MASK)
	);
}

export function withSkyLight(packed: number, sky: number): number {
	return (
		((sky & LIGHT_NIBBLE_MASK) << SKY_LIGHT_SHIFT) | (packed & BLOCK_LIGHT_MASK)
	);
}

export function withBlockLight(packed: number, block: number): number {
	return (packed & SKY_LIGHT_MASK) | (block & BLOCK_LIGHT_MASK);
}
