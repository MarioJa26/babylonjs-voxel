import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { worldToBlockCoord, worldToChunkCoord } from "@/code/Lib/VoxelMath";
import {
	type SavedChunkData,
	type SavedChunkEntityData,
	WorldStorage,
} from "../Core/WorldStorage";
import { SETTING_PARAMS } from "../Settings/SETTINGS_PARAMS";
import { addChunkDisposeHook, Chunk, persistDirtyChunks } from "./Chunk";
import { ChunkWorkerPool } from "./ChunkWorkerPool";
import { packCoords } from "./DataStructures/ChunkCoords";
import { ChunkEntityRegistry } from "./Loading/ChunkEntityRegistry";
import { ChunkHydration } from "./Loading/ChunkHydration";
import { ChunkPersistenceCoordinator } from "./Loading/ChunkPersistenceCoordinator";
import { ChunkProcessScheduler } from "./Loading/ChunkProcessScheduler";
import {
	ChunkStreamingController,
	type QueuedChunkRequest,
} from "./Loading/ChunkStreamingController";
import type {
	ChunkBoundEntity,
	ChunkLoadingDebugStats,
	InFlightProcessState,
} from "./Loading/ChunkTypes";
import {
	ChunkWorldMutations,
	getBlockStateByWorldCoords as getBlockStateFromMutations,
} from "./Loading/ChunkWorldMutations";
import {
	type StreamingSnapshot,
	StreamingWatchdog,
	surveyChunkStates,
	surveyWorkerPool,
} from "./Loading/StreamingWatchdog";
import { getChunkFast } from "./Runtime/ChunkRegistry";
import {
	checkNewInfiniteSource,
	scheduleBlockBreakWaterUpdates,
	scheduleBlockPlaceWaterUpdates,
} from "./Simulation/WaterSimulation";

export type DynamicBlockSample = {
	blockId: number;
	blockState: number;
	lightLevel: number;
	context?: unknown;
};

type DynamicBlockProvider = (
	worldX: number,
	worldY: number,
	worldZ: number,
) => DynamicBlockSample | null;

type DynamicBlockMutator = (
	worldX: number,
	worldY: number,
	worldZ: number,
	blockId: number,
	blockState: number,
) => boolean;

type DynamicBlockProviderEntry = {
	handle: symbol;
	provider: DynamicBlockProvider;
	mutator?: DynamicBlockMutator;
};

export type DynamicBlockQueryOptions = {
	ignoredDynamicBlockProviders?: ReadonlySet<symbol>;
};

const loadQueue: QueuedChunkRequest[] = [];
const unloadQueueSet: Set<Chunk> = new Set();
// PERF: plain array, not a Map — sampled on every voxel query (collision,
// raycast, light), and providers are few (one per boat). Index iteration
// skips Map iterator setup and symbol-key hashing in the hot path.
const dynamicBlockProviders: DynamicBlockProviderEntry[] = [];

const _queuedIdSet: Set<bigint> = new Set();

const _entityPayloadMap = new Map<bigint, SavedChunkEntityData[]>();

const debugStats: ChunkLoadingDebugStats = {
	loadQueueLength: 0,
	unloadQueueLength: 0,
	loadBatchLimit: Math.max(
		1,
		Math.floor(SETTING_PARAMS.CHUNK_LOAD_BATCH_LIMIT),
	),
	unloadBatchLimit: Math.max(
		1,
		Math.floor(SETTING_PARAMS.CHUNK_UNLOAD_BATCH_LIMIT),
	),
	frameBudgetMs: Math.max(0.5, SETTING_PARAMS.CHUNK_LOADING_FRAME_BUDGET_MS),
	lastProcessMs: 0,
	totalProcessLoops: 0,
	lastOrphanRescued: 0,
	totalOrphanRescued: 0,
	orphanCandidates: 0,
	totalOrphanCandidatesInspected: 0,
	hydrationRecycledDrops: 0,
	lastLoadedFromStorage: 0,
	lastGenerated: 0,
	lastHydrated: 0,
	lastUnloaded: 0,
	lastSaved: 0,
	totalLoadedFromStorage: 0,
	totalGenerated: 0,
	totalHydrated: 0,
	totalUnloaded: 0,
	totalSaved: 0,
};

const chunkEntityRegistry = new ChunkEntityRegistry<ChunkBoundEntity>({
	getChunkId: getEntityChunkId,
	serialize: serializeEntityForReload,
	dispose: (entity) => {
		entity.unload();
	},
});

const chunkHydration = new ChunkHydration({
	getStoragePayload: (savedData) => ({
		// IMPORTANT: zero-copy handoff
		blocks: savedData.blocks,
		palette: savedData.palette,
		isUniform: savedData.isUniform,
		uniformBlockId: savedData.uniformBlockId,
		lightArray: savedData.lightArray,
	}),
});

