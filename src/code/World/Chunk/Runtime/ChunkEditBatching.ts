import type { Chunk } from "../Chunk";
import { packCoords } from "../DataStructures/ChunkCoords";
import { forgetChunkRequest } from "../Loading/ChunkPipeline";

interface LightMutation {
	chunkId: bigint;
	headerSlot: number;
	x: number;
	y: number;
	z: number;
	oldPacked: number;
	newPacked: number;
	seq: number;
}

interface LightMutationBatch {
	chunkId: bigint;
	headerSlot: number;
	muts: Uint32Array;
	seq: number;
}

export interface ChunkLightPool {
	postLightMutate(request: LightMutation): void;
	postLightMutateBatch(request: LightMutationBatch): void;
	nextLightSeq(): number;
}

const MUTATION_WIDTH = 5;
const INITIAL_CAPACITY = 40;

class LightMutationBuffer {
	private data = new Uint32Array(INITIAL_CAPACITY);

	length = 0;

	push(
		x: number,
		y: number,
		z: number,
		oldPacked: number,
		newPacked: number,
	): void {
		const offset = this.length;
		const required = offset + MUTATION_WIDTH;

		if (required > this.data.length) {
			this.grow(required);
		}

		this.data[offset] = x;
		this.data[offset + 1] = y;
		this.data[offset + 2] = z;
		this.data[offset + 3] = oldPacked;
		this.data[offset + 4] = newPacked;
		this.length = required;
	}

	payload(): Uint32Array {
		return this.length === this.data.length
			? this.data
			: this.data.subarray(0, this.length);
	}

	private grow(required: number): void {
		let capacity = this.data.length;

		do {
			capacity *= 2;
		} while (capacity < required);

		const expanded = new Uint32Array(capacity);
		expanded.set(this.data);
		this.data = expanded;
	}
}

let dirtyChunks = new Set<Chunk>();
let pendingMutations = new Map<Chunk, LightMutationBuffer>();
let batchDepth = 0;

let dirtyChunkIds: bigint[] = [];

export interface BlockMutationResult {
	affectedChunks: readonly bigint[];
	lightingChanged: boolean;
	connectivityChanged: boolean;
	fullRemeshRequired: boolean;
}

const EMPTY_CHUNK_IDS: readonly bigint[] = [];

const EMPTY_RESULT: BlockMutationResult = {
	affectedChunks: EMPTY_CHUNK_IDS,
	lightingChanged: false,
	connectivityChanged: false,
	fullRemeshRequired: false,
};

let mutationScopeDepth = 0;
let scopeLightingChanged = false;
let scopeConnectivityChanged = false;

export function beginMutationScope(): void {
	mutationScopeDepth++;
}

export function endMutationScope(): BlockMutationResult {
	if (mutationScopeDepth === 0) return EMPTY_RESULT;

	mutationScopeDepth--;

	if (mutationScopeDepth !== 0) return EMPTY_RESULT;

	const affected = dirtyChunkIds.length === 0 ? EMPTY_CHUNK_IDS : dirtyChunkIds;
	const lightingChanged = scopeLightingChanged;
	const connectivityChanged = scopeConnectivityChanged;

	dirtyChunkIds = [];
	scopeLightingChanged = false;
	scopeConnectivityChanged = false;

	return {
		affectedChunks: affected,
		lightingChanged,
		connectivityChanged,
		fullRemeshRequired: false,
	};
}

export function noteMutationLightingChanged(): void {
	if (mutationScopeDepth !== 0) scopeLightingChanged = true;
}

export function noteMutationConnectivityChanged(): void {
	if (mutationScopeDepth !== 0) scopeConnectivityChanged = true;
}

function flushPendingMutations(pool: ChunkLightPool | null): void {
	if (pendingMutations.size === 0) return;

	const mutationsToFlush = pendingMutations;
	pendingMutations = new Map();

	if (pool === null) return;

	for (const [chunk, mutations] of mutationsToFlush) {
		pool.postLightMutateBatch({
			chunkId: chunk.id,
			headerSlot: chunk.lightHeaderSlot,
			muts: mutations.payload(),
			seq: pool.nextLightSeq(),
		});
	}
}

function remeshDirtyChunks(): void {
	if (dirtyChunks.size === 0) return;

	const chunksToRemesh = dirtyChunks;
	dirtyChunks = new Set();

	for (const chunk of chunksToRemesh) {
		if (!chunk.isLoaded) continue;

		chunk.clearCachedLODMeshes();
		chunk.scheduleRemesh(true);
	}
}

export function beginChunkEditBatch(): void {
	batchDepth++;
}

export function endChunkEditBatch(pool: ChunkLightPool | null): void {
	if (batchDepth === 0) return;

	batchDepth--;

	if (batchDepth !== 0) return;

	flushPendingMutations(pool);
	remeshDirtyChunks();
}

export function markChunkDirtyForRemesh(
	chunk: Chunk | null | undefined,
): BlockMutationResult {
	if (chunk == null) return EMPTY_RESULT;

	if (batchDepth !== 0) {
		dirtyChunks.add(chunk);

		if (mutationScopeDepth !== 0) {
			dirtyChunkIds.push(packCoords(chunk.chunkX, chunk.chunkY, chunk.chunkZ));
		}

		return EMPTY_RESULT;
	}

	chunk.clearCachedLODMeshes();
	chunk.scheduleRemesh(true);

	return EMPTY_RESULT;
}

export function recordLightMutation(
	chunk: Chunk,
	pool: ChunkLightPool | null,
	x: number,
	y: number,
	z: number,
	oldPacked: number,
	newPacked: number,
): void {
	if (batchDepth !== 0) {
		let mutations = pendingMutations.get(chunk);

		if (mutations === undefined) {
			mutations = new LightMutationBuffer();
			pendingMutations.set(chunk, mutations);
		}

		mutations.push(x, y, z, oldPacked, newPacked);
		return;
	}

	if (pool === null) return;

	pool.postLightMutate({
		chunkId: chunk.id,
		headerSlot: chunk.lightHeaderSlot,
		x,
		y,
		z,
		oldPacked,
		newPacked,
		seq: pool.nextLightSeq(),
	});
}

export function discardChunkEditState(chunk: Chunk): void {
	pendingMutations.delete(chunk);
	dirtyChunks.delete(chunk);

	forgetChunkRequest(packCoords(chunk.chunkX, chunk.chunkY, chunk.chunkZ));
}
