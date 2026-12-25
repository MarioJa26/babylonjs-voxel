import { estimatePhysicalCores } from "@/code/Lib/estimatePhysicalCores";
import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { FRAME_WORK_BUDGET, FrameWorkKind } from "@/code/Lib/FrameWorkBudget";
import { RemoteGenerationPump } from "@/code/Network/chunk/RemoteGenerationPump";
import type { RemoteChunkProvider } from "../../Network/chunk/RemoteChunkProvider";
import { getWorldNameFromUrl, worldSeedFor } from "../Core/WorldContext";
import { WorldStorage } from "../Core/WorldStorage";
import { SETTING_PARAMS } from "../Settings/SETTINGS_PARAMS";
import { shapeInitPromise } from "../Shape/BlockShapes";
import { addChunkDisposeHook, Chunk } from "./Chunk";
import { packCoords } from "./DataStructures/ChunkCoords";
import type { MeshData } from "./DataStructures/MeshData";
import { MeshResultQueue } from "./DataStructures/MeshResultQueue";
import { RemeshHeap } from "./DataStructures/RemeshHeap";
import {
	type DistantTerrainGeneratedMessage,
	type DistantTerrainTask,
	type FarTileGeneratedMessage,
	type FullMeshMessage,
	type LightDirtyMessage,
	type MeshWorkerResponse,
	type RelightMeshMissMessage,
	TaskType,
	type TerrainGeneratedMessage,
	type WorkerResponseData,
	WorkerTaskType,
} from "./DataStructures/WorkerMessageType";
import { BackgroundLodScanner } from "./LOD/BackgroundLodScanner";
import { ChunkLifecycle } from "./Loading/ChunkLifecycle";
import {
	isCompletelyEmptyChunk,
	isUniformSolidMeshSkippable,
} from "./Meshing/ChunkEmptiness";
import { precomputeClosedFaceMasks } from "./Meshing/ChunkFaceMasks";
import { createMeshFromData } from "./Meshing/ChunkMesher";
import {
	flushDirtyMergedGroups,
	setRequestFlush,
} from "./Meshing/MergedMeshManager";
import { peekChunk } from "./Runtime/ChunkRegistry";
import { DeferredLightStore } from "./Runtime/DeferredLightStore";
import { DispatchAccounting } from "./Runtime/DispatchAccounting";
import { DistantTerrainScheduler } from "./Runtime/DistantTerrainScheduler";
import { FarTileScheduler, type FarTileTask } from "./Runtime/FarTileScheduler";
import { IdleWorkerTracker } from "./Runtime/IdleWorkerTracker";
import { KeyedTaskQueue } from "./Runtime/KeyedTaskQueue";
import { LightDirtyPump } from "./Runtime/LightDirtyPump";
import {
	LightRegistrationDrain,
	UnregisterCoalescer,
} from "./Runtime/LightRegistration";
import { NeighborHealDebouncer } from "./Runtime/NeighborHealDebouncer";
import {
	hasStableVoxelNeighborsForCachedMesh,
	maybeRemeshNeighborsNowStable,
	scheduleChunkAndNeighborsRemesh,
} from "./Runtime/NeighborHelpers";
import {
	packInflightKey,
	RemeshFlightTracker,
} from "./Runtime/RemeshFlightTracker";
import { RemeshSaveDebouncer } from "./Runtime/RemeshSaveDebouncer";
import { RemeshStaging } from "./Runtime/RemeshStaging";
import { TerrainTaskQueue } from "./Runtime/TerrainTaskQueue";
import {
	ChunkWorker,
	NEIGHBOR_OFFSETS_26,
	neighborMaskCache,
} from "./Worker/chunkWorker";

export type WorkerMessageData = WorkerResponseData;

const _meshApplyScratch: {
	opaque: MeshData | null;
	water: MeshData | null;
	cutout: MeshData | null;
} = {
	opaque: null,
	water: null,
	cutout: null,
};

export type ChunkWorkerPoolDebugStats = {
	workerCount: number;
	idleWorkers: number;
	busyWorkers: number;
	peakBusyWorkers: number;
	remeshQueueLength: number;
	terrainQueueLength: number;
	lodPrecomputeQueueLength: number;
	relightQueueLength: number;
	distantTerrainQueueLength: number;
	meshResultQueueLength: number;
	deferredLightingQueueLength: number;
	deferredLightingSeedStateCount: number;
	deferredLightingPumpScheduled: boolean;
	deferredLightingEnqueuedTotal: number;
	deferredLightingSeedReplacedTotal: number;
	deferredLightingProcessedLastFrame: number;
	deferredLightingProcessedTotal: number;
	deferredLightingDroppedTotal: number;
	dispatchBudgetPerTick: number;
	lastDispatchCount: number;
	totalDispatchCount: number;
	lastMeshDrainMs: number;
	lastMeshProcessed: number;
	totalMeshProcessed: number;
	meshAppliedTotal: number;
	meshCachedForOtherLodTotal: number;
	meshStaleDroppedTotal: number;
	meshUnknownChunkDroppedTotal: number;
	remeshDropNotLoaded: number;
	remeshDropNoVoxels: number;
	remeshDropEmpty: number;
	remeshDropLatch: number;
	remeshDropNotQueued: number;
	remeshDropSameLodInflight: number;
	remeshDispatched: number;
	meshOverflowRequeuedTotal: number;
	meshRecycledBuffersTotal: number;
	meshRecycledBytesTotal: number;
	totalTerrainDispatches: number;
	totalRemeshDispatches: number;
	totalLodPrecomputeDispatches: number;
	totalRelightDispatches: number;
	totalDistantDispatches: number;
	lightDirtyQueueLength: number;
	lightDirtyProcessedLastFrame: number;
	lightDirtyProcessedTotal: number;
	lightDispatches: number;
	workerDispatchCounts: number[];
	lastDispatchWorkerIndices: number[];
};

function pushRecyclableBuffer(scratch: ArrayBuffer[], arr: Uint8Array): void {
	const buf = arr.buffer;
	if (buf instanceof ArrayBuffer && buf.byteLength > 0) scratch.push(buf);
}

type WorkerTaskContextShape = {
	taskType: TaskType;
	chunk: Chunk | null;
	lod: number;
	distantTask: DistantTerrainTask | null;
	terrainDeferLighting: boolean;
};
type WorkerTaskContext = WorkerTaskContextShape | null;

// Shared so disposing a chunk does not allocate 32 closures.
const toDeadPrecompute = (item: { chunk: Chunk | null; lod: number }) => ({
	chunk: null,
	lod: item.lod,
});
const toDeadRelight = () => null;

export class ChunkWorkerPool {
	private static instance: ChunkWorkerPool | undefined;
	private static readonly WORKER_ERROR_COOLDOWN_MS = 120;
	private static readonly MIN_AUTO_POOL_SIZE = 2;
	private static readonly MAX_AUTO_POOL_SIZE = 12;
	private static readonly DEFERRED_LIGHTING_BUDGET_MS = 2.0;
	private static readonly DEFERRED_LIGHTING_MAX_CHUNKS_PER_FRAME = 64;

	private static readonly MAX_MESH_QUEUE = 512;

	private static readonly LIGHT_WORKER_INDEX = 0;

	private workers: ChunkWorker[] = [];
	private workerTaskContext: WorkerTaskContext[] = [];
	private persistentTaskCtx: WorkerTaskContextShape[] = [];

	/*
	 * Static hook from ChunkLoadingSystem, which owns the streaming controller.
	 * ChunkWorkerPool cannot import it directly (controller imports the pool).
	 */
	private static desiredChunkProvider: ((chunk: Chunk) => boolean) | null =
		null;

	public static setDesiredChunkProvider(
		provider: ((chunk: Chunk) => boolean) | null,
	): void {
		ChunkWorkerPool.desiredChunkProvider = provider;
	}

	private remote = new RemoteGenerationPump({
		registerChunk: (chunk) => {
			this.broadcastLightRegister(chunk);
			this.broadcastVoxelRegister(chunk);
		},
		queueLocalTerrain: (chunk) => this.queueLocalTerrainGeneration(chunk),
		schedulePump: () => this.scheduleProcessQueuePump(),
		isChunkDesired: (chunk) =>
			ChunkWorkerPool.desiredChunkProvider?.(chunk) ?? true,
	});

	public isRemoteGenerationEnabled(): boolean {
		return this.remote.isRemoteGenerationEnabled();
	}

	private distantTerrainSharedInit: {
		positionsBuffer: SharedArrayBuffer;
		normalsBuffer: SharedArrayBuffer;
		surfaceTilesBuffer: SharedArrayBuffer;
		radius: number;
		gridStep: number;
	} | null = null;

	private workerRestartAtMs: number[] = [];

	private remeshStaging = new RemeshStaging();
	private remeshHeap = new RemeshHeap();

	private dispatchAccounting = new DispatchAccounting();
	private _lastHeartbeatSeq: number[] = [];

	private terrainTasks = new TerrainTaskQueue();
	private deferredLight = new DeferredLightStore();
	private deferredLightingPumpScheduled = false;

	private debugLightSeedTracking = false;
	private debugLightSeedLengths = new Map<bigint, number>();

	public enableDebugLightSeedTracking(): void {
		this.debugLightSeedTracking = true;
	}

	public debugLightSeedLength(chunkId: bigint): number | undefined {
		return this.debugLightSeedLengths.get(chunkId);
	}

	private distantTerrain = new DistantTerrainScheduler();
	private lodPrecomputes = new KeyedTaskQueue<{
		chunk: Chunk | null;
		lod: number;
	}>(true);
	private lodScanner = new BackgroundLodScanner();
	private readonly lodScanHost = {
		queuedCount: (): number => this.lodPrecomputes.pendingCount,
		hasQueued: (key: number): boolean => this.lodPrecomputes.hasKey(key),
		enqueue: (chunk: Chunk, lod: number, key: number): void => {
			this.lodPrecomputes.enqueue({ chunk, lod }, key);
		},
		kick: (): void => {
			this.updateQueueDebugStats();
			this.processQueue();
		},
	};

