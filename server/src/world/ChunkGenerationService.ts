
import { packChunkKeyFast } from "@/code/World/Storage/ChunkKey.ts";
import { TaskPriority } from "../workers/workerProtocol.ts";
import type { ServerWorldStorage } from "./ServerWorldStorage.ts";

export interface ChunkGenerationPool {
	initialize(
		seed: string,
		wasmEnabled: boolean,
		poolSizeOverride: number,
	): Promise<void>;
	dispatch(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		priority: TaskPriority,
	): Promise<RawChunkResult>;
	dispatchAll(
		coords: { chunkX: number; chunkY: number; chunkZ: number }[],
		priority: TaskPriority,
	): Promise<RawChunkResult[]>;
	postRelight(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array | Uint16Array,
		topSunlightMask?: Uint8Array,
		neighborLight?: ReadonlyArray<Uint8Array | null>,
	): Promise<Uint8Array>;
	terminate(): Promise<void>;
}

export interface ChunkData {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
	version: number;
}

interface ChunkCoord {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
}

interface RawChunkResult {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
}

interface UniqueBatchEntry extends ChunkCoord {
	key: number;
}

interface OwnedBatchEntry extends UniqueBatchEntry {
	promise: Promise<ChunkData>;
	resolve(value: ChunkData): void;
	reject(reason?: unknown): void;
	dedup: DedupEntry;
}

const NEVER_SETTLED = new Promise<void>(() => {});

function createOwnedBatchEntry(entry: UniqueBatchEntry): OwnedBatchEntry {
	let resolve!: (value: ChunkData) => void;
	let reject!: (reason?: unknown) => void;

	const promise = new Promise<ChunkData>((res, rej) => {
		resolve = res;
		reject = rej;
	});

	const dedup: DedupEntry = { chunk: promise, persisted: NEVER_SETTLED };

	return {
		key: entry.key,
		chunkX: entry.chunkX,
		chunkY: entry.chunkY,
		chunkZ: entry.chunkZ,
		promise,
		resolve,
		reject,
		dedup,
	};
}

function toChunkData(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	raw: RawChunkResult,
): ChunkData {
	return {
		chunkX,
		chunkY,
		chunkZ,
		blocks: raw.blocks,
		light: raw.light,
		palette: raw.palette,
		isUniform: raw.isUniform,
		uniformBlockId: raw.uniformBlockId,
		version: 1,
	};
}

function compareOwnedEntries(
	left: OwnedBatchEntry,
	right: OwnedBatchEntry,
): number {
	const xDifference = left.chunkX - right.chunkX;
	if (xDifference !== 0) {
		return xDifference;
	}

	const zDifference = left.chunkZ - right.chunkZ;
	if (zDifference !== 0) {
		return zDifference;
	}

	return left.chunkY - right.chunkY;
}

type DedupEntry = {
	chunk: Promise<ChunkData>;
	persisted: Promise<void>;
};

type PersistQueueEntry = {
	data: ChunkData;
	settled: Promise<void>;
	settle: () => void;
};

function createPersistQueueEntry(data: ChunkData): PersistQueueEntry {
	let settle: () => void = () => {};

	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});

	return { data, settled, settle };
}

export class ChunkGenerationService {
	private pool: ChunkGenerationPool | null = null;
	private readonly poolFactory: () => Promise<ChunkGenerationPool>;

	constructor(
		poolFactory: () => Promise<ChunkGenerationPool> = async () => {
			const { ChunkWorkerPool } = await import(
				"../workers/ChunkWorkerPool.ts"
			);
			return new ChunkWorkerPool();
		},
	) {
		this.poolFactory = poolFactory;
	}

	private seed = "default";
	private wasmEnabled = true;
	private poolSizeOverride = 0;
	private initialized = false;
	private terminating = false;

	private initPromise: Promise<void> | null = null;
	private storage: ServerWorldStorage | null = null;

	private readonly dedupMap = new Map<number, DedupEntry>();

