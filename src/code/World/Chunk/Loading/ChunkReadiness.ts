import type { Chunk } from "../Chunk";
import { peekChunk } from "../Runtime/ChunkRegistry";

function areAllChunksAround(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	horizontalRadius: number,
	verticalRadius: number,
	isReady: (chunk: Chunk) => boolean,
): boolean {
	for (let dy = -verticalRadius; dy <= verticalRadius; dy++) {
		for (let dz = -horizontalRadius; dz <= horizontalRadius; dz++) {
			for (let dx = -horizontalRadius; dx <= horizontalRadius; dx++) {
				// peekChunk: readiness sweeps probe a whole box of coordinates,
				// mostly empty. Using getChunkFast would cache those misses and
				// evict the fast-cache entries physics and meshing depend on.
				const chunk = peekChunk(chunkX + dx, chunkY + dy, chunkZ + dz);
				if (!chunk || !isReady(chunk)) return false;
			}
		}
	}

	return true;
}

export function areChunksLoadedAround(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	horizontalRadius: number = 1,
	verticalRadius: number = 0,
): boolean {
	return areAllChunksAround(
		chunkX,
		chunkY,
		chunkZ,
		horizontalRadius,
		verticalRadius,
		(chunk) => chunk.isLoaded && chunk.hasVoxelData,
	);
}

export function areChunksLod0ReadyAround(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	horizontalRadius: number = 1,
	verticalRadius: number = 0,
): boolean {
	return areAllChunksAround(
		chunkX,
		chunkY,
		chunkZ,
		horizontalRadius,
		verticalRadius,
		(chunk) => chunk.lodLevel === 0 && chunk.isLoaded && chunk.hasVoxelData,
	);
}
