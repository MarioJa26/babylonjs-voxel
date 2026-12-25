import { logCall } from "../../Lib/logDecorators";
import { Chunk } from "../Chunk/Chunk";
import { GLOBAL_VALUES } from "../Settings/GLOBAL_VALUES";
import {
	type ChunkReadCoord,
	type ChunkWrite,
	isCacheResetError,
	LevelDbChunkStore,
	packChunkKeyNumeric,
} from "../Storage/LevelDbChunkStore";
import {
	deserializeEntities,
	deserializeVoxelDataShared,
	type SavedChunkData,
	type SavedChunkEntityData,
	serializeEntities,
	serializeVoxelData,
} from "../Storage/VoxelSerializer";
import {
	getServerNameFromUrl,
	getWorldNameFromUrl,
	mpLocalCacheName,
} from "./WorldContext";

export type { SavedChunkData, SavedChunkEntityData };

export type LoadChunkOptions = {
	includeVoxelData?: boolean;
};

const ENTITY_PREFIX = "entity:";

const CHUNK_EXISTS_WITHOUT_BLOCKS: SavedChunkData = { blocks: null };

type NumericChunkStore = LevelDbChunkStore & {
	hasChunksNumeric?: (
		coords: readonly ChunkReadCoord[],
	) => Promise<Set<number>>;

	readChunksNumeric?: (
		coords: readonly ChunkReadCoord[],
	) => Promise<Map<number, Uint8Array>>;
};

class WorldStorageImpl {
	private store: LevelDbChunkStore | null = null;
	private initPromise: Promise<void> | null = null;

	initialize = logCall(async (storeNameOverride?: string): Promise<void> => {
		if (this.initPromise) return this.initPromise;
		this.initPromise = (async () => {
			try {
				const worldName =
					storeNameOverride ??
					(getServerNameFromUrl()
						? mpLocalCacheName()
						: getWorldNameFromUrl()) ??
					"default";
				console.log(`[WorldStorage] Initializing for world: ${worldName}`);

				const store = new LevelDbChunkStore(worldName, "./saves");
				await store.open();

				this.store = store;

				console.log(
					`[WorldStorage] Initialized successfully, isReady=${store.isReady}`,
				);
			} catch (error) {
				this.store = null;
				this.initPromise = null;
				throw error;
			}
		})();
		return this.initPromise;
	}, "WorldStorage.initialize");

	private async getStore(): Promise<LevelDbChunkStore | null> {
		if (this.store) return this.store;
		await this.initialize();
		return this.store;
	}