const streamingController: ChunkStreamingController =
	new ChunkStreamingController({
		getLoadQueue: (): QueuedChunkRequest[] => loadQueue,
		getUnloadQueueSet: (): Set<Chunk> => unloadQueueSet,

		// Deferred closure: invoked only after processScheduler is constructed.
		isInUnloadBatch: (chunk: Chunk): boolean =>
			processScheduler.isChunkInUnloadBatch(chunk),

		onQueueSnapshotChanged: refreshQueueDebugSnapshot,
	});

/*
 * Let the remote pump drop chunks that stopped being desired while queued.
 * Without this, a fast flight leaves thousands of live-but-unwanted Chunk
 * objects occupying the remote queue until the unload queue drains.
 */
ChunkWorkerPool.setDesiredChunkProvider(
	(chunk) => streamingController.getDesiredState(chunk.numericId) !== undefined,
);

addChunkDisposeHook((chunk) => {
	streamingController.onChunkDisposed(chunk);

	/*
	 * Drop the residency record once the chunk object is genuinely gone.
	 *
	 * Without this the map only ever grows: `setChunkResidency` writes on every
	 * unload, and nothing removed it, so a long session accumulated one entry
	 * per coordinate ever visited. `forgetResidency` existed for exactly this and
	 * had no callers.
	 *
	 * Separate from the unload QUEUE decision on purpose. A chunk queued for
	 * unload is still recoverable, so its record must survive until the object
	 * itself is disposed.
	 */
	streamingController.forgetResidency(chunk.chunkX, chunk.chunkY, chunk.chunkZ);
});

// Worker-failure re-queues are best-effort, so the pool registers the chunk
// there. Routed through a static hook because ChunkWorkerPool cannot import the
// streaming controller (the controller already imports the pool).
Chunk.markOrphanCandidate = (chunk) => {
	streamingController.markPotentialOrphan(chunk);
};

const worldMutations = new ChunkWorldMutations({
	onBoundaryMutation: ({ chunk }) => {
		if (chunk) {
			scheduleChunkAndNeighborsRemesh(chunk);
		}
	},
});

const persistenceCoordinator = new ChunkPersistenceCoordinator({
	getModifiedChunks: () => persistDirtyChunks,
	getChunkEntityPayloads: collectChunkEntityPayloads,
	getChunkSaveBatchSize: getUnloadBatchSize,
	getChunkEntitySaveBatchSize: getUnloadBatchSize,
	onChunksFlushed: (chunks) => {
		for (const c of chunks)
			if (!c.isModified && !c.isLightDirty) persistDirtyChunks.delete(c);
	},
});

// PERF: Debounce block-edit saves into a single batched save per 500 ms;
// unloads and the periodic flush (PlayerStatePersistence) still persist chunks.
const BLOCK_EDIT_SAVE_DEBOUNCE_MS = 500;
const pendingBlockEditSaveIds = new Set<bigint>();
let blockEditSaveTimer: ReturnType<typeof setTimeout> | null = null;

function queueBlockEditSave(chunk: Chunk): void {
	pendingBlockEditSaveIds.add(chunk.id);
	if (blockEditSaveTimer !== null) return;

	blockEditSaveTimer = setTimeout(() => {
		blockEditSaveTimer = null;
		const chunksToSave: Chunk[] = [];
		for (const id of pendingBlockEditSaveIds) {
			const pendingChunk = Chunk.chunkInstances.get(id);
			if (pendingChunk?.isLoaded && pendingChunk.needsPersistence()) {
				chunksToSave.push(pendingChunk);
			}
		}
		pendingBlockEditSaveIds.clear();
		if (chunksToSave.length > 0) {
			void WorldStorage.saveChunks(chunksToSave).catch((error) => {
				console.error("Block-edit chunk save failed:", error);
			});
		}
	}, BLOCK_EDIT_SAVE_DEBOUNCE_MS);
}

Chunk.onBlockModified = (chunk) => {
	queueBlockEditSave(chunk);
};

