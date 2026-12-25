import { peekChunk } from "@/code/World/Chunk/Runtime/ChunkRegistry";
import { frameProfiler } from "../../Lib/FrameProfiler";
import { yieldToEventLoop } from "../../Lib/yieldToEventLoop";
import { Chunk } from "../../World/Chunk/Chunk";
import {
	packCoords,
	unpackChunkCoords,
} from "../../World/Chunk/DataStructures/ChunkCoords";
import { ChunkResultKind } from "../protocol/messages";
import {
	type RemoteBatchAccess,
	RemoteBatchSelector,
} from "./RemoteBatchSelector";
import type {
	RemoteChunkProvider,
	RemoteChunkResult,
} from "./RemoteChunkProvider";
import {
	REMOTE_MAX_ATTEMPTS,
	REMOTE_PARK_SWEEP_MS,
	remoteParkDelayMs,
} from "./RemoteRetryPolicy";

export type RemotePumpHost = {
	registerChunk(chunk: Chunk): void;
	queueLocalTerrain(chunk: Chunk): void;
	schedulePump(): void;
	/** Optional current-desire predicate from the streaming controller. */
	isChunkDesired?(chunk: Chunk): boolean;
};

type RemoteParkedRetry = {
	retryAtMs: number;
	tier: number;
};

type RemotePendingEntry = {
	chunk: Chunk;
	cx: number;
	cy: number;
	cz: number;
	dispatchedAtMs: number;
	providerGeneration: number;
};

function assertNever(value: never): never {
	throw new Error("Unhandled remote chunk result kind");
}

const MAX_OUTSTANDING_REMOTE = 256;
const REMOTE_BATCH_SIZE = 32;
const REMOTE_PRUNE_THRESHOLD = 1024;
const REMOTE_PRUNE_MAX_PROBES = 256;
const REMOTE_PENDING_STALE_MS = 45_000;
const REMOTE_PENDING_REAP_INTERVAL_MS = 5_000;
const REMOTE_BACKPRESSURE_RETRY_MS = 100;

export class RemoteGenerationPump {
	private remoteChunkProvider: RemoteChunkProvider | null = null;
	private remoteGenerationEnabled = false;
	private expectingRemoteProvider = false;

	/*
	 * Incremented whenever the provider changes. Every asynchronous operation
	 * captures this value so results from a previous provider or session cannot
	 * be applied to the current world.
	 */
	private providerGeneration = 0;

	private readonly remoteDeferredChunks = new Set<Chunk>();
	private readonly remoteNoBlobRetries = new Map<bigint, number>();

	private readonly remotePendingChunks = new Map<bigint, RemotePendingEntry>();

	private remoteTaskQueue: Chunk[] = [];
	private readonly remoteTaskQueueSet = new Set<Chunk>();

	private readonly remoteRetryCount = new Map<bigint, number>();
	private readonly remoteRetryParked = new Map<Chunk, RemoteParkedRetry>();

	/*
	 * Unlike the parked record, this survives release from the parked set.
	 * Therefore repeated complete retry cycles continue increasing backoff.
	 */
	private readonly remoteRetryTier = new Map<Chunk, number>();

	private readonly batchSelector = new RemoteBatchSelector<Chunk>(
		this.remoteTaskQueue,
		this.remoteTaskQueueSet,
	);
	private readonly batchAccess: RemoteBatchAccess<Chunk> = {
		isLive: (chunk) => this.isLiveRemoteRequestChunk(chunk),
		isDesired: (chunk) => this.isDesiredRemoteChunk(chunk),
		isPending: (chunk) => this.remotePendingChunks.has(chunk.id),
		release: (chunk) => {
			chunk.isTerrainScheduled = false;
		},
	};

	private selectMsTotal = 0;
	private selectProbesTotal = 0;
	private selectCycles = 0;
	private lastSelectProbes = 0;

	private remoteRetryParkTimer: ReturnType<typeof setTimeout> | null = null;
	private remotePumpScheduled = false;
	private remoteBackpressureTimer: ReturnType<typeof setTimeout> | null = null;
	private remotePendingReapTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly pendingRemoteChunks = new Set<Chunk>();
	private pendingRemeshScheduled = false;

	/*
	 * Instance-local scratch reused by flushPendingRemoteChunkRemesh(). Kept
	 * per-instance so multiple pump instances never share mutable state.
	 */
	private readonly remeshDedupScratch = new Set<number>();
	private readonly remeshQueryChunks: Chunk[] = [];

	constructor(private readonly host: RemotePumpHost) {}

	isRemoteGenerationEnabled(): boolean {
		return this.remoteGenerationEnabled;
	}

	isActive(): boolean {
		return this.remoteGenerationEnabled && this.remoteChunkProvider !== null;
	}

