import { logCall } from "../../Lib/logDecorators";
import {
	compressBlob,
	compressBlobs,
	decodeFrameSync,
	decompressBlob,
	decompressBlobs,
} from "./BlobCompression";
import { BIAS_XZ, BIAS_Y, RANGE_XZ, RANGE_Y } from "./ChunkKey";

/**
 * Cache budget, in BYTES, for decoded chunk blobs.
 *
 * A chunk-count budget does not bound memory: with 33-98 KB chunks, 512
 * chunks is 17-50 MB, and one unusually large chunk can blow past it
 * entirely. Budgeting by bytes makes the ceiling real.
 *
 * Start conservative; tune from heap profiles if the streaming path shows
 * cache misses.
 */
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;

const CODEC_WAVE_SIZE = 64;

const META_PREFIX_CODE = 0x01;
const META_PREFIX = "\x01";

export function chunkKey(cx: number, cy: number, cz: number): string {
	return cx + "," + cy + "," + cz;
}

export function packChunkKeyNumeric(
	cx: number,
	cy: number,
	cz: number,
): number {
	return ((cx + BIAS_XZ) * RANGE_Y + (cy + BIAS_Y)) * RANGE_XZ + (cz + BIAS_XZ);
}

/**
 * Parses without substring allocations.
 *
 * Number() accepts more formats than this parser, including decimals,
 * exponents, whitespace, Infinity, and empty components. Chunk keys produced
 * by chunkKey() are signed base-10 integers, so this fast path is equivalent
 * for valid internal chunk keys.
 */
function chunkKeyToNumeric(key: string): number {
	let index = 0;
	const length = key.length;

	let sign = 1;
	if (key.charCodeAt(index) === 45) {
		sign = -1;
		index++;
	}

	let cx = 0;
	while (index < length) {
		const code = key.charCodeAt(index++);
		if (code === 44) break;
		cx = cx * 10 + code - 48;
	}
	cx *= sign;

	sign = 1;
	if (key.charCodeAt(index) === 45) {
		sign = -1;
		index++;
	}

	let cy = 0;
	while (index < length) {
		const code = key.charCodeAt(index++);
		if (code === 44) break;
		cy = cy * 10 + code - 48;
	}
	cy *= sign;

	sign = 1;
	if (key.charCodeAt(index) === 45) {
		sign = -1;
		index++;
	}

	let cz = 0;
	while (index < length) {
		cz = cz * 10 + key.charCodeAt(index++) - 48;
	}
	cz *= sign;

	return packChunkKeyNumeric(cx, cy, cz);
}

/**
 * Normalize a value read back from a backend into bytes.
 *
 * Returns `undefined` for an absent value and for a backing type with no
 * sensible byte layout (e.g. a JSON-decoded string) — those are treated as
 * absent rather than guessed at.
 */
function normalizeStoredValue(value: unknown): Uint8Array | undefined {
	if (value == null) return undefined;

	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}

	return undefined;
}

export interface ChunkCoord {
	cx: number;
	cy: number;
	cz: number;
	key?: string;
}

export interface ChunkReadCoord extends ChunkCoord {
	id?: bigint;
}

export interface ChunkWrite {
	cx: number;
	cy: number;
	cz: number;
	blob: Uint8Array;
	key?: string;
	preCompressed?: boolean;
}

export interface ChunkStorage {
	open(): Promise<void>;
	close?(): Promise<void>;

	readChunk(
		cx: number,
		cy: number,
		cz: number,
	): Promise<Uint8Array | undefined>;

	readChunks(coords: readonly ChunkCoord[]): Promise<Map<string, Uint8Array>>;

	hasChunk(cx: number, cy: number, cz: number): Promise<boolean>;
	hasChunks(coords: readonly ChunkCoord[]): Promise<Set<string>>;

	writeChunk(
		cx: number,
		cy: number,
		cz: number,
		blob: Uint8Array,
	): Promise<void>;

	writeChunks(writes: readonly ChunkWrite[]): Promise<void>;

	setMetaBytes(key: string, value: Uint8Array): Promise<void>;
	getMetaBytes(key: string): Promise<Uint8Array | undefined>;
	deleteMeta(key: string): Promise<void>;

	flush(): Promise<void>;
	clear(): Promise<void>;

	readonly isReady: boolean;
}

export enum WriteOperationKind {
	Put,
	Delete,
}

export type WriteOperation =
	| {
			kind: WriteOperationKind.Put;
			key: string;
			value: Uint8Array | string;
			preCompressed?: boolean;

			/**
			 * Avoids reparsing the string key when tracking and publishing chunk
			 * writes. Undefined for metadata and externally constructed ops.
			 */
			numericKey?: number;
	  }
	| {
			kind: WriteOperationKind.Delete;
			key: string;
			numericKey?: number;
	  };

type WriteJob = {
	operations: WriteOperation[];
	nextOperation: number;
	resolve: () => void;
	reject: (error: Error) => void;
	settled: boolean;
	cancelled: boolean;
};

enum QueueEntryKind {
	Write = "write",
	Barrier = "barrier",
	Clear = "clear",
}

type QueueEntry =
	| { kind: QueueEntryKind.Write; job: WriteJob }
	| {
			kind: QueueEntryKind.Barrier;
			resolve: () => void;
			reject: (error: Error) => void;
	  }
	| {
			kind: QueueEntryKind.Clear;
			resolve: () => void;
			reject: (error: Error) => void;
			discardPendingWrites: boolean;
			metaGeneration: number;
			/**
			 * Write generation captured when clear() was called. Only chunk
			 * writes/deletes enqueued BEFORE this generation are dropped from
			 * the pending maps; ones queued after the clear entry keep their
			 * visibility tracking.
			 */
			chunkGeneration: number;
	  };

type PendingMeta = {
	value: string | Uint8Array | null;
	generation: number;
};

/**
 * The newest uncommitted chunk operation for a key, plus the generation it
 * was enqueued under and its kind.
 *
 * Tracking deletes here — not in a separate Set — is what makes visibility
 * correct: the NEWEST queued operation decides what a read observes, so a
 * put queued after a delete is not shadowed by it. It also gives deletes the
 * same settle-cleanup as puts: a rejected delete removes its own tracking
 * instead of leaving a permanent deletion shadow.
 *
 * Generations let a clear() drop only the operations it predates, leaving
 * operations queued after the clear entry tracked.
 */
type PendingChunkOperation = {
	promise: Promise<void>;
	generation: number;
	kind: WriteOperationKind;
};

const metaTextEncoder = new TextEncoder();

export class CacheResetError extends Error {
	readonly code = "CACHE_RESET" as const;

	constructor(message = "Chunk cache was reset") {
		super(message);
		this.name = "CacheResetError";
	}
}

export function isCacheResetError(error: unknown): error is CacheResetError {
	return (
		error instanceof Error &&
		"code" in error &&
		(error as { code?: unknown }).code === "CACHE_RESET"
	);
}

export class LevelDbChunkStore implements ChunkStorage {
	private db: any = null;
	private readonly isBrowser = typeof window !== "undefined";
	private readonly dbPath: string;
	private opened = false;
	private openPromise: Promise<void> | null = null;
	private closing = false;
	private closePromise: Promise<void> | null = null;

	private readonly writeQueue: QueueEntry[] = [];
	private writeQueueHead = 0;
	private writePumpRunning = false;
	private pumpPromise: Promise<void> | null = null;
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingBarrierError: Error | null = null;
	private visibilityHandler: (() => void) | null = null;

	private readonly cache = new Map<number, Uint8Array>();
	private readonly touched = new Set<number>();
	private readonly order: number[] = [];
	private readonly orderIndex = new Map<number, number>();
	private hand = 0;
	private cacheBytes = 0;
	private readonly maxCacheBytes: number;

	private readonly pendingChunks = new Map<number, PendingChunkOperation>();
	private readonly pendingMeta = new Map<string, PendingMeta>();
	private metaGeneration = 0;
	private writeGeneration = 0;

	/**
	 * Monotonic revision per chunk key, bumped by every committed change
	 * (preCompressed put, plain put, delete). A pending cache inflate only
	 * publishes if its revision still matches: an older compressed write must
	 * not overwrite the cache entry a newer write just produced.
	 */
	private readonly cacheRevisions = new Map<number, number>();

	/**
	 * Bumped by every clear() and close(). An in-flight inflate captures the
	 * epoch at schedule time and refuses to publish if it changed: a plain
	 * cacheRevisions.clear() is NOT sufficient on its own, because a stale
	 * inflate that captured revision N would compare equal to a post-clear
	 * revision that wraps back to N for the same key.
	 */
	private cacheEpoch = 0;