const processScheduler: ChunkProcessScheduler = new ChunkProcessScheduler({
	getLoadQueue: (): QueuedChunkRequest[] => loadQueue,
	getUnloadQueueSet: (): Set<Chunk> => unloadQueueSet,
	ensureLoadQueueSorted: (): void =>
		streamingController.ensureLoadQueueSorted(),

	getLoadBatchSize: (): number => getLoadBatchSize(),
	getUnloadBatchSize: (): number => getUnloadBatchSize(),
	getProcessFrameBudgetMs: (): number => getProcessFrameBudgetMs(),

	getDesiredState: (
		chunkId,
	): ReturnType<ChunkStreamingController["getDesiredState"]> =>
		streamingController.getDesiredState(chunkId),

	unloadChunkBoundEntitiesForChunk: (chunk): Promise<void> =>
		chunkEntityRegistry.unloadEntitiesForChunk(chunk),
	hasChunkBoundEntities: (chunk): boolean =>
		chunkEntityRegistry.hasChunkBoundEntities(chunk),

	// In remote mode the apply stage discards every stored blob, so reading
	// them from the local chunk store is pure I/O waste — skip the stage.
	storageReadsEnabled: (): boolean =>
		!ChunkWorkerPool.getInstance().isRemoteGenerationEnabled(),

	applyLoadedChunkFromSavedData,
	applyHydratedChunkFromSavedData,

	scheduleTerrainGenerationBatch: (chunks): void => {
		ChunkWorkerPool.getInstance().scheduleTerrainGenerationBatch(chunks);
	},

	updateSliceDebugStats,
	onIdleTick: (): void => {
		refreshQueueDebugSnapshot();
	},
	finalizeProcessState,

	onQueueSnapshotChanged: refreshQueueDebugSnapshot,

	onLoadRequestsDequeued: (requests): void => {
		streamingController.onLoadRequestsDequeued(requests);
	},
	onLoadRequestsRecovered: (requests): void => {
		streamingController.onLoadRequestsRecovered(requests);
	},
	onLoadRequestsAbandoned: (requests): void => {
		streamingController.onLoadRequestsAbandoned(requests);
	},
	recycleQueuedRequests: (requests): void => {
		streamingController.recycleQueuedRequests(requests);
	},
	markPotentialOrphan: (chunk): void => {
		streamingController.markPotentialOrphan(chunk);
	},
});

// After each processQueues continuation slice, pump remote generation.
processScheduler.onContinuationSlice = () => {
	ChunkWorkerPool.getInstance().pumpRemoteGeneration();
};

/**
 * Observer that reports the exact internal state when streaming stops making
 * progress despite having work queued. See StreamingWatchdog — every form of
 * this bug looks identical from the outside, so the only reliable way to tell
 * them apart is to capture the pipeline's own counters at the moment it stalls.
 */
const streamingWatchdog = new StreamingWatchdog();

function collectStreamingSnapshot(): StreamingSnapshot {
	const chunks = surveyChunkStates();
	const workers = surveyWorkerPool();
	const remote = ChunkWorkerPool.getInstance().getRemotePipelineStats();

	return {
		loadQueueLength: loadQueue.length,
		unloadQueueLength: unloadQueueSet.size,
		terrainQueueLength: workers.terrainQueueLength,
		desiredStateCount: streamingController.getDesiredStateCount(),

		schedulerProcessing: processScheduler.processing,
		schedulerStage: processScheduler.currentStageName,
		schedulerProgress: processScheduler.inFlightProgress,
		idleWorkers: workers.idleWorkers,
		workerCount: workers.workerCount,

		chunkInstances: chunks.chunkInstances,
		loadedChunks: chunks.loadedChunks,
		loadedWithVoxels: chunks.loadedWithVoxels,
		loadedWithoutVoxels: chunks.loadedWithoutVoxels,
		unloadedScheduled: chunks.unloadedScheduled,

		totalLoaded: debugStats.totalLoadedFromStorage,
		totalGenerated: debugStats.totalGenerated,
		totalHydrated: debugStats.totalHydrated,
		totalUnloaded: debugStats.totalUnloaded,

		remoteEnabled: remote.enabled,
		remoteTaskQueue: remote.taskQueueLength,
		remotePending: remote.pendingCount,
		remotePendingCap: remote.pendingCap,
		remoteParked: remote.parkedCount,
	};
}

streamingWatchdog.attach(collectStreamingSnapshot);

/** Number of storage awaits abandoned because they never settled. See scheduler. */
export function getChunkIoTimeoutCount(): number {
	return processScheduler.getIoTimeoutCount();
}

/** Force a streaming diagnostic dump to the console (bound to a debug key). */
export function dumpStreamingDiagnostics(): void {
	const snapshot = streamingWatchdog.lastSnapshot ?? collectStreamingSnapshot();
	streamingWatchdog.report(snapshot);
}

function isEntityAlive(entity: ChunkBoundEntity): boolean {
	return !(entity.isAlive && !entity.isAlive());
}

function getEntityChunkId(entity: ChunkBoundEntity): bigint | null {
	if (!isEntityAlive(entity)) {
		return null;
	}

	const worldPos = entity.getWorldPosition();
	const chunkX = worldToChunkCoord(worldPos.x);
	const chunkY = worldToChunkCoord(worldPos.y);
	const chunkZ = worldToChunkCoord(worldPos.z);

	// PERF: prefer the existing chunk's id over a fresh BigInt packCoords.
	const chunk = getChunkFast(chunkX, chunkY, chunkZ);
	return chunk ? chunk.id : packCoords(chunkX, chunkY, chunkZ);
}

