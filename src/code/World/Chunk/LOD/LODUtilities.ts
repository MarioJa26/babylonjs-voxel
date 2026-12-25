export const UNDERGROUND_MAX_LOD = 1;

export const UNDERGROUND_SKIP_LOD = 4;

export const UNDERGROUND_CULL_EXEMPT_RADIUS = 2;

export function maxLodForChunkY(chunkY: number): number {
	return chunkY < 0 ? UNDERGROUND_MAX_LOD : Number.MAX_SAFE_INTEGER;
}