	setSeed(seed: string, wasmEnabled = true, poolSizeOverride = 0): void {
		if (this.initialized || this.initPromise !== null) {
			throw new Error(
				"Chunk generation configuration cannot change after initialization has started",
			);
		}

		this.seed = seed;
		this.wasmEnabled = wasmEnabled;
		this.poolSizeOverride = poolSizeOverride;
	}

	setStorage(storage: ServerWorldStorage | null): void {
		this.storage = storage;
	}

	private ensurePool(): Promise<void> {
		if (this.terminating) {
			return Promise.reject(
				new Error("Chunk generation service is terminating"),
			);
		}

		const existing = this.initPromise;
		if (existing !== null) {
			return existing;
		}

		const initialization = (async () => {
			if (this.pool === null) {
				this.pool = await this.poolFactory();
			}
			await this.pool.initialize(
				this.seed,
				this.wasmEnabled,
				this.poolSizeOverride,
			);
		})();

		this.initPromise = initialization;

		void initialization.then(
			() => {
				if (this.initPromise === initialization) {
					this.initialized = true;
				}
			},
			() => {
				if (this.initPromise === initialization) {
					this.initPromise = null;
					this.initialized = false;
				}
			},
		);

		return initialization;
	}

	generateChunk(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		priority: TaskPriority = TaskPriority.Interactive,
	): Promise<ChunkData> {
		const key = packChunkKeyFast(chunkX, chunkY, chunkZ);
		const existing = this.dedupMap.get(key);

		if (existing !== undefined) {
			return existing.chunk;
		}

		const dataPromise = this.generateChunkData(
			chunkX,
			chunkY,
			chunkZ,
			priority,
		);

		const entry: DedupEntry = {
			chunk: dataPromise,
			persisted: dataPromise.then(
				(data) => this.schedulePersist(data),
				() => Promise.resolve(),
			),
		};

		this.dedupMap.set(key, entry);

		const releaseDedupEntry = (): void => {
			if (this.dedupMap.get(key) === entry) {
				this.dedupMap.delete(key);
			}
		};

		void entry.persisted.then(releaseDedupEntry, releaseDedupEntry);

		return entry.chunk;
	}

	private async generateChunkData(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		priority: TaskPriority,
	): Promise<ChunkData> {
		await this.ensurePool();

		const raw = await this.pool!.dispatch(chunkX, chunkY, chunkZ, priority);

		return toChunkData(chunkX, chunkY, chunkZ, raw);
	}

	private schedulePersist(data: ChunkData): Promise<void> {
		if (this.terminating || this.storage === null) {
			return Promise.resolve();
		}

		const entry = createPersistQueueEntry(data);
		this.persistQueue.push(entry);
		this.drainPersistQueue();
		return entry.settled;
	}


	private readonly persistQueue: PersistQueueEntry[] = [];
	private persistQueueHead = 0;
	private persistWriters = 0;

	private static readonly PERSIST_CONCURRENCY = 2;

	private persistIdleWaiters: Array<() => void> = [];

	private hasQueuedPersists(): boolean {
		return this.persistQueueHead < this.persistQueue.length;
	}

	private notifyPersistIdle(): void {
		if (
			this.hasQueuedPersists() ||
			this.persistWriters !== 0 ||
			this.persistIdleWaiters.length === 0
		) {
			return;
		}

		this.persistQueue.length = 0;
		this.persistQueueHead = 0;

		const waiters = this.persistIdleWaiters;
		this.persistIdleWaiters = [];

		for (let i = 0; i < waiters.length; i++) {
			waiters[i]();
		}
	}

	private awaitPersistIdle(): Promise<void> {
		if (!this.hasQueuedPersists() && this.persistWriters === 0) {
			this.persistQueue.length = 0;
			this.persistQueueHead = 0;

			return Promise.resolve();
		}

		return new Promise<void>((resolve) => {
			this.persistIdleWaiters.push(resolve);
		});
	}