	private relights = new KeyedTaskQueue<Chunk | null>();

	private remeshFlight = new RemeshFlightTracker();

	private idleWorkers = new IdleWorkerTracker();

	private meshResults = new MeshResultQueue();
	private readonly _recycleScratch: ArrayBuffer[] = [];
	private _summaryApplied = 0;
	private _summaryDropped = 0;
	private remeshFlushScheduled = false;
	private processQueuePumpScheduled = false;
	private meshDrainScheduled = false;
	private insideMeshDrain = false;

	private static readonly MESH_DRAIN_BUDGET_MS = 5.5;
	private static readonly MESH_INGEST_BUDGET_MS = 3.5;
	private static readonly MESH_FLUSH_MIN_BUDGET_MS = 2.0;
	private static readonly WORK_PROCESS_QUEUE = 1 << 0;
	private static readonly WORK_MESH = 1 << 1;
	private static readonly WORK_DEFERRED_LIGHT = 1 << 2;
	private static readonly WORK_LIGHT_REG = 1 << 3;
	private static readonly WORK_REMESH_FLUSH = 1 << 4;
	private static readonly WORK_LIGHT_DIRTY = 1 << 5;
	private _pendingWorkFlags = 0;
	private _centralSchedulerScheduled = false;

	private remeshSaver = new RemeshSaveDebouncer();
	private neighborHeals = new NeighborHealDebouncer((chunk, priority) =>
		this.scheduleRemesh(chunk, priority),
	);

	private static readonly _flushPendingScratch: Array<[Chunk, boolean]> = [];

	private readonly _boundScheduleRemesh = this.scheduleRemesh.bind(this);
	private readonly _boundScheduleHealRemesh =
		this.scheduleDeferredNeighborHeal.bind(this);

	private nextLightSeqCounter = 1;
	private lightDirty = new LightDirtyPump();
	private lightDirtyPumpScheduled = false;
	private lightChunkByHeaderSlot: Map<number, Chunk> = new Map();
	private lightHeaderBuffer: SharedArrayBuffer | null = null;
	private closedFaceMaskBuffer: SharedArrayBuffer | null = null;

	private debugStats: ChunkWorkerPoolDebugStats = {
		workerCount: 0,
		idleWorkers: 0,
		busyWorkers: 0,
		peakBusyWorkers: 0,
		remeshQueueLength: 0,
		terrainQueueLength: 0,
		lodPrecomputeQueueLength: 0,
		relightQueueLength: 0,
		distantTerrainQueueLength: 0,
		meshResultQueueLength: 0,
		deferredLightingQueueLength: 0,
		deferredLightingSeedStateCount: 0,
		deferredLightingPumpScheduled: false,
		deferredLightingEnqueuedTotal: 0,
		deferredLightingSeedReplacedTotal: 0,
		deferredLightingProcessedLastFrame: 0,
		deferredLightingProcessedTotal: 0,
		deferredLightingDroppedTotal: 0,
		dispatchBudgetPerTick: 0,
		lastDispatchCount: 0,
		totalDispatchCount: 0,
		lastMeshDrainMs: 0,
		lastMeshProcessed: 0,
		totalMeshProcessed: 0,
		meshAppliedTotal: 0,
		meshCachedForOtherLodTotal: 0,
		meshStaleDroppedTotal: 0,
		meshUnknownChunkDroppedTotal: 0,
		remeshDropNotLoaded: 0,
		remeshDropNoVoxels: 0,
		remeshDropEmpty: 0,
		remeshDropLatch: 0,
		remeshDropNotQueued: 0,
		remeshDropSameLodInflight: 0,
		remeshDispatched: 0,
		meshOverflowRequeuedTotal: 0,
		meshRecycledBuffersTotal: 0,
		meshRecycledBytesTotal: 0,
		totalTerrainDispatches: 0,
		totalRemeshDispatches: 0,
		totalLodPrecomputeDispatches: 0,
		totalRelightDispatches: 0,
		totalDistantDispatches: 0,
		lightDirtyQueueLength: 0,
		lightDirtyProcessedLastFrame: 0,
		lightDirtyProcessedTotal: 0,
		lightDispatches: 0,
		workerDispatchCounts: [],
		lastDispatchWorkerIndices: [],
	};

	private getDispatchBudgetPerTick(): number {
		const configured = SETTING_PARAMS.CHUNK_WORKER_DISPATCH_BUDGET_PER_TICK | 0;
		if (configured <= 0) return Number.POSITIVE_INFINITY;
		return Math.max(configured, this.workers.length);
	}

	private hasPendingTasks(): boolean {
		return (
			this.terrainTasks.size > 0 ||
			this.remeshHeap.length > 0 ||
			this.lodPrecomputes.hasPending ||
			this.relights.hasPending ||
			this.distantTerrain.hasPending ||
			this.farTiles.hasPending
		);
	}

	private getEffectiveIdleWorkerCount(): number {
		return this.idleWorkers.effectiveCount;
	}

	private scheduleProcessQueuePump(): void {
		if (this.processQueuePumpScheduled) return;
		this.processQueuePumpScheduled = true;
		if (this.getEffectiveIdleWorkerCount() > 0 && this.hasPendingTasks()) {
			this.processQueue();
			this.processQueuePumpScheduled = false;
		} else {
			this._scheduleCentralWork(ChunkWorkerPool.WORK_PROCESS_QUEUE);
		}
	}

	private updateQueueDebugStats(): void {
		const stats = this.debugStats;
		stats.workerCount = this.workers.length;
		stats.idleWorkers = this.getEffectiveIdleWorkerCount();
		const busy = Math.max(0, stats.workerCount - stats.idleWorkers);
		stats.busyWorkers = busy;
		if (busy > stats.peakBusyWorkers) stats.peakBusyWorkers = busy;
		stats.remeshQueueLength = this.remeshHeap.length;
		stats.terrainQueueLength = this.terrainTasks.size;
		stats.lodPrecomputeQueueLength = this.lodPrecomputes.pendingCount;
		stats.relightQueueLength = this.relights.pendingCount;
		stats.distantTerrainQueueLength = this.distantTerrain.pendingCount;
		stats.meshResultQueueLength = this.meshResults.pendingCount;
		stats.deferredLightingQueueLength = this.deferredLight.pendingCount;
		stats.deferredLightingSeedStateCount = this.deferredLight.seedStateCount;
		stats.deferredLightingPumpScheduled = this.deferredLightingPumpScheduled;
		const budget = this.getDispatchBudgetPerTick();
		stats.dispatchBudgetPerTick = Number.isFinite(budget) ? budget : 0;
	}

	public getDebugStats(): ChunkWorkerPoolDebugStats {
		this.updateQueueDebugStats();
		const stats = this.debugStats;
		stats.lastDispatchCount = this.dispatchAccounting.lastDispatchCount;
		stats.totalDispatchCount = this.dispatchAccounting.totalDispatchCount;
		this.dispatchAccounting.copyCountsInto(stats.workerDispatchCounts);
		this.dispatchAccounting.copyRecentInto(stats.lastDispatchWorkerIndices);
		return stats;
	}

	private recordWorkerDispatch(workerIndex: number): void {
		this.dispatchAccounting.record(workerIndex);
	}

	private setWorkerTaskContext(
		workerIndex: number,
		taskType: TaskType,
		chunk: Chunk | null = null,
		lod = -1,
		distantTask: DistantTerrainTask | null = null,
		terrainDeferLighting = true,
	): void {
		let ctx = this.persistentTaskCtx[workerIndex];
		if (ctx === undefined) {
			ctx = { taskType, chunk, lod, distantTask, terrainDeferLighting };
			this.persistentTaskCtx[workerIndex] = ctx;
		} else {
			ctx.taskType = taskType;
			ctx.chunk = chunk;
			ctx.lod = lod;
			ctx.distantTask = distantTask;
			ctx.terrainDeferLighting = terrainDeferLighting;
		}
		this.workerTaskContext[workerIndex] = ctx;
	}

	private clearWorkerTaskContext(workerIndex: number): void {
		const ctx = this.persistentTaskCtx[workerIndex];
		if (ctx !== undefined) {
			// The context object is reused; do not let it pin finished work.
			ctx.chunk = null;
			ctx.distantTask = null;
		}
		this.workerTaskContext[workerIndex] = null;
	}

	private resolveChunkByMessageId(chunkId: bigint): Chunk | undefined {
		return Chunk.chunkInstances.get(chunkId);
	}

	private isSameLodRemeshInflight(chunk: Chunk): boolean {
		return this.remeshFlight.isSameLodInflight(chunk);
	}

	public onDistantTerrainGenerated:
		| ((data: DistantTerrainGeneratedMessage) => void)
		| null = null;

	public invalidateDistantTerrain(): void {
		this.distantTerrain.invalidate();
	}

	private isDistantTerrainWorkerReadyAndIdle(): boolean {
		const workerIndex = this.distantTerrain.assignedWorker;
		return (
			this.distantTerrain.isWorkerReady(workerIndex) &&
			this.idleWorkers.has(workerIndex)
		);
	}

	private _markWorkerIdle(workerIndex: number): void {
		this.idleWorkers.markIdle(workerIndex);
	}

	private _removeWorkerFromIdle(workerIndex: number): void {
		this.idleWorkers.remove(workerIndex);
	}

	private _consumeNextIdleWorker(): number {
		return this.idleWorkers.consumeNext();
	}

	private terrainWorkerForColumn(chunkX: number, chunkZ: number): number {
		const n = this.workers.length;
		if (n <= 1) return 0;
		const h = (Math.imul(chunkX, 73856093) ^ Math.imul(chunkZ, 19349663)) >>> 0;
		return 1 + (h % (n - 1));
	}

	private _swapPreferredIdleWorkerToFront(preferred: number): boolean {
		return this.idleWorkers.swapPreferredToFront(preferred);
	}

