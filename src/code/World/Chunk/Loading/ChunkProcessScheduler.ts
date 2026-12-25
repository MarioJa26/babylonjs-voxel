import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { FRAME_WORK_BUDGET, FrameWorkKind } from "@/code/Lib/FrameWorkBudget";
import { type SavedChunkData, WorldStorage } from "../../Core/WorldStorage";
import { deserializeVoxelDataShared } from "../../Storage/VoxelSerializer";
import { Chunk } from "../Chunk";
import {
	ChunkLifecycle,
	getChunkLifecycleQueries,
	ResidencyState,
} from "./ChunkLifecycle";
import type { QueuedChunkRequest } from "./ChunkStreamingController";
import { type InFlightProcessState, ProcessStage } from "./ChunkTypes";

const PROCESS_STAGE_NAMES: readonly string[] = [
	"Start",
	"PrepareUnloadBatch",
	"SaveUnloadBatch",
	"DisposeUnloadBatch",
	"PrepareLoadBatch",
	"LoadFromStorage",
	"ApplyLoadedChunks",
	"LoadHydrationData",
	"ApplyHydration",
	"ScheduleGeneration",
	"Finalize",
];

export interface ChunkProcessSchedulerAdapter {
	getLoadQueue(): QueuedChunkRequest[];
	getUnloadQueueSet(): Set<Chunk>;
	ensureLoadQueueSorted?(): void;

	getLoadBatchSize(): number;
	getUnloadBatchSize(): number;
	getProcessFrameBudgetMs(): number;

	getDesiredState(numericId: number): number | undefined;

	markPotentialOrphan(chunk: Chunk): void;

	unloadChunkBoundEntitiesForChunk(chunk: Chunk): Promise<void>;
	hasChunkBoundEntities?(chunk: Chunk): boolean;
	storageReadsEnabled(): boolean;

	applyLoadedChunkFromSavedData(
		state: InFlightProcessState,
		request: QueuedChunkRequest,
		savedData: SavedChunkData,
	): void;

	applyHydratedChunkFromSavedData(
		chunk: Chunk,
		savedData: SavedChunkData,
	): void;

	scheduleTerrainGenerationBatch(chunks: readonly Chunk[]): void;

	updateSliceDebugStats(state: InFlightProcessState): void;
	finalizeProcessState(state: InFlightProcessState): void;

	onQueueSnapshotChanged?(): void;
	onIdleTick?(): void;
	onLoadRequestsDequeued?(requests: ReadonlyArray<QueuedChunkRequest>): void;
	onLoadRequestsRecovered?(requests: ReadonlyArray<QueuedChunkRequest>): void;
	onLoadRequestsAbandoned?(requests: ReadonlyArray<QueuedChunkRequest>): void;
	recycleQueuedRequests?(requests: ReadonlyArray<QueuedChunkRequest>): void;
	onProcessError?(error: unknown): void;
}

export class ChunkProcessScheduler {
	private static readonly IO_TIMEOUT_MS = 8000;

	private readonly _ioTimedOut = { count: 0 };

	private async withIoTimeout<T>(
		label: string,
		promise: Promise<T>,
	): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;

		const timeoutPromise = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				this._ioTimedOut.count++;

				console.error(
					`[ChunkProcessScheduler] ${label} did not settle within ` +
						`${ChunkProcessScheduler.IO_TIMEOUT_MS}ms. The operation ` +
						`was abandoned so chunk streaming can continue ` +
						`(occurrence ${this._ioTimedOut.count}).`,
				);