	/**
	 * Number of in-flight inflates per key, for lazy revision reclamation.
	 *
	 * cacheRevisions is keyed by chunk key and would otherwise grow without
	 * bound over the lifetime of a large world. Reclaiming eagerly is wrong —
	 * an in-flight inflate for a key still needs its revision to compare
	 * against. We therefore track the in-flight count per key and delete the
	 * revision entry only when no inflate remains AND the key is not
	 * pending. addToCache/deleteCached also reclaim when no inflate is in
	 * flight, so a key settles to "no entry" once quiescent.
	 */
	private readonly pendingInflateCount = new Map<number, number>();

	private readonly _hasMany: (keys: string[]) => Promise<Set<string>>;

	private static readonly MAX_TRANSACTION_OPS = 256;
	private static readonly COALESCE_MS = 2;

	/**
	 * Inflates in flight for read-cache warming.
	 *
	 * Small on purpose. The point is to keep the write pump from stalling on
	 * them, not to run a decompression backlog in the background; letting this
	 * grow would just move the same CPU cost off the commit path and onto
	 * whatever frame happens to run next.
	 */
	private static readonly MAX_PENDING_CACHE_INFLATES = 4;

	private pendingCacheInflates = 0;

	private readonly preparedJobsScratch: WriteJob[] = new Array(
		LevelDbChunkStore.MAX_TRANSACTION_OPS,
	);

	private readonly preparedOpsScratch: WriteOperation[] = new Array(
		LevelDbChunkStore.MAX_TRANSACTION_OPS,
	);

	/**
	 * @param maxCacheBytes Maximum bytes of DECODED chunk blobs held in
	 *   memory. 0 disables the cache.
	 *
	 * PERF: this used to be a chunk-count budget (2048, later 512), which did
	 * not actually bound memory — 512 chunks of 33-98 KB is 17-50 MB, and a
	 * single large chunk can exceed any count-based ceiling arbitrarily.
	 * Neither WorldStorage nor RemoteChunkStorage overrode it, so a full
	 * render distance parked that much resident heap for the whole session.
	 *
	 * The default is now a real byte budget: 32 MB in browsers, 64 MB in
	 * Node, where the cache also covers server-side streaming reads. Tune
	 * from heap profiles if the streaming path shows cache misses.
	 */
	constructor(
		worldName: string,
		basePath: string,
		maxCacheBytes = this.isBrowser
			? DEFAULT_MAX_CACHE_BYTES
			: DEFAULT_MAX_CACHE_BYTES * 2,
	) {
		this.dbPath = this.isBrowser
			? `b102:worlds:${worldName}`
			: `${basePath}/worlds/${worldName}/db`;

		this.maxCacheBytes = Math.max(0, Math.trunc(maxCacheBytes));
		this._hasMany = this.isBrowser ? this._hasManyBrowser : this._hasManyNode;

		// Decorator-style logging: replace the prototype method with a
		// wrapped own property (zero-cost when debug logging is off).
		this.open = logCall(this.open, "LevelDb.open");
	}

	async open(): Promise<void> {
		if (this.opened) return;
		if (this.openPromise !== null) return this.openPromise;

		const promise = this.openInternal();
		this.openPromise = promise;

		try {
			await promise;
			this.opened = true;
		} catch (error) {
			this.db = null;
			this.opened = false;
			throw error;
		} finally {
			if (this.openPromise === promise) this.openPromise = null;
		}
	}

	private async openInternal(): Promise<void> {
		if (this.isBrowser) await this.openBrowser();
		else await this.openNode();
	}

