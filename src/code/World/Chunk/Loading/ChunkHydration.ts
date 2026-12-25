import type { SavedChunkData } from "../../Core/WorldStorage";
import type { Chunk } from "../Chunk";

export interface HydrationStoragePayload {
	blocks: Uint8Array | Uint16Array | null;
	palette?: Uint16Array | null;
	isUniform?: boolean;
	uniformBlockId?: number;
	lightArray?: Uint8Array;
}

export interface ChunkHydrationAdapter {
	getStoragePayload(savedData: SavedChunkData): HydrationStoragePayload;

	getSerializedLodCache?(
		savedData: SavedChunkData,
	): ReturnType<Chunk["getSerializableLODMeshCache"]> | undefined;

	onAfterHydrate?(chunk: Chunk, savedData: SavedChunkData): void;
}

export class ChunkHydration {
	public constructor(private readonly adapter: ChunkHydrationAdapter) {}

	public applyHydratedChunkFromSavedData(
		chunk: Chunk,
		savedData: SavedChunkData,
		scheduleRemesh = false,
	): void {
		const adapter = this.adapter;
		const { blocks, palette, isUniform, uniformBlockId, lightArray } =
			adapter.getStoragePayload(savedData);

		chunk.loadFromStorage(
			blocks,
			palette,
			isUniform,
			uniformBlockId,
			lightArray,
			scheduleRemesh,
			true,
		);

		const lodCache = adapter.getSerializedLodCache?.(savedData);
		if (lodCache !== undefined) {
			chunk.restoreLODMeshCache(lodCache);
		}

		adapter.onAfterHydrate?.(chunk, savedData);
	}
}
