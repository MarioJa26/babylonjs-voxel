import type {
	SavedChunkData,
	SavedChunkEntityData,
} from "../../Core/WorldStorage";
import type { Chunk } from "../Chunk";
import type { QueuedChunkRequest } from "./ChunkStreamingController";

export type ChunkBoundEntity = {
	getWorldPosition: () => { x: number; y: number; z: number };
	unload: () => void;
	isAlive?: () => boolean;
	serializeForChunkReload?: () => SavedChunkEntityData | null;
};

export const enum ProcessStage {
	Start,
	PrepareUnloadBatch,
	SaveUnloadBatch,
	DisposeUnloadBatch,
	PrepareLoadBatch,
	LoadFromStorage,
	ApplyLoadedChunks,
	LoadHydrationData,
	ApplyHydration,
	ScheduleGeneration,
	Finalize,
}

export type InFlightProcessState = {
	stage: ProcessStage;
	sliceStartMs: number;
	sliceDeadlineMs: number;

	loadedFromStorageCount: number;
	generatedCount: number;
	hydratedCount: number;
	unloadedCount: number;
	savedCount: number;

	unloadBatch: Chunk[];
	unloadBatchIndex: number;
	savedChunkIds: Set<number>;
	savedChunkRevisions: Map<number, number>;

	loadBatch: QueuedChunkRequest[];
	validLoadBatch: QueuedChunkRequest[];
	nearRequests: QueuedChunkRequest[];
	farRequests: QueuedChunkRequest[];
	nearLoadedDataMap: Map<bigint, Uint8Array>;
	farLoadedDataMap: Map<bigint, SavedChunkData>;
	applyLoadedIndex: number;
	chunksToGenerate: Chunk[];
	chunksToGenerateIds: Set<number>;
	chunksNeedingFullHydration: Set<bigint>;

	hydrateIds: bigint[];
	hydrateChunks: Chunk[];
	hydrateMap: Map<bigint, Uint8Array>;
	hydrateIndex: number;

	hydrationRecycledDrops: number;
};

export type ChunkLoadingDebugStats = {
	loadQueueLength: number;
	unloadQueueLength: number;
	loadBatchLimit: number;
	unloadBatchLimit: number;
	frameBudgetMs: number;
	lastProcessMs: number;
	totalProcessLoops: number;
	lastOrphanRescued: number;
	totalOrphanRescued: number;
	orphanCandidates: number;
	totalOrphanCandidatesInspected: number;
	hydrationRecycledDrops: number;
	lastLoadedFromStorage: number;
	lastGenerated: number;
	lastHydrated: number;
	lastUnloaded: number;
	lastSaved: number;
	totalLoadedFromStorage: number;
	totalGenerated: number;
	totalHydrated: number;
	totalUnloaded: number;
	totalSaved: number;
};