	private async openBrowser(): Promise<void> {
		console.log(`[LevelDb] Opening IndexedDB: ${this.dbPath}`);

		const db = new IndexedDbStore(this.dbPath);
		this.db = db;
		await db.open();

		console.log("[LevelDb] IndexedDB opened successfully");

		const handler = (): void => {
			if (
				typeof document !== "undefined" &&
				document.visibilityState === "hidden"
			) {
				this.forceWritePump();
			}
		};

		this.visibilityHandler = handler;

		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", handler);
		}
	}

	private async openNode(): Promise<void> {
		// Node-only opener (level + node:fs + node:path) lives in a separate
		// module so the browser bundle never references the `level` package.
		// Only reached when !this.isBrowser.
		const { openLevelDb } = await import("./LevelDbChunkStoreNode");
		this.db = await openLevelDb(this.dbPath);
	}

	close(): Promise<void> {
		if (this.closePromise !== null) return this.closePromise;

		this.closing = true;

		const promise = this.closeInternal().finally(() => {
			this.closePromise = null;
		});

		this.closePromise = promise;
		return promise;
	}

	private async closeInternal(): Promise<void> {
		this.cancelFlushTimer();

		try {
			await this.drainWritePump();

			const db = this.db;
			if (db) {
				await db.close();
				this.db = null;
			}

			/*
			 * Invalidate any in-flight inflates BEFORE clearing the maps:
			 * incrementing the epoch first guarantees a late decode cannot
			 * compare equal to a cleared revision. (The pump is drained, so
			 * this only matters for inflates scheduled off the pump path.)
			 */
			this.cacheEpoch++;
			this.cacheRevisions.clear();
			this.cache.clear();
			this.cacheBytes = 0;
			this.touched.clear();
			this.pendingMeta.clear();
			this.pendingChunks.clear();
			this.order.length = 0;
			this.orderIndex.clear();
			this.hand = 0;

			const handler = this.visibilityHandler;
			if (handler !== null) {
				if (typeof document !== "undefined") {
					document.removeEventListener("visibilitychange", handler);
				}
				this.visibilityHandler = null;
			}

			this.opened = false;
		} finally {
			this.closing = false;
		}
	}

	/**
	 * Decode a value read back from the Node/LevelDB backend.
	 *
	 * The Node write path stores framed values (raw-marker or
	 * deflate-marker), so a raw read is NOT a usable blob until it is decoded.
	 * This is the SINGLE decode layer for both backends. IndexedDbStore is a
	 * raw storage adapter — its get()/getMany() return the stored bytes as-is
	 * and never decompress — so batch reads are not decompressed twice
	 * (once in the adapter, once here). Before compression landed the
	 * LevelDB path stored and returned the serialized blob verbatim, which is
	 * why the decode originally lived only here.
	 *
	 * A decode failure falls back to the stored bytes: they may be a legacy
	 * value written before compression existed, which decompressBlob passes
	 * through unchanged. Falling back keeps those readable instead of turning
	 * them into a hard read failure.
	 *
	 * Only deflate-framed values reach a codec, and they do so through the
	 * batch coalescer, so single reads and wave reads share one message.
	 */
	private decodeStoredValue(
		value: unknown,
	): Uint8Array | undefined | Promise<Uint8Array | undefined> {
		const raw = normalizeStoredValue(value);

		if (raw === undefined) return undefined;

		/*
		 * Synchronous fast path: raw-framed (uniform/air chunks, tiny or
		 * incompressible blobs) and legacy unframed values are resolved
		 * without allocating a promise, mirroring decompressBlob's framing
		 * rules exactly.
		 */
		const decoded = decodeFrameSync(raw);

		if (decoded !== null) return decoded;

		return decompressBlob(raw).catch(() => raw);
	}

	/**
	 * True when the NEWEST queued operation for this key is a delete.
	 *
	 * Reads use this instead of a standalone shadow set: a put queued after a
	 * delete replaces the map entry, so it is not shadowed by the older
	 * delete, and a rejected delete's tracking is removed on settle.
	 */
	private isPendingDelete(nk: number): boolean {
		const pending = this.pendingChunks.get(nk);
		return pending !== undefined && pending.kind === WriteOperationKind.Delete;
	}

	async readChunks(
		coords: readonly ChunkCoord[],
	): Promise<Map<string, Uint8Array>> {
		while (true) {
			const results = new Map<string, Uint8Array>();

			const { missesNumeric, missesStrings, missCount } =
				await this.chunkBatchFetch({
					coords,
					results,
					commitHit: (r, nk, sk, data) => {
						this.touched.add(nk);
						r.set(sk, data);
					},
				});

			if (missCount === 0 || !this.db) return results;

			const found = await this._getMany(missesStrings);
			let retry = false;

			for (let i = 0; i < missCount; i++) {
				const nk = missesNumeric[i];

				/*
				 * Any operation queued during _getMany() makes its result
				 * potentially stale. Retry the batch after the operation settles.
				 */
				if (this.pendingChunks.has(nk)) {
					retry = true;
					break;
				}

				const sk = missesStrings[i];
				const data = found.get(sk);
				if (data === undefined) continue;

				this.addToCache(nk, data);
				results.set(sk, data);
			}

			if (!retry) return results;

			await this.waitForChunkOperations(missesNumeric);
		}
	}

	private async waitForChunkOperations(
		numericKeys: readonly number[],
	): Promise<void> {
		while (true) {
			let waits: Set<Promise<void>> | null = null;

			for (let i = 0; i < numericKeys.length; i++) {
				const pending = this.pendingChunks.get(numericKeys[i]);

				if (pending !== undefined) {
					if (waits === null) {
						waits = new Set();
					}
					waits.add(pending.promise);
				}
			}

			if (waits === null) return;
			await Promise.allSettled(waits);
		}
	}

	/**
	 * Shared scan engine for the four chunk-batch accessors
	 * (readChunks/readChunksNumeric/hasChunks/hasChunksNumeric).
	 *
	 * Phases identical across all of them are performed here:
	 *  1. Scan `coords`, serving cache hits via `commitHit` (which also
	 *     touches the LRU order), skipping keys whose newest queued op is a
	 *     delete, and collecting misses with missSeen-based dedup.
	 *  2. Await `Promise.allSettled` over pending chunk operations, then
	 *     re-serve settled cache hits and compact the miss arrays in place.
	 *
	 * The DB fetch/merge phase deliberately stays in each caller: read and
	 * presence modes both re-check for mid-flight deletes after the fetch.
	 */
	private async chunkBatchFetch<TR>(args: {
		coords: readonly ChunkCoord[];
		results: TR;
		commitHit: (results: TR, nk: number, sk: string, data: Uint8Array) => void;
		/**
		 * False for the numeric accessors: their commitHit ignores the string
		 * key, so hits skip building it (one string allocation per hit).
		 */
		needsKey?: boolean;
	}): Promise<{
		results: TR;
		missesNumeric: number[];
		missesStrings: string[];
		missCount: number;
	}> {
		const { coords, results, commitHit } = args;
		const needsKey = args.needsKey !== false;
		const missesNumeric: number[] = [];
		const missesStrings: string[] = [];

		const cache = this.cache;
		let missSeen: Set<number> | null = null;

		for (let i = 0, length = coords.length; i < length; i++) {
			const coord = coords[i];
			const nk = packChunkKeyNumeric(coord.cx, coord.cy, coord.cz);
			const pending = this.pendingChunks.get(nk);

			if (pending?.kind === WriteOperationKind.Delete) {
				continue;
			}

			if (pending === undefined) {
				const cached = cache.get(nk);

				if (cached !== undefined) {
					commitHit(
						results,
						nk,
						needsKey
							? (coord.key ?? chunkKey(coord.cx, coord.cy, coord.cz))
							: "",
						cached,
					);
					continue;
				}
			}

			if (missSeen === null && missesNumeric.length !== 0) {
				missSeen = new Set(missesNumeric);
			}

			if (missSeen?.has(nk)) continue;
			missSeen?.add(nk);

			missesNumeric.push(nk);
			missesStrings.push(coord.key ?? chunkKey(coord.cx, coord.cy, coord.cz));
		}

		const out = {
			results,
			missesNumeric,
			missesStrings,
			missCount: missesNumeric.length,
		};

		if (out.missCount === 0 || !this.db) return out;

		/*
		 * Wait through chains of replacement operations, not only the promises
		 * visible during the initial scan.
		 */
		await this.waitForChunkOperations(missesNumeric);

		let writeIndex = 0;

		for (let i = 0; i < out.missCount; i++) {
			const nk = missesNumeric[i];
			const sk = missesStrings[i];

			if (this.isPendingDelete(nk)) continue;

			/*
			 * Normally no operation remains after waitForChunkOperations().
			 * Keep this guard for an operation queued synchronously between the
			 * helper returning and this loop.
			 */
			if (this.pendingChunks.has(nk)) {
				missesNumeric[writeIndex] = nk;
				missesStrings[writeIndex] = sk;
				writeIndex++;
				continue;
			}

			const cached = cache.get(nk);

			if (cached !== undefined) {
				commitHit(results, nk, sk, cached);
				continue;
			}

			missesNumeric[writeIndex] = nk;
			missesStrings[writeIndex] = sk;
			writeIndex++;
		}

		missesNumeric.length = writeIndex;
		missesStrings.length = writeIndex;
		out.missCount = writeIndex;

		return out;
	}

	async readChunk(
		cx: number,
		cy: number,
		cz: number,
		key?: string,
	): Promise<Uint8Array | undefined> {
		const nk = packChunkKeyNumeric(cx, cy, cz);

		/*
		 * Any pending operation may invalidate the current cache value:
		 * - Delete means immediately absent.
		 * - Put means the cached/DB value may be the previous version, so wait.
		 */
		while (true) {
			const pending = this.pendingChunks.get(nk);

			if (pending?.kind === WriteOperationKind.Delete) {
				return undefined;
			}

			if (pending !== undefined) {
				try {
					await pending.promise;
				} catch {
					// Inspect the durable state after failure.
				}

				/*
				 * A newer operation may have replaced the one just awaited.
				 * Loop until there is no pending operation for this key.
				 */
				if (this.pendingChunks.has(nk)) {
					continue;
				}
			}

			break;
		}

		const cached = this.cache.get(nk);
		if (cached !== undefined) {
			this.touched.add(nk);
			return cached;
		}

		const db = this.db;
		if (!db) return undefined;

		const storageKey = key ?? chunkKey(cx, cy, cz);
		const data = await this.decodeStoredValue(await db.get(storageKey));

		/*
		 * An operation may have been queued while the DB read/decode was running.
		 * Never publish bytes read before that operation.
		 */
		if (this.pendingChunks.has(nk)) {
			return this.readChunk(cx, cy, cz, storageKey);
		}

		if (data === undefined) return undefined;

		this.addToCache(nk, data);
		return data;
	}

	async readChunksNumeric(
		coords: readonly ChunkCoord[],
	): Promise<Map<number, Uint8Array>> {
		while (true) {
			const results = new Map<number, Uint8Array>();

			const { missesNumeric, missesStrings, missCount } =
				await this.chunkBatchFetch({
					coords,
					results,
					commitHit: (r, nk, _sk, data) => {
						this.touched.add(nk);
						r.set(nk, data);
					},
					needsKey: false,
				});

			if (missCount === 0 || !this.db) return results;

			const found = await this._getMany(missesStrings);
			let retry = false;

			for (let i = 0; i < missCount; i++) {
				const nk = missesNumeric[i];

				if (this.pendingChunks.has(nk)) {
					retry = true;
					break;
				}

				const data = found.get(missesStrings[i]);
				if (data === undefined) continue;

				this.addToCache(nk, data);
				results.set(nk, data);
			}

			if (!retry) return results;

			await this.waitForChunkOperations(missesNumeric);
		}
	}

	async hasChunk(
		cx: number,
		cy: number,
		cz: number,
		key?: string,
	): Promise<boolean> {
		const nk = packChunkKeyNumeric(cx, cy, cz);

		await this.waitForChunkOperations([nk]);

		const cached = this.cache.get(nk);
		if (cached !== undefined) {
			this.touched.add(nk);
			return true;
		}

		const db = this.db;
		if (!db) return false;

		const storageKey = key ?? chunkKey(cx, cy, cz);
		const found = await this._hasMany([storageKey]);

		/*
		 * A put or delete may have started while _hasMany() was running.
		 * Retry instead of publishing an answer based on the previous state.
		 */
		if (this.pendingChunks.has(nk)) {
			return this.hasChunk(cx, cy, cz, storageKey);
		}

		return found.has(storageKey);
	}

	async hasChunks(coords: readonly ChunkCoord[]): Promise<Set<string>> {
		while (true) {
			const result = new Set<string>();

			const { missesNumeric, missesStrings, missCount } =
				await this.chunkBatchFetch({
					coords,
					results: result,
					commitHit: (r, nk, sk) => {
						this.touched.add(nk);
						r.add(sk);
					},
				});

			if (missCount === 0 || !this.db) return result;

			const found = await this._hasMany(missesStrings);
			let retry = false;

			for (let i = 0; i < missCount; i++) {
				const nk = missesNumeric[i];

				/*
				 * Any put or delete started during _hasMany(), so its result may
				 * describe the previous durable state.
				 */
				if (this.pendingChunks.has(nk)) {
					retry = true;
					break;
				}

				const sk = missesStrings[i];

				if (found.has(sk)) {
					result.add(sk);
				}
			}

			if (!retry) return result;
			await this.waitForChunkOperations(missesNumeric);
		}
	}

	async hasChunksNumeric(coords: readonly ChunkCoord[]): Promise<Set<number>> {
		while (true) {
			const result = new Set<number>();

			const { missesNumeric, missesStrings, missCount } =
				await this.chunkBatchFetch({
					coords,
					results: result,
					commitHit: (r, nk) => {
						this.touched.add(nk);
						r.add(nk);
					},
					needsKey: false,
				});

			if (missCount === 0 || !this.db) return result;

			const found = await this._hasMany(missesStrings);
			let retry = false;

			for (let i = 0; i < missCount; i++) {
				const nk = missesNumeric[i];

				if (this.pendingChunks.has(nk)) {
					retry = true;
					break;
				}

				if (found.has(missesStrings[i])) {
					result.add(nk);
				}
			}

			if (!retry) return result;
			await this.waitForChunkOperations(missesNumeric);
		}
	}
	async getMeta(key: string): Promise<string | null> {
		const storageKey = META_PREFIX + key;
		const pending = this.pendingMeta.get(storageKey);

		if (pending !== undefined) {
			if (pending.value === null) return null;
			return pending.value instanceof Uint8Array ? null : pending.value;
		}

		const db = this.db;
		if (!db) return null;

		const value = await db.get(storageKey);
		if (value == null) return null;

		return this.isBrowser && value instanceof Uint8Array ? null : String(value);
	}

	async getMetaBytes(key: string): Promise<Uint8Array | undefined> {
		const storageKey = META_PREFIX + key;
		const pending = this.pendingMeta.get(storageKey);

		if (pending !== undefined) {
			if (pending.value === null) return undefined;

			return pending.value instanceof Uint8Array
				? pending.value
				: metaTextEncoder.encode(pending.value);
		}

		const db = this.db;
		if (!db) return undefined;

		const value = await db.get(storageKey);
		if (value == null) return undefined;

		/*
		 * The browser backend compresses binary values on put (the node
		 * backend stores them raw), so only there must the bytes be decoded.
		 * Handing back compressed bytes made deserializeEntities fail its
		 * JSON parse and silently return an empty entity list (boats and
		 * mobs never came back after a reload).
		 */
		if (this.isBrowser && value instanceof Uint8Array) {
			const decoded = await this.decodeStoredValue(value);
			if (decoded !== undefined) return decoded;
		}

		return value instanceof Uint8Array
			? value
			: metaTextEncoder.encode(String(value));
	}

	writeChunk(
		cx: number,
		cy: number,
		cz: number,
		data: Uint8Array,
		key?: string,
		preCompressed?: boolean,
	): Promise<void> {
		const numericKey = packChunkKeyNumeric(cx, cy, cz);

		return this.enqueueSingleWrite({
			kind: WriteOperationKind.Put,
			key: key ?? chunkKey(cx, cy, cz),
			value: data,
			preCompressed,
			numericKey,
		});
	}

	writeChunks(writes: readonly ChunkWrite[]): Promise<void> {
		const length = writes.length;
		if (length === 0) return Promise.resolve();

		const operations = new Array<WriteOperation>(length);

		for (let i = 0; i < length; i++) {
			const write = writes[i];

			operations[i] = {
				kind: WriteOperationKind.Put,
				key: write.key ?? chunkKey(write.cx, write.cy, write.cz),
				value: write.blob,
				preCompressed: write.preCompressed,
				numericKey: packChunkKeyNumeric(write.cx, write.cy, write.cz),
			};
		}

		return this.enqueueWriteJob(operations);
	}

	deleteChunk(cx: number, cy: number, cz: number, key?: string): Promise<void> {
		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		if (this.closing) {
			return Promise.reject(new Error("LevelDbChunkStore is closing"));
		}

		const nk = packChunkKeyNumeric(cx, cy, cz);

		/*
		 * Cache removal and the revision bump happen in
		 * enqueueWriteJobUnchecked, which tracks the delete in pendingChunks so
		 * visibility reflects the newest queued op and a rejected delete cleans
		 * up after itself.
		 */
		return this.enqueueSingleWriteUnchecked({
			kind: WriteOperationKind.Delete,
			key: key ?? chunkKey(cx, cy, cz),
			numericKey: nk,
		});
	}

	deleteChunks(coords: readonly ChunkCoord[]): Promise<void> {
		const length = coords.length;
		if (length === 0) return Promise.resolve();

		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		if (this.closing) {
			return Promise.reject(new Error("LevelDbChunkStore is closing"));
		}

		const operations = new Array<WriteOperation>(length);

		for (let i = 0; i < length; i++) {
			const coord = coords[i];
			const nk = packChunkKeyNumeric(coord.cx, coord.cy, coord.cz);

			operations[i] = {
				kind: WriteOperationKind.Delete,
				key: coord.key ?? chunkKey(coord.cx, coord.cy, coord.cz),
				numericKey: nk,
			};
		}

		return this.enqueueWriteJobUnchecked(operations);
	}

	flush(): Promise<void> {
		if (
			this.writeQueueHead >= this.writeQueue.length &&
			!this.writePumpRunning
		) {
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			this.writeQueue.push({
				kind: QueueEntryKind.Barrier,
				resolve,
				reject,
			});
			this.forceWritePump();
		});
	}

	clear(options: { discardPendingWrites?: boolean } = {}): Promise<void> {
		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		const discardPendingWrites = options.discardPendingWrites === true;

		this.cancelFlushTimer();

		return new Promise<void>((resolve, reject) => {
			const clearIndex = this.writeQueue.length;

			if (discardPendingWrites) {
				const resetError = new CacheResetError();

				for (let i = this.writeQueueHead; i < clearIndex; i++) {
					const entry = this.writeQueue[i];
					if (entry.kind !== QueueEntryKind.Write) continue;

					const job = entry.job;
					job.cancelled = true;
					this.rejectJob(job, resetError);
				}

				this.pendingBarrierError ??= resetError;
			}

			this.writeQueue.push({
				kind: QueueEntryKind.Clear,
				resolve,
				reject,
				discardPendingWrites,
				metaGeneration: this.metaGeneration,
				chunkGeneration: this.writeGeneration,
			});

			this.forceWritePump();
		});
	}

	setMeta(key: string, value: string): Promise<void> {
		const storageKey = META_PREFIX + key;
		return this.enqueueMetaOp(storageKey, value, {
			kind: WriteOperationKind.Put,
			key: storageKey,
			value,
		});
	}

	setMetaBytes(key: string, value: Uint8Array): Promise<void> {
		const storageKey = META_PREFIX + key;
		return this.enqueueMetaOp(storageKey, value, {
			kind: WriteOperationKind.Put,
			key: storageKey,
			value,
		});
	}

	deleteMeta(key: string): Promise<void> {
		const storageKey = META_PREFIX + key;
		return this.enqueueMetaOp(storageKey, null, {
			kind: WriteOperationKind.Delete,
			key: storageKey,
		});
	}

	// Engine perf: cold meta path only (player pos, spawn, containers).
	// Single guard + pendingMeta bookkeeping for set/setBytes/delete.
	// Behavior identical (same rejection messages, same generation tracking).
	private enqueueMetaOp(
		storageKey: string,
		pendingValue: string | Uint8Array | null,
		operation: WriteOperation,
	): Promise<void> {
		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		if (this.closing) {
			return Promise.reject(new Error("LevelDbChunkStore is closing"));
		}

		const generation = ++this.metaGeneration;

		this.pendingMeta.set(storageKey, {
			value: pendingValue,
			generation,
		});

		const promise = this.enqueueSingleWriteUnchecked(operation);

		return promise.finally(() => {
			const current = this.pendingMeta.get(storageKey);
			if (current?.generation === generation) {
				this.pendingMeta.delete(storageKey);
			}
		});
	}

	private enqueueSingleWrite(operation: WriteOperation): Promise<void> {
		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		if (this.closing) {
			return Promise.reject(new Error("LevelDbChunkStore is closing"));
		}

		return this.enqueueSingleWriteUnchecked(operation);
	}

	private enqueueSingleWriteUnchecked(
		operation: WriteOperation,
	): Promise<void> {
		/*
		 * A WriteJob still owns an operations array, so a one-element array is
		 * structurally required here. This helper prevents temporary array
		 * literals at every caller and centralizes tracking.
		 */
		return this.enqueueWriteJobUnchecked([operation]);
	}

	private enqueueWriteJob(operations: WriteOperation[]): Promise<void> {
		if (!this.db || !this.opened) {
			return Promise.reject(new Error("LevelDbChunkStore is not open"));
		}

		if (this.closing) {
			return Promise.reject(new Error("LevelDbChunkStore is closing"));
		}

		return this.enqueueWriteJobUnchecked(operations);
	}

	private enqueueWriteJobUnchecked(
		operations: WriteOperation[],
	): Promise<void> {
		let job!: WriteJob;

		const promise = new Promise<void>((resolve, reject) => {
			job = {
				operations,
				nextOperation: 0,
				resolve,
				reject,
				settled: false,
				cancelled: false,
			};
		});

		/*
		 * Each enqueued job gets a generation. clear() captures the current
		 * generation on its queue entry; processClear then drops pending-chunk
		 * tracking only for jobs it predates, so jobs enqueued while the clear
		 * is draining keep their visibility tracking.
		 */
		const generation = ++this.writeGeneration;

		this.writeQueue.push({
			kind: QueueEntryKind.Write,
			job,
		});

		/*
		 * Register the newest visible operation BEFORE starting the pump, and
		 * track both puts and deletes so reads observe the latest queued state.
		 * Tracking deletes here (instead of a shadow set) means a put queued
		 * after a delete is not shadowed, and a rejected delete removes its
		 * own tracking in cleanup below instead of leaving a permanent shadow.
		 */
		/*
		 * The tracking record is identical for every op of the same kind in
		 * this job and is never mutated, so share one per kind instead of
		 * allocating one per operation (256 per full transaction).
		 */
		let putTracking: PendingChunkOperation | undefined;
		let deleteTracking: PendingChunkOperation | undefined;

		for (let i = 0, length = operations.length; i < length; i++) {
			const operation = operations[i];

			if (operation.key.charCodeAt(0) === META_PREFIX_CODE) {
				continue;
			}

			const nk = operation.numericKey ?? chunkKeyToNumeric(operation.key);

			operation.numericKey = nk;

			let tracking: PendingChunkOperation;

			if (operation.kind === WriteOperationKind.Delete) {
				tracking = deleteTracking ??= {
					promise,
					generation,
					kind: WriteOperationKind.Delete,
				};
			} else {
				tracking = putTracking ??= {
					promise,
					generation,
					kind: WriteOperationKind.Put,
				};
			}

			this.pendingChunks.set(nk, tracking);

			if (operation.kind === WriteOperationKind.Delete) {
				this.deleteCached(nk);
			}
		}

		const cleanup = (): void => {
			for (let i = 0, length = operations.length; i < length; i++) {
				const operation = operations[i];

				if (operation.key.charCodeAt(0) === META_PREFIX_CODE) {
					continue;
				}

				const nk = operation.numericKey ?? chunkKeyToNumeric(operation.key);

				const current = this.pendingChunks.get(nk);

				/*
				 * Never remove tracking installed by a newer operation for the
				 * same chunk: if the entry's promise is not this job's, some
				 * later job owns it.
				 */
				if (current !== undefined && current.promise === promise) {
					this.pendingChunks.delete(nk);

					/*
					 * With no pending op for this key, reclaim its revision if
					 * no inflate is still in flight. This is what keeps a key
					 * that was written once and then deleted from leaking a
					 * revision entry for the rest of the session.
					 */
					this.maybeReclaimRevision(nk);
				}
			}
		};

		void promise.then(cleanup, cleanup);

		this.scheduleWritePump();

		return promise;
	}

	private scheduleWritePump(): void {
		if (this.writePumpRunning) return;

		const head = this.writeQueue[this.writeQueueHead];

		if (
			head?.kind === QueueEntryKind.Barrier ||
			head?.kind === QueueEntryKind.Clear ||
			this.countAvailableOperations() >= LevelDbChunkStore.MAX_TRANSACTION_OPS
		) {
			this.cancelFlushTimer();
			this.startWritePump();
			return;
		}

		if (this.flushTimer !== null) return;

		this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.startWritePump();
		}, LevelDbChunkStore.COALESCE_MS);
	}

	private forceWritePump(): void {
		this.cancelFlushTimer();
		this.startWritePump();
	}

	private startWritePump(): void {
		if (this.writePumpRunning) return;

		const pump = this.runWritePump();
		this.pumpPromise = pump;

		void pump.catch((error) => {
			console.error("[LevelDb] write pump failed unexpectedly:", error);
		});
	}

	private async runWritePump(): Promise<void> {
		if (this.writePumpRunning) return;

		this.writePumpRunning = true;
		this.cancelFlushTimer();

		try {
			while (this.writeQueueHead < this.writeQueue.length) {
				this.skipCancelledEntries();

				if (this.writeQueueHead >= this.writeQueue.length) {
					break;
				}

				const entry = this.writeQueue[this.writeQueueHead];

				if (entry.kind === QueueEntryKind.Barrier) {
					this.processBarrier(entry);
				} else if (entry.kind === QueueEntryKind.Clear) {
					await this.processClear(entry);
				} else {
					await this.commitNextTransaction();
				}
			}
		} finally {
			this.writePumpRunning = false;
			this.pumpPromise = null;

			if (this.writeQueueHead === this.writeQueue.length) {
				this.writeQueue.length = 0;
				this.writeQueueHead = 0;
			} else {
				this.compactWriteQueue();
				if (!this.closing) this.scheduleWritePump();
			}
		}
	}

	private countAvailableOperations(
		limit = LevelDbChunkStore.MAX_TRANSACTION_OPS,
	): number {
		let count = 0;

		for (
			let i = this.writeQueueHead;
			i < this.writeQueue.length && count < limit;
			i++
		) {
			const entry = this.writeQueue[i];

			if (
				entry.kind === QueueEntryKind.Barrier ||
				entry.kind === QueueEntryKind.Clear
			) {
				break;
			}

			const job = entry.job;
			if (!job.cancelled) {
				count += job.operations.length - job.nextOperation;
			}
		}

		return count;
	}

	private skipCancelledEntries(): void {
		while (this.writeQueueHead < this.writeQueue.length) {
			const entry = this.writeQueue[this.writeQueueHead];

			if (entry.kind !== QueueEntryKind.Write || !entry.job.cancelled) {
				return;
			}

			entry.job.nextOperation = entry.job.operations.length;
			this.writeQueueHead++;
		}
	}

	private compactWriteQueue(): void {
		const head = this.writeQueueHead;

		if (head === 0 || head < this.writeQueue.length >>> 1) {
			return;
		}

		this.writeQueue.copyWithin(0, head);
		this.writeQueue.length -= head;
		this.writeQueueHead = 0;
	}

	private async drainWritePump(): Promise<void> {
		this.startWritePump();

		const pump = this.pumpPromise;
		if (pump !== null) await pump;
	}

	private async commitNextTransaction(): Promise<void> {
		const db = this.db;

		if (!db) {
			this.rejectRemainingJobs(new Error("LevelDbChunkStore is not open"));
			return;
		}

		const maxOps = LevelDbChunkStore.MAX_TRANSACTION_OPS;
		const batch = db.batch();
		const preparedJobs = this.preparedJobsScratch;
		const preparedOps = this.preparedOpsScratch;
		const queue = this.writeQueue;

		let preparedCount = 0;
		let queueIndex = this.writeQueueHead;

		while (queueIndex < queue.length && preparedCount < maxOps) {
			const entry = queue[queueIndex];
			if (entry.kind !== QueueEntryKind.Write) break;

			const job = entry.job;

			if (job.cancelled) {
				queueIndex++;
				continue;
			}

			const operations = job.operations;

			while (job.nextOperation < operations.length && preparedCount < maxOps) {
				const operation = operations[job.nextOperation++];

				if (operation.kind === WriteOperationKind.Put) {
					batch.put(operation.key, operation.value, operation.preCompressed);
				} else {
					batch.del(operation.key);
				}

				preparedJobs[preparedCount] = job;
				preparedOps[preparedCount] = operation;
				preparedCount++;
			}

			if (job.nextOperation === operations.length) {
				queueIndex++;
			} else {
				break;
			}
		}

		if (preparedCount === 0) {
			this.settleFinishedJobs();
			return;
		}

		try {
			await batch.write();
		} catch (error) {
			const commitError =
				error instanceof Error ? error : new Error(String(error));

			this.rejectAffectedJobs(preparedJobs, preparedCount, commitError);
			this.clearPreparedScratch(preparedCount);
			this.skipCancelledEntries();
			return;
		}

		this.publishCommittedOperations(preparedJobs, preparedOps, preparedCount);

		this.clearPreparedScratch(preparedCount);
		this.skipCancelledEntries();
		this.settleFinishedJobs();
	}

	private clearPreparedScratch(count: number): void {
		const jobs = this.preparedJobsScratch;
		const operations = this.preparedOpsScratch;

		for (let i = 0; i < count; i++) {
			jobs[i] = undefined as unknown as WriteJob;
			operations[i] = undefined as unknown as WriteOperation;
		}
	}

	private processBarrier(entry: {
		resolve: () => void;
		reject: (error: Error) => void;
	}): void {
		const error = this.pendingBarrierError;

		this.pendingBarrierError = null;
		this.writeQueueHead++;

		if (error !== null) entry.reject(error);
		else entry.resolve();
	}

	private async processClear(entry: {
		resolve: () => void;
		reject: (error: Error) => void;
		metaGeneration: number;
		chunkGeneration: number;
	}): Promise<void> {
		const db = this.db;

		this.clearMetaShadowsThrough(entry.metaGeneration);

		/*
		 * Drop only the pending-chunk tracking that PREDATES this clear.
		 *
		 * In the normal path every op enqueued before the clear entry has
		 * already committed (and untracked itself), but ops enqueued AFTER the
		 * clear entry — during the db.clear() await — are still pending and
		 * will commit afterward. Their tracking must survive so reads keep
		 * waiting on them. A blanket clear() would wipe those.
		 * Generation also covers the discardPendingWrites path, where pre-clear
		 * jobs are cancelled (never committing, never self-untracking) and
		 * their entries are still present here.
		 */
		const chunkGeneration = entry.chunkGeneration;
		for (const [nk, pending] of this.pendingChunks) {
			if (pending.generation <= chunkGeneration) {
				this.pendingChunks.delete(nk);
			}
		}

		/*
		 * Invalidate in-flight inflates for the wiped DB. The epoch bump is
		 * essential: a plain cacheRevisions.clear() is insufficient because a
		 * stale inflate that captured revision N would compare equal to a
		 * post-clear revision that wraps back to N. Incrementing the epoch
		 * makes every pre-clear inflate fail the epoch check.
		 */
		this.cacheEpoch++;
		this.cacheRevisions.clear();

		this.cache.clear();
		this.cacheBytes = 0;
		this.touched.clear();
		this.order.length = 0;
		this.orderIndex.clear();
		this.hand = 0;
		this.writeQueueHead++;

		if (!db) {
			this.pendingBarrierError = null;
			entry.resolve();
			this.skipCancelledEntries();
			return;
		}

		try {
			await db.clear();
			this.pendingBarrierError = null;
			entry.resolve();
		} catch (error) {
			const clearError =
				error instanceof Error ? error : new Error(String(error));

			this.pendingBarrierError ??= clearError;
			entry.reject(clearError);
		}

		this.skipCancelledEntries();
	}

	/**
	 * Warm the read cache from a committed compressed payload, off the write
	 * pump's critical path.
	 *
	 * The write has already committed by the time this runs, so the cache is
	 * purely an optimisation: if it is not filled, the next read misses and
	 * fetches the same bytes from the store. Bounded by
	 * MAX_PENDING_CACHE_INFLATES — once saturated we skip caching rather than
	 * accumulate work the pump does not need done.
	 *
	 * `decompressBlob` runs through the batch coalescer, so several inflates
	 * scheduled in the same tick ride one message instead of one each; they
	 * are still counted individually here, so the bound above is unchanged.
	 * The revision/epoch/pending-chunk guards in `finish` are what keep a late
	 * result from publishing stale data — they are unrelated to batching.
	 */
	private scheduleCacheInflate(nk: number, compressed: Uint8Array): void {
		if (
			this.pendingCacheInflates >= LevelDbChunkStore.MAX_PENDING_CACHE_INFLATES
		) {
			return;
		}

		const revision = this.cacheRevisions.get(nk) ?? 0;
		const epoch = this.cacheEpoch;

		this.pendingCacheInflates++;
		this.pendingInflateCount.set(
			nk,
			(this.pendingInflateCount.get(nk) ?? 0) + 1,
		);

		const finish = (decoded: Uint8Array | null): void => {
			this.pendingCacheInflates--;

			const remaining = (this.pendingInflateCount.get(nk) ?? 1) - 1;

			if (remaining === 0) {
				this.pendingInflateCount.delete(nk);
			} else {
				this.pendingInflateCount.set(nk, remaining);
			}

			if (
				decoded !== null &&
				this.cacheEpoch === epoch &&
				this.cacheRevisions.get(nk) === revision &&
				!this.pendingChunks.has(nk)
			) {
				this.addToCache(nk, decoded);
			}

			this.maybeReclaimRevision(nk);
		};

		void decompressBlob(compressed).then(
			(decoded) => finish(decoded),
			() => finish(null),
		);
	}

	private publishCommittedOperations(
		preparedJobs: readonly WriteJob[],
		preparedOps: readonly WriteOperation[],
		preparedCount: number,
	): void {
		for (let i = 0; i < preparedCount; i++) {
			const job = preparedJobs[i];
			if (job.cancelled) continue;

			const operation = preparedOps[i];
			const key = operation.key;

			if (key.charCodeAt(0) === META_PREFIX_CODE) continue;

			const nk = operation.numericKey ?? chunkKeyToNumeric(key);

			operation.numericKey = nk;

			if (operation.kind === WriteOperationKind.Delete) {
				/*
				 * Bump the revision separately from the cache removal: a delete
				 * committed for this key is a new version, so any in-flight
				 * inflate for an earlier write must see a mismatch. The revision
				 * must survive the cache deletion, so the two steps are split.
				 */
				this.bumpCacheRevision(nk);
				this.deleteCachedWithoutRevision(nk);
				continue;
			}

			if (!(operation.value instanceof Uint8Array)) {
				continue;
			}

			/*
			 * Every committed put is a new version of this key. Bumping the
			 * revision here (not only in scheduleCacheInflate) is what lets a
			 * plain put or a delete invalidate a still-in-flight inflate from an
			 * earlier preCompressed write of the same key. scheduleCacheInflate
			 * reads the fresh revision below.
			 */
			this.bumpCacheRevision(nk);

			if (!operation.preCompressed) {
				this.addToCache(nk, operation.value);
				continue;
			}

			/*
			 * A preCompressed write is the REMOTE CHUNK path: these are the
			 * compressed wire bytes the chunk provider deliberately kept
			 * compressed (see RemoteChunkProvider's deflated handlers —
			 * queueing the decoded arrays instead would pin 33-98 KB of typed
			 * arrays per chunk until the write landed).
			 *
			 * This inflate used to be AWAITED here, which is the expensive
			 * part: the write pump is strictly sequential, so a transaction of
			 * N remote chunks performed N full-chunk inflates before the next
			 * transaction could even be prepared. On a reconnect that is
			 * hundreds of decodes on the frame thread, all to populate a read
			 * cache.
			 *
			 * It is now filled asynchronously under a small in-flight bound.
			 * The write has already committed, so nothing depends on the cache
			 * being warm; every read site falls through to the store on a miss
			 * (see getChunk — it awaits the pending write, re-checks, then
			 * reads). The bound stops a fast pump from queueing inflates
			 * faster than they retire, in which case we simply skip caching
			 * and accept the read.
			 */
			// The previous version must not stay readable while the new one is
			// still compressed: scheduleCacheInflate can be skipped (saturated) or
			// fail, and reads would then keep serving the old cached bytes.
			this.deleteCachedWithoutRevision(nk);
			this.scheduleCacheInflate(nk, operation.value);
		}
	}

	private settleFinishedJobs(): void {
		while (this.writeQueueHead < this.writeQueue.length) {
			const entry = this.writeQueue[this.writeQueueHead];
			if (entry.kind !== QueueEntryKind.Write) break;

			const job = entry.job;
			if (job.nextOperation !== job.operations.length) {
				break;
			}

			this.writeQueueHead++;
			this.resolveJob(job);
		}
	}

	private rejectAffectedJobs(
		preparedJobs: readonly WriteJob[],
		preparedCount: number,
		error: Error,
	): void {
		let previousJob: WriteJob | undefined;

		for (let i = 0; i < preparedCount; i++) {
			const job = preparedJobs[i];
			if (job === previousJob) continue;

			previousJob = job;
			job.cancelled = true;
			job.nextOperation = job.operations.length;
			this.rejectJob(job, error);
		}

		this.pendingBarrierError ??= error;
	}

	private rejectRemainingJobs(error: Error): void {
		while (this.writeQueueHead < this.writeQueue.length) {
			const entry = this.writeQueue[this.writeQueueHead++];

			if (entry.kind === QueueEntryKind.Write) {
				entry.job.cancelled = true;
				entry.job.nextOperation = entry.job.operations.length;
				this.rejectJob(entry.job, error);
			} else {
				entry.reject(error);
			}
		}

		this.pendingBarrierError ??= error;
	}

	private resolveJob(job: WriteJob): void {
		if (job.settled) return;

		job.settled = true;
		job.resolve();
	}

	private rejectJob(job: WriteJob, error: Error): void {
		if (job.settled) return;

		job.settled = true;
		job.reject(error);
	}

	private clearMetaShadowsThrough(generation: number): void {
		for (const [key, pending] of this.pendingMeta) {
			if (pending.generation <= generation) {
				this.pendingMeta.delete(key);
			}
		}
	}

	private cancelFlushTimer(): void {
		const timer = this.flushTimer;

		if (timer !== null) {
			clearTimeout(timer);
			this.flushTimer = null;
		}
	}

	private readonly _hasManyBrowser = async (
		keys: string[],
	): Promise<Set<string>> => {
		const db = this.db as IndexedDbStore | null;
		return db ? db.has(keys) : new Set<string>();
	};

	private readonly _hasManyNode = async (
		keys: string[],
	): Promise<Set<string>> => {
		const result = new Set<string>();
		const db = this.db;

		if (!db) return result;

		const values: Array<unknown> = await db.getMany(keys);

		for (let i = 0, length = keys.length; i < length; i++) {
			if (values[i] != null) result.add(keys[i]);
		}

		return result;
	};

	private async _getMany(keys: string[]): Promise<Map<string, Uint8Array>> {
		const results = new Map<string, Uint8Array>();
		const length = keys.length;
		const db = this.db;

		if (length === 0 || !db) return results;

		try {
			const values: unknown[] = await db.getMany(keys);

			for (let start = 0; start < length; start += CODEC_WAVE_SIZE) {
				const end = Math.min(start + CODEC_WAVE_SIZE, length);

				/*
				 * Deflate-framed values in this wave are collected and decoded
				 * in ONE message instead of one promise and one round trip per
				 * blob. Everything else (raw frames, legacy unframed values)
				 * is resolved right here, synchronously, exactly as
				 * decodeStoredValue does for a single read.
				 */
				const pending: { index: number; raw: Uint8Array }[] = [];

				for (let index = start; index < end; index++) {
					const raw = normalizeStoredValue(values[index]);

					if (raw === undefined) continue;

					const decoded = decodeFrameSync(raw);

					if (decoded !== null) {
						results.set(keys[index], decoded);
						continue;
					}

					pending.push({ index, raw });
				}

				if (pending.length === 0) continue;

				const decoded = await decompressBlobs(
					pending.map((entry) => entry.raw),
				);

				for (let i = 0; i < pending.length; i++) {
					const { index, raw } = pending[i];

					/*
					 * Same fallback as the single-value path: an undecodable
					 * frame falls back to the stored bytes, which keeps a
					 * legacy or merely-corrupt value readable instead of
					 * dropping the key.
					 */
					results.set(keys[index], decoded[i] ?? raw);
				}
			}
		} catch (error) {
			console.warn(`[LevelDb] _getMany failed for ${length} keys:`, error);
		}

		return results;
	}

	/**
	 * Increment and return the revision for a key. The revision is the version
	 * stamp in-flight inflates compare against; every committed put/delete is a
	 * new version.
	 */
	private bumpCacheRevision(key: number): number {
		const revision = (this.cacheRevisions.get(key) ?? 0) + 1;
		this.cacheRevisions.set(key, revision);
		return revision;
	}

	/**
	 * Remove a key from the cache and its byte/LRU bookkeeping WITHOUT
	 * touching the revision. Separating this from the revision bump avoids a
	 * double increment when a caller needs to bump once and remove the entry.
	 */
	private deleteCachedWithoutRevision(key: number): void {
		const previous = this.cache.get(key);
		if (previous === undefined) return;

		this.cache.delete(key);
		this.cacheBytes -= previous.byteLength;
		this.touched.delete(key);
		this.removeFromOrder(key);
	}

	/**
	 * Bump the revision (invalidating in-flight inflates) and remove the cache
	 * entry. Used for queued deletes, where the revision must outlive the
	 * cache deletion so a still-in-flight inflate sees a mismatch.
	 */
	private deleteCached(key: number): void {
		this.bumpCacheRevision(key);
		this.deleteCachedWithoutRevision(key);
	}

	/**
	 * Drop a key's revision entry when nothing still depends on it.
	 *
	 * cacheRevisions is keyed by chunk key and would otherwise grow without
	 * bound over the lifetime of a large world. A revision is only READ by an
	 * in-flight inflate (comparing against the value it captured), so it is
	 * safe to reclaim once no inflate is in flight for the key AND no pending
	 * operation references it. The next op re-bumps from a fresh baseline; the
	 * cacheEpoch guard covers the wrap-across-clear case, so resetting within
	 * a single epoch is safe.
	 */
	private maybeReclaimRevision(key: number): void {
		if ((this.pendingInflateCount.get(key) ?? 0) !== 0) return;
		if (this.pendingChunks.has(key)) return;
		this.cacheRevisions.delete(key);
	}

	private addToCache(key: number, data: Uint8Array): void {
		const maxCacheBytes = this.maxCacheBytes;
		if (maxCacheBytes === 0 || data.byteLength > maxCacheBytes) {
			// Not cacheable, but an older cached version of this key must not
			// outlive the write that replaced it.
			this.deleteCachedWithoutRevision(key);
			return;
		}

		const cache = this.cache;
		const previous = cache.get(key);

		if (previous !== undefined) {
			cache.set(key, data);
			this.cacheBytes += data.byteLength - previous.byteLength;
			this.touched.add(key);
		} else {
			cache.set(key, data);
			this.cacheBytes += data.byteLength;

			const order = this.order;
			order.push(key);
			this.orderIndex.set(key, order.length - 1);
		}

		while (this.cacheBytes > maxCacheBytes && cache.size > 0) {
			this.evictOne();
		}

		/*
		 * Reclaim this key's revision when quiescent. Read-populated and
		 * committed keys would otherwise accumulate a revision entry forever
		 * (cacheRevisions is keyed by chunk key). Safe here: any in-flight
		 * inflate for this key is tracked in pendingInflateCount, and a
		 * pending op keeps the key in pendingChunks, so reclaim only fires
		 * once neither holds.
		 */
		this.maybeReclaimRevision(key);
	}

	/**
	 * Evict one entry from the LRU order, updating the byte accounting.
	 *
	 * Called only from addToCache's `while (cacheBytes > maxCacheBytes)`
	 * loop, so the entry being removed always exists in the cache.
	 */
	private evictOne(): void {
		const cache = this.cache;
		const touched = this.touched;
		const order = this.order;

		let length = order.length;
		if (length === 0) return;

		let scanned = 0;

		while (length !== 0) {
			if (this.hand >= length) this.hand = 0;

			const key = order[this.hand];

			if (cache.get(key) === undefined) {
				this.removeFromOrder(key);
				length = order.length;

				if (++scanned > length + 1) break;
				continue;
			}

			if (touched.delete(key)) {
				this.hand++;

				if (++scanned > length * 2) break;
				continue;
			}

			const evicted = cache.get(key);
			cache.delete(key);
			if (evicted !== undefined) {
				this.cacheBytes -= evicted.byteLength;
			}
			this.removeFromOrder(key);
			this.maybeReclaimRevision(key);
			return;
		}

		length = order.length;

		if (length !== 0) {
			if (this.hand >= length) this.hand = 0;

			const key = order[this.hand];
			const evicted = cache.get(key);
			cache.delete(key);
			if (evicted !== undefined) {
				this.cacheBytes -= evicted.byteLength;
			}
			this.removeFromOrder(key);
			this.maybeReclaimRevision(key);
		}
	}

	private removeFromOrder(key: number): void {
		const index = this.orderIndex.get(key);
		if (index === undefined) return;

		const order = this.order;
		const lastIndex = order.length - 1;

		if (index !== lastIndex) {
			const moved = order[lastIndex];
			order[index] = moved;
			this.orderIndex.set(moved, index);
		}

		order.pop();
		this.orderIndex.delete(key);

		if (this.hand >= order.length) this.hand = 0;
	}

	get isReady(): boolean {
		return this.db !== null;
	}
}