	async saveChunk(chunk: Chunk): Promise<void> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_SAVING) return;
		if (chunk.isBoatChunk) return;
		if (!chunk.isModified && !chunk.isLightDirty) return;

		const store = this.store ?? (await this.getStore());
		if (!store) return;

		const blob = packChunkBlob(chunk);

		if (blob === null) return;

		try {
			await store.writeChunk(chunk.chunkX, chunk.chunkY, chunk.chunkZ, blob);
			chunk.isModified = false;
			chunk.isLightDirty = false;
		} catch (error) {
			if (isCacheResetError(error)) return;
			console.warn("[WorldStorage] chunk save failed:", error);
		}
	}

	async saveChunks(chunks: Chunk[]): Promise<void> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_SAVING) return;

		const store = this.store ?? (await this.getStore());
		if (!store) return;

		const writes: ChunkWrite[] = [];
		const savedChunks: Chunk[] = [];

		for (let i = 0, n = chunks.length; i < n; i++) {
			const chunk = chunks[i];

			if (chunk.isBoatChunk) continue;
			if (!chunk.isModified && !chunk.isLightDirty) continue;

			this.queueChunkWrite(chunk, writes, savedChunks);
		}

		await this.writeSavedChunks(
			store,
			writes,
			savedChunks,
			"chunk batch save failed",
		);
	}

	async saveAllModifiedChunks(): Promise<void> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_SAVING) return;

		const store = this.store ?? (await this.getStore());
		if (!store) return;

		const writes: ChunkWrite[] = [];
		const savedChunks: Chunk[] = [];

		for (const chunk of Chunk.chunkInstances.values()) {
			if (!chunk.needsPersistence()) continue;
			if (chunk.isBoatChunk) continue;

			this.queueChunkWrite(chunk, writes, savedChunks);
		}

		await this.writeSavedChunks(
			store,
			writes,
			savedChunks,
			"save all modified chunks failed",
		);
	}

	private queueChunkWrite(
		chunk: Chunk,
		writes: ChunkWrite[],
		savedChunks: Chunk[],
	): void {
		const blob = packChunkBlob(chunk);
		if (blob === null) return;

		writes.push({
			cx: chunk.chunkX,
			cy: chunk.chunkY,
			cz: chunk.chunkZ,
			blob,
		});
		savedChunks.push(chunk);
	}

	private async writeSavedChunks(
		store: LevelDbChunkStore,
		writes: ChunkWrite[],
		savedChunks: Chunk[],
		warnDetail: string,
	): Promise<void> {
		if (writes.length === 0) return;

		try {
			await store.writeChunks(writes);
			await store.flush();

			for (let i = 0, n = savedChunks.length; i < n; i++) {
				const chunk = savedChunks[i];
				chunk.isModified = false;
				chunk.isLightDirty = false;
			}
		} catch (error) {
			if (isCacheResetError(error)) return;
			console.warn(`[WorldStorage] ${warnDetail}:`, error);
		}
	}

	async saveChunkEntities(
		chunkId: bigint,
		entities: SavedChunkEntityData[],
	): Promise<void> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_SAVING) return;

		const store = this.store ?? (await this.getStore());
		if (!store) return;

		const [cx, cy, cz] = chunkIdToCoords(chunkId);
		const key = `${ENTITY_PREFIX}${cx},${cy},${cz}`;

		if (entities.length === 0) {
			await store.deleteMeta(key);
			return;
		}

		const bytes = serializeEntities(entities);
		await store.setMetaBytes(key, bytes);
	}

	async saveChunkEntitiesBatch(
		items: ReadonlyArray<{ chunkId: bigint; entities: SavedChunkEntityData[] }>,
	): Promise<void> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_SAVING) return;
		if (items.length === 0) return;
		const store = this.store ?? (await this.getStore());
		if (!store) return;
		const ops: Promise<void>[] = [];
		for (let i = 0; i < items.length; i++) {
			const { chunkId, entities } = items[i];
			const [cx, cy, cz] = chunkIdToCoords(chunkId);
			const key = `${ENTITY_PREFIX}${cx},${cy},${cz}`;
			if (entities.length === 0) ops.push(store.deleteMeta(key));
			else ops.push(store.setMetaBytes(key, serializeEntities(entities)));
		}
		await Promise.all(ops);
		await store.flush();
	}

	async loadChunkEntities(chunkId: bigint): Promise<SavedChunkEntityData[]> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_LOADING) return [];
		const store = this.store ?? (await this.getStore());
		if (!store) return [];

		const [cx, cy, cz] = chunkIdToCoords(chunkId);
		const key = `${ENTITY_PREFIX}${cx},${cy},${cz}`;
		const bytes = await store.getMetaBytes(key);

		if (!bytes) return [];

		try {
			return deserializeEntities(bytes);
		} catch {
			return [];
		}
	}

	private buildReadCoords(chunkIds: bigint[]): ChunkReadCoord[] {
		const count = chunkIds.length;

		const coords = new Array<ChunkReadCoord>(count);

		for (let i = 0; i < count; i++) {
			const chunkId = chunkIds[i];

			const low = Number(chunkId & LOW32_MASK);
			const high = Number((chunkId >> 32n) & LOW32_MASK);

			coords[i] = {
				id: chunkId,
				cx: (low & 0x1fffff) - BIAS_NUM,
				cy: (((low >>> 21) | (high << 11)) & 0x1fffff) - BIAS_NUM,
				cz: ((high >>> 10) & 0x1fffff) - BIAS_NUM,
			};
		}

		return coords;
	}

	async loadChunkBlobs(
		chunkIds: bigint[],
		outMap?: Map<bigint, Uint8Array>,
	): Promise<Map<bigint, Uint8Array>> {
		const result = outMap ?? new Map<bigint, Uint8Array>();

		const count = chunkIds.length;

		if (GLOBAL_VALUES.DISABLE_CHUNK_LOADING || count === 0) {
			return result;
		}

		const store = this.store ?? (await this.getStore());

		if (store === null) {
			return result;
		}

		const coords = this.buildReadCoords(chunkIds);

		const numericStore = store as NumericChunkStore;

		const readChunksNumeric = numericStore.readChunksNumeric;

		if (readChunksNumeric !== undefined) {
			const blobs = await readChunksNumeric.call(numericStore, coords);

			for (let i = 0; i < count; i++) {
				const coord = coords[i];

				const numericKey = packChunkKeyNumeric(coord.cx, coord.cy, coord.cz);

				const blob = blobs.get(numericKey);

				if (blob !== undefined) {
					result.set(coord.id as bigint, blob);
				}
			}

			return result;
		}

		assignStringChunkKeys(coords);

		const blobs = await store.readChunks(coords);

		for (let i = 0; i < count; i++) {
			const coord = coords[i];
			const key = coord.key;

			if (key === undefined) {
				continue;
			}

			const blob = blobs.get(key);

			if (blob !== undefined) {
				result.set(coord.id as bigint, blob);
			}
		}

		return result;
	}

	async loadChunks(
		chunkIds: bigint[],
		options?: LoadChunkOptions,
		outMap?: Map<bigint, SavedChunkData>,
	): Promise<Map<bigint, SavedChunkData>> {
		const result = outMap ?? new Map<bigint, SavedChunkData>();

		const count = chunkIds.length;

		if (GLOBAL_VALUES.DISABLE_CHUNK_LOADING || count === 0) {
			return result;
		}

		const store = this.store ?? (await this.getStore());

		if (store === null) {
			return result;
		}

		const includeVoxelData = options?.includeVoxelData !== false;

		const coords = this.buildReadCoords(chunkIds);

		const numericStore = store as NumericChunkStore;

		if (!includeVoxelData) {
			const hasChunksNumeric = numericStore.hasChunksNumeric;

			if (hasChunksNumeric !== undefined) {
				const existingKeys = await hasChunksNumeric.call(numericStore, coords);

				for (let i = 0; i < count; i++) {
					const coord = coords[i];

					const numericKey = packChunkKeyNumeric(coord.cx, coord.cy, coord.cz);

					if (existingKeys.has(numericKey)) {
						result.set(coord.id as bigint, CHUNK_EXISTS_WITHOUT_BLOCKS);
					}
				}

				return result;
			}

			assignStringChunkKeys(coords);

			const existingKeys = await store.hasChunks(coords);

			for (let i = 0; i < count; i++) {
				const coord = coords[i];
				const key = coord.key;

				if (key !== undefined && existingKeys.has(key)) {
					result.set(coord.id as bigint, CHUNK_EXISTS_WITHOUT_BLOCKS);
				}
			}

			return result;
		}

		const readChunksNumeric = numericStore.readChunksNumeric;

		if (readChunksNumeric !== undefined) {
			const blobs = await readChunksNumeric.call(numericStore, coords);

			for (let i = 0; i < count; i++) {
				const coord = coords[i];

				const numericKey = packChunkKeyNumeric(coord.cx, coord.cy, coord.cz);

				const blob = blobs.get(numericKey);

				if (blob !== undefined) {
					result.set(coord.id as bigint, deserializeVoxelDataShared(blob));
				}
			}

			return result;
		}

		assignStringChunkKeys(coords);

		const blobs = await store.readChunks(coords);

		for (let i = 0; i < count; i++) {
			const coord = coords[i];
			const key = coord.key;

			if (key === undefined) {
				continue;
			}

			const blob = blobs.get(key);

			if (blob !== undefined) {
				result.set(coord.id as bigint, deserializeVoxelDataShared(blob));
			}
		}

		return result;
	}

	async flush(): Promise<void> {
		const store = this.store ?? (await this.getStore());
		if (!store) return;
		await store.flush();
	}
}