	isExpectingProvider(): boolean {
		return this.expectingRemoteProvider;
	}

	isChunkInRemotePipeline(chunk: Chunk): boolean {
		return (
			this.remoteTaskQueueSet.has(chunk) ||
			this.remoteDeferredChunks.has(chunk) ||
			this.remoteRetryParked.has(chunk) ||
			this.remotePendingChunks.has(chunk.id)
		);
	}

	getRemotePipelineStats(): {
		enabled: boolean;
		taskQueueLength: number;
		pendingCount: number;
		pendingCap: number;
		parkedCount: number;
		selectMsTotal: number;
		selectProbesTotal: number;
		selectCycles: number;
	} {
		return {
			enabled: this.remoteGenerationEnabled,
			taskQueueLength: this.remoteTaskQueueSet.size,
			pendingCount: this.remotePendingChunks.size,
			pendingCap: MAX_OUTSTANDING_REMOTE,
			parkedCount: this.remoteRetryParked.size,
			selectMsTotal: this.selectMsTotal,
			selectProbesTotal: this.selectProbesTotal,
			selectCycles: this.selectCycles,
		};
	}

	enqueueRemoteGeneration(chunk: Chunk, _deferLighting = true): void {
		if (!this.isLiveDesiredChunk(chunk) || chunk.isLoaded) {
			chunk.isTerrainScheduled = false;
			return;
		}

		const key = chunk.id;

		if (
			this.remotePendingChunks.has(key) ||
			this.remoteTaskQueueSet.has(chunk) ||
			this.remoteRetryParked.has(chunk)
		) {
			return;
		}

		this.remoteTaskQueue.push(chunk);
		this.remoteTaskQueueSet.add(chunk);
		chunk.isTerrainScheduled = true;
	}

	deferChunkForRemote(chunk: Chunk): void {
		if (!chunk || chunk.isBoatChunk) return;

		this.remoteDeferredChunks.add(chunk);
		chunk.isTerrainScheduled = true;
	}

	private rearmDeferredRemoteChunk(
		chunk: Chunk,
		tier = this.remoteRetryTier.get(chunk) ?? 0,
	): void {
		if (!this.isLiveRemoteRequestChunk(chunk) || chunk.isLoaded) {
			this.clearChunkRetryState(chunk);
			chunk.isTerrainScheduled = false;
			return;
		}

		const nextTier = tier + 1;

		this.remoteRetryTier.set(chunk, nextTier);
		this.remoteRetryParked.set(chunk, {
			retryAtMs: performance.now() + remoteParkDelayMs(tier),
			tier: nextTier,
		});

		chunk.isTerrainScheduled = true;
		this.rearmDeferredRemoteChunkSweepTimer();
	}

	private sweepDeferredRemoteChunks(): void {
		if (this.remoteRetryParked.size === 0) return;

		const now = performance.now();
		let released = 0;

		for (const [chunk, parked] of this.remoteRetryParked) {
			if (now < parked.retryAtMs) continue;

			this.remoteRetryParked.delete(chunk);

			if (!this.isLiveRemoteRequestChunk(chunk) || chunk.isLoaded) {
				this.clearChunkRetryState(chunk);
				chunk.isTerrainScheduled = false;
				continue;
			}

			this.remoteDeferredChunks.delete(chunk);

			if (this.remotePendingChunks.size >= MAX_OUTSTANDING_REMOTE) {
				this.rearmDeferredRemoteChunk(chunk, parked.tier);
				continue;
			}

			this.enqueueRemoteGeneration(chunk);
			released++;
		}

		if (released > 0) {
			this.pumpRemoteGeneration();
		}

		if (this.remoteRetryParked.size > 0) {
			this.rearmDeferredRemoteChunkSweepTimer();
		}
	}

	private rearmDeferredRemoteChunkSweepTimer(): void {
		if (this.remoteRetryParkTimer !== null) return;

		this.remoteRetryParkTimer = setTimeout(() => {
			this.remoteRetryParkTimer = null;
			this.sweepDeferredRemoteChunks();
		}, REMOTE_PARK_SWEEP_MS);
	}

	private clearDeferredRemoteChunkRetries(): void {
		this.remoteRetryParked.clear();
		this.remoteRetryTier.clear();

		if (this.remoteRetryParkTimer !== null) {
			clearTimeout(this.remoteRetryParkTimer);
			this.remoteRetryParkTimer = null;
		}
	}

	private clearChunkRetryState(chunk: Chunk): void {
		this.remoteRetryParked.delete(chunk);
		this.remoteRetryTier.delete(chunk);
		this.remoteRetryCount.delete(chunk.id);
	}