function serializeEntityForReload(
	entity: ChunkBoundEntity,
): SavedChunkEntityData | null {
	if (!isEntityAlive(entity)) {
		return null;
	}

	return entity.serializeForChunkReload?.() ?? null;
}

function getConfiguredBatchSize(
	configuredValue: number,
	fallbackValue: number,
): number {
	const configured = Math.floor(configuredValue);
	return configured > 0 ? configured : Math.max(1, Math.floor(fallbackValue));
}

function getLoadBatchSize(): number {
	return getConfiguredBatchSize(
		SETTING_PARAMS.CHUNK_LOAD_BATCH_LIMIT,
		SETTING_PARAMS.RENDER_DISTANCE * 4,
	);
}

function getUnloadBatchSize(): number {
	return getConfiguredBatchSize(
		SETTING_PARAMS.CHUNK_UNLOAD_BATCH_LIMIT,
		SETTING_PARAMS.RENDER_DISTANCE * 4,
	);
}

function getProcessFrameBudgetMs(): number {
	return Math.max(0.5, SETTING_PARAMS.CHUNK_LOADING_FRAME_BUDGET_MS);
}

function refreshQueueDebugSnapshot(): void {
	debugStats.loadQueueLength = loadQueue.length;
	debugStats.unloadQueueLength = unloadQueueSet.size;
	debugStats.loadBatchLimit = getLoadBatchSize();
	debugStats.unloadBatchLimit = getUnloadBatchSize();
	debugStats.frameBudgetMs = getProcessFrameBudgetMs();
}

export function getDebugStats(): ChunkLoadingDebugStats {
	refreshQueueDebugSnapshot();
	return debugStats;
}

function buildQueuedIdSet(): Set<bigint> {
	const set = _queuedIdSet;
	set.clear();

	for (let i = 0; i < loadQueue.length; i++) {
		const chunk = loadQueue[i].chunk;
		if (chunk) set.add(chunk.id);
	}

	return set;
}

function ensureChunkLoadedHook(): void {
	chunkEntityRegistry.ensureChunkLoadedHook();
}

export function validateChunksAround(
	centerChunkX: number,
	centerChunkY: number,
	centerChunkZ: number,
	horizontalRadius = SETTING_PARAMS.RENDER_DISTANCE,
	verticalRadius = SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
): void {
	type MissingChunkDiagnostic = {
		chunkX: number;
		chunkY: number;
		chunkZ: number;
		chunkId: bigint;
		isLoaded: false;
		isQueued: false;
		isUnloading: false;
		hasDesiredState: true;
		inOrphanRegistry: boolean;
	};

	type UnhydratedChunkDiagnostic = {
		chunkX: number;
		chunkY: number;
		chunkZ: number;
		chunkId: bigint;
		lodLevel: number;
		isQueued: false;
		inOrphanRegistry: boolean;
	};

	type UntrackedChunkDiagnostic = {
		chunkX: number;
		chunkY: number;
		chunkZ: number;
	};

	const queuedIds = buildQueuedIdSet();

	let missing: MissingChunkDiagnostic[] | undefined;
	let unhydrated: UnhydratedChunkDiagnostic[] | undefined;
	let untracked: UntrackedChunkDiagnostic[] | undefined;

	const minChunkY = SETTING_PARAMS.MIN_CHUNK_Y;
	const maxChunkY = minChunkY + SETTING_PARAMS.MAX_CHUNK_HEIGHT - 1;

	const startY = Math.max(minChunkY, centerChunkY - verticalRadius);
	const endY = Math.min(maxChunkY, centerChunkY + verticalRadius);

	const startX = centerChunkX - horizontalRadius;
	const endX = centerChunkX + horizontalRadius;
	const startZ = centerChunkZ - horizontalRadius;
	const endZ = centerChunkZ + horizontalRadius;

	for (let y = startY; y <= endY; y++) {
		for (let x = startX; x <= endX; x++) {
			for (let z = startZ; z <= endZ; z++) {
				/*
				 * getDesiredState() accepts a numeric chunk ID. Therefore
				 * desired-state validation is only possible after resolving
				 * an existing Chunk instance.
				 */
				const chunk = getChunkFast(x, y, z);

				if (!chunk || unloadQueueSet.has(chunk)) {
					continue;
				}

				if (
					streamingController.getDesiredState(chunk.numericId) === undefined
				) {
					continue;
				}

				const isQueued = queuedIds.has(chunk.id);

				if (isQueued) {
					continue;
				}

				const isTracked = streamingController.isOrphanCandidate(chunk);

				if (chunk.isLoaded) {
					if (chunk.lodLevel > 1 || chunk.hasVoxelData) {
						continue;
					}

					if (!unhydrated) {
						unhydrated = [];
					}

					unhydrated.push({
						chunkX: x,
						chunkY: y,
						chunkZ: z,
						chunkId: chunk.id,
						lodLevel: chunk.lodLevel,
						isQueued: false,
						inOrphanRegistry: isTracked,
					});

					if (!isTracked) {
						// untracked may not exist yet on this path.
						// biome-ignore lint/suspicious/noAssignInExpressions: <explanation>
						(untracked ??= []).push({
							chunkX: x,
							chunkY: y,
							chunkZ: z,
						});
					}

					continue;
				}

				if (!missing) {
					missing = [];
				}

				missing.push({
					chunkX: x,
					chunkY: y,
					chunkZ: z,
					chunkId: chunk.id,
					isLoaded: false,
					isQueued: false,
					isUnloading: false,
					hasDesiredState: true,
					inOrphanRegistry: isTracked,
				});

				if (!isTracked) {
					if (!untracked) {
						untracked = [];
					}

					untracked.push({
						chunkX: x,
						chunkY: y,
						chunkZ: z,
					});
				}
			}
		}
	}

	if (missing) {
		console.warn("[ChunkLoadingSystem] Missing desired chunks:", missing);
	}

	if (unhydrated) {
		console.warn(
			"[ChunkLoadingSystem] Stuck un-hydrated chunks " +
				"(loaded at near LOD with no voxel data and no pending load request):",
			unhydrated,
		);
	}

	if (untracked) {
		console.error(
			`[ChunkLoadingSystem] ${untracked.length} orphaned chunk(s) ` +
				"MISSING from the orphan candidate registry. " +
				"The sweep only inspects registered candidates, so these will " +
				"never be rescued. Find the code path that drops the request " +
				"without calling markPotentialOrphan():",
			untracked,
		);
	}
}