	private handleWorkerFailure(workerIndex: number, reason: unknown): void {
		const context = this.workerTaskContext[workerIndex];
		this.workerTaskContext[workerIndex] = null;

		if (context?.taskType === TaskType.DistantTerrain) {
			this.distantTerrain.clearInFlight();
		}

		if (context?.taskType === TaskType.FarTile) {
			this.farTiles.markCompleted();
		}

		if (
			(context?.taskType === TaskType.Remesh ||
				context?.taskType === TaskType.LodPrecompute ||
				context?.taskType === TaskType.Relight) &&
			context.chunk
		) {
			this.remeshFlight.clear(context.chunk, context.lod);
		}

		if (context?.taskType === TaskType.Terrain && context.chunk) {
			context.chunk.isTerrainScheduled = false;
			this.scheduleTerrainGeneration(
				context.chunk,
				context.terrainDeferLighting ?? true,
			);
		} else if (
			context?.taskType === TaskType.Remesh &&
			context.chunk?.isLoaded
		) {
			this.scheduleRemesh(context.chunk, true);
		} else if (
			context?.taskType === TaskType.Relight &&
			context.chunk?.isLoaded
		) {
			this.scheduleRemesh(context.chunk, true);
		} else if (context?.taskType === TaskType.LodPrecompute && context.chunk) {
			const key = packInflightKey(context.chunk.numericId, context.lod);
			this.lodPrecomputes.enqueue(
				{ chunk: context.chunk, lod: context.lod },
				key,
			);
		} else if (
			context?.taskType === TaskType.DistantTerrain &&
			context.distantTask
		) {
			this.distantTerrain.pushBack(context.distantTask);
		} else if (context?.taskType === TaskType.FarTile) {
		}

		if (context?.chunk) {
			Chunk.markOrphanCandidate?.(context.chunk);
		}

		this._removeWorkerFromIdle(workerIndex);
		this.distantTerrain.unmark(workerIndex);

		try {
			this.workers[workerIndex]?.terminate();
		} catch {}

		const now = performance.now();
		const earliestRestart =
			(this.workerRestartAtMs[workerIndex] ?? 0) +
			ChunkWorkerPool.WORKER_ERROR_COOLDOWN_MS;
		const delay = Math.max(0, earliestRestart - now);

		const restart = () => {
			const holder: { worker?: ChunkWorker } = {};
			const onMessageTerrain = this.makeTerrainMessageHandler(
				workerIndex,
				() => holder.worker,
			);
			const onMessageMesh = this.makeMeshMessageHandler(
				workerIndex,
				() => holder.worker,
			);
			const onError = (ev: ErrorEvent | Event) => {
				console.error(`Chunk worker ${workerIndex} error`, ev, reason);
				this.handleWorkerFailure(workerIndex, ev);
			};

			const replacement = new ChunkWorker(
				workerIndex,
				onMessageTerrain,
				onMessageMesh,
			);
			replacement.setOnError(onError);
			holder.worker = replacement;

			this.applyWorldSeed(replacement);

			this.workers[workerIndex] = replacement;
			this.workerRestartAtMs[workerIndex] = performance.now();
			this.clearWorkerTaskContext(workerIndex);

			this.flushPendingUnregisters();

			if (this.lightHeaderBuffer && workerIndex === 0) {
				replacement.initLightShared(this.lightHeaderBuffer);
				if (this.closedFaceMaskBuffer) {
					replacement.postLightSetClosedFaceMask(this.closedFaceMaskBuffer);
				}
				for (const [, chunk] of Chunk.chunkInstances) {
					if (chunk.isLoaded) {
						const snap = chunk.getLightStorageSnapshot();
						replacement.postLightRegisterChunk({
							seq: this.nextLightSeq(),
							chunkId: chunk.id,
							chunkX: chunk.chunkX,
							chunkY: chunk.chunkY,
							chunkZ: chunk.chunkZ,
							headerSlot: chunk.lightHeaderSlot,
							blockSAB: snap.blockSAB,
							lightSAB: snap.lightSAB,
							paletteSAB: snap.paletteSAB,
							blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
						});
					}
				}
			}

			for (const [, chunk] of Chunk.chunkInstances) {
				if (chunk.isLoaded) {
					const snap = chunk.getLightStorageSnapshot();
					replacement.postVoxelRegisterChunk({
						chunkId: chunk.id,
						chunkX: chunk.chunkX,
						chunkY: chunk.chunkY,
						chunkZ: chunk.chunkZ,
						isUniform: chunk.isUniform,
						uniformBlockId: chunk.uniformBlockId,
						blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
						direct: true,
						blockSAB: snap.blockSAB,
						paletteSAB: snap.paletteSAB,
						lightSAB: snap.lightSAB,
					});
				}
			}

			if (this.distantTerrainSharedInit) {
				const {
					positionsBuffer,
					normalsBuffer,
					surfaceTilesBuffer,
					radius,
					gridStep,
				} = this.distantTerrainSharedInit;
				replacement.initDistantTerrainShared(
					positionsBuffer,
					normalsBuffer,
					surfaceTilesBuffer,
					radius,
					gridStep,
				);
			}

			this._markWorkerIdle(workerIndex);
			this.processQueue();
		};

		if (delay > 0) {
			window.setTimeout(restart, delay);
		} else {
			restart();
		}
	}

	public nextLightSeq(): number {
		return this.nextLightSeqCounter++;
	}

	public postLightMutate(req: {
		chunkId: bigint;
		headerSlot: number;
		x: number;
		y: number;
		z: number;
		oldPacked: number;
		newPacked: number;
		seq: number;
	}): void {
		this.getLightWorker().postLightMutate(req);
		this.debugStats.lightDispatches++;
	}

	public postLightMutateBatch(req: {
		chunkId: bigint;
		headerSlot: number;
		muts: Uint32Array;
		seq: number;
	}): void {
		this.getLightWorker().postLightMutateBatch(req);
		this.debugStats.lightDispatches++;
	}

	public postLightAddEmission(req: {
		chunkId: bigint;
		headerSlot: number;
		x: number;
		y: number;
		z: number;
		level: number;
		seq: number;
	}): void {
		this.getLightWorker().postLightAddEmission(req);
		this.debugStats.lightDispatches++;
	}

	public postLightSkyReconcile(req: {
		chunkId: bigint;
		headerSlot: number;
		seq: number;
	}): void {
		this.getLightWorker().postLightSkyReconcile(req);
		this.debugStats.lightDispatches++;
	}

	public postLightPropagateDeferred(req: {
		chunkId: bigint;
		headerSlot: number;
		seedQueue: Uint16Array;
		seedLength: number;
		seq: number;
	}): void {
		this.getLightWorker().postLightPropagateDeferred(req);
		this.debugStats.lightDispatches++;
	}

	public enqueueDeferredLightFromSunlightInit(
		chunk: Chunk,
		seedQueue: Uint16Array,
		seedLength: number,
	): void {
		this.enqueueDeferredLightingRefinement(chunk, seedQueue, seedLength);
	}

	private getLightWorker(): ChunkWorker {
		if (this.workers.length === 0) {
			throw new Error(
				"ChunkWorkerPool has no workers; cannot post light task.",
			);
		}
		return this.workers[ChunkWorkerPool.LIGHT_WORKER_INDEX];
	}

	private broadcastLightRegister(chunk: Chunk): void {
		this.flushPendingUnregisters();
		const snap = chunk.getLightStorageSnapshot();
		this.getLightWorker().postLightRegisterChunk({
			seq: this.nextLightSeq(),
			chunkId: chunk.id,
			chunkX: chunk.chunkX,
			chunkY: chunk.chunkY,
			chunkZ: chunk.chunkZ,
			headerSlot: chunk.lightHeaderSlot,
			blockSAB: snap.blockSAB,
			lightSAB: snap.lightSAB,
			paletteSAB: snap.paletteSAB,
			blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
		});
	}

	private broadcastLightUpdateBuffers(chunk: Chunk): void {
		this.flushPendingUnregisters();
		const snap = chunk.getLightStorageSnapshot();
		this.getLightWorker().postLightUpdateBuffers({
			chunkId: chunk.id,
			headerSlot: chunk.lightHeaderSlot,
			blockSAB: snap.blockSAB,
			paletteSAB: snap.paletteSAB,
			lightSAB: snap.lightSAB,
			blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
		});
	}

	private unregisters = new UnregisterCoalescer({
		postLightBatch: (ids) =>
			this.getLightWorker().postLightUnregisterChunkBatch(ids),
		postVoxelBatch: (coords) => {
			for (let i = 0; i < this.workers.length; i++) {
				this.workers[i].postVoxelUnregisterChunkBatch(coords);
			}
		},
	});

	private broadcastLightUnregister(chunk: Chunk): void {
		this.lightDirty.dropSlot(chunk.lightHeaderSlot);
		this.unregisters.enqueueLight(chunk.id);
	}

	private broadcastVoxelUnregister(chunk: Chunk): void {
		this.unregisters.enqueueVoxel(chunk.chunkX, chunk.chunkY, chunk.chunkZ);
	}

	private flushPendingUnregisters(): void {
		this.unregisters.flush();
	}

	private broadcastVoxelRegister(chunk: Chunk): void {
		this.flushPendingUnregisters();
		const snap = chunk.getLightStorageSnapshot();
		for (let i = 0; i < this.workers.length; i++) {
			this.workers[i].postVoxelRegisterChunk({
				chunkId: chunk.id,
				chunkX: chunk.chunkX,
				chunkY: chunk.chunkY,
				chunkZ: chunk.chunkZ,
				isUniform: chunk.isUniform,
				uniformBlockId: chunk.uniformBlockId,
				blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
				direct: true,
				blockSAB: snap.blockSAB,
				paletteSAB: snap.paletteSAB,
				lightSAB: snap.lightSAB,
			});
		}
	}

	private broadcastVoxelUpdateBuffers(chunk: Chunk): void {
		this.flushPendingUnregisters();
		const snap = chunk.getLightStorageSnapshot();
		for (let i = 0; i < this.workers.length; i++) {
			this.workers[i].postVoxelUpdateBuffers({
				chunkId: chunk.id,
				chunkX: chunk.chunkX,
				chunkY: chunk.chunkY,
				chunkZ: chunk.chunkZ,
				isUniform: chunk.isUniform,
				uniformBlockId: chunk.uniformBlockId,
				blockStorageBytesPerElement: snap.blockStorageBytesPerElement,
				blockSAB: snap.blockSAB,
				paletteSAB: snap.paletteSAB,
				lightSAB: snap.lightSAB,
			});
		}
	}

