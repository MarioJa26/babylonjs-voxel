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
import type { SpawnPosition } from "./SpawnPoint";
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

/**
 * Existence marker for loadChunk/loadChunks with includeVoxelData: false.
 * Never mutated by any consumer (only used as a truthy signal that the chunk
 * exists in storage), so a single shared instance avoids one allocation per
 * found chunk on pure existence checks.
 */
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
				// In multiplayer the page is /server/<nick>; the cache store is
				// named after the saved server, so it is shared across sessions
				// and keeps expanding instead of being recreated per join.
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
				// Drop the cached promise so a failed open can be retried by a
				// later call instead of poisoning every future getStore().
				this.store = null;
				this.initPromise = null;
				throw error;
			}
		})();
		return this.initPromise;
	}, "WorldStorage.initialize");

	private async getStore(): Promise<LevelDbChunkStore | null> {
		// Once initialized, `this.store` is set — skip the extra await on
		// `initPromise` (an `await` on an already-resolved promise still
		// costs a microtask hop) on this called-per-chunk hot path.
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

		// No voxel data to serialize. Leave isModified/isLightDirty set so the
		// chunk is retried (and correctly saved) once it is re-hydrated.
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
			// All entities removed — delete the stored payload so a later
			// load cannot resurrect stale entities.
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

	async loadChunk(
		chunkId: bigint,
		options?: LoadChunkOptions,
	): Promise<SavedChunkData | null> {
		if (GLOBAL_VALUES.DISABLE_CHUNK_LOADING) return null;
		const store = this.store ?? (await this.getStore());
		if (!store) return null;

		const [cx, cy, cz] = chunkIdToCoords(chunkId);
		const includeVoxelData = options?.includeVoxelData ?? true;

		if (!includeVoxelData) {
			const exists = await store.hasChunk(cx, cy, cz);
			return exists ? CHUNK_EXISTS_WITHOUT_BLOCKS : null;
		}

		const blob = await store.readChunk(cx, cy, cz);
		if (!blob) return null;
		return deserializeVoxelDataShared(blob);
	}

	/**
	 * Build the storage read coordinates for a batch of chunk ids.
	 *
	 * The store's numeric API is keyed by a packed coordinate, so the string
	 * key is only materialised on the path that needs it.
	 */
	private buildReadCoords(chunkIds: bigint[]): ChunkReadCoord[] {
		const count = chunkIds.length;

		const coords = new Array<ChunkReadCoord>(count);

		for (let i = 0; i < count; i++) {
			const chunkId = chunkIds[i];

			/*
			 * Decode directly inside the loop. The low and high conversions are
			 * each performed exactly once per ID, with the remaining extraction
			 * handled using Number bit operations.
			 */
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

	/**
	 * Raw storage blobs for the given chunks, keyed by chunk id.
	 *
	 * The caller decodes these. Decoding inside loadChunks() made the decode
	 * loop unbounded: a 255-chunk batch decoded into one 9.2 ms main-thread
	 * task, against a 4 ms frame budget, because there was no budget check
	 * inside the loop. The scheduler decodes under its own budget instead.
	 */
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

			/*
			 * Construct string keys only when the store does not expose the
			 * numeric API. The normal numeric path performs no coordinate-key
			 * string allocations.
			 */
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

	/**
	 * Persist the prepared world spawn point so the spawn search/prepare step
	 * never runs again for this world.
	 */
	async saveSpawnPoint(p: SpawnPosition): Promise<void> {
		const store = this.store ?? (await this.getStore());
		if (!store) return;
		await store.setMeta("spawn", JSON.stringify(p));
	}

	/**
	 * Load a previously prepared spawn point, or null if the world has not
	 * had one prepared yet.
	 */
	async loadSpawnPoint(): Promise<SpawnPosition | null> {
		const store = this.store ?? (await this.getStore());
		if (!store) return null;
		const v = await store.getMeta("spawn");
		if (!v) return null;
		try {
			const p = JSON.parse(v) as Partial<SpawnPosition>;
			if (
				typeof p.x === "number" &&
				typeof p.y === "number" &&
				typeof p.z === "number"
			) {
				return { x: p.x, y: p.y, z: p.z };
			}
		} catch {
			// ignore malformed payloads
		}
		return null;
	}

	/**
	 * Explicitly wipe the local chunk store (IndexedDB + memory cache).
	 *
	 * Deliberately NOT called when connecting to a server anymore: the
	 * per-server cache must persist and expand across sessions. Kept for
	 * future explicit user-triggered resets.
	 */
	async clearLocalChunkCache(): Promise<void> {
		const store = this.store ?? (await this.getStore());
		if (!store) return;
		// discardPendingWrites: queued local saves are wiped anyway, so
		// commit-then-erase would be wasted I/O on reconnect.
		await store.clear({ discardPendingWrites: true });
	}
}

/**
 * Build the storage blob for a chunk. Shared by saveChunk/saveChunks so
 * there's a single implementation to keep correct (and a single call site
 * for the JIT to specialize).
 *
 * Returns null when the chunk holds no voxel data, so callers must skip the
 * write. This is load-bearing, not defensive: a chunk whose voxel storage
 * has been released (the LOD-only load path, or an explicit far-LOD release)
 * reports hasVoxelData === false while isUniform/light_array still describe
 * a real terrain chunk. Serializing it would emit FLAG_IS_UNIFORM with
 * uniformBlockId 0 and zero light bytes, and the next load would read that
 * back as uniform air with no light — silently destroying terrain. Skipping
 * is always safe: callers leave the dirty flags set, so a later re-hydration
 * saves the real data.
 */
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

// Hoisted once — BigInt ops are non-SMI and heap-allocated in V8, so the
// decoder bridges bigint→Number exactly once per call: one mask + one shift
// split the packed id into two Numbers, and every field below is extracted
// with pure SMI bit ops. Field layout matches packCoords: x = bits 0..20,
// y = bits 21..41, z = bits 42..62; each axis stores value + 2^20 biased,
// so a field is negative when its raw value is below 2^20.
const LOW32_MASK = 0xffffffffn;
const BIAS_NUM = 1_048_576; // 2^20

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

/**
 * Tuple-free variant of chunkIdToCoords for bulk decode loops: writes into a
 * reusable out object instead of allocating a fresh tuple per chunk id.
 */
function chunkIdToCoordsOut(
	chunkId: bigint,
	out: ChunkCoordsOut,
): ChunkCoordsOut {
	const lo = Number(chunkId & LOW32_MASK);
	const hi = Number((chunkId >> 32n) & LOW32_MASK);

	// packCoords stores value + 2^20 per field (offset binary), so the
	// inverse is an unconditional bias subtraction — matching
	// ChunkCoords.unpackChunkCoords. The previous sign-bit-conditional
	// variant mis-decoded every negative coordinate as raw + 2^20.
	out.cx = (lo & 0x1fffff) - BIAS_NUM;
	out.cy = (((lo >>> 21) | (hi << 11)) & 0x1fffff) - BIAS_NUM;
	out.cz = (hi >>> 10) - BIAS_NUM;

	return out;
}

export const WorldStorage = new WorldStorageImpl();
