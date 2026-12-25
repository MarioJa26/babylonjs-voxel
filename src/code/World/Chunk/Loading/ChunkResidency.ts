export const enum ChunkResidency {
	Rendered = 0,

	Decoded = 1,

	Persisted = 2,

	Absent = 3,
}

const PERSISTED_LOD_THRESHOLD = 5;

const RESIDENCY_TIER_COUNT = 4;

const residency = new Map<bigint, number>();

function packResidency(tier: ChunkResidency, revision: number): number {
	return revision * RESIDENCY_TIER_COUNT + tier;
}

function unpackResidency(packed: number): ChunkResidency {
	return (packed % RESIDENCY_TIER_COUNT) as ChunkResidency;
}

function unpackRevision(packed: number): number {
	return Math.floor(packed / RESIDENCY_TIER_COUNT);
}

export function getChunkResidency(key: bigint): ChunkResidency {
	const packed = residency.get(key);

	return packed === undefined ? ChunkResidency.Absent : unpackResidency(packed);
}

export function getChunkResidencyRevision(key: bigint): number {
	const packed = residency.get(key);

	return packed === undefined ? 0 : unpackRevision(packed);
}

export function setChunkResidency(key: bigint, next: ChunkResidency): boolean {
	const packed = residency.get(key);

	if (packed === undefined) {
		residency.set(key, packResidency(next, 1));
		return true;
	}

	if (unpackResidency(packed) === next) {
		return false;
	}

	residency.set(key, packResidency(next, unpackRevision(packed) + 1));

	return true;
}

export function residencyForLod(lod: number): ChunkResidency {
	return lod <= PERSISTED_LOD_THRESHOLD
		? ChunkResidency.Decoded
		: ChunkResidency.Persisted;
}

export function resetChunkResidency(): void {
	residency.clear();
}

export function forgetChunkResidency(key: bigint): void {
	residency.delete(key);
}