				reject(new Error(`${label} timed out`));
			}, ChunkProcessScheduler.IO_TIMEOUT_MS);
		});

		try {
			return await Promise.race([promise, timeoutPromise]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	public getIoTimeoutCount(): number {
		return this._ioTimedOut.count;
	}

	public getHydrationRecycledDropCount(): number {
		return this._totalHydrationRecycledDrops;
	}

	private isProcessing = false;
	private inFlightProcessState: InFlightProcessState | null = null;
	private _totalHydrationRecycledDrops = 0;
	private readonly _state: InFlightProcessState =
		this.createReusableProcessState();
	private processContinuationScheduled = false;

	private _saveScratch: Chunk[] = [];
	private _nearIdScratch: bigint[] = [];
	private _farIdScratch: bigint[] = [];
	private readonly _recoveredRequests: QueuedChunkRequest[] = [];

	private readonly _notificationRequests: QueuedChunkRequest[] = [];

	private _offFrameStart = 0;
	private _offFrameMs = 0;

	private preferLoadNext = false;
	private unloadRetryAfterMs = 0;

	public onContinuationSlice: (() => void) | null = null;

	public constructor(private readonly adapter: ChunkProcessSchedulerAdapter) {}

	public get processing(): boolean {
		return this.isProcessing;
	}

	public isChunkInUnloadBatch(chunk: Chunk): boolean {
		const s = this.inFlightProcessState;
		if (s === null) return false;

		const slot = chunk.unloadBatchSlot;
		if (slot === 0) return false;
		const index = slot - 1;
		return index >= s.unloadBatchIndex && s.unloadBatch[index] === chunk;
	}

	public get currentStageName(): string {
		const stage = this.inFlightProcessState?.stage;
		if (stage === undefined) return "Idle";
		return PROCESS_STAGE_NAMES[stage] ?? `Stage(${String(stage)})`;
	}

	public get inFlightProgress(): string {
		const s = this.inFlightProcessState;
		if (!s) return "-";
		return (
			`batch ${s.loadBatch.length}/${s.validLoadBatch.length}` +
			` applied ${s.applyLoadedIndex}/${s.validLoadBatch.length}` +
			` hydrate ${s.hydrateIndex}/${s.hydrateChunks.length}` +
			` toGen ${s.chunksToGenerate.length}` +
			` unload ${s.unloadBatchIndex}/${s.unloadBatch.length}`
		);
	}

	private createReusableProcessState(): InFlightProcessState {
		return {
			stage: ProcessStage.Start,

			sliceStartMs: 0,
			sliceDeadlineMs: 0,

			loadedFromStorageCount: 0,
			generatedCount: 0,
			hydratedCount: 0,
			unloadedCount: 0,
			savedCount: 0,

			unloadBatch: [],
			unloadBatchIndex: 0,
			savedChunkIds: new Set(),
			savedChunkRevisions: new Map(),

			loadBatch: [],
			validLoadBatch: [],
			nearRequests: [],
			farRequests: [],
			nearLoadedDataMap: new Map(),
			farLoadedDataMap: new Map(),
			applyLoadedIndex: 0,
			chunksToGenerate: [],
			chunksToGenerateIds: new Set(),
			chunksNeedingFullHydration: new Set(),

			hydrateIds: [],
			hydrateChunks: [],
			hydrateMap: new Map(),
			hydrateIndex: 0,
			hydrationRecycledDrops: 0,
		};
	}

	private notifyRequests(
		callback:
			| ((requests: ReadonlyArray<QueuedChunkRequest>) => void)
			| undefined,
		requests: ReadonlyArray<QueuedChunkRequest>,
	): void {
		if (callback === undefined || requests.length === 0) {
			return;
		}

		const snapshot = this._notificationRequests;
		snapshot.length = requests.length;

		for (let i = 0; i < requests.length; i++) {
			snapshot[i] = requests[i];
		}

		try {
			callback(snapshot);
		} finally {
			snapshot.length = 0;
		}
	}

	private recycleLoadBatch(state: InFlightProcessState): void {
		const length = state.loadBatch.length;

		if (length === 0) {
			return;
		}

		const recycle = this.adapter.recycleQueuedRequests;

		if (recycle !== undefined) {
			recycle(state.loadBatch);
		}

		state.loadBatch.length = 0;
	}

	private resetState(state: InFlightProcessState): void {
		state.stage = ProcessStage.Start;

		state.loadedFromStorageCount = 0;
		state.generatedCount = 0;
		state.hydratedCount = 0;
		state.unloadedCount = 0;
		state.savedCount = 0;

		state.unloadBatch.length = 0;
		state.unloadBatchIndex = 0;
		state.savedChunkIds.clear();
		state.savedChunkRevisions.clear();

		this.clearLoadState(state);
	}

	private releaseBatchReferences(state: InFlightProcessState): void {
		state.unloadBatch.length = 0;
		state.unloadBatchIndex = 0;
		state.savedChunkIds.clear();
		state.savedChunkRevisions.clear();

		this.clearLoadState(state);
	}

	private clearLoadState(state: InFlightProcessState): void {
		this.recycleLoadBatch(state);

		state.validLoadBatch.length = 0;
		state.nearRequests.length = 0;
		state.farRequests.length = 0;

		state.nearLoadedDataMap.clear();
		state.farLoadedDataMap.clear();

		state.applyLoadedIndex = 0;

		state.chunksToGenerate.length = 0;
		state.chunksToGenerateIds.clear();
		state.chunksNeedingFullHydration.clear();

		state.hydrateIds.length = 0;
		state.hydrateChunks.length = 0;
		state.hydrateMap.clear();
		state.hydrateIndex = 0;
		state.hydrationRecycledDrops = 0;
	}

	public async processQueues(): Promise<void> {
		if (this.isProcessing) return;

		if (
			this.inFlightProcessState === null &&
			this.adapter.getLoadQueue().length === 0 &&
			this.adapter.getUnloadQueueSet().size === 0
		) {
			this.adapter.onIdleTick?.();
			return;
		}

		let shouldContinue = false;
		this.isProcessing = true;

		this._offFrameStart = 0;
		this._offFrameMs = 0;

		let state = this.inFlightProcessState;
		if (!state) {
			state = this._state;
			this.inFlightProcessState = state;
			this.resetState(state);
		}

		this.beginSlice(state);

		try {
			let loopCount = 0;

			while (this.hasBudget(state)) {
				if (++loopCount > 1_000) {
					throw new Error("Chunk scheduler stage-transition limit exceeded");
				}

				switch (state.stage) {
					case ProcessStage.Start: {
						const loadQueue = this.adapter.getLoadQueue();
						const unloadQueueSet = this.adapter.getUnloadQueueSet();

						const hasLoads = loadQueue.length > 0;
						const hasUnloads = unloadQueueSet.size > 0;
						const canProcessUnloads =
							performance.now() >= this.unloadRetryAfterMs;

						if (hasLoads && hasUnloads && canProcessUnloads) {
							state.stage = this.preferLoadNext
								? ProcessStage.PrepareLoadBatch
								: ProcessStage.PrepareUnloadBatch;
							this.preferLoadNext = !this.preferLoadNext;
						} else if (hasUnloads && canProcessUnloads) {
							state.stage = ProcessStage.PrepareUnloadBatch;
						} else if (hasLoads) {
							state.stage = ProcessStage.PrepareLoadBatch;
						} else {
							state.stage = ProcessStage.Finalize;
						}

						break;
					}

					case ProcessStage.PrepareUnloadBatch: {
						const unloadQueueSet = this.adapter.getUnloadQueueSet();

						state.unloadBatch.length = 0;
						state.unloadBatchIndex = 0;
						state.savedChunkIds.clear();
						state.savedChunkRevisions.clear();

						const unloadBatchSize = this.adapter.getUnloadBatchSize();
						let count = 0;

						for (const chunk of unloadQueueSet) {
							state.unloadBatch.push(chunk);
							chunk.unloadBatchSlot = state.unloadBatch.length;
							unloadQueueSet.delete(chunk);

							if (++count >= unloadBatchSize) break;
						}

						this.adapter.onQueueSnapshotChanged?.();

						state.stage =
							state.unloadBatch.length === 0
								? this.adapter.getLoadQueue().length > 0
									? ProcessStage.PrepareLoadBatch
									: ProcessStage.Finalize
								: ProcessStage.SaveUnloadBatch;

						break;
					}

					case ProcessStage.SaveUnloadBatch: {
						this._saveScratch.length = 0;
						state.savedChunkIds.clear();
						state.savedChunkRevisions.clear();

						for (
							let i = 0, length = state.unloadBatch.length;
							i < length;
							i++
						) {
							const chunk = state.unloadBatch[i];

							if (
								chunk.isLoaded &&
								!chunk.isBoatChunk &&
								(chunk.isModified || chunk.isLightDirty)
							) {
								this._saveScratch.push(chunk);
								state.savedChunkRevisions.set(
									chunk.numericId,
									chunk.persistenceRevision,
								);
							}
						}

						if (this._saveScratch.length > 0) {
							this.markSuspend(state);

							try {
								await this.withIoTimeout(
									"WorldStorage.saveChunks (unload batch)",
									WorldStorage.saveChunks(this._saveScratch),
								);

								for (const id of state.savedChunkRevisions.keys()) {
									state.savedChunkIds.add(id);
								}

								state.savedCount += state.savedChunkRevisions.size;
							} catch (error) {
								console.error("Background save failed:", error);
								state.savedChunkIds.clear();
								state.savedChunkRevisions.clear();
								this._saveScratch = [];
								this.unloadRetryAfterMs = performance.now() + 250;
							} finally {
								this.markResume(state);
							}
						}

						this._saveScratch.length = 0;

						state.stage = ProcessStage.DisposeUnloadBatch;
						break;
					}

					case ProcessStage.DisposeUnloadBatch: {
						const unloadQueueSet = this.adapter.getUnloadQueueSet();

						while (
							state.unloadBatchIndex < state.unloadBatch.length &&
							this.hasBudget(state)
						) {
							const chunk = state.unloadBatch[state.unloadBatchIndex];

							if (!chunk.isLoaded || chunk.isBoatChunk) {
								state.unloadBatchIndex++;
								continue;
							}

							const isDirty = chunk.isModified || chunk.isLightDirty;
							const savedRevision = state.savedChunkRevisions.get(
								chunk.numericId,
							);
							const canUnload =
								!isDirty || savedRevision === chunk.persistenceRevision;

							if (!canUnload) {
								unloadQueueSet.add(chunk);
								state.unloadBatchIndex++;
								continue;
							}

							if (this.adapter.hasChunkBoundEntities?.(chunk) !== false) {
								this.markSuspend(state);

								try {
									await this.withIoTimeout(
										"unloadChunkBoundEntitiesForChunk",
										this.adapter.unloadChunkBoundEntitiesForChunk(chunk),
									);
								} catch (error) {
									console.warn("Failed to unload chunk entities", error);
									unloadQueueSet.add(chunk);
									state.unloadBatchIndex++;
									continue;
								} finally {
									this.markResume(state);
								}
							}

							if (!chunk.isLoaded || chunk.isBoatChunk) {
								state.unloadBatchIndex++;
								continue;
							}

							const dirtyAfterAwait = chunk.isModified || chunk.isLightDirty;
							const currentSavedRevision = state.savedChunkRevisions.get(
								chunk.numericId,
							);

							if (
								dirtyAfterAwait &&
								currentSavedRevision !== chunk.persistenceRevision
							) {
								unloadQueueSet.add(chunk);
								state.unloadBatchIndex++;
								continue;
							}

							ChunkLifecycle.completeUnload(chunk);
							chunk.dispose();

							state.unloadBatchIndex++;
							state.unloadedCount++;
						}

						if (state.unloadBatchIndex >= state.unloadBatch.length) {
							state.stage =
								this.adapter.getLoadQueue().length > 0
									? ProcessStage.PrepareLoadBatch
									: ProcessStage.Finalize;
						}

						break;
					}

					case ProcessStage.PrepareLoadBatch: {
						this.adapter.ensureLoadQueueSorted?.();

						const loadQueue = this.adapter.getLoadQueue();
						const batchSize = this.adapter.getLoadBatchSize();
						const takeCount = Math.min(batchSize, loadQueue.length);

						this.clearLoadState(state);

						if (takeCount > 0) {
							for (let i = 0; i < takeCount; i++) {
								state.loadBatch.push(loadQueue[i]);
							}

							if (takeCount < loadQueue.length) {
								loadQueue.copyWithin(0, takeCount);
							}
							loadQueue.length -= takeCount;
						}

						for (let i = 0, length = state.loadBatch.length; i < length; i++) {
							const request = state.loadBatch[i];

							if (request.cancelled === true) {
								continue;
							}

							const chunk = request.chunk;

							if (!chunk) {
								continue;
							}

							if (!chunk.isTerrainScheduled) {
								this.notifySingleRequest(
									this.adapter.onLoadRequestsAbandoned,
									request,
								);
								continue;
							}

							const desired = this.adapter.getDesiredState(chunk.numericId);

							if (desired === undefined) {
								this.notifySingleRequest(
									this.adapter.onLoadRequestsAbandoned,
									request,
								);
								continue;
							}

							const desiredLod = desired & 0b111;
							const desiredRevision = desired >>> 3;

							if (desiredRevision !== request.revision) {
								request.revision = desiredRevision;
								request.desiredLod = desiredLod;
								request.includeVoxelData = desiredLod <= 1;
							} else if (desiredLod !== request.desiredLod) {
								request.desiredLod = desiredLod;
								request.includeVoxelData = desiredLod <= 1;
							}

							const residency = ChunkLifecycle.dispatchLoad(chunk);

							if (residency !== ResidencyState.Loading) {
								this.notifySingleRequest(
									this.adapter.onLoadRequestsAbandoned,
									request,
								);
								continue;
							}

							state.validLoadBatch.push(request);

							if (request.includeVoxelData) {
								state.nearRequests.push(request);
							} else {
								state.farRequests.push(request);
							}
						}

						this.notifyRequests(
							this.adapter.onLoadRequestsDequeued,
							state.validLoadBatch,
						);

						this.adapter.onQueueSnapshotChanged?.();

						if (state.validLoadBatch.length === 0) {
							state.stage =
								this.adapter.getUnloadQueueSet().size > 0
									? ProcessStage.PrepareUnloadBatch
									: ProcessStage.Finalize;
							break;
						}

						state.stage = ProcessStage.LoadFromStorage;
						break;
					}

					case ProcessStage.LoadFromStorage: {
						state.nearLoadedDataMap.clear();
						state.farLoadedDataMap.clear();

						this._nearIdScratch.length = 0;
						this._farIdScratch.length = 0;

						if (!this.adapter.storageReadsEnabled()) {
							state.stage = ProcessStage.ApplyLoadedChunks;
							break;
						}

						for (
							let i = 0, length = state.nearRequests.length;
							i < length;
							i++
						) {
							this._nearIdScratch.push(state.nearRequests[i].chunk.id);
						}

						for (
							let i = 0, length = state.farRequests.length;
							i < length;
							i++
						) {
							this._farIdScratch.push(state.farRequests[i].chunk.id);
						}

						try {
							const nearPromise =
								this._nearIdScratch.length > 0
									? WorldStorage.loadChunkBlobs(
											this._nearIdScratch,
											state.nearLoadedDataMap,
										)
									: undefined;

							const farPromise =
								this._farIdScratch.length > 0
									? WorldStorage.loadChunks(
											this._farIdScratch,
											{ includeVoxelData: false },
											state.farLoadedDataMap,
										)
									: undefined;

							if (nearPromise && farPromise) {
								this.markSuspend(state);
								await this.withIoTimeout(
									"WorldStorage.loadChunks (near+far)",
									Promise.all([nearPromise, farPromise]),
								);
							} else if (nearPromise) {
								this.markSuspend(state);
								await this.withIoTimeout(
									"WorldStorage.loadChunks (near)",
									nearPromise,
								);
							} else if (farPromise) {
								this.markSuspend(state);
								await this.withIoTimeout(
									"WorldStorage.loadChunks (far)",
									farPromise,
								);
							}

							this.markResume(state);
							state.stage = ProcessStage.ApplyLoadedChunks;
						} catch (error) {
							console.warn("Failed to load chunks from storage", error);
							state.nearLoadedDataMap = new Map();
							state.farLoadedDataMap = new Map();
							this._nearIdScratch = [];
							this._farIdScratch = [];
							this.markResume(state);
							state.stage = ProcessStage.ApplyLoadedChunks;
						}

						this._nearIdScratch.length = 0;
						this._farIdScratch.length = 0;

						break;
					}

					case ProcessStage.ApplyLoadedChunks: {
						let n = 0;
						while (
							state.applyLoadedIndex < state.validLoadBatch.length &&
							((++n & 3) !== 0 || this.hasBudget(state))
						) {
							const request = state.validLoadBatch[state.applyLoadedIndex++];

							if (!this.isStillDesired(state, request)) {
								continue;
							}

							const savedData = request.includeVoxelData
								? this.decodeNearChunk(state, request.chunk.id)
								: state.farLoadedDataMap.get(request.chunk.id);

							if (savedData) {
								this.adapter.applyLoadedChunkFromSavedData(
									state,
									request,
									savedData,
								);
							} else if (!request.chunk.isLoaded) {
								this.queueGeneration(state, request.chunk);
							}
						}

						if (state.applyLoadedIndex >= state.validLoadBatch.length) {
							state.stage =
								state.chunksNeedingFullHydration.size > 0
									? ProcessStage.LoadHydrationData
									: ProcessStage.ScheduleGeneration;
						}

						break;
					}

					case ProcessStage.LoadHydrationData: {
						try {
							state.hydrateMap.clear();

							this.markSuspend(state);
							await this.withIoTimeout(
								"WorldStorage.loadChunkBlobs (hydration)",
								WorldStorage.loadChunkBlobs(state.hydrateIds, state.hydrateMap),
							);

							this.markResume(state);
						} catch (error) {
							console.warn("Failed to hydrate chunks from storage", error);
							state.hydrateMap = new Map();
							state.hydrateIds = [];
							this.markResume(state);
						}

						state.stage = ProcessStage.ApplyHydration;
						break;
					}

					case ProcessStage.ApplyHydration: {
						let n = 0;
						while (
							state.hydrateIndex < state.hydrateChunks.length &&
							((++n & 3) !== 0 || this.hasBudget(state))
						) {
							const chunk = state.hydrateChunks[state.hydrateIndex++];

							if (Chunk.chunkInstances.get(chunk.id) !== chunk) {
								state.hydrationRecycledDrops++;
								this._totalHydrationRecycledDrops++;
								continue;
							}

							if (!chunk.isTerrainScheduled) {
								if (!chunk.isLoaded) {
									this.queueGeneration(state, chunk);
								}
								continue;
							}

							const blob = state.hydrateMap.get(chunk.id);
							if (!blob) {
								this.queueGeneration(state, chunk);
								continue;
							}

							this.adapter.applyHydratedChunkFromSavedData(
								chunk,
								deserializeVoxelDataShared(blob),
							);
							state.hydratedCount++;
						}

						if (state.hydrateIndex >= state.hydrateChunks.length) {
							state.stage = ProcessStage.ScheduleGeneration;
						}

						break;
					}

					case ProcessStage.ScheduleGeneration: {
						let writeIndex = 0;

						for (
							let i = 0, length = state.chunksToGenerate.length;
							i < length;
							i++
						) {
							const chunk = state.chunksToGenerate[i];

							if (!chunk.isTerrainScheduled || chunk.isLoaded) {
								continue;
							}

							state.chunksToGenerate[writeIndex++] = chunk;
						}

						state.chunksToGenerate.length = writeIndex;

						if (writeIndex > 0) {
							state.generatedCount += writeIndex;
							this.adapter.scheduleTerrainGenerationBatch(
								state.chunksToGenerate,
							);
						}

						state.stage = ProcessStage.Finalize;
						break;
					}

					case ProcessStage.Finalize: {
						this.adapter.finalizeProcessState(state);
						this.inFlightProcessState = null;

						shouldContinue =
							this.adapter.getLoadQueue().length > 0 ||
							this.adapter.getUnloadQueueSet().size > 0;

						this.releaseBatchReferences(state);

						return;
					}
				}
			}

			this.adapter.updateSliceDebugStats(state);
			shouldContinue = true;
		} catch (error) {
			console.error("ChunkProcessScheduler process loop failed:", error);

			shouldContinue = true;

			try {
				this.recoverProcessState(state);
			} catch (recoveryError) {
				console.error(
					"ChunkProcessScheduler recovery failed (queues may be stale):",
					recoveryError,
				);
				this.adapter.onLoadRequestsAbandoned?.(state.loadBatch);
				state.loadBatch.length = 0;
			}

			this.inFlightProcessState = null;

			try {
				this.releaseBatchReferences(state);
			} catch (releaseError) {
				console.error(
					"ChunkProcessScheduler failed to release batch state:",
					releaseError,
				);
			}

			this.adapter.onProcessError?.(error);
		} finally {
			if (this._offFrameMs > 0) {
				frameProfiler.noteOffFrameValue("streamAsync", this._offFrameMs);
			}

			FRAME_WORK_BUDGET.record(
				FrameWorkKind.Streaming,
				Math.max(0, performance.now() - state.sliceStartMs),
			);

			this.isProcessing = false;

			if (shouldContinue) {
				this.scheduleProcessContinuation();
			}
		}
	}

	private notifySingleRequest(
		callback:
			| ((requests: ReadonlyArray<QueuedChunkRequest>) => void)
			| undefined,
		request: QueuedChunkRequest,
	): void {
		if (callback === undefined) {
			return;
		}

		const snapshot = this._notificationRequests;
		snapshot[0] = request;

		try {
			callback(snapshot);
		} finally {
			snapshot.length = 0;
		}
	}

	private requeueLoadRequest(
		state: InFlightProcessState,
		request: QueuedChunkRequest,
	): boolean {
		const chunk = request.chunk;

		if (!chunk || !chunk.isTerrainScheduled || chunk.isLoaded) {
			return false;
		}

		const queries = getChunkLifecycleQueries();
		if (queries?.isQueuedForLoad(chunk)) {
			return false;
		}

		const result = ChunkLifecycle.abandonLoad(chunk, "requeue");

		if (result !== ResidencyState.Scheduled) {
			return false;
		}

		this.notifySingleRequest(this.adapter.onLoadRequestsRecovered, request);

		this.adapter.onQueueSnapshotChanged?.();
		return true;
	}

	private isStillDesired(
		state: InFlightProcessState,
		request: QueuedChunkRequest,
	): boolean {
		const chunk = request.chunk;

		if (!chunk || !chunk.isTerrainScheduled) {
			return false;
		}

		const desired = this.adapter.getDesiredState(chunk.numericId);

		if (desired === undefined) {
			this.adapter.markPotentialOrphan(chunk);
			return false;
		}

		const desiredLod = desired & 0b111;
		const desiredRevision = desired >>> 3;
		const wantVoxelData = desiredLod <= 1;

		request.revision = desiredRevision;

		if (wantVoxelData !== request.includeVoxelData) {
			request.desiredLod = desiredLod;
			request.includeVoxelData = wantVoxelData;

			this.requeueLoadRequest(state, request);
			return false;
		}

		request.desiredLod = desiredLod;
		return true;
	}

	private recoverProcessState(state: InFlightProcessState): void {
		const unloadQueue = this.adapter.getUnloadQueueSet();

		for (let i = state.unloadBatchIndex; i < state.unloadBatch.length; i++) {
			const chunk = state.unloadBatch[i];

			if (chunk.isLoaded && !chunk.isBoatChunk) {
				unloadQueue.add(chunk);
			}
		}

		const recovered = this._recoveredRequests;
		recovered.length = 0;

		const queries = getChunkLifecycleQueries();

		for (let i = 0; i < state.loadBatch.length; i++) {
			const request = state.loadBatch[i];
			const chunk = request.chunk;

			if (
				!chunk ||
				!chunk.isTerrainScheduled ||
				chunk.isLoaded ||
				queries?.isQueuedForLoad(chunk) === true
			) {
				continue;
			}

			ChunkLifecycle.abandonLoad(chunk, "requeue");
			recovered.push(request);
		}

		state.loadBatch.length = 0;

		if (recovered.length > 0) {
			this.adapter.onLoadRequestsRecovered?.(recovered);
		}

		recovered.length = 0;
		this.adapter.onQueueSnapshotChanged?.();
	}

	private queueGeneration(state: InFlightProcessState, chunk: Chunk): void {
		if (
			chunk.isLoaded ||
			!chunk.isTerrainScheduled ||
			state.chunksToGenerateIds.has(chunk.numericId)
		) {
			return;
		}

		state.chunksToGenerateIds.add(chunk.numericId);
		state.chunksToGenerate.push(chunk);
	}

	private decodeNearChunk(
		state: InFlightProcessState,
		chunkId: bigint,
	): SavedChunkData | undefined {
		const blob = state.nearLoadedDataMap.get(chunkId);

		if (blob === undefined) return undefined;

		return deserializeVoxelDataShared(blob);
	}

	public beginSlice(state: InFlightProcessState): void {
		const configuredBudget = Math.max(
			0.5,
			this.adapter.getProcessFrameBudgetMs(),
		);

		const sharedRemaining = FRAME_WORK_BUDGET.remainingMs();

		const availableBudget =
			sharedRemaining > 0 ? Math.min(configuredBudget, sharedRemaining) : 0.05;

		const now = performance.now();

		state.sliceStartMs = now;
		state.sliceDeadlineMs = now + availableBudget;
	}

	public hasBudget(state: InFlightProcessState): boolean {
		return (
			performance.now() < state.sliceDeadlineMs &&
			FRAME_WORK_BUDGET.canContinue(FrameWorkKind.Streaming)
		);
	}

	private markSuspend(state: InFlightProcessState): void {
		const now = performance.now();
		FRAME_WORK_BUDGET.record(
			FrameWorkKind.Streaming,
			Math.max(0, now - state.sliceStartMs),
		);
		this._offFrameStart = now;
	}

	private markResume(state: InFlightProcessState): void {
		if (this._offFrameStart === 0) return;
		this._offFrameMs += performance.now() - this._offFrameStart;
		this._offFrameStart = 0;
		this.beginSlice(state);
	}

	public scheduleProcessContinuation(): void {
		if (this.processContinuationScheduled) {
			return;
		}

		this.processContinuationScheduled = true;

		requestAnimationFrame(this.runContinuation);
	}

	private readonly afterContinuation = (): void => this.onContinuationSlice?.();
	private readonly onContinuationError = (error: unknown): void =>
		this.adapter.onProcessError?.(error);
	private readonly runContinuation = (): void => {
		this.processContinuationScheduled = false;

		void this.processQueues()
			.then(this.afterContinuation)
			.catch(this.onContinuationError);
	};
}