class IndexedDbStore {
	private db: IDBDatabase | null = null;
	private readonly storeName = "chunks";

	constructor(private readonly dbName: string) {}

	async open(): Promise<void> {
		if (this.db) return;

		this.db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(this.dbName, 1);

			request.onupgradeneeded = () => {
				const db = request.result;

				if (!db.objectStoreNames.contains(this.storeName)) {
					db.createObjectStore(this.storeName);
				}
			};

			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	async close(): Promise<void> {
		const db = this.db;

		if (db) {
			db.close();
			this.db = null;
		}
	}

	async get(key: string): Promise<Uint8Array | string | undefined> {
		const db = this.db;
		if (!db) throw new Error("IndexedDbStore not open");

		/*
		 * Raw stored representation only. Decompression is centralized in
		 * LevelDbChunkStore.decodeStoredValue() — the browser batch path used
		 * to decompress here AND again in _getMany, so the same bytes were
		 * inflated twice per read.
		 */
		return new Promise<Uint8Array | string | undefined>((resolve, reject) => {
			const tx = db.transaction(this.storeName, "readonly");
			const request = tx.objectStore(this.storeName).get(key);

			request.onsuccess = () => resolve(this.normalizeValue(request.result));
			request.onerror = () =>
				reject(request.error ?? new Error("IndexedDB get failed"));
		});
	}

	async put(key: string, value: Uint8Array | string): Promise<void> {
		const db = this.db;
		if (!db) throw new Error("IndexedDbStore not open");

		const stored =
			value instanceof Uint8Array ? await compressBlob(value) : value;

		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(this.storeName, "readwrite");

			const fail = (): void => {
				reject(tx.error ?? new Error("IndexedDB put failed"));
			};

			tx.oncomplete = () => resolve();
			tx.onerror = fail;
			tx.onabort = fail;
			tx.objectStore(this.storeName).put(stored, key);
		});
	}

	batch(): IndexedDbBatch {
		const db = this.db;
		if (!db) throw new Error("IndexedDbStore not open");

		return new IndexedDbBatch(db, this.storeName);
	}

	async clear(): Promise<void> {
		const db = this.db;
		if (!db) return;

		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(this.storeName, "readwrite");

			const fail = (): void => {
				reject(tx.error ?? new Error("IndexedDB clear failed"));
			};

			tx.oncomplete = () => resolve();
			tx.onerror = fail;
			tx.onabort = fail;
			tx.objectStore(this.storeName).clear();
		});
	}

	async has(keys: string[]): Promise<Set<string>> {
		const db = this.db;
		if (!db) throw new Error("IndexedDbStore not open");

		const count = keys.length;
		if (count === 0) return new Set<string>();

		return new Promise<Set<string>>((resolve, reject) => {
			const found = new Set<string>();
			const tx = db.transaction(this.storeName, "readonly");
			const store = tx.objectStore(this.storeName);

			let pending = count;
			let settled = false;

			const fail = (): void => {
				if (settled) return;

				settled = true;
				reject(tx.error ?? new Error("IndexedDB has failed"));
			};

			tx.onerror = fail;
			tx.onabort = fail;

			for (let i = 0; i < count; i++) {
				const key = keys[i];
				const request = store.getKey(key);

				request.onsuccess = () => {
					if (request.result !== undefined) {
						found.add(key);
					}

					if (--pending === 0 && !settled) {
						settled = true;
						resolve(found);
					}
				};

				request.onerror = fail;
			}
		});
	}

	async getMany(keys: string[]): Promise<Array<Uint8Array | undefined>> {
		const db = this.db;
		if (!db) throw new Error("IndexedDbStore not open");

		const count = keys.length;
		if (count === 0) return [];

		/*
		 * Returns the COMPRESSED/RAW stored values in one result array.
		 * The caller (LevelDbChunkStore._getMany) performs the bounded
		 * decompression exactly once. String records, which are metadata,
		 * remain undefined.
		 *
		 * Use one result array instead of rawValues plus finalResults.
		 */
		const results = await new Promise<Array<Uint8Array | undefined>>(
			(resolve, reject) => {
				const values = new Array<Uint8Array | undefined>(count);
				const tx = db.transaction(this.storeName, "readonly");
				const store = tx.objectStore(this.storeName);

				let pending = count;
				let settled = false;

				const fail = (): void => {
					if (settled) return;

					settled = true;
					reject(tx.error ?? new Error("IndexedDB getMany failed"));
				};

				tx.onerror = fail;
				tx.onabort = fail;

				for (let i = 0; i < count; i++) {
					const request = store.get(keys[i]);

					request.onsuccess = () => {
						const value = request.result;

						if (value instanceof Uint8Array) {
							values[i] = value;
						} else if (value instanceof ArrayBuffer) {
							values[i] = new Uint8Array(value);
						} else if (ArrayBuffer.isView(value)) {
							values[i] = new Uint8Array(
								value.buffer,
								value.byteOffset,
								value.byteLength,
							);
						}

						if (--pending === 0 && !settled) {
							settled = true;
							resolve(values);
						}
					};

					request.onerror = fail;
				}
			},
		);

		return results;
	}

	private normalizeValue(value: unknown): Uint8Array | string | undefined {
		if (value instanceof Uint8Array) return value;
		if (value instanceof ArrayBuffer) {
			return new Uint8Array(value);
		}
		if (ArrayBuffer.isView(value)) {
			return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		}
		if (typeof value === "string") return value;
		return undefined;
	}
}