	private reapStaleRemotePending(): void {
		const pending = this.remotePendingChunks;

		if (pending.size === 0) return;

		const nowMs = performance.now();
		let reaped = 0;

		for (const [key, entry] of pending) {
			if (nowMs - entry.dispatchedAtMs <= REMOTE_PENDING_STALE_MS) {
				continue;
			}

			if (
				this.handleRemoteGenError(
					new Error("Remote request stalled (no settlement)"),
					entry.chunk,
					key,
					entry,
					false,
				)
			) {
				reaped++;
			}
		}

		if (reaped > 0) {
			console.warn(
				`[RemoteGen] reaped ${reaped} remote request(s) stuck pending for >${REMOTE_PENDING_STALE_MS / 1000}s; retrying them.`,
			);

			this.pumpRemoteGeneration();
		}

		if (pending.size > 0) {
			this.scheduleRemotePendingReap();
		}
	}

	private scheduleRemotePendingReap(): void {
		if (this.remotePendingReapTimer !== null) return;

		this.remotePendingReapTimer = setTimeout(() => {
			this.remotePendingReapTimer = null;
			this.reapStaleRemotePending();
		}, REMOTE_PENDING_REAP_INTERVAL_MS);
	}

	private cancelRemotePendingReap(): void {
		if (this.remotePendingReapTimer === null) return;

		clearTimeout(this.remotePendingReapTimer);
		this.remotePendingReapTimer = null;
	}

	enableRemoteMode(): void {
		this.expectingRemoteProvider = true;
	}

	disableRemoteMode(): void {
		this.expectingRemoteProvider = false;

		for (const chunk of this.remoteDeferredChunks) {
			chunk.isTerrainScheduled = false;
		}

		this.remoteDeferredChunks.clear();
		this.clearDeferredRemoteChunkRetries();
	}

	hasRemoteChunksQueued(): boolean {
		return this.remoteTaskQueueSet.size > 0;
	}

	pumpRemoteGeneration(): void {
		const provider = this.remoteChunkProvider;

		if (provider === null || this.remotePumpScheduled) return;

		const available = MAX_OUTSTANDING_REMOTE - this.remotePendingChunks.size;

		if (available <= 0) {
			this.scheduleBackpressureRetry();
			return;
		}

		this.cancelBackpressureRetry();

		const selectStart = performance.now();

		/*
		 * Bounded rolling prune first: during a fast flight the queue can
		 * accumulate thousands of chunks the player has already left behind.
		 * Their Chunk objects stay in the registry until the unload queue
		 * drains, so without a desire check they would occupy the 256
		 * outstanding-request slots and be generated for nothing.
		 */
		let probes = 0;
		const queued = this.remoteTaskQueue.length;

		if (queued > REMOTE_PRUNE_THRESHOLD) {
			const budget = Math.min(
				REMOTE_PRUNE_MAX_PROBES,
				Math.max(32, queued >> 6),
			);
			this.batchSelector.pruneStale(budget, this.batchAccess);
			probes += this.batchSelector.lastProbes;
		}

		const toCheck = this.batchSelector.select(
			Math.min(REMOTE_BATCH_SIZE, available),
			this.batchAccess,
		);
		probes += this.batchSelector.lastProbes;

		this.selectMsTotal += performance.now() - selectStart;
		this.selectProbesTotal += probes;
		this.selectCycles++;

		if (toCheck.length === 0) return;

		this.remotePumpScheduled = true;
		const generation = this.providerGeneration;

		const finish = (): void => {
			/*
			 * Never allow work selected for an earlier provider/session to be
			 * dispatched through the current provider.
			 */
			if (
				generation !== this.providerGeneration ||
				provider !== this.remoteChunkProvider
			) {
				// setRemoteChunkProvider() already reset remotePumpScheduled. A new
				// cycle may own it now, so it must not be cleared here.
				for (let i = 0; i < toCheck.length; i++) {
					this.requeueRemoteChunk(toCheck[i], false);
				}

				if (this.remoteChunkProvider !== null) {
					this.pumpRemoteGeneration();
				}

				return;
			}

			this.finishRemotePumpCycle(toCheck);
		};

		let cacheRequest: unknown;

		try {
			cacheRequest = provider.getCachedChunks(toCheck);
		} catch {
			finish();
			return;
		}

		/*
		 * Avoid Promise.resolve(): PromiseLike assimilation already happens
		 * through then(), and cache warming remains advisory.
		 */
		if (this.isPromiseLike<unknown>(cacheRequest)) {
			void cacheRequest.then(finish, finish);
		} else {
			/*
			 * Preserve the existing behavior for synchronous or invalid cache
			 * warmers: continue with the actual remote requests.
			 */
			finish();
		}
	}