let remoteGenerationPumpScheduled = false;

function pumpRemoteGenerationDeferred(): void {
	if (remoteGenerationPumpScheduled) {
		return;
	}

	remoteGenerationPumpScheduled = true;

	setTimeout(() => {
		remoteGenerationPumpScheduled = false;
		// setTimeout macrotask — off-frame work against the same budget.
		frameProfiler.measureOffFrame("remotePump", () => {
			ChunkWorkerPool.getInstance().pumpRemoteGeneration();
		});
	}, 0);
}

export async function processFrameBudgetedStreamingWork(
	playerChunkX: number,
	playerChunkY: number,
	playerChunkZ: number,
): Promise<void> {
	const sliceStart = performance.now();

	// Safety net for chunks that want to load but lost their request. Runs
	// every frame but is internally throttled to ORPHAN_SWEEP_INTERVAL_MS and
	// capped per pass, so this is a single cheap timestamp comparison in the
	// common case.
	streamingController.sweepOrphanedChunks();

	streamingController.processLoadedRefreshQueue(
		playerChunkX,
		playerChunkY,
		playerChunkZ,
		SETTING_PARAMS.RENDER_DISTANCE,
		SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
		255,
	);

	if (!processScheduler.processing) {
		await processScheduler.processQueues();
	}

	streamingController.prefetchColumnProfiles(playerChunkX, playerChunkZ, 0.3);

	streamingWatchdog.tick(performance.now());

	const elapsedMs = performance.now() - sliceStart;
	const pool = ChunkWorkerPool.getInstance();

	if (elapsedMs > getProcessFrameBudgetMs() * 4) {
		pumpRemoteGenerationDeferred();
		return;
	}

	// If a deferred pump already exists, let it perform the work rather than
	// pumping now and then immediately pumping again from the queued callback.
	if (!remoteGenerationPumpScheduled) {
		pool.pumpRemoteGeneration();
	}
}

export function registerChunkEntityLoader(
	type: string,
	loader: (payload: unknown, chunk: Chunk) => void,
): void {
	ensureChunkLoadedHook();
	chunkEntityRegistry.registerLoader(type, loader);

	for (const chunk of Chunk.chunkInstances.values()) {
		if (chunk.isLoaded) {
			void chunkEntityRegistry.restoreEntitiesForChunk(chunk);
		}
	}
}

export function registerChunkBoundEntity(entity: ChunkBoundEntity): symbol {
	ensureChunkLoadedHook();
	return chunkEntityRegistry.registerEntity(entity);
}

export function unregisterChunkBoundEntity(handle: symbol | undefined): void {
	chunkEntityRegistry.unregisterEntity(handle);
}

export function registerDynamicBlockProvider(
	provider: DynamicBlockProvider,
	mutator?: DynamicBlockMutator,
): symbol {
	const handle = Symbol("dynamicBlockProvider");
	dynamicBlockProviders.push({ handle, provider, mutator });
	return handle;
}