const enum IndexedDbOperationType {
	Put,
	Delete,
}

/**
 * Uses parallel arrays rather than one object per operation.
 *
 * A 256-operation batch now allocates the arrays themselves, but does not
 * allocate 256 additional `{ type, key, value, preCompressed }` objects.
 */
class IndexedDbBatch {
	private readonly types: IndexedDbOperationType[] = [];
	private readonly keys: string[] = [];
	private readonly values: Array<Uint8Array | string | undefined> = [];
	private readonly preCompressed: boolean[] = [];

	constructor(
		private readonly db: IDBDatabase,
		private readonly storeName: string,
	) {}

	put(key: string, value: Uint8Array | string, preCompressed = false): this {
		const index = this.types.length;

		this.types[index] = IndexedDbOperationType.Put;
		this.keys[index] = key;
		this.values[index] = value;
		this.preCompressed[index] = preCompressed;

		return this;
	}

	del(key: string): this {
		const index = this.types.length;

		this.types[index] = IndexedDbOperationType.Delete;
		this.keys[index] = key;

		return this;
	}

	delete(key: string): this {
		return this.del(key);
	}

	async write(): Promise<void> {
		const types = this.types;
		const keys = this.keys;
		const values = this.values;
		const preCompressed = this.preCompressed;
		const count = types.length;

		if (count === 0) return;

		/*
		 * Reuse values as the stored-value array. Compressed results replace
		 * their source references in place, avoiding a second count-sized
		 * `stored` array.
		 */
		const indexesToCompress: number[] = [];

		for (let i = 0; i < count; i++) {
			if (
				types[i] === IndexedDbOperationType.Put &&
				values[i] instanceof Uint8Array &&
				!preCompressed[i]
			) {
				indexesToCompress.push(i);
			}
		}

		if (indexesToCompress.length > 0) {
			/*
			 * ONE call for the whole batch. compressBlobs frames the raw
			 * payloads synchronously and hands the compressible ones to the
			 * codec in waves, so this replaces the old per-item compressBlob
			 * loop (and the wave helper that drove it) without changing what
			 * gets written. Results land back in `values` in place, keeping
			 * the old no-second-array property.
			 */
			const compressed = await compressBlobs(
				indexesToCompress.map((index) => values[index] as Uint8Array),
			);

			for (let k = 0; k < indexesToCompress.length; k++) {
				values[indexesToCompress[k]] = compressed[k];
			}
		}

		await new Promise<void>((resolve, reject) => {
			const tx = this.db.transaction(this.storeName, "readwrite");
			const store = tx.objectStore(this.storeName);

			const fail = (): void => {
				reject(tx.error ?? new Error("IndexedDB batch write failed"));
			};

			tx.oncomplete = () => resolve();
			tx.onerror = fail;
			tx.onabort = fail;

			for (let i = 0; i < count; i++) {
				if (types[i] === IndexedDbOperationType.Put) {
					store.put(values[i], keys[i]);
				} else {
					store.delete(keys[i]);
				}
			}
		});

		types.length = 0;
		keys.length = 0;
		values.length = 0;
		preCompressed.length = 0;
	}
}