	setRemoteChunkProvider(provider: RemoteChunkProvider | null): void {
		const previousProvider = this.remoteChunkProvider;

		if (provider === previousProvider) {
			return;
		}

		/*
		 * Invalidate all callbacks belonging to the previous provider.
		 */
		this.providerGeneration++;

		this.cancelRemotePendingReap();
		this.cancelBackpressureRetry();

		/*
		 * Clear flags before rebuilding the queue. Keeping the old queue/set here
		 * can prevent chunks from being enqueued for the replacement provider.
		 */
		this.releaseRemoteScheduledFlags();

		this.remotePendingChunks.clear();
		this.remoteRetryCount.clear();
		this.remoteNoBlobRetries.clear();

		this.batchSelector.reset();

		this.remotePumpScheduled = false;
		this.remoteChunkProvider = provider;
		this.remoteGenerationEnabled = provider !== null;
		this.expectingRemoteProvider = provider !== null;

		if (provider === null) {
			this.remoteDeferredChunks.clear();
			this.clearDeferredRemoteChunkRetries();

			this.pendingRemoteChunks.clear();
			this.pendingRemeshScheduled = false;

			console.log("[RemoteGen] setRemoteChunkProvider enabled=false");
			return;
		}

		let flushed = 0;

		for (const chunk of this.remoteDeferredChunks) {
			this.remoteRetryParked.delete(chunk);

			if (this.requeueRemoteChunk(chunk, false)) {
				flushed++;
			}
		}

		this.remoteDeferredChunks.clear();
		this.clearDeferredRemoteChunkRetries();

		let requeued = 0;

		for (const chunk of Chunk.chunkInstances.values()) {
			if (chunk.isBoatChunk) continue;

			/*
			 * Preserve the existing authoritative replacement behavior:
			 * loaded chunks and chunks with voxel data may be refreshed remotely.
			 */
			if (!chunk.isLoaded && !chunk.hasVoxelData) continue;

			if (this.requeueRemoteChunk(chunk, false)) {
				requeued++;
			}
		}

		if (this.remoteTaskQueueSet.size > 0) {
			this.pumpRemoteGeneration();
		}

		console.log(
			"[RemoteGen] setRemoteChunkProvider enabled=true " +
				`(requeued ${requeued} loaded chunks, ` +
				`flushed ${flushed} deferred)`,
		);
	}

	private scheduleBackpressureRetry(): void {
		if (this.remoteBackpressureTimer !== null) return;

		this.remoteBackpressureTimer = setTimeout(() => {
			this.remoteBackpressureTimer = null;
			this.pumpRemoteGeneration();
		}, REMOTE_BACKPRESSURE_RETRY_MS);
	}

	private cancelBackpressureRetry(): void {
		if (this.remoteBackpressureTimer === null) return;

		clearTimeout(this.remoteBackpressureTimer);
		this.remoteBackpressureTimer = null;
	}

	private isLiveRemoteRequestChunk(chunk: Chunk | undefined): boolean {
		return (
			chunk !== undefined &&
			!chunk.isBoatChunk &&
			// peekChunk, not getChunkFast: this is a scan over the request
			// queue probing mostly-dead coordinates. getChunkFast would
			// evict/write a cache slot (incl. Map ops in writeFastSlot) per
			// probe and flush entries hot paths depend on.
			peekChunk(chunk.chunkX, chunk.chunkY, chunk.chunkZ) === chunk
		);
	}

	private isDesiredRemoteChunk(chunk: Chunk | undefined): boolean {
		return (
			chunk !== undefined &&
			(this.host.isChunkDesired === undefined ||
				this.host.isChunkDesired(chunk))
		);
	}

	private isLiveDesiredChunk(chunk: Chunk | undefined): boolean {
		return (
			this.isLiveRemoteRequestChunk(chunk) && this.isDesiredRemoteChunk(chunk)
		);
	}

	private finishRemotePumpCycle(toCheck: Chunk[]): void {
		this.remotePumpScheduled = false;

		if (this.remoteChunkProvider === null) {
			for (let i = 0; i < toCheck.length; i++) {
				toCheck[i].isTerrainScheduled = false;
			}
			return;
		}

		const available = MAX_OUTSTANDING_REMOTE - this.remotePendingChunks.size;

		if (available <= 0) {
			for (let i = 0; i < toCheck.length; i++) {
				this.requeueRemoteChunk(toCheck[i], false);
			}

			this.scheduleBackpressureRetry();
			return;
		}

		const toRequest: Chunk[] = [];

		for (let i = 0; i < toCheck.length; i++) {
			const chunk = toCheck[i];

			if (!this.isLiveDesiredChunk(chunk) || chunk.isLoaded) {
				chunk.isTerrainScheduled = false;
				continue;
			}

			/*
			 * Count accepted requests rather than source-array positions. Invalid
			 * entries therefore do not consume remote capacity.
			 */
			if (toRequest.length >= available) {
				this.requeueRemoteChunk(chunk, false);
				continue;
			}

			chunk.isTerrainScheduled = true;
			toRequest.push(chunk);
		}

		this.dispatchRemoteRequests(toRequest);
		this.scheduleRemotePumpContinuation();
	}