	private lightRegDrain = new LightRegistrationDrain();
	private _lightRegDrainScheduled = false;

	private onLightChunkLoaded(chunk: Chunk, fromStorage: boolean): void {
		this.invalidateNeighborMasks(chunk);
		this.lightChunkByHeaderSlot.set(chunk.lightHeaderSlot, chunk);
		this.lightRegDrain.stage(chunk, fromStorage);
		if (!this._lightRegDrainScheduled) {
			this._lightRegDrainScheduled = true;
			this._scheduleCentralWork(ChunkWorkerPool.WORK_LIGHT_REG);
		}

		if (fromStorage) {
			for (let face = 0; face < 6; face++) {
				const neighbor = chunk.getNeighborChunk(face);

				if (neighbor !== undefined) {
					this.scheduleDeferredNeighborHeal(
						neighbor,
						(neighbor.lodLevel ?? 0) === 0,
					);
				}
			}
		}
	}

	private onLightChunkLayoutChanged(chunk: Chunk): void {
		this.broadcastLightUpdateBuffers(chunk);
		this.broadcastVoxelUpdateBuffers(chunk);
	}

	private onLightChunkDisposed(chunk: Chunk): void {
		this.invalidateNeighborMasks(chunk);
		this.lightChunkByHeaderSlot.delete(chunk.lightHeaderSlot);
		this.broadcastLightUnregister(chunk);
		this.broadcastVoxelUnregister(chunk);
		this.debugLightSeedLengths.delete(chunk.id);

		this.deferredLight.invalidate(chunk);
	}

	private invalidateNeighborMasks(chunk: Chunk): void {
		neighborMaskCache.delete(chunk);
		for (let i = 0; i < NEIGHBOR_OFFSETS_26.length; i++) {
			const { dx, dy, dz } = NEIGHBOR_OFFSETS_26[i];
			// peekChunk: these mostly-miss probes must not evict hot cache slots.
			const n = peekChunk(
				chunk.chunkX + dx,
				chunk.chunkY + dy,
				chunk.chunkZ + dz,
			);
			if (n) neighborMaskCache.delete(n);
		}
	}

	private readonly lightDirtyHost = {
		resolveChunk: (slot: number): Chunk | undefined =>
			this.lightChunkByHeaderSlot.get(slot),
		tryRelight: (chunk: Chunk): boolean => this.tryScheduleRelightOnly(chunk),
		scheduleRemesh: (chunk: Chunk, priority: boolean): void =>
			this.scheduleRemesh(chunk, priority),
		schedulePump: (): void => this.scheduleLightDirtyPump(),
		reportStats: (processed: number, queueLength: number): void => {
			this.debugStats.lightDirtyProcessedLastFrame = processed;
			this.debugStats.lightDirtyProcessedTotal += processed;
			this.debugStats.lightDirtyQueueLength = queueLength;
		},
	};

	private processLightDirtyQueue(): void {
		this.lightDirtyPumpScheduled = false;
		this.lightDirty.process(this.lightDirtyHost);
	}

	private tryScheduleRelightOnly(chunk: Chunk): boolean {
		if (!chunk.hasVoxelData) return false;
		if (!chunk.light_array || chunk.light_array.length === 0) return false;

		const baseline = this.remeshFlight.getBaseline(chunk.id);
		const lod = chunk.lodLevel ?? 0;
		if (
			baseline === undefined ||
			baseline !== RemeshFlightTracker.packBaseline(chunk.blockRevision, lod)
		) {
			return false;
		}

		if (this.remeshStaging.has(chunk) || this.isSameLodRemeshInflight(chunk)) {
			return false;
		}

		const key = packInflightKey(chunk.numericId, lod);
		if (this.relights.hasKey(key)) return true;

		this.relights.enqueue(chunk, key);
		this.scheduleProcessQueuePump();
		return true;
	}

	private scheduleLightDirtyPump(): void {
		if (this.lightDirtyPumpScheduled) return;
		this.lightDirtyPumpScheduled = true;
		this._scheduleCentralWork(ChunkWorkerPool.WORK_LIGHT_DIRTY);
	}

	private _centralChannel: MessageChannel | null = null;

	private _scheduleCentralWork(flags: number): void {
		this._pendingWorkFlags |= flags;
		if (this._centralSchedulerScheduled) return;
		this._centralSchedulerScheduled = true;
		let channel = this._centralChannel;
		if (!channel) {
			channel = new MessageChannel();
			channel.port1.onmessage = this._centralFlush;
			this._centralChannel = channel;
		}
		channel.port2.postMessage(0);
	}

	// Created once: the central flush runs many times per frame.
	private readonly _runProcessQueue = (): void => this.processQueue();
	private readonly _runMeshDrain = (): void => this.processMeshQueueLoop();
	private readonly _runDeferredLight = (): void =>
		this.processDeferredLightingQueue();
	private readonly _runLightReg = (): void => this._drainLightRegistration();
	private readonly _runRemeshFlush = (): void => this.flushPendingRemeshQueue();
	private readonly _runLightDirty = (): void => this.processLightDirtyQueue();

	private _centralFlush = (): void => {
		this._centralSchedulerScheduled = false;
		const flags = this._pendingWorkFlags;
		this._pendingWorkFlags = 0;

		if (flags & ChunkWorkerPool.WORK_PROCESS_QUEUE) {
			this.processQueuePumpScheduled = false;
			frameProfiler.measureOffFrame("poolQueue", this._runProcessQueue);
		}
		if (flags & ChunkWorkerPool.WORK_MESH) {
			this.meshDrainScheduled = false;
			frameProfiler.measureOffFrame("poolMeshDrain", this._runMeshDrain);
		}
		if (flags & ChunkWorkerPool.WORK_DEFERRED_LIGHT) {
			this.deferredLightingPumpScheduled = false;
			frameProfiler.measureOffFrame("poolLighting", this._runDeferredLight);
		}
		if (flags & ChunkWorkerPool.WORK_LIGHT_REG) {
			this._lightRegDrainScheduled = false;
			frameProfiler.measureOffFrame("poolLighting", this._runLightReg);
		}
		if (flags & ChunkWorkerPool.WORK_REMESH_FLUSH) {
			this.remeshFlushScheduled = false;
			frameProfiler.measureOffFrame("poolLighting", this._runRemeshFlush);
		}
		if (flags & ChunkWorkerPool.WORK_LIGHT_DIRTY) {
			this.lightDirtyPumpScheduled = false;
			frameProfiler.measureOffFrame("poolLighting", this._runLightDirty);
		}
	};

	private _drainLightRegistration(): void {
		if (this.lightRegDrain.stagedCount === 0) return;
		this.lightRegDrain.drain({
			flushUnregisters: () => this.flushPendingUnregisters(),
			nextSeq: () => this.nextLightSeq(),
			skipSkyReconcile: (chunk) => this.deferredLight.has(chunk),
			postLightBatch: (regs) =>
				this.getLightWorker().postLightRegisterChunkBatch(regs),
			postVoxelBatch: (batch) => {
				for (let i = 0; i < this.workers.length; i++) {
					this.workers[i].postVoxelRegisterChunkBatch(batch);
				}
			},
		});
	}

	private applyWorldSeed(worker: ChunkWorker): void {
		const worldName = getWorldNameFromUrl();
		if (worldName) {
			worker.setWorldSeed(worldSeedFor(worldName));
		}
	}

	private constructor(poolSize: number) {
		this.distantTerrain.setWorkerIndex(poolSize > 1 ? 1 : 0);
		this.lightHeaderBuffer = Chunk.initLightHeader();
		for (let i = 0; i < poolSize; i++) {
			const holder: { worker?: ChunkWorker } = {};
			const onMessageTerrain = this.makeTerrainMessageHandler(
				i,
				() => holder.worker,
			);
			const onMessageMesh = this.makeMeshMessageHandler(i, () => holder.worker);
			const onError = (ev: ErrorEvent | Event) => {
				console.error(`Chunk worker ${i} error`, ev);
				this.handleWorkerFailure(i, ev);
			};

			const workerWrapper = new ChunkWorker(i, onMessageTerrain, onMessageMesh);
			workerWrapper.setOnError(onError);
			holder.worker = workerWrapper;

			this.applyWorldSeed(workerWrapper);

			this.workers.push(workerWrapper);
			this._markWorkerIdle(i);
			this.workerTaskContext.push(null);
			this.workerRestartAtMs.push(0);
			this.dispatchAccounting.addWorker();
			this._lastHeartbeatSeq.push(0);

			if (this.lightHeaderBuffer && i === 0) {
				workerWrapper.initLightShared(this.lightHeaderBuffer);
			}
		}

		Chunk.onLightChunkLoaded = (chunk, fromChannel) =>
			this.onLightChunkLoaded(chunk, fromChannel);
		Chunk.onLightChunkLayoutChanged = (chunk) =>
			this.onLightChunkLayoutChanged(chunk);
		Chunk.onLightChunkDisposed = (chunk) => this.onLightChunkDisposed(chunk);
		Chunk.onChunkPresenceChanged = (chunk) =>
			this.invalidateNeighborMasks(chunk);
		Chunk._lightPool = {
			postLightMutate: (req) => this.postLightMutate(req),
			postLightMutateBatch: (req) => this.postLightMutateBatch(req),
			postLightAddEmission: (req) => this.postLightAddEmission(req),
			nextLightSeq: () => this.nextLightSeq(),
			enqueueDeferredLightFromSunlightInit: (
				chunk: Chunk,
				queue: Uint16Array,
				length: number,
			) => this.enqueueDeferredLightFromSunlightInit(chunk, queue, length),
		};

		this.updateQueueDebugStats();

		setRequestFlush(() => this.scheduleMeshFlush());

		this.processMeshQueueLoop();

		shapeInitPromise
			.then(() => {
				const lut = precomputeClosedFaceMasks();
				const sab = new SharedArrayBuffer(lut.byteLength);
				new Uint8Array(sab).set(lut);
				this.closedFaceMaskBuffer = sab;
				this.workers[0]?.postLightSetClosedFaceMask(sab);
			})
			.catch(() => {});
	}