	private drainPersistQueue(): void {
		const queue = this.persistQueue;
		const maxWriters = ChunkGenerationService.PERSIST_CONCURRENCY;

		while (
			this.persistWriters < maxWriters &&
			this.persistQueueHead < queue.length
		) {
			const entry = queue[this.persistQueueHead++]!;
			const data = entry.data;

			const storage = this.storage;

			if (storage === null) {
				entry.settle();
				continue;
			}

			this.persistWriters++;

			void storage.writeChunk(data).then(
				() => {
					entry.settle();
					this.onPersistSettled();
				},
				(error: unknown) => {
					const storageClosed =
						error instanceof Error &&
						error.message.includes("closing or closed");

					if (storageClosed) {
						console.warn(
							`[ChunkGeneration] dropped background persist for ` +
								`${data.chunkX},${data.chunkY},${data.chunkZ}: ` +
								`storage closed`,
						);
					} else {
						console.warn(
							`[ChunkGeneration] background persist failed for ` +
								`${data.chunkX},${data.chunkY},${data.chunkZ}:`,
							error,
						);
					}

					entry.settle();
					this.onPersistSettled();
				},
			);
		}

		this.notifyPersistIdle();
	}

	private onPersistSettled(): void {
		this.persistWriters--;
		this.compactPersistQueue();
		this.drainPersistQueue();
	}

	private compactPersistQueue(): void {
		const head = this.persistQueueHead;
		const queue = this.persistQueue;

		for (let i = 0; i < head; i++) {
			queue[i] = undefined as unknown as PersistQueueEntry;
		}

		if (head === queue.length) {
			queue.length = 0;
			this.persistQueueHead = 0;
			return;
		}

		if (head < 1024 || head * 2 < queue.length) {
			return;
		}

		queue.copyWithin(0, head);
		queue.length -= head;
		this.persistQueueHead = 0;
	}

	async generateChunksBatch(
		coords: readonly ChunkCoord[],
		priority: TaskPriority = TaskPriority.Interactive,
	): Promise<ChunkData[]> {
		const coordinateCount = coords.length;

		if (coordinateCount === 0) {
			return [];
		}

		const uniqueIndexByKey = new Map<number, number>();
		const uniqueEntries: UniqueBatchEntry[] = [];

		const inputToUniqueIndex = new Uint32Array(coordinateCount);

		for (let inputIndex = 0; inputIndex < coordinateCount; inputIndex++) {
			const coordinate = coords[inputIndex];

			const key = packChunkKeyFast(
				coordinate.chunkX,
				coordinate.chunkY,
				coordinate.chunkZ,
			);

			const existingUniqueIndex = uniqueIndexByKey.get(key);

			if (existingUniqueIndex !== undefined) {
				inputToUniqueIndex[inputIndex] = existingUniqueIndex;
				continue;
			}

			const uniqueIndex = uniqueEntries.length;

			uniqueIndexByKey.set(key, uniqueIndex);
			inputToUniqueIndex[inputIndex] = uniqueIndex;

			uniqueEntries.push({
				key,
				chunkX: coordinate.chunkX,
				chunkY: coordinate.chunkY,
				chunkZ: coordinate.chunkZ,
			});
		}

		const uniqueCount = uniqueEntries.length;
		const promises = new Array<Promise<ChunkData>>(uniqueCount);
		const owned: OwnedBatchEntry[] = [];

		for (let uniqueIndex = 0; uniqueIndex < uniqueCount; uniqueIndex++) {
			const entry = uniqueEntries[uniqueIndex];
			const existing = this.dedupMap.get(entry.key);

			if (existing !== undefined) {
				promises[uniqueIndex] = existing.chunk;
				continue;
			}

			const ownedEntry = createOwnedBatchEntry(entry);

			promises[uniqueIndex] = ownedEntry.promise;
			owned.push(ownedEntry);
			this.dedupMap.set(ownedEntry.key, ownedEntry.dedup);
		}

		if (owned.length !== 0) {
			owned.sort(compareOwnedEntries);

			void this.dispatchOwnedBatch(owned, priority);
		}

		const uniqueResults = await Promise.all(promises);
		const results = new Array<ChunkData>(coordinateCount);

		for (let inputIndex = 0; inputIndex < coordinateCount; inputIndex++) {
			results[inputIndex] = uniqueResults[inputToUniqueIndex[inputIndex]];
		}

		return results;
	}

