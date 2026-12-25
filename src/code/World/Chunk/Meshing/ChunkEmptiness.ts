
import {
	FLAG_GREEDY,
	FLAG_PARTIAL,
	FLAG_SOLID,
	FLAG_TRANSPARENT,
	getCachedFlagsAndId,
	getFlagsFromCombined,
} from "../../MeshPipeline/core/BlockInfoCache";
import type { Chunk } from "../Chunk";
import { getChunkFast } from "../Runtime/ChunkRegistry";

const REQUIRED_OPAQUE_CUBE_FLAGS = FLAG_SOLID | FLAG_GREEDY;
const DISALLOWED_OPAQUE_CUBE_FLAGS = FLAG_TRANSPARENT | FLAG_PARTIAL;

export function isCompletelyEmptyChunk(chunk: Chunk): boolean {
	return chunk.isUniform && chunk.uniformBlockId === 0;
}

export function isOpaqueCubePacked(packed: number): boolean {
	const flags = getFlagsFromCombined(getCachedFlagsAndId(packed));

	return (
		(flags & REQUIRED_OPAQUE_CUBE_FLAGS) === REQUIRED_OPAQUE_CUBE_FLAGS &&
		(flags & DISALLOWED_OPAQUE_CUBE_FLAGS) === 0
	);
}

export function isUniformOpaqueCubeNeighbor(
	cx: number,
	cy: number,
	cz: number,
): boolean {
	const neighbor = getChunkFast(cx, cy, cz);

	if (
		neighbor === undefined ||
		!neighbor.isLoaded ||
		!neighbor.hasVoxelData ||
		!neighbor.isUniform
	) {
		return false;
	}

	return isOpaqueCubePacked(neighbor.uniformBlockId);
}

export function isUniformSolidMeshSkippable(chunk: Chunk): boolean {
	if (!chunk.isUniform) {
		return false;
	}

	const blockId = chunk.uniformBlockId;

	if (!isOpaqueCubePacked(blockId)) {
		return false;
	}

	const { chunkX, chunkY, chunkZ } = chunk;

	return (
		isUniformOpaqueCubeNeighbor(chunkX - 1, chunkY, chunkZ) &&
		isUniformOpaqueCubeNeighbor(chunkX, chunkY - 1, chunkZ) &&
		isUniformOpaqueCubeNeighbor(chunkX, chunkY, chunkZ - 1)
	);
}