export function unregisterDynamicBlockProvider(
	handle: symbol | undefined,
): void {
	if (!handle) {
		return;
	}
	for (let i = 0; i < dynamicBlockProviders.length; i++) {
		if (dynamicBlockProviders[i].handle === handle) {
			dynamicBlockProviders.splice(i, 1);
			return;
		}
	}
}

function sampleDynamicBlock(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): DynamicBlockSample | null {
	const providers = dynamicBlockProviders;
	if (providers.length === 0) {
		return null;
	}

	const ignored = options?.ignoredDynamicBlockProviders;

	for (let i = 0; i < providers.length; i++) {
		const entry = providers[i];
		if (ignored?.has(entry.handle)) {
			continue;
		}

		const sample = entry.provider(worldX, worldY, worldZ);
		if (sample && sample.blockId !== 0) {
			return sample;
		}
	}

	return null;
}

function tryMutateDynamicBlock(
	worldX: number,
	worldY: number,
	worldZ: number,
	blockId: number,
	blockState: number,
): boolean {
	const providers = dynamicBlockProviders;
	if (providers.length === 0) {
		return false;
	}

	for (let i = 0; i < providers.length; i++) {
		const mutator = providers[i].mutator;
		if (mutator && mutator(worldX, worldY, worldZ, blockId, blockState)) {
			return true;
		}
	}

	return false;
}

export function flushModifiedChunks(
	maxChunks = getUnloadBatchSize(),
): Promise<void> {
	return persistenceCoordinator.flushModifiedChunks(maxChunks);
}

export function flushChunkBoundEntities(): Promise<void> {
	return persistenceCoordinator.flushChunkBoundEntities(getUnloadBatchSize());
}

function scheduleChunkAndNeighborsRemesh(chunk: Chunk): void {
	const pool = ChunkWorkerPool.getInstance();

	pool.scheduleRemesh(chunk, true);

	const scheduleNeighbor = (neighbor: Chunk | undefined): void => {
		if (neighbor) {
			pool.scheduleRemesh(neighbor, true);
		}
	};

	scheduleNeighbor(chunk.getNeighbor(-1, 0, 0));
	scheduleNeighbor(chunk.getNeighbor(1, 0, 0));
	scheduleNeighbor(chunk.getNeighbor(0, -1, 0));
	scheduleNeighbor(chunk.getNeighbor(0, 1, 0));
	scheduleNeighbor(chunk.getNeighbor(0, 0, -1));
	scheduleNeighbor(chunk.getNeighbor(0, 0, 1));
}

export function updateChunksAround(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	renderDistance = SETTING_PARAMS.RENDER_DISTANCE,
	verticalRadius = SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
	prevChunkX?: number,
	prevChunkY?: number,
	prevChunkZ?: number,
	playerWorldX?: number,
	playerWorldZ?: number,
): void {
	ensureChunkLoadedHook();

	// ChunkStreamingController.updateChunksAround is synchronous; no promise.
	streamingController.updateChunksAround(
		chunkX,
		chunkY,
		chunkZ,
		renderDistance,
		verticalRadius,
		prevChunkX,
		prevChunkY,
		prevChunkZ,
		playerWorldX,
		playerWorldZ,
	);

	if (!processScheduler.processing) {
		void processScheduler.processQueues();
	}
}

function updateSliceDebugStats(state: InFlightProcessState): void {
	debugStats.lastProcessMs = performance.now() - state.sliceStartMs;
	debugStats.lastLoadedFromStorage = state.loadedFromStorageCount;
	debugStats.lastGenerated = state.generatedCount;
	debugStats.lastHydrated = state.hydratedCount;
	debugStats.lastUnloaded = state.unloadedCount;
	debugStats.lastSaved = state.savedCount;
	debugStats.lastOrphanRescued =
		streamingController.getLastOrphanSweepRescued();
	debugStats.totalOrphanRescued =
		streamingController.getTotalOrphanSweepRescued();
	debugStats.orphanCandidates = streamingController.getOrphanCandidateCount();
	debugStats.totalOrphanCandidatesInspected =
		streamingController.getTotalOrphanCandidatesInspected();
	debugStats.hydrationRecycledDrops =
		processScheduler.getHydrationRecycledDropCount();

	refreshQueueDebugSnapshot();
}

function finalizeProcessState(state: InFlightProcessState): void {
	updateSliceDebugStats(state);

	debugStats.totalProcessLoops += 1;
	debugStats.totalLoadedFromStorage += state.loadedFromStorageCount;
	debugStats.totalGenerated += state.generatedCount;
	debugStats.totalHydrated += state.hydratedCount;
	debugStats.totalUnloaded += state.unloadedCount;
	debugStats.totalSaved += state.savedCount;
}

function applyHydratedChunkFromSavedData(
	chunk: Chunk,
	savedData: SavedChunkData,
): void {
	chunkHydration.applyHydratedChunkFromSavedData(chunk, savedData, true);
}