	private requeueRemoteChunk(chunk: Chunk, front: boolean): boolean {
		if (!this.isLiveRemoteRequestChunk(chunk) || chunk.isLoaded) {
			chunk.isTerrainScheduled = false;
			return false;
		}

		const key = chunk.id;

		if (
			this.remotePendingChunks.has(key) ||
			this.remoteTaskQueueSet.has(chunk) ||
			this.remoteRetryParked.has(chunk)
		) {
			return false;
		}

		if (front) {
			this.batchSelector.pushFront(chunk);
		} else {
			this.remoteTaskQueue.push(chunk);
			this.remoteTaskQueueSet.add(chunk);
		}

		chunk.isTerrainScheduled = true;
		return true;
	}

	private scheduleRemotePumpContinuation(): void {
		if (this.remoteTaskQueueSet.size === 0) return;
		if (this.remotePumpScheduled) return;

		this.remotePumpScheduled = true;

		void yieldToEventLoop().then(() => {
			this.remotePumpScheduled = false;

			frameProfiler.measureOffFrame("remotePump", () =>
				this.pumpRemoteGeneration(),
			);
		});
	}

	private dispatchRemoteRequests(toRequest: Chunk[]): void {
		const provider = this.remoteChunkProvider;

		if (provider === null || toRequest.length === 0) {
			return;
		}

		const generation = this.providerGeneration;
		const pending = this.remotePendingChunks;
		const dispatchedAtMs = performance.now();
		const available = MAX_OUTSTANDING_REMOTE - pending.size;

		if (available <= 0) {
			for (let i = 0; i < toRequest.length; i++) {
				this.requeueRemoteChunk(toRequest[i], false);
			}

			this.scheduleBackpressureRetry();
			return;
		}

		const coords: Array<{
			cx: number;
			cy: number;
			cz: number;
		}> = [];
		const chunks: Chunk[] = [];
		const keys: bigint[] = [];
		const entries: RemotePendingEntry[] = [];

		for (let i = 0; i < toRequest.length; i++) {
			const chunk = toRequest[i];

			if (!this.isLiveDesiredChunk(chunk) || chunk.isLoaded) {
				chunk.isTerrainScheduled = false;
				continue;
			}

			const key = chunk.id;

			if (pending.has(key)) {
				chunk.isTerrainScheduled = false;
				continue;
			}

			if (chunks.length >= available) {
				this.requeueRemoteChunk(chunk, false);
				continue;
			}

			const entry: RemotePendingEntry = {
				chunk,
				cx: chunk.chunkX,
				cy: chunk.chunkY,
				cz: chunk.chunkZ,
				dispatchedAtMs,
				providerGeneration: generation,
			};

			pending.set(key, entry);
			chunks.push(chunk);
			keys.push(key);
			entries.push(entry);
			coords.push({
				cx: chunk.chunkX,
				cy: chunk.chunkY,
				cz: chunk.chunkZ,
			});
		}

		if (chunks.length === 0) return;

		this.scheduleRemotePendingReap();

		if (chunks.length === 1) {
			let request: unknown;

			try {
				request = provider.requestChunk(
					coords[0].cx,
					coords[0].cy,
					coords[0].cz,
				);
			} catch (error) {
				this.handleRemoteGenError(
					this.normalizeError(error),
					chunks[0],
					keys[0],
					entries[0],
				);
				return;
			}

			if (!this.isPromiseLike<RemoteChunkResult>(request)) {
				this.handleRemoteGenError(
					new Error("Remote provider returned an invalid chunk promise"),
					chunks[0],
					keys[0],
					entries[0],
				);
				return;
			}

			void Promise.resolve(request).then(
				(result) => this.handleRemoteChunkData(result, keys[0], entries[0]),
				(error: unknown) =>
					this.handleRemoteGenError(
						this.normalizeError(error),
						chunks[0],
						keys[0],
						entries[0],
					),
			);

			return;
		}

		let promises: unknown;

		try {
			promises = provider.requestChunkBatch(coords);
		} catch (error) {
			const normalized = this.normalizeError(error);

			for (let i = 0; i < chunks.length; i++) {
				this.handleRemoteGenError(
					normalized,
					chunks[i],
					keys[i],
					entries[i],
					false,
				);
			}

			this.pumpRemoteGeneration();
			return;
		}

		if (!Array.isArray(promises)) {
			const error = new Error(
				"Remote provider returned an invalid batch response",
			);

			for (let i = 0; i < chunks.length; i++) {
				this.handleRemoteGenError(error, chunks[i], keys[i], entries[i], false);
			}

			this.pumpRemoteGeneration();
			return;
		}

		const requestCount = chunks.length;
		const promiseCount = promises.length;
		const matchedCount = Math.min(requestCount, promiseCount);

		for (let i = 0; i < matchedCount; i++) {
			const request = promises[i];

			if (!this.isPromiseLike<RemoteChunkResult>(request)) {
				this.handleRemoteGenError(
					new Error(
						`Remote provider returned an invalid promise ` +
							`at batch index ${i}`,
					),
					chunks[i],
					keys[i],
					entries[i],
					false,
				);
				continue;
			}

			void Promise.resolve(request).then(
				(result) => this.handleRemoteChunkData(result, keys[i], entries[i]),
				(error: unknown) =>
					this.handleRemoteGenError(
						this.normalizeError(error),
						chunks[i],
						keys[i],
						entries[i],
					),
			);
		}

		if (promiseCount < requestCount) {
			const error = new Error(
				`Remote provider returned ${promiseCount} promises ` +
					`for ${requestCount} chunk requests`,
			);

			for (let i = promiseCount; i < requestCount; i++) {
				this.handleRemoteGenError(error, chunks[i], keys[i], entries[i], false);
			}
		}

		/*
		 * Observe unmatched promises so an extra rejected provider promise does
		 * not create an unhandled rejection.
		 */
		for (let i = requestCount; i < promiseCount; i++) {
			const extra = promises[i];

			if (!this.isPromiseLike<RemoteChunkResult>(extra)) {
				console.warn(
					`[RemoteGen] Ignoring invalid extra batch promise at index ${i}`,
				);
				continue;
			}

			void Promise.resolve(extra).catch((error: unknown) => {
				console.warn(
					`[RemoteGen] Unmatched extra batch request ${i} failed:`,
					error,
				);
			});
		}

		if (pending.size < MAX_OUTSTANDING_REMOTE) {
			this.pumpRemoteGeneration();
		}
	}