	private clearChunkMeshIfPresent(chunk: Chunk): void {
		if (
			chunk.mesh ||
			chunk.waterMesh ||
			chunk.cutoutMesh ||
			chunk.mergedGroupKey !== null
		) {
			createMeshFromData(chunk, null, null, null, -1);
		}
	}

	private enqueueDeferredLightingRefinement(
		chunk: Chunk,
		seedQueue: Uint16Array,
		seedLength: number,
	): void {
		if (!chunk || seedLength <= 0) return;

		const { enqueued, merged } = this.deferredLight.enqueue(
			chunk,
			seedQueue,
			seedLength,
		);
		if (merged) this.debugStats.deferredLightingSeedReplacedTotal++;
		if (enqueued) this.debugStats.deferredLightingEnqueuedTotal++;

		this.scheduleDeferredLightingPump();
	}

	private scheduleDeferredLightingPump(): void {
		if (this.deferredLightingPumpScheduled) return;
		this.deferredLightingPumpScheduled = true;
		this._scheduleCentralWork(ChunkWorkerPool.WORK_DEFERRED_LIGHT);
	}

	private processDeferredLightingQueue(): void {
		const terrainBusy = this.terrainTasks.size > 0;

		const start = performance.now();
		let processed = 0;
		let dropped = 0;
		const budget = ChunkWorkerPool.DEFERRED_LIGHTING_BUDGET_MS;
		const maxChunks = terrainBusy
			? Math.min(4, ChunkWorkerPool.DEFERRED_LIGHTING_MAX_CHUNKS_PER_FRAME)
			: ChunkWorkerPool.DEFERRED_LIGHTING_MAX_CHUNKS_PER_FRAME;
		let iterCount = 0;

		while (
			this.deferredLight.hasPending &&
			processed < maxChunks &&
			((iterCount++ & 15) !== 0 || performance.now() - start < budget)
		) {
			const entry = this.deferredLight.takeNext();
			if (!entry) break;
			if (entry.chunk === null) continue;
			const { chunk, seed: seedState } = entry;

			if (!seedState || !chunk.isLoaded || !chunk.hasVoxelData) {
				dropped++;
				continue;
			}

			this.postLightPropagateDeferred({
				chunkId: chunk.id,
				headerSlot: chunk.lightHeaderSlot,
				seedQueue: seedState.queue,
				seedLength: seedState.length,
				seq: this.nextLightSeq(),
			});
			this.postLightSkyReconcile({
				chunkId: chunk.id,
				headerSlot: chunk.lightHeaderSlot,
				seq: this.nextLightSeq(),
			});
			processed++;
		}

		this.debugStats.deferredLightingProcessedLastFrame = processed;
		this.debugStats.deferredLightingProcessedTotal += processed;
		this.debugStats.deferredLightingDroppedTotal += dropped;

		this.deferredLight.compactIfNeeded();

		if (this.deferredLight.hasPending) {
			this.scheduleDeferredLightingPump();
		}
	}

	private scheduleMeshFlush(): void {
		if (this.meshDrainScheduled || this.insideMeshDrain) return;
		this.meshDrainScheduled = true;
		this._scheduleCentralWork(ChunkWorkerPool.WORK_MESH);
	}

	private processMeshQueueLoop(): void {
		this.insideMeshDrain = true;
		try {
			const start = performance.now();
			let processed = 0;

			while (this.meshResults.hasPending) {
				if (
					processed !== 0 &&
					(!FRAME_WORK_BUDGET.canContinue(
						FrameWorkKind.Meshing,
						ChunkWorkerPool.MESH_INGEST_BUDGET_MS,
					) ||
						performance.now() - start >= ChunkWorkerPool.MESH_INGEST_BUDGET_MS)
				) {
					break;
				}

				const next = this.meshResults.takeNext();
				if (!next) break;
				const { data, workerIndex: workerIdx } = next;
				const { chunkId, lod, opaque, water, cutout } = data;
				const chunk = this.resolveChunkByMessageId(chunkId);

				if (!chunk) {
					this.debugStats.meshUnknownChunkDroppedTotal++;
					this._summaryDropped++;
					this.recycleMeshBuffers(workerIdx, data);
					processed++;
					continue;
				}

				if (data.meshRevision !== chunk.meshRevision) {
					this.debugStats.meshStaleDroppedTotal++;
					this._summaryDropped++;
					this.recycleMeshBuffers(workerIdx, data);
					ChunkLifecycle.markDirty(chunk);
					this.scheduleRemesh(chunk, (chunk.lodLevel ?? 0) === 0, false);
					processed++;
					continue;
				}

				const opaqueData = opaque ?? null;
				const waterData = water ?? null;
				const cutoutData = cutout ?? null;
				const canCacheMesh =
					lod === 0 || hasStableVoxelNeighborsForCachedMesh(chunk);
				const isCurrentLod = (chunk.lodLevel ?? 0) === lod;

				if (canCacheMesh || !isCurrentLod) {
					_meshApplyScratch.opaque = opaqueData;
					_meshApplyScratch.water = waterData;
					_meshApplyScratch.cutout = cutoutData;
					chunk.setCachedLODMesh(lod, _meshApplyScratch);
				}

				if (isCurrentLod) {
					createMeshFromData(chunk, opaqueData, waterData, cutoutData, lod);
					ChunkLifecycle.completeRemesh(chunk);
					this.queuePostRemeshSave(chunk);
					this.debugStats.meshAppliedTotal++;
					this._summaryApplied++;
				} else {
					if (!chunk.remeshQueued && !this.isSameLodRemeshInflight(chunk)) {
						ChunkLifecycle.markDirty(chunk);
						this.scheduleRemesh(chunk, (chunk.lodLevel ?? 0) === 0, false);
					}
					this.debugStats.meshCachedForOtherLodTotal++;
				}

				processed++;
			}

			this.insideMeshDrain = false;

			this.debugStats.lastMeshProcessed = processed;
			this.debugStats.totalMeshProcessed += processed;
			const drainMs = performance.now() - start;
			this.debugStats.lastMeshDrainMs = drainMs;
			FRAME_WORK_BUDGET.record(FrameWorkKind.Meshing, drainMs);

			this.meshResults.compactIfNeeded();

			flushDirtyMergedGroups(
				Math.min(
					Math.max(
						ChunkWorkerPool.MESH_FLUSH_MIN_BUDGET_MS,
						ChunkWorkerPool.MESH_DRAIN_BUDGET_MS - drainMs,
					),
					FRAME_WORK_BUDGET.remainingMs() ||
						ChunkWorkerPool.MESH_FLUSH_MIN_BUDGET_MS,
				),
			);

			if (this.meshResults.hasPending) {
				this.scheduleMeshFlush();
			} else if (this._summaryApplied + this._summaryDropped >= 256) {
				this._summaryApplied = 0;
				this._summaryDropped = 0;
			}
		} finally {
			this.insideMeshDrain = false;
		}
	}

	private enqueueMeshResult(data: FullMeshMessage, workerIndex: number): void {
		const pending = this.meshResults.pendingCount;
		if (
			pending >= ChunkWorkerPool.MAX_MESH_QUEUE &&
			this.meshResults.hasPending
		) {
			// Return the buffers to the worker that produced them.
			const oldest = this.meshResults.peekOldest()!;
			const dropped = oldest.data;
			this.recycleMeshBuffers(oldest.workerIndex, dropped);
			const droppedChunk = this.resolveChunkByMessageId(dropped.chunkId);
			if (
				droppedChunk?.isLoaded &&
				dropped.meshRevision === droppedChunk.meshRevision
			) {
				ChunkLifecycle.markDirty(droppedChunk);
				this.scheduleRemesh(
					droppedChunk,
					(droppedChunk.lodLevel ?? 0) === 0,
					false,
				);
				this.debugStats.meshOverflowRequeuedTotal++;
			}
			this.meshResults.overwriteOldest(data, workerIndex);
		} else {
			this.meshResults.push(data, workerIndex);
		}
		if (!this.meshDrainScheduled) {
			this.meshDrainScheduled = true;
			this._scheduleCentralWork(ChunkWorkerPool.WORK_MESH);
		}
	}

	private recycleMeshBuffers(workerIndex: number, data: FullMeshMessage): void {
		const scratch = this._recycleScratch;
		scratch.length = 0;

		const o = data.opaque;
		const w = data.water;
		const c = data.cutout;

		if (o) {
			pushRecyclableBuffer(scratch, o.faceData);
		}
		if (w) {
			pushRecyclableBuffer(scratch, w.faceData);
		}
		if (c) {
			pushRecyclableBuffer(scratch, c.faceData);
		}

		if (scratch.length === 0) return;

		let bytes = 0;
		for (let i = 0; i < scratch.length; i++) {
			bytes += scratch[i].byteLength;
		}
		this.debugStats.meshRecycledBuffersTotal += scratch.length;
		this.debugStats.meshRecycledBytesTotal += bytes;

		this.workers[workerIndex]?.postVoxelRecycleBuffers(scratch);
	}

	private queuePostRemeshSave(chunk: Chunk): void {
		if (chunk.isBoatChunk) return;
		if (this.deferredLight.isQueued(chunk)) return;

		this.remeshSaver.queue(chunk.id);
	}

	private static resolvePoolSize(explicitPoolSize?: number): number {
		const explicit =
			typeof explicitPoolSize === "number" ? explicitPoolSize | 0 : NaN;
		if (Number.isFinite(explicit) && explicit > 0) return explicit;

		const configured = SETTING_PARAMS.CHUNK_WORKER_POOL_SIZE | 0;
		if (Number.isFinite(configured) && configured > 0) return configured;

		const detected = Math.max(1, (navigator.hardwareConcurrency ?? 0) | 0);
		const physical = estimatePhysicalCores(detected);
		const workerBudget = Math.max(2, physical - 1);
		return Math.max(
			ChunkWorkerPool.MIN_AUTO_POOL_SIZE,
			Math.min(ChunkWorkerPool.MAX_AUTO_POOL_SIZE, workerBudget),
		);
	}