function loadFarLodChunk(state: InFlightProcessState, chunk: Chunk): void {
	chunk.loadLodOnlyFromStorage(false);

	if (!state.chunksNeedingFullHydration.has(chunk.id)) {
		chunk.isTerrainScheduled = true;
		state.chunksNeedingFullHydration.add(chunk.id);
		state.hydrateIds.push(chunk.id);
		state.hydrateChunks.push(chunk);
	}
}

function loadNearLodChunk(chunk: Chunk, savedData: SavedChunkData): void {
	chunk.loadFromStorage(
		savedData.blocks,
		savedData.palette,
		savedData.isUniform,
		savedData.uniformBlockId,
		savedData.lightArray,
		true,
		true,
	);
}

function applyLoadedChunkFromSavedData(
	state: InFlightProcessState,
	request: QueuedChunkRequest,
	savedData: SavedChunkData,
): void {
	const chunk = request.chunk;
	const targetLod = request.desiredLod;

	// Multiplayer: a local save is at best a copy of an older server
	// snapshot — another player may have edited this chunk since it was
	// saved (even while it was unloaded). Never apply stored voxel data
	// without the server's confirmation. This covers BOTH loading stages:
	// near chunks (which would skip generation entirely once loaded) and
	// far chunks (which would otherwise feed stale voxel data through the
	// hydration stage — ApplyHydration applies the saved data without any
	// server request). Route to generation instead, which in remote mode
	// sends the chunk's version to the server so it can confirm the local
	// copy (ChunkUnchanged) or return the authoritative data.
	if (ChunkWorkerPool.getInstance().isRemoteGenerationEnabled()) {
		if (!chunk.isLoaded && !state.chunksToGenerateIds.has(chunk.numericId)) {
			chunk.isTerrainScheduled = true;
			state.chunksToGenerateIds.add(chunk.numericId);
			state.chunksToGenerate.push(chunk);
		}
		return;
	}

	state.loadedFromStorageCount++;
	chunk.lodLevel = targetLod;

	if (targetLod >= 2) {
		loadFarLodChunk(state, chunk);
		return;
	}

	loadNearLodChunk(chunk, savedData);
}

export function deleteBlock(
	worldX: number,
	worldY: number,
	worldZ: number,
	scheduleLiquidUpdates = true,
) {
	if (tryMutateDynamicBlock(worldX, worldY, worldZ, 0, 0)) {
		return;
	}

	worldMutations.deleteBlock(worldX, worldY, worldZ);
	if (
		scheduleLiquidUpdates &&
		!ChunkWorkerPool.getInstance().isRemoteGenerationEnabled()
	) {
		scheduleBlockBreakWaterUpdates(worldX, worldY, worldZ);
		checkNewInfiniteSource(worldX, worldY, worldZ);
	}
}

export function setBlock(
	worldX: number,
	worldY: number,
	worldZ: number,
	blockId: number,
	state = 0,
	scheduleLiquidUpdates = true,
) {
	if (tryMutateDynamicBlock(worldX, worldY, worldZ, blockId, state)) {
		return;
	}

	worldMutations.setBlock(worldX, worldY, worldZ, blockId, state);
	if (
		scheduleLiquidUpdates &&
		!ChunkWorkerPool.getInstance().isRemoteGenerationEnabled()
	) {
		scheduleBlockPlaceWaterUpdates(worldX, worldY, worldZ, blockId);
	}
}

export function getBlockByWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): number {
	const sample = sampleDynamicBlock(worldX, worldY, worldZ, options);
	return sample
		? sample.blockId
		: worldMutations.getBlockByWorldCoords(worldX, worldY, worldZ);
}

export function getTerrainBlockByWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
): number {
	return worldMutations.getBlockByWorldCoords(worldX, worldY, worldZ);
}

export function getBlockStateByWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): number {
	const sample = sampleDynamicBlock(worldX, worldY, worldZ, options);
	return sample
		? sample.blockState
		: getBlockStateFromMutations(worldX, worldY, worldZ);
}

// PERF: Allocation-free combined lookup. Writes into a reusable out object
// to avoid per-call object allocation in hot paths (collision, raycasting).
export type BlockAndStateOut = { blockId: number; blockState: number };

export function getBlockAndStateByWorldCoordsInto(
	worldX: number,
	worldY: number,
	worldZ: number,
	out: BlockAndStateOut,
	options?: DynamicBlockQueryOptions,
): BlockAndStateOut {
	const sample = sampleDynamicBlock(worldX, worldY, worldZ, options);
	if (sample) {
		out.blockId = sample.blockId;
		out.blockState = sample.blockState;
		return out;
	}
	// PERF: single resolveCoords for both fields (was two: one for the block
	// id, one for the state), avoiding a redundant BigInt packCoords getChunkFast
	// on every chunk-boundary crossing.
	worldMutations.getBlockAndStateAtWorldCoordsInto(worldX, worldY, worldZ, out);
	return out;
}

