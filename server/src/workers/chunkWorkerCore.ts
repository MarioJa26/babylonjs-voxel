/**
 * chunkWorkerCore.ts — platform-neutral generation logic shared by BOTH chunk
 * workers: the Node worker-thread worker (workers/chunkWorker.ts) and the
 * integrated in-tab Web Worker worker (src/.../Integrated/serverChunk.worker.ts).
 *
 * What lives here is the part that was previously duplicated verbatim:
 *   - the "finalize a generated chunk" shaping (compressBlocks output),
 *   - collecting transferable buffers (SAB-safe, whole-buffer-only, deduped).
 *
 * What does NOT live here (the genuine platform seams, kept in each worker):
 *   - messaging (dedicated-worker postMessage + an init handshake vs
 *     worker_threads parentPort with the seed riding on every task),
 *   - wasm loading (fetch-based browser loader vs node:fs file loader),
 *   - generator construction / init lifecycle.
 *
 * The core is pure: it receives an already-constructed generator handle and
 * the raw result, and returns the finalized payload + transferables. It never
 * touches self, parentPort, or any Node/browser global, so it is safe to import
 * from both the browser bundle and the Node server.
 */

import { compressBlocks } from "../world/ChunkCompression.ts";

/** A generated chunk before compression. */
export interface GeneratedRaw {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
}

/** A chunk coordinate. */
export interface ChunkCoord {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
}

/** A generated chunk after compression — the payload both pools consume. */
export interface FinalizedChunk {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
}

/**
 * The slice of the generator the core needs. Both the browser WorldGenerator
 * and the Node dynamic-imported generator satisfy this structurally.
 */
export interface GeneratorLike {
	generateChunkData(x: number, y: number, z: number): GeneratedRaw;
	relightChunk(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array | Uint16Array,
		topSunlightMask?: Uint8Array,
		neighborLight?: ReadonlyArray<Uint8Array | null>,
	): Uint8Array;
}

/**
 * Compress a generated chunk's blocks into the transfer-ready payload.
 * Single source of truth for the shaping — was previously inlined in both
 * workers (single + batch paths).
 */
export function finalizeGenerated(raw: GeneratedRaw): FinalizedChunk {
	const compressed = compressBlocks(raw.blocks);
	return {
		blocks: compressed.data,
		light: raw.light,
		palette: compressed.palette,
		isUniform: compressed.isUniform,
		uniformBlockId: compressed.uniformBlockId,
	};
}

/**
 * Generate a whole batch, preserving caller ordering (terrain column-cache
 * locality), and return the finalized items.
 */
export function finalizeBatch(
	generator: GeneratorLike,
	coords: readonly ChunkCoord[],
): FinalizedChunk[] {
	const items = new Array<FinalizedChunk>(coords.length);
	for (let i = 0; i < coords.length; i++) {
		const c = coords[i];
		items[i] = finalizeGenerated(
			generator.generateChunkData(c.chunkX, c.chunkY, c.chunkZ),
		);
	}
	return items;
}

/**
 * A pair of buffers to gather transferables from. Kept minimal (not a full
 * FinalizedChunk) so a single chunk or a bare relight light buffer can be
 * passed too, not just a finalized generated chunk.
 */
export interface ChunkBuffers {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
}

/**
 * Collect the unique transferable buffers backing a set of buffer pairs.
 *
 * Shared across both workers because the rules are subtle and one of them
 * (the in-tab worker) previously got it wrong:
 *   - SharedArrayBuffer is NOT a transferable — listing it in the transfer
 *     list throws. It crosses the boundary by reference anyway, so skip it.
 *   - Only transfer a buffer the typed array wholly owns (offset 0, full
 *     length). A sub-view may still be referenced elsewhere in the worker.
 *   - Dedupe so a buffer shared by two typed arrays is listed once.
 */
export function collectChunkTransferables(
	items: readonly ChunkBuffers[],
): ArrayBuffer[] {
	const transfer: ArrayBuffer[] = [];
	const seen = new Set<ArrayBuffer>();

	for (const item of items) {
		for (const data of [item.blocks, item.light]) {
			const buffer = data.buffer;
			if (
				buffer instanceof ArrayBuffer &&
				buffer.byteLength === data.byteLength &&
				data.byteOffset === 0 &&
				!seen.has(buffer)
			) {
				seen.add(buffer);
				transfer.push(buffer);
			}
		}
	}

	return transfer;
}