	public static getInstance(poolSize?: number): ChunkWorkerPool {
		if (!ChunkWorkerPool.instance) {
			const resolvedPoolSize = ChunkWorkerPool.resolvePoolSize(poolSize);
			const instance = new ChunkWorkerPool(resolvedPoolSize);
			ChunkWorkerPool.instance = instance;
			Chunk.onRequestRemesh = (chunk: Chunk, priority: boolean) => {
				instance.scheduleRemesh(chunk, priority, false);
			};
		}
		return ChunkWorkerPool.instance;
	}

	public scheduleRemesh(
		chunk: Chunk | undefined,
		priority = false,
		bumpRevision = true,
	): void {
		if (!chunk?.isLoaded) return;
		if (bumpRevision && !chunk.remeshQueued) chunk.meshRevision++;
		if (!chunk.hasVoxelData) {
			if (this.tryApplyCachedLODMesh(chunk, true)) {
				this.remeshStaging.delete(chunk);
				this.remeshHeap.remove(chunk);
				ChunkLifecycle.completeRemesh(chunk);
			} else {
				chunk.isDirty = true;
				chunk.remeshQueued = false;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.remove(chunk);
			}
			return;
		}

		const inflight = this.isSameLodRemeshInflight(chunk);

		if (isCompletelyEmptyChunk(chunk) || isUniformSolidMeshSkippable(chunk)) {
			if (inflight) {
				chunk.rerunRemeshAfterInflight = true;
			}
			this.remeshStaging.delete(chunk);
			this.remeshHeap.remove(chunk);
			this.clearChunkMeshIfPresent(chunk);
			chunk.remeshQueued = false;
			return;
		}

		if (inflight) {
			ChunkLifecycle.markDirty(chunk);
			return;
		}

		const lodPriority = (chunk.lodLevel ?? 0) === 0;
		this.remeshStaging.add(chunk, priority || lodPriority);
		ChunkLifecycle.queueRemesh(chunk);
		this.scheduleRemeshFlush();
	}

	private scheduleRemeshFlush(): void {
		if (this.remeshFlushScheduled) return;
		this.remeshFlushScheduled = true;
		this._scheduleCentralWork(ChunkWorkerPool.WORK_REMESH_FLUSH);
	}

	private scheduleDeferredNeighborHeal(chunk: Chunk, priority: boolean): void {
		this.neighborHeals.schedule(chunk, priority);
	}

	private flushPendingRemeshQueue(): void {
		if (this.remeshStaging.isEmpty) return;

		const pending = ChunkWorkerPool._flushPendingScratch;
		this.remeshStaging.drainInto(pending);

		for (let i = 0; i < pending.length; i++) {
			const [chunk, priority] = pending[i];
			if (!chunk.isLoaded) continue;
			if (isCompletelyEmptyChunk(chunk) || isUniformSolidMeshSkippable(chunk)) {
				if (this.isSameLodRemeshInflight(chunk)) {
					chunk.rerunRemeshAfterInflight = true;
				}
				this.remeshHeap.remove(chunk);
				this.clearChunkMeshIfPresent(chunk);
				chunk.remeshQueued = false;
				continue;
			}
			this.remeshHeap.insert(chunk, priority);
		}

		this.processQueue();
	}

	public scheduleDistantTerrain(
		centerChunkX: number,
		centerChunkZ: number,
		radius: number,
		renderDistance: number,
		gridStep: number,
	): void {
		this.distantTerrain.schedule(
			centerChunkX,
			centerChunkZ,
			radius,
			renderDistance,
			gridStep,
		);
		this.processQueue();
	}

	private farTiles = new FarTileScheduler();

	public onFarTileGenerated: ((data: FarTileGeneratedMessage) => void) | null =
		null;

	public resetFarTileRequests(): void {
		this.farTiles.reset();
	}

	public scheduleFarTile(
		levelIndex: number,
		tileX: number,
		tileZ: number,
		generation: number,
	): number {
		const requestId = this.farTiles.schedule(
			levelIndex,
			tileX,
			tileZ,
			generation,
		);
		this.processQueue();
		return requestId;
	}

	private tryApplyCachedLODMesh(
		chunk: Chunk,
		allowDirtyReuse = false,
	): boolean {
		if (!allowDirtyReuse && chunk.isDirty) return false;

		if (chunk.hasVoxelData && !hasStableVoxelNeighborsForCachedMesh(chunk)) {
			return false;
		}

		const cached = chunk.getCachedLODMesh(chunk.lodLevel);
		if (!cached?.opaque && !cached?.water && !cached?.cutout) return false;

		createMeshFromData(
			chunk,
			cached.opaque,
			cached.water,
			cached.cutout,
			chunk.lodLevel ?? 0,
		);
		chunk.isDirty = false;
		return true;
	}

	private makeTerrainMessageHandler(
		workerIndex: number,
		getWorker: () => ChunkWorker | undefined,
	) {
		return (event: MessageEvent<WorkerMessageData>) => {
			let failed = false;

			const startedAt = performance.now();
			try {
				failed = this.handleTerrainMessageBody(workerIndex, event.data);
			} catch (messageError) {
				failed = true;
				console.error(
					`Chunk worker ${workerIndex} onmessage failed; respawning`,
					messageError,
				);
				this.handleWorkerFailure(workerIndex, messageError);
				return;
			} finally {
				frameProfiler.noteOffFrameValue(
					"workerMsg",
					performance.now() - startedAt,
				);
			}

			if (failed) return;
			if (this.workers[workerIndex] !== getWorker()) return;

			this.clearWorkerTaskContext(workerIndex);
			this._markWorkerIdle(workerIndex);
			this.scheduleProcessQueuePump();
		};
	}

	private ingestFullMeshResult(
		meshData: FullMeshMessage,
		workerIndex: number,
	): void {
		const resolvedChunk = this.resolveChunkByMessageId(meshData.chunkId);
		if (resolvedChunk) {
			this.remeshFlight.clear(resolvedChunk, meshData.lod);
			this.remeshFlight.recordBaseline(resolvedChunk, meshData.lod);
		}
		this.enqueueMeshResult(meshData, workerIndex);

		if (resolvedChunk?.rerunRemeshAfterInflight) {
			ChunkLifecycle.rerunAfterInflight(resolvedChunk);
			this.scheduleRemesh(
				resolvedChunk,
				(resolvedChunk.lodLevel ?? 0) === 0,
				false,
			);
		}
	}

	private handleTerrainMessageBody(
		workerIndex: number,
		data: WorkerMessageData,
	): boolean {
		const failed = false;
		const type = data.type;

		if (type === WorkerTaskType.WorkerReady) {
			this.scheduleProcessQueuePump();
			return false;
		}

		if (type === WorkerTaskType.InitDistantTerrainShared) {
			this.distantTerrain.markReady(workerIndex);
			this.processQueue();
			return false;
		}

		if (type === WorkerTaskType.LightDirty) {
			const dirty = data as LightDirtyMessage;
			this.lightDirty.reportDirty(dirty.seq, dirty.dirtySlots);
			this.scheduleLightDirtyPump();
			return false;
		}

		if (type === WorkerTaskType.GenerateFullMesh) {
			const meshData = data as FullMeshMessage;
			this.ingestFullMeshResult(meshData, workerIndex);
		} else if (type === WorkerTaskType.GenerateTerrain) {
			const terrainData = data as TerrainGeneratedMessage;
			const {
				chunkId,
				block_array,
				light_array,
				isUniform,
				uniformBlockId,
				palette,
				lightSeedQueue,
				lightSeedLength,
			} = terrainData;

			const chunk = this.resolveChunkByMessageId(chunkId);
			if (chunk) {
				const isStale = !chunk.isTerrainScheduled && !chunk.isLoaded;
				if (this.debugLightSeedTracking) {
					this.debugLightSeedLengths.set(
						chunk.id,
						lightSeedLength !== undefined ? lightSeedLength : -1,
					);
				}
				const blocks: Uint8Array | Uint16Array | null = block_array ?? null;
				const light: Uint8Array = light_array;

				let typedPalette: Uint16Array | null =
					palette instanceof Uint16Array ? palette : null;

				if (
					typedPalette &&
					!(typedPalette.buffer instanceof SharedArrayBuffer)
				) {
					const shared = new SharedArrayBuffer(typedPalette.byteLength);
					new Uint16Array(shared).set(typedPalette);
					typedPalette = new Uint16Array(shared);
				}

				chunk.loadFromStorage(
					blocks,
					typedPalette,
					isUniform,
					uniformBlockId,
					light,
					false,
				);
				chunk.isTerrainScheduled = false;
				chunk.isLoaded = true;
				chunk.isModified = true;

				const needsLightRefinement =
					lightSeedQueue !== undefined &&
					lightSeedLength !== undefined &&
					lightSeedLength > 0;

				if (isStale) {
					// The message handler frees this worker after we return. Freeing
					// it here too could dispatch a task and then free it mid-task.
					if (needsLightRefinement) {
						scheduleChunkAndNeighborsRemesh(
							chunk,
							this._boundScheduleRemesh,
							this._boundScheduleHealRemesh,
						);
						this.enqueueDeferredLightingRefinement(
							chunk,
							lightSeedQueue as Uint16Array,
							lightSeedLength as number,
						);
					} else {
						void WorldStorage.saveChunk(chunk).catch((error) => {
							console.error(
								"Initial generated chunk persistence failed:",
								error,
							);
						});
					}
					return false;
				}

				scheduleChunkAndNeighborsRemesh(
					chunk,
					this._boundScheduleRemesh,
					this._boundScheduleHealRemesh,
				);
				maybeRemeshNeighborsNowStable(
					chunk,
					this._boundScheduleRemesh,
					this._boundScheduleHealRemesh,
				);

				if (needsLightRefinement) {
					this.enqueueDeferredLightingRefinement(
						chunk,
						lightSeedQueue as Uint16Array,
						lightSeedLength as number,
					);
				} else {
					void WorldStorage.saveChunk(chunk).catch((error) => {
						console.error("Initial generated chunk persistence failed:", error);
					});
				}
			}
		} else if (type === WorkerTaskType.GenerateDistantTerrain_Generated) {
			const generated = data as DistantTerrainGeneratedMessage;
			this.distantTerrain.clearInFlight();
			if (
				!generated.failed &&
				generated.requestId === this.distantTerrain.latestId
			) {
				this.onDistantTerrainGenerated?.(generated);
			}
		} else if (type === WorkerTaskType.GenerateFarTile) {
			this.farTiles.markCompleted();
			this.onFarTileGenerated?.(data as FarTileGeneratedMessage);
		}

		return failed;
	}