export type ResolvedBlock = {
	blockId: number;
	blockState: number;
	loaded: boolean;
	unloaded: boolean;
};

// PERF: single-resolve collidable-block lookup for the collision samplers.
// Resolves the chunk once (cached) and reports whether it is unloaded so the
// caller can treat it as solid terrain — replacing the old
// isChunkLoadedAtWorldCoords() + getBlockAndStateByWorldCoords() pair, which
// resolved the chunk twice per voxel.
//
// CORRECTNESS: this writes into a caller-supplied `out`. The previous shape
// returned a module-level singleton, so two calls' results aliased each other.
// Several call sites held `below`/`head`/`head2` from three consecutive
// lookups and compared them as if they were distinct cells; they were the same
// object, so each guard silently collapsed to a single-cell test. The allocating
// wrapper below makes that mistake impossible. Per-voxel callers that must not
// allocate own an `out` and call this directly.
export function resolveBlockAtWorldCoordsInto(
	worldX: number,
	worldY: number,
	worldZ: number,
	out: ResolvedBlock,
	options?: DynamicBlockQueryOptions,
): ResolvedBlock {
	const sample = sampleDynamicBlock(worldX, worldY, worldZ, options);
	if (sample) {
		out.blockId = sample.blockId;
		out.blockState = sample.blockState;
		out.loaded = true;
		out.unloaded = false;
		return out;
	}
	worldMutations.getBlockAndStateAtWorldCoordsInto(worldX, worldY, worldZ, out);
	out.unloaded = !out.loaded;
	return out;
}

/**
 * Allocating convenience wrapper.
 *
 * Returns a fresh object per call, so holding several results across
 * intervening lookups is safe. Hot paths (collision sweeps, raycast steps,
 * column scans) should call {@link resolveBlockAtWorldCoordsInto} with their
 * own scratch instead — this allocates one small object per voxel.
 */
export function resolveBlockAtWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): ResolvedBlock {
	return resolveBlockAtWorldCoordsInto(
		worldX,
		worldY,
		worldZ,
		{ blockId: 0, blockState: 0, loaded: false, unloaded: false },
		options,
	);
}

/**
 * Allocating convenience wrapper — see {@link resolveBlockAtWorldCoords}.
 * Per-voxel callers should use {@link getBlockAndStateByWorldCoordsInto}.
 */
export function getBlockAndStateByWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): BlockAndStateOut {
	return getBlockAndStateByWorldCoordsInto(
		worldX,
		worldY,
		worldZ,
		{ blockId: 0, blockState: 0 },
		options,
	);
}

export function getLightByWorldCoords(
	worldX: number,
	worldY: number,
	worldZ: number,
	options?: DynamicBlockQueryOptions,
): number {
	const dynamicSample = sampleDynamicBlock(worldX, worldY, worldZ, options);
	if (dynamicSample) {
		return dynamicSample.lightLevel;
	}

	const chunkX = worldToChunkCoord(worldX);
	const chunkY = worldToChunkCoord(worldY);
	const chunkZ = worldToChunkCoord(worldZ);
	// PERF: cached chunk lookup avoids the BigInt packCoords getChunkFast on the
	// common (same/recent chunk) case.
	const chunk = getChunkFast(chunkX, chunkY, chunkZ);

	if (!chunk?.isLoaded) {
		return 15 << Chunk.SKY_LIGHT_SHIFT;
	}

	// PERF: read straight from the chunk resolved above.  Delegating to
	// worldMutations.getLightByWorldCoords threw this resolution away and
	// repeated it — three more worldToChunkCoord/worldToBlockCoord pairs plus a
	// second ring-cache probe, for every light sample.  Particles, HUD, mob
	// lighting and arrow trails all sample light per entity per frame, so the
	// duplicate work is not amortised by anything.
	return chunk.getLight(
		worldToBlockCoord(worldX),
		worldToBlockCoord(worldY),
		worldToBlockCoord(worldZ),
	);
}

function collectChunkEntityPayloads(): ReadonlyMap<
	bigint,
	SavedChunkEntityData[]
> {
	_entityPayloadMap.clear();
	const entitiesByChunk = _entityPayloadMap;

	for (const entity of chunkEntityRegistry.getRegisteredEntities().values()) {
		const chunkId = getEntityChunkId(entity);
		const serialized = serializeEntityForReload(entity);

		if (chunkId === null || !serialized) {
			continue;
		}

		const list = entitiesByChunk.get(chunkId);
		if (list) {
			list.push(serialized);
		} else {
			entitiesByChunk.set(chunkId, [serialized]);
		}
	}

	return entitiesByChunk;
}
