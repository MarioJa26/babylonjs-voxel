import {
	type SavedChunkEntityData,
	WorldStorage,
} from "../../Core/WorldStorage";
import { Chunk } from "../Chunk";

export type ChunkEntityLoader = (payload: unknown, chunk: Chunk) => void;

export interface ChunkBoundEntityAdapter<TEntity> {
	getChunkId(entity: TEntity): bigint | null;

	serialize(entity: TEntity): SavedChunkEntityData | null;

	dispose(entity: TEntity): void | Promise<void>;
}

export class ChunkEntityRegistry<TEntity> {
	private readonly entities = new Map<symbol, TEntity>();
	private readonly pendingReloads = new Map<bigint, SavedChunkEntityData[]>();
	private readonly knownChunkIds = new Set<bigint>();
	private readonly loaders = new Map<string, ChunkEntityLoader>();

	private restoringChunkIds = new Set<bigint>();
	private chunkLoadedHookInstalled = false;
	private previousChunkLoadedHook: ((chunk: Chunk) => void) | null = null;

	public constructor(
		private readonly adapter: ChunkBoundEntityAdapter<TEntity>,
	) {}

	public registerLoader(type: string, loader: ChunkEntityLoader): void {
		this.loaders.set(type, loader);
	}

	public registerEntity(entity: TEntity): symbol {
		const handle = Symbol("chunk-bound-entity");
		this.entities.set(handle, entity);
		return handle;
	}

	public unregisterEntity(handle: symbol | undefined): void {
		if (!handle) return;
		this.entities.delete(handle);
	}

	public ensureChunkLoadedHook(): void {
		if (this.chunkLoadedHookInstalled) return;

		this.previousChunkLoadedHook = Chunk.onChunkLoaded ?? null;

		Chunk.onChunkLoaded = (chunk: Chunk) => {
			try {
				this.previousChunkLoadedHook?.(chunk);
			} finally {
				void this.restoreEntitiesForChunk(chunk);
			}
		};

		this.chunkLoadedHookInstalled = true;
	}

	public async unloadEntitiesForChunk(chunk: Chunk): Promise<void> {
		const serialized: SavedChunkEntityData[] = [];
		const handlesToDelete: symbol[] = [];

		for (const [handle, entity] of this.entities) {
			const entityChunkId = this.adapter.getChunkId(entity);
			if (entityChunkId !== chunk.id) continue;

			handlesToDelete.push(handle);

			const data = this.adapter.serialize(entity);
			if (data) {
				serialized.push(data);
			}

			await this.adapter.dispose(entity);
		}

		for (const handle of handlesToDelete) {
			this.entities.delete(handle);
		}

		const pending = this.pendingReloads.get(chunk.id);
		const all = pending !== undefined ? pending.concat(serialized) : serialized;

		if (all.length > 0) {
			this.pendingReloads.set(chunk.id, all);
			await WorldStorage.saveChunkEntities(chunk.id, all);
		} else if (this.knownChunkIds.has(chunk.id)) {
			this.pendingReloads.delete(chunk.id);
			await WorldStorage.saveChunkEntities(chunk.id, []);
		}
	}

	public hasChunkBoundEntities(chunk: Chunk): boolean {
		for (const entity of this.entities.values()) {
			if (this.adapter.getChunkId(entity) === chunk.id) return true;
		}
		return false;
	}

	public async restoreEntitiesForChunk(chunk: Chunk): Promise<void> {
		if (this.restoringChunkIds.has(chunk.id)) return;

		this.restoringChunkIds.add(chunk.id);
		try {
			const inMemory = this.pendingReloads.get(chunk.id);
			const serializedEntities =
				inMemory ?? (await WorldStorage.loadChunkEntities(chunk.id));

			if (!serializedEntities || serializedEntities.length === 0) {
				this.pendingReloads.delete(chunk.id);
				return;
			}

			this.knownChunkIds.add(chunk.id);

			const unresolved = this.spawnSerializedEntities(
				serializedEntities,
				chunk,
			);

			if (unresolved.length > 0) {
				this.pendingReloads.set(chunk.id, unresolved);
			} else {
				this.pendingReloads.delete(chunk.id);
			}
		} finally {
			this.restoringChunkIds.delete(chunk.id);
		}
	}

	public spawnSerializedEntities(
		serializedEntities: SavedChunkEntityData[],
		chunk: Chunk,
	): SavedChunkEntityData[] {
		const unresolved: SavedChunkEntityData[] = [];

		for (const entry of serializedEntities) {
			const loader = this.loaders.get(entry.type);
			if (!loader) {
				unresolved.push(entry);
				continue;
			}

			try {
				loader(entry.payload, chunk);
			} catch (error) {
				console.error(
					`[ChunkEntityRegistry] Failed to restore entity of type "${entry.type}" for chunk ${chunk.id.toString()}:`,
					error,
				);
				unresolved.push(entry);
			}
		}

		return unresolved;
	}

	public getRegisteredEntities(): ReadonlyMap<symbol, TEntity> {
		return this.entities;
	}

	public getPendingReloadCount(): number {
		let total = 0;
		for (const entries of this.pendingReloads.values()) {
			total += entries.length;
		}
		return total;
	}

	public getRegisteredEntityCount(): number {
		return this.entities.size;
	}
}