	private makeMeshMessageHandler(
		workerIndex: number,
		getWorker: () => ChunkWorker | undefined,
	) {
		return (event: MessageEvent<MeshWorkerResponse>) => {
			let failed = false;
			const data = event.data as MeshWorkerResponse & { type?: string };

			const startedAt = performance.now();
			try {
				failed = this.handleMeshMessageBody(workerIndex, data);
			} catch (messageError) {
				failed = true;
				console.error(
					`Chunk worker ${workerIndex} mesh onmessage failed; respawning`,
					messageError,
				);
				this.handleWorkerFailure(workerIndex, messageError);
				return;
			} finally {
				frameProfiler.noteOffFrameValue(
					"workerMsg",
					performance.now() - startedAt,
				);
			}

			if (failed) return;
			if (this.workers[workerIndex] !== getWorker()) return;

			this.clearWorkerTaskContext(workerIndex);
			this._markWorkerIdle(workerIndex);
			this.scheduleProcessQueuePump();
		};
	}

	private handleMeshMessageBody(
		workerIndex: number,
		data: MeshWorkerResponse & { type?: string },
	): boolean {
		const failed = false;
		const type = data.type as WorkerTaskType | "HEARTBEAT" | undefined;

		if (type === WorkerTaskType.WorkerReady) {
			return failed;
		}

		if (type === "HEARTBEAT") {
			const seq = (data as unknown as { seq?: number }).seq ?? 0;
			this._lastHeartbeatSeq[workerIndex] = seq;
			return failed;
		}

		if (type === WorkerTaskType.RelightMesh) {
			const miss = data as unknown as RelightMeshMissMessage;
			const missChunk = this.resolveChunkByMessageId(miss.chunkId);
			if (missChunk) {
				this.remeshFlight.clear(missChunk, miss.lod);
			}
			if (missChunk?.isLoaded) {
				this.scheduleRemesh(missChunk, (missChunk.lodLevel ?? 0) === 0, false);
			}
			return failed;
		}

		if (type !== WorkerTaskType.GenerateFullMesh) {
			console.warn(
				`Ignoring unexpected mesh worker message from ${workerIndex}:`,
				data,
			);
			return failed;
		}

		const fullMeshMessage = data as unknown as FullMeshMessage;
		this.ingestFullMeshResult(fullMeshMessage, workerIndex);

		return failed;
	}

	private dequeueNextTerrainChunk(): Chunk | undefined {
		return this.terrainTasks.takeFirst();
	}

	public isTerrainTaskQueued(chunk: Chunk): boolean {
		return this.terrainTasks.has(chunk);
	}

	public isChunkGenerating(chunk: Chunk): boolean {
		if (this.terrainTasks.has(chunk)) return true;
		for (let i = 0; i < this.workerTaskContext.length; i++) {
			const ctx = this.workerTaskContext[i];
			if (ctx?.taskType === TaskType.Terrain && ctx.chunk === chunk) {
				return true;
			}
		}
		return this.isChunkInRemotePipeline(chunk);
	}

	public isChunkInRemotePipeline(chunk: Chunk): boolean {
		return this.remote.isChunkInRemotePipeline(chunk);
	}

	public isRemeshInFlightFor(chunk: Chunk): boolean {
		return this.remeshFlight.isAnyLodInflight(chunk);
	}

	public getRemotePipelineStats(): ReturnType<
		RemoteGenerationPump["getRemotePipelineStats"]
	> {
		return this.remote.getRemotePipelineStats();
	}

	public scheduleTerrainGeneration(chunk: Chunk, deferLighting = true): void {
		if (!chunk) return;
		if (this.remote.isActive()) {
			this.remote.enqueueRemoteGeneration(chunk, deferLighting);
			return;
		}
		if (this.remote.isExpectingProvider()) {
			this.remote.deferChunkForRemote(chunk);
			return;
		}
		this.queueLocalTerrainGeneration(chunk, deferLighting);
	}

	private queueLocalTerrainGeneration(
		chunk: Chunk,
		deferLighting = true,
	): void {
		this.terrainTasks.add(chunk, deferLighting);
		chunk.isTerrainScheduled = true;
		this.scheduleProcessQueuePump();
	}

	public scheduleTerrainGenerationBatch(
		chunks: readonly Chunk[],
		deferLighting = true,
	): void {
		if (this.remote.isActive()) {
			for (let i = 0; i < chunks.length; i++) {
				this.remote.enqueueRemoteGeneration(chunks[i], deferLighting);
			}
			this.pumpRemoteGeneration();
			return;
		}
		if (this.remote.isExpectingProvider()) {
			for (let i = 0; i < chunks.length; i++) {
				this.remote.deferChunkForRemote(chunks[i]);
			}
			return;
		}
		for (let i = 0; i < chunks.length; i++) {
			const chunk = chunks[i];
			this.terrainTasks.add(chunk, deferLighting);
			chunk.isTerrainScheduled = true;
		}
		this.scheduleProcessQueuePump();
	}

	public enableRemoteMode(): void {
		this.remote.enableRemoteMode();
	}

	public disableRemoteMode(): void {
		this.remote.disableRemoteMode();
	}

	public hasRemoteChunksQueued(): boolean {
		return this.remote.hasRemoteChunksQueued();
	}

	public pumpRemoteGeneration(): void {
		this.remote.pumpRemoteGeneration();
	}

	private getQueuedTerrainDeferLighting(chunk: Chunk): boolean {
		return this.terrainTasks.getDeferLighting(chunk);
	}

	private dispatchTerrainTaskToWorker(
		workerIndex: number,
		worker: ChunkWorker,
		chunk: Chunk,
	): boolean {
		if (!chunk) return false;
		const deferLighting = this.getQueuedTerrainDeferLighting(chunk);

		this.terrainTasks.remove(chunk);
		this.setWorkerTaskContext(
			workerIndex,
			TaskType.Terrain,
			chunk,
			-1,
			null,
			deferLighting,
		);
		chunk.isTerrainScheduled = true;
		worker.postTerrainGeneration(chunk, deferLighting);
		return true;
	}

	public setWorldSeed(seed: string): void {
		for (const worker of this.workers) {
			worker.setWorldSeed(seed);
		}
	}

	public setRemoteChunkProvider(provider: RemoteChunkProvider | null): void {
		this.remote.setRemoteChunkProvider(provider);
	}

	public scheduleBackgroundLodPrecompute(
		centerChunkX: number,
		centerChunkY: number,
		centerChunkZ: number,
	): void {
		this.lodScanner.scan(
			this.lodScanHost,
			centerChunkX,
			centerChunkY,
			centerChunkZ,
		);
	}

	public initDistantTerrainShared(
		positionsBuffer: SharedArrayBuffer,
		normalsBuffer: SharedArrayBuffer,
		surfaceTilesBuffer: SharedArrayBuffer,
		radius: number,
		gridStep: number,
	): void {
		this.distantTerrainSharedInit = {
			positionsBuffer,
			normalsBuffer,
			surfaceTilesBuffer,
			radius,
			gridStep,
		};

		this.distantTerrain.clearReady();
		for (let i = 0; i < this.workers.length; i++) {
			this.workers[i].initDistantTerrainShared(
				positionsBuffer,
				normalsBuffer,
				surfaceTilesBuffer,
				radius,
				gridStep,
			);
		}
	}

	private validateDequeuedChunkTask(
		taskType: TaskType,
		taskChunk: Chunk | undefined,
		precomputeLod: number | undefined,
	): boolean {
		if (taskType === TaskType.Remesh) {
			const chunk = taskChunk;
			if (chunk === undefined) {
				return false;
			}

			if (!chunk.isLoaded) {
				this.debugStats.remeshDropNotLoaded++;
				this.remeshHeap.deletePriority(chunk);
				return false;
			}

			if (!chunk.hasVoxelData) {
				this.debugStats.remeshDropNoVoxels++;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.deletePriority(chunk);
				this.scheduleRemesh(chunk, (chunk.lodLevel ?? 0) === 0, false);
				return false;
			}

			if (isCompletelyEmptyChunk(chunk) || isUniformSolidMeshSkippable(chunk)) {
				this.debugStats.remeshDropEmpty++;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.deletePriority(chunk);
				this.scheduleRemesh(chunk, (chunk.lodLevel ?? 0) === 0, false);
				return false;
			}

			if (chunk.rerunRemeshAfterInflight) {
				this.debugStats.remeshDropLatch++;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.deletePriority(chunk);

				if (!this.remeshFlight.isAnyLodInflight(chunk)) {
					ChunkLifecycle.rerunAfterInflight(chunk);
					this.remeshStaging.add(chunk, (chunk.lodLevel ?? 0) === 0);
					this.scheduleRemeshFlush();
				}
				return false;
			}
			if (!chunk.remeshQueued) {
				this.debugStats.remeshDropNotQueued++;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.deletePriority(chunk);
				if (chunk.isDirty) {
					this.scheduleRemesh(chunk, (chunk.lodLevel ?? 0) === 0, false);
				}
				return false;
			}
			if (this.isSameLodRemeshInflight(chunk)) {
				this.debugStats.remeshDropSameLodInflight++;
				this.remeshStaging.delete(chunk);
				this.remeshHeap.deletePriority(chunk);
				return false;
			}
			this.debugStats.remeshDispatched++;
		}

		if (taskType === TaskType.LodPrecompute && taskChunk) {
			if (
				!taskChunk.isLoaded ||
				!taskChunk.hasVoxelData ||
				precomputeLod === undefined ||
				taskChunk.hasCachedLODMesh(precomputeLod)
			) {
				return false;
			}
		}

		if (taskType === TaskType.Relight && taskChunk) {
			const lod = taskChunk.lodLevel ?? 0;

			if (!taskChunk.isLoaded) {
				return false;
			}

			if (!taskChunk.hasVoxelData) {
				return false;
			}

			if (this.remeshStaging.has(taskChunk)) {
				return false;
			}

			const baseline = this.remeshFlight.getBaseline(taskChunk.id);

			if (
				baseline === undefined ||
				baseline !==
					RemeshFlightTracker.packBaseline(taskChunk.blockRevision, lod)
			) {
				this.scheduleRemesh(taskChunk, lod === 0, false);
				return false;
			}
		}

		return true;
	}