	private async dispatchOwnedBatch(
		owned: OwnedBatchEntry[],
		priority: TaskPriority,
	): Promise<void> {
		const ownedCount = owned.length;

		try {
			await this.ensurePool();

			const rawResults = await this.pool!.dispatchAll(owned, priority);

			if (rawResults.length !== ownedCount) {
				throw new Error(
					`Worker batch result length mismatch: expected ${ownedCount}, received ${rawResults.length}`,
				);
			}

			const chunks = new Array<ChunkData>(ownedCount);

			for (let index = 0; index < ownedCount; index++) {
				const entry = owned[index];

				chunks[index] = toChunkData(
					entry.chunkX,
					entry.chunkY,
					entry.chunkZ,
					rawResults[index],
				);
			}

			const settlements = this.schedulePersistBatch(chunks);

			for (let index = 0; index < ownedCount; index++) {
				owned[index].resolve(chunks[index]);
			}

			for (let index = 0; index < ownedCount; index++) {
				const entry = owned[index];
				if (!entry) continue;

				const settlement = settlements[index] ?? Promise.resolve();
				entry.dedup.persisted = settlement;

				const releaseDedupEntry = (): void => {
					if (this.dedupMap.get(entry.key) === entry.dedup) {
						this.dedupMap.delete(entry.key);
					}
				};

				void settlement.then(releaseDedupEntry, releaseDedupEntry);
			}
		} catch (error: unknown) {
			for (let index = 0; index < ownedCount; index++) {
				owned[index].reject(error);
			}

			for (let index = 0; index < ownedCount; index++) {
				const entry = owned[index];

				if (this.dedupMap.get(entry.key) === entry.dedup) {
					this.dedupMap.delete(entry.key);
				}
			}
		}
	}

	private schedulePersistBatch(chunks: readonly ChunkData[]): Promise<void>[] {
		if (
			this.terminating ||
			this.storage === null ||
			chunks.length === 0
		) {
			return chunks.map(() => Promise.resolve());
		}

		const queue = this.persistQueue;
		const settlements: Promise<void>[] = new Array(chunks.length);

		for (let i = 0; i < chunks.length; i++) {
			const entry = createPersistQueueEntry(chunks[i]!);
			queue.push(entry);
			settlements[i] = entry.settled;
		}

		this.drainPersistQueue();

		return settlements;
	}

	private persistChunk(data: ChunkData): Promise<void> {
		const storage = this.storage;

		if (storage === null) {
			return Promise.resolve();
		}

		return storage.writeChunk(data);
	}

	private async persistChunks(
		chunks: readonly ChunkData[],
		concurrency = 8,
	): Promise<void> {
		const chunkCount = chunks.length;

		if (chunkCount === 0) {
			return;
		}

		const storage = this.storage;

		if (storage === null) {
			return;
		}

		const writerCount = Math.min(concurrency, chunkCount);

		let nextIndex = 0;

		const writeNext = async (): Promise<void> => {
			for (;;) {
				const index = nextIndex++;

				if (index >= chunkCount) {
					return;
				}

				await storage.writeChunk(chunks[index]);
			}
		};

		const writers = new Array<Promise<void>>(writerCount);

		for (let index = 0; index < writerCount; index++) {
			writers[index] = writeNext();
		}

		await Promise.all(writers);
	}

	async relightChunk(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array | Uint16Array,
		topSunlightMask?: Uint8Array,
		neighborLight?: ReadonlyArray<Uint8Array | null>,
	): Promise<Uint8Array> {
		await this.ensurePool();

		return this.pool!.postRelight(
			chunkX,
			chunkY,
			chunkZ,
			blocks,
			topSunlightMask,
			neighborLight,
		);
	}

	async terminate(): Promise<void> {
		if (this.terminating) {
			return;
		}

		this.terminating = true;
		const activeGenerations = Array.from(this.dedupMap.values());

		try {
			await this.pool?.terminate();
			await Promise.allSettled(activeGenerations);
		} finally {
			this.dedupMap.clear();
			this.initPromise = null;
			this.initialized = false;
		}

		this.drainPersistQueue();
		await this.awaitPersistIdle();
	}
}