function packChunkBlob(chunk: Chunk): Uint8Array | null {
	if (!chunk.hasVoxelData) {
		if (import.meta.env?.DEV) {
			console.warn(
				"[WorldStorage] refusing to save a chunk with no voxel data (skipping).",
				chunk.chunkX,
				chunk.chunkY,
				chunk.chunkZ,
			);
		}
		return null;
	}

	const blocks = chunk.block_array;
	const palette = chunk.palette;
	const light = chunk.light_array;

	const blockBytes = blocks
		? new Uint8Array(blocks.buffer, blocks.byteOffset, blocks.byteLength)
		: null;

	const paletteWords = palette
		? new Uint16Array(
				palette.buffer,
				palette.byteOffset,
				palette.byteLength >> 1,
			)
		: null;

	const lightBytes = light
		? new Uint8Array(light.buffer, light.byteOffset, light.byteLength)
		: null;

	return serializeVoxelData(
		blockBytes,
		paletteWords,
		chunk.isUniform,
		chunk.uniformBlockId,
		lightBytes,
		false,
	);
}

const LOW32_MASK = 0xffffffffn;
const BIAS_NUM = 1_048_576;

interface ChunkCoordsOut {
	cx: number;
	cy: number;
	cz: number;
}

const _coordsOutScratch: ChunkCoordsOut = { cx: 0, cy: 0, cz: 0 };

function chunkIdToCoords(chunkId: bigint): [number, number, number] {
	chunkIdToCoordsOut(chunkId, _coordsOutScratch);
	const s = _coordsOutScratch;
	return [s.cx, s.cy, s.cz];
}

function assignStringChunkKeys(coords: ChunkReadCoord[]): void {
	for (let i = 0, length = coords.length; i < length; i++) {
		const coord = coords[i];
		coord.key = `${coord.cx},${coord.cy},${coord.cz}`;
	}
}

function chunkIdToCoordsOut(
	chunkId: bigint,
	out: ChunkCoordsOut,
): ChunkCoordsOut {
	const lo = Number(chunkId & LOW32_MASK);
	const hi = Number((chunkId >> 32n) & LOW32_MASK);

	out.cx = (lo & 0x1fffff) - BIAS_NUM;
	out.cy = (((lo >>> 21) | (hi << 11)) & 0x1fffff) - BIAS_NUM;
	out.cz = (hi >>> 10) - BIAS_NUM;

	return out;
}

export const WorldStorage = new WorldStorageImpl();
