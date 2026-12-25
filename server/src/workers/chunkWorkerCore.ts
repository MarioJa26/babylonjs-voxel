
import { compressBlocks } from "../world/ChunkCompression.ts";

export interface GeneratedRaw {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
}

export interface ChunkCoord {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
}

export interface FinalizedChunk {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
}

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

export interface ChunkBuffers {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
}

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