	private normalizeError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}

	private isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
		return (
			value !== null &&
			(typeof value === "object" || typeof value === "function") &&
			typeof (value as PromiseLike<T>).then === "function"
		);
	}

	private handleRemoteGenError(
		err: Error,
		chunk: Chunk,
		key: bigint,
		expectedEntry?: RemotePendingEntry,
		pumpAfter = true,
	): boolean {
		const currentEntry = this.remotePendingChunks.get(key);

		if (expectedEntry !== undefined && currentEntry !== expectedEntry) {
			return false;
		}

		if (
			expectedEntry !== undefined &&
			expectedEntry.providerGeneration !== this.providerGeneration
		) {
			if (currentEntry === expectedEntry) {
				this.remotePendingChunks.delete(key);
			}

			chunk.isTerrainScheduled = false;

			if (pumpAfter) this.pumpRemoteGeneration();
			return false;
		}

		if (currentEntry !== undefined) {
			this.remotePendingChunks.delete(key);
		}

		if (!this.isLiveRemoteRequestChunk(chunk)) {
			this.remoteRetryCount.delete(key);
			this.remoteRetryTier.delete(chunk);
			chunk.isTerrainScheduled = false;

			if (pumpAfter) this.pumpRemoteGeneration();
			return true;
		}

		chunk.isTerrainScheduled = false;

		const retries = (this.remoteRetryCount.get(key) ?? 0) + 1;

		if (retries >= REMOTE_MAX_ATTEMPTS) {
			this.remoteRetryCount.delete(key);

			console.error(
				`[RemoteGen] GIVING UP on ${key} after ` + `${retries} attempts:`,
				err,
			);

			if (!chunk.isLoaded) {
				this.remoteDeferredChunks.add(chunk);
				this.rearmDeferredRemoteChunk(chunk);
			}

			if (pumpAfter) this.pumpRemoteGeneration();
			return true;
		}

		this.remoteRetryCount.set(key, retries);

		console.warn(
			`[RemoteGen] request FAILED ${key} ` +
				`(attempt ${retries}/${REMOTE_MAX_ATTEMPTS}):`,
			err,
		);

		this.requeueRemoteChunk(chunk, false);

		if (pumpAfter) this.pumpRemoteGeneration();
		return true;
	}

	private releaseRemoteScheduledFlags(): void {
		for (const chunk of this.remoteDeferredChunks) {
			chunk.isTerrainScheduled = false;
		}

		for (const chunk of this.remoteTaskQueueSet) {
			chunk.isTerrainScheduled = false;
		}

		for (const entry of this.remotePendingChunks.values()) {
			entry.chunk.isTerrainScheduled = false;
		}

		for (const chunk of this.remoteRetryParked.keys()) {
			chunk.isTerrainScheduled = false;
		}
	}

	private handleRemoteChunkData(
		result: RemoteChunkResult,
		expectedKey: bigint,
		expectedEntry: RemotePendingEntry,
	): void {
		if (expectedEntry.providerGeneration !== this.providerGeneration) {
			return;
		}

		// Compare numbers so the success path does not allocate a BigInt key.
		if (
			result.chunkX !== expectedEntry.cx ||
			result.chunkY !== expectedEntry.cy ||
			result.chunkZ !== expectedEntry.cz
		) {
			const resultKey = packCoords(result.chunkX, result.chunkY, result.chunkZ);
			const got = unpackChunkCoords(resultKey);
			const want = unpackChunkCoords(expectedKey);

			this.handleRemoteGenError(
				new Error(
					"Remote provider returned coordinates for " +
						`${resultKey} (${got.x},${got.y},${got.z}) ` +
						`while request ${expectedKey} ` +
						`(${want.x},${want.y},${want.z}) was pending`,
				),
				expectedEntry.chunk,
				expectedKey,
				expectedEntry,
			);

			return;
		}

		if (this.remotePendingChunks.get(expectedKey) !== expectedEntry) {
			return;
		}

		this.remotePendingChunks.delete(expectedKey);
		this.remoteRetryCount.delete(expectedKey);

		const chunk = expectedEntry.chunk;

		if (
			!this.isLiveRemoteRequestChunk(chunk) ||
			chunk.chunkX !== result.chunkX ||
			chunk.chunkY !== result.chunkY ||
			chunk.chunkZ !== result.chunkZ
		) {
			chunk.isTerrainScheduled = false;
			this.pumpRemoteGeneration();
			return;
		}

		this.remoteRetryTier.delete(chunk);
		this.remoteRetryParked.delete(chunk);
		this.remoteDeferredChunks.delete(chunk);

		switch (result.kind) {
			case ChunkResultKind.Data: {
				this.remoteNoBlobRetries.delete(expectedKey);

				chunk.loadFromStorage(
					result.blocks,
					result.palette ?? null,
					result.isUniform,
					result.uniformBlockId,
					result.light,
					false,
				);

				chunk.isModified = true;
				this.queueRemoteChunkRemesh(chunk);
				this.pumpRemoteGeneration();
				return;
			}

			case ChunkResultKind.Unchanged: {
				if (chunk.hasVoxelData) {
					chunk.isLoaded = true;
					chunk.isModified = true;

					this.host.registerChunk(chunk);
					this.queueRemoteChunkRemesh(chunk);
					this.pumpRemoteGeneration();
					return;
				}

				const provider = this.remoteChunkProvider;
				const generation = this.providerGeneration;

				if (provider === null) {
					chunk.isTerrainScheduled = false;
					this.pumpRemoteGeneration();
					return;
				}

				let cachedRequest: unknown;

				try {
					cachedRequest = provider.getCachedChunk(
						chunk.chunkX,
						chunk.chunkY,
						chunk.chunkZ,
					);
				} catch (error) {
					if (
						generation !== this.providerGeneration ||
						provider !== this.remoteChunkProvider
					) {
						return;
					}

					console.warn(
						`[RemoteGen] cached-blob read threw for ${expectedKey}; ` +
							"re-requesting from server:",
						error,
					);

					this.requeueRemoteChunk(chunk, true);
					this.pumpRemoteGeneration();
					return;
				}

				if (
					!this.isPromiseLike<
						Awaited<ReturnType<RemoteChunkProvider["getCachedChunk"]>>
					>(cachedRequest)
				) {
					console.warn(
						`[RemoteGen] cached-blob reader returned an invalid promise ` +
							`for ${expectedKey}; re-requesting from server`,
					);

					this.requeueRemoteChunk(chunk, true);
					this.pumpRemoteGeneration();
					return;
				}

				void Promise.resolve(cachedRequest)
					.then((cached) => {
						if (
							generation !== this.providerGeneration ||
							provider !== this.remoteChunkProvider
						) {
							return;
						}

						if (!this.isLiveRemoteRequestChunk(chunk)) {
							chunk.isTerrainScheduled = false;
							return;
						}

						if (cached !== null && cached !== undefined) {
							chunk.loadFromStorage(
								cached.blocks,
								cached.palette ?? null,
								cached.isUniform,
								cached.uniformBlockId,
								cached.light,
								false,
							);

							chunk.isModified = true;
							this.remoteNoBlobRetries.delete(expectedKey);
							this.queueRemoteChunkRemesh(chunk);
							return;
						}

						const retries = this.remoteNoBlobRetries.get(expectedKey) ?? 0;

						if (result.version === 0) {
							this.remoteNoBlobRetries.delete(expectedKey);
							chunk.isTerrainScheduled = false;
							this.host.queueLocalTerrain(chunk);
							return;
						}

						if (retries < 1) {
							this.remoteNoBlobRetries.set(expectedKey, retries + 1);

							this.requeueRemoteChunk(chunk, true);
							return;
						}

						this.remoteNoBlobRetries.delete(expectedKey);
						chunk.isTerrainScheduled = false;
						this.host.queueLocalTerrain(chunk);
					})
					.catch((error: unknown) => {
						if (
							generation !== this.providerGeneration ||
							provider !== this.remoteChunkProvider
						) {
							return;
						}

						console.warn(
							`[RemoteGen] cached-blob read failed for ${expectedKey}; ` +
								"re-requesting from server:",
							error,
						);

						this.requeueRemoteChunk(chunk, true);
					})
					.finally(() => {
						if (
							generation === this.providerGeneration &&
							provider === this.remoteChunkProvider
						) {
							this.pumpRemoteGeneration();
						}
					});

				return;
			}

			default:
				assertNever(result);
		}
	}

	private flushPendingRemoteChunkRemesh(): void {
		this.pendingRemeshScheduled = false;

		const pending = this.pendingRemoteChunks;
		if (pending.size === 0) return;

		const chunks = this.remeshQueryChunks;
		const seen = this.remeshDedupScratch;

		chunks.length = 0;
		seen.clear();

		for (const chunk of pending) {
			chunks.push(chunk);
		}

		pending.clear();

		for (let i = 0; i < chunks.length; i++) {
			const chunk = chunks[i];

			if (
				!this.isLiveRemoteRequestChunk(chunk) ||
				(!chunk.isLoaded && !chunk.hasVoxelData)
			) {
				continue;
			}

			this.scheduleRemeshOnce(chunk, true, true, seen);

			this.scheduleNeighborRemesh(chunk.getNeighbor(-1, 0, 0), seen);
			this.scheduleNeighborRemesh(chunk.getNeighbor(0, 0, -1), seen);
			this.scheduleNeighborRemesh(chunk.getNeighbor(0, -1, 0), seen);
			this.scheduleNeighborRemesh(chunk.getNeighbor(1, 0, 0), seen);
			this.scheduleNeighborRemesh(chunk.getNeighbor(0, 0, 1), seen);
			this.scheduleNeighborRemesh(chunk.getNeighbor(0, 1, 0), seen);
		}

		chunks.length = 0;
		seen.clear();

		this.host.schedulePump();
	}

	private scheduleRemeshOnce(
		chunk: Chunk,
		immediate: boolean,
		fullDetail: boolean,
		seen: Set<number>,
	): void {
		if (seen.has(chunk.numericId)) return;

		seen.add(chunk.numericId);
		chunk.scheduleRemesh(immediate, fullDetail);
	}

	private scheduleNeighborRemesh(
		chunk: Chunk | null | undefined,
		seen: Set<number>,
	): void {
		if (!chunk || seen.has(chunk.numericId)) return;

		seen.add(chunk.numericId);
		chunk.scheduleRemesh(true, chunk.lodLevel === 0);
	}

	private queueRemoteChunkRemesh(chunk: Chunk): void {
		this.pendingRemoteChunks.add(chunk);

		if (this.pendingRemeshScheduled) return;

		this.pendingRemeshScheduled = true;

		requestAnimationFrame(() => {
			this.flushPendingRemoteChunkRemesh();
		});
	}

	onChunkDisposed(chunk: Chunk, remoteKey: bigint): void {
		this.remoteDeferredChunks.delete(chunk);
		this.remoteRetryParked.delete(chunk);
		this.remoteRetryTier.delete(chunk);

		this.remoteTaskQueueSet.delete(chunk);

		const pendingEntry = this.remotePendingChunks.get(remoteKey);

		if (pendingEntry?.chunk === chunk) {
			this.remotePendingChunks.delete(remoteKey);
		}

		this.remoteRetryCount.delete(remoteKey);
		this.remoteNoBlobRetries.delete(remoteKey);
		this.pendingRemoteChunks.delete(chunk);

		chunk.isTerrainScheduled = false;

		/*
		 * Disposal may have released a pending slot. Coalesce into one deferred
		 * pump: unloading disposes many chunks in a row, and pumping inside each
		 * dispose hook repeats the prune/select work and re-enters the pipeline.
		 */
		if (
			this.remoteChunkProvider !== null &&
			this.remotePendingChunks.size < MAX_OUTSTANDING_REMOTE
		) {
			this.scheduleRemotePumpContinuation();
		}
	}
}
