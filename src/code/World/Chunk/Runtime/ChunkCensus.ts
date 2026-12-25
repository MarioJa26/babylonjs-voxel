
import { isStaleLodMesh } from "../LOD/LodCurrency";

export interface CensusMeshData {
	readonly faceData: Uint8Array;
}

export interface CensusLODMesh {
	readonly opaque: CensusMeshData | null;
	readonly water: CensusMeshData | null;
	readonly cutout: CensusMeshData | null;
}

export interface CensusChunk {
	readonly hasVoxelData: boolean;
	readonly lodLevel: number;
	readonly appliedMeshLod: number;
	readonly remeshQueued: boolean;
	readonly rerunRemeshAfterInflight: boolean;
	readonly isDirty: boolean;
	getCachedLODMesh(lod: number): CensusLODMesh | null;
}

export interface ChunkCensus {
	total: number;
	withVoxels: number;
	lodLow: number;
	lodMid: number;
	lodHigh: number;
	staleLod: number;
	staleQueued: number;
	staleLatched: number;
	staleDirty: number;
	staleTooCoarse: number;
	cachedMeshEntries: number;
	cachedMeshBytes: number;
}

export interface StaleChunkDetail {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	lodLevel: number;
	appliedMeshLod: number;
	remeshQueued: boolean;
	rerunRemeshAfterInflight: boolean;
	isDirty: boolean;
	hasVoxelData: boolean;
	isLoaded: boolean;
}

export function collectStaleChunkDetails(
	chunks: Iterable<CensusChunk & StaleChunkDetail>,
	limit = 32,
): StaleChunkDetail[] {
	const out: StaleChunkDetail[] = [];
	for (const chunk of chunks) {
		if (!isStaleLodMesh(chunk)) continue;
		out.push(chunk);
		if (out.length >= limit) break;
	}
	return out;
}

export function getChunkCensus(
	chunks: Iterable<CensusChunk>,
	lodCount: number,
): ChunkCensus {
	let total = 0;
	let withVoxels = 0;
	let lodLow = 0;
	let lodMid = 0;
	let lodHigh = 0;
	let staleLod = 0;
	let staleQueued = 0;
	let staleLatched = 0;
	let staleDirty = 0;
	let staleTooCoarse = 0;
	let cachedMeshEntries = 0;
	let cachedMeshBytes = 0;

	for (const chunk of chunks) {
		total++;

		if (chunk.hasVoxelData) {
			withVoxels++;
		}

		const lod = chunk.lodLevel;

		if (lod <= 1) {
			lodLow++;
		} else if (lod <= 3) {
			lodMid++;
		} else {
			lodHigh++;
		}

		if (isStaleLodMesh(chunk)) {
			staleLod++;
			if (chunk.remeshQueued) staleQueued++;
			if (chunk.rerunRemeshAfterInflight) staleLatched++;
			if (chunk.isDirty) staleDirty++;
			if (chunk.appliedMeshLod > chunk.lodLevel) staleTooCoarse++;
		}

		for (let l = 0; l < lodCount; l++) {
			const entry = chunk.getCachedLODMesh(l);
			if (entry === null) continue;
			cachedMeshEntries++;
			const opaque = entry.opaque;
			if (opaque !== null) {
				cachedMeshBytes += opaque.faceData.byteLength;
			}

			const water = entry.water;
			if (water !== null) {
				cachedMeshBytes += water.faceData.byteLength;
			}

			const cutout = entry.cutout;
			if (cutout !== null) {
				cachedMeshBytes += cutout.faceData.byteLength;
			}
		}
	}

	return {
		total,
		withVoxels,
		lodLow,
		lodMid,
		lodHigh,
		staleLod,
		staleQueued,
		staleLatched,
		staleDirty,
		staleTooCoarse,
		cachedMeshEntries,
		cachedMeshBytes,
	};
}