	private dispatchRemeshLikeTask(
		workerIndex: number,
		taskType: TaskType,
		taskChunk: Chunk,
		lod: number,
		kind: 0 | 1 | 2,
	): void {
		const worker = this.workers[workerIndex];
		this.setWorkerTaskContext(workerIndex, taskType, taskChunk, lod);
		if (kind === 0) {
			ChunkLifecycle.beginRemesh(taskChunk);
			this.remeshStaging.delete(taskChunk);
			this.remeshHeap.deletePriority(taskChunk);
		}
		this.remeshFlight.add(taskChunk, lod);
		if (kind === 0) {
			worker.postFullRemesh(taskChunk);
		} else if (kind === 1) {
			worker.postFullRemesh(taskChunk, lod);
		} else {
			worker.postRelightMesh(taskChunk);
		}
		this.recordWorkerDispatch(workerIndex);
		if (kind === 0) {
			this.debugStats.totalRemeshDispatches++;
		} else if (kind === 1) {
			this.debugStats.totalLodPrecomputeDispatches++;
		} else {
			this.debugStats.totalRelightDispatches++;
		}
	}

	private processQueue(): void {
		this.updateQueueDebugStats();

		const dispatchBudget = this.getDispatchBudgetPerTick();
		let dispatchedThisTick = 0;

		while (
			this.getEffectiveIdleWorkerCount() > 0 &&
			dispatchedThisTick < dispatchBudget
		) {
			let taskChunk: Chunk | undefined;
			let distantTask: DistantTerrainTask | undefined;
			let farTask: FarTileTask | undefined;
			let precomputeLod: number | undefined;
			let taskType: TaskType;

			// Terrain never runs on the light worker (when there are others). If it
			// is the only idle one, fall through so it can take remesh work.
			const terrainReady =
				this.terrainTasks.size > 0 &&
				(this.workers.length <= 1 ||
					this.idleWorkers.effectiveCount >
						(this.idleWorkers.has(ChunkWorkerPool.LIGHT_WORKER_INDEX) ? 1 : 0));

			if (terrainReady) {
				taskChunk = this.dequeueNextTerrainChunk();
				if (!taskChunk) continue;
				taskType = TaskType.Terrain;
			} else if (this.remeshHeap.length > 0) {
				taskChunk = this.remeshHeap.pop();
				if (!taskChunk) continue;
				taskType = TaskType.Remesh;
			} else if (
				this.distantTerrain.hasPending &&
				!this.distantTerrain.isInFlight &&
				this.isDistantTerrainWorkerReadyAndIdle()
			) {
				distantTask = this.distantTerrain.takeNext();

				if (!distantTask) continue;

				taskType = TaskType.DistantTerrain;
			} else if (this.lodPrecomputes.hasPending) {
				const task = this.lodPrecomputes.takeNext();
				if (!task) {
					continue;
				}

				const maybeChunk = task.chunk as Chunk | null | undefined;
				if (!maybeChunk) {
					continue;
				}

				taskChunk = maybeChunk;
				precomputeLod = task.lod;

				this.lodPrecomputes.deleteKey(
					packInflightKey(taskChunk.numericId, precomputeLod),
				);

				taskType = TaskType.LodPrecompute;
			} else if (this.relights.hasPending) {
				const maybeChunk = this.relights.takeNext();

				if (!maybeChunk) {
					continue;
				}

				taskChunk = maybeChunk;

				this.relights.deleteKey(
					packInflightKey(taskChunk.numericId, taskChunk.lodLevel ?? 0),
				);

				taskType = TaskType.Relight;
			} else if (this.farTiles.canDispatch) {
				farTask = this.farTiles.tryDequeue();

				if (!farTask) continue;

				taskType = TaskType.FarTile;
			} else {
				this.farTiles.compactIfNeeded();
				break;
			}

			if (!taskChunk && !distantTask && !farTask) break;

			if (!this.validateDequeuedChunkTask(taskType, taskChunk, precomputeLod)) {
				continue;
			}

			if (taskType === TaskType.DistantTerrain) {
				if (
					!this.isDistantTerrainWorkerReadyAndIdle() ||
					!this._swapPreferredIdleWorkerToFront(
						this.distantTerrain.assignedWorker,
					)
				) {
					this.distantTerrain.releaseBack();
					break;
				}
			}

			if (taskType === TaskType.Terrain && taskChunk) {
				this._swapPreferredIdleWorkerToFront(
					this.terrainWorkerForColumn(taskChunk.chunkX, taskChunk.chunkZ),
				);
			}

			let workerIndex = this._consumeNextIdleWorker();
			if (workerIndex === -1) break;

			if (
				taskType === TaskType.Terrain &&
				workerIndex === ChunkWorkerPool.LIGHT_WORKER_INDEX &&
				this.workers.length > 1
			) {
				// terrainReady guarantees another worker is idle.
				const other = this._consumeNextIdleWorker();
				this._markWorkerIdle(workerIndex);
				if (other === -1) break;
				workerIndex = other;
			}

			const worker = this.workers[workerIndex];

			if (taskType === TaskType.Terrain) {
				if (!taskChunk) {
					this._markWorkerIdle(workerIndex);
					continue;
				}

				this.dispatchTerrainTaskToWorker(workerIndex, worker, taskChunk);
				this.recordWorkerDispatch(workerIndex);
				this.debugStats.totalTerrainDispatches++;
				dispatchedThisTick++;
			} else if (taskType === TaskType.Remesh) {
				const lod = taskChunk!.lodLevel ?? 0;
				this.dispatchRemeshLikeTask(workerIndex, taskType, taskChunk!, lod, 0);
				dispatchedThisTick++;
			} else if (taskType === TaskType.LodPrecompute) {
				const lod = precomputeLod!;
				this.dispatchRemeshLikeTask(workerIndex, taskType, taskChunk!, lod, 1);
				dispatchedThisTick++;
			} else if (taskType === TaskType.Relight) {
				const lod = taskChunk!.lodLevel ?? 0;
				this.dispatchRemeshLikeTask(workerIndex, taskType, taskChunk!, lod, 2);
				dispatchedThisTick++;
			} else if (taskType === TaskType.FarTile && farTask) {
				this.setWorkerTaskContext(workerIndex, taskType);
				this.farTiles.markDispatched();

				worker.postGenerateFarTile(
					farTask.requestId,
					farTask.generation,
					farTask.levelIndex,
					farTask.tileX,
					farTask.tileZ,
				);

				this.recordWorkerDispatch(workerIndex);
				dispatchedThisTick++;
			} else {
				this.setWorkerTaskContext(
					workerIndex,
					taskType,
					null,
					-1,
					distantTask ?? null,
				);
				this.distantTerrain.markInFlight();

				worker.postGenerateDistantTerrain(
					distantTask!.requestId,
					distantTask!.centerChunkX,
					distantTask!.centerChunkZ,
					distantTask!.radius,
					distantTask!.gridStep,
					distantTask!.renderDistance,
				);

				this.recordWorkerDispatch(workerIndex);
				this.debugStats.totalDistantDispatches++;
				dispatchedThisTick++;
			}
		}

		this.dispatchAccounting.commitTick(dispatchedThisTick);

		this.lodPrecomputes.compactIfNeeded();
		this.relights.compactIfNeeded();

		this.idleWorkers.maybeCompact();

		this.updateQueueDebugStats();

		if (this.getEffectiveIdleWorkerCount() > 0 && this.hasPendingTasks()) {
			this.scheduleProcessQueuePump();
		}
	}

	public onChunkDisposed(chunk: Chunk): void {
		if (chunk.isBoatChunk) return;

		const remoteKey = packCoords(chunk.chunkX, chunk.chunkY, chunk.chunkZ);

		this.remote.onChunkDisposed(chunk, remoteKey);

		this.remeshStaging.delete(chunk);
		this.remeshHeap.remove(chunk);
		this.terrainTasks.remove(chunk);
		this.deferredLight.invalidate(chunk);
		this.remeshFlight.deleteBaseline(chunk.id);
		this.debugLightSeedLengths.delete(chunk.id);
		this.remeshSaver.delete(chunk.id);

		for (let lod = 0; lod < 16; lod++) {
			const key = packInflightKey(chunk.numericId, lod);

			this.lodPrecomputes.invalidateKey(key, toDeadPrecompute);
			this.relights.invalidateKey(key, toDeadRelight);

			this.lodPrecomputes.deleteKey(key);
			this.relights.deleteKey(key);
		}

		this.remeshFlight.clearAll(chunk);
	}

	public static async teardownForHmr(): Promise<void> {
		const instance = ChunkWorkerPool.instance;
		if (!instance) return;
		ChunkWorkerPool.instance = undefined;
		// Without this every hot reload leaves a full set of workers running.
		for (const worker of instance.workers) worker.terminate();
		instance._centralChannel?.port1.close();
	}
}

addChunkDisposeHook((chunk) => {
	ChunkWorkerPool.getInstance().onChunkDisposed(chunk);
});
if (import.meta.hot) {
	import.meta.hot.dispose(() => ChunkWorkerPool.teardownForHmr());
}
