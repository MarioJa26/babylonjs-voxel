import {
	isInitialized as isDistantTerrainReady,
	update as updateDistantTerrain,
} from "@/code/Generation/DistantTerrain/DistantTerrain";
import { structureColumnTopY } from "@/code/Generation/Structure/StructureColumnTops";
import { getLakeColumnTopY } from "@/code/Generation/Surface/LakeGeneration";
import { SURFACE_DENSITY_INFLUENCE_RANGE } from "@/code/Generation/Surface/SurfaceGenerator";
import {
	columnMinHeight,
	effectiveColumnTopChunkY,
	getFinalTerrainHeight,
	getTerrainSeedAsInt,
	isOceanFloorBandChunk,
} from "@/code/Generation/Surface/TerrainHeightMap";
import { FRAME_WORK_BUDGET, FrameWorkKind } from "@/code/Lib/FrameWorkBudget";
import { isInCave } from "@/code/Lib/GameRuntimeState";
import { recordUpdateChunksMs } from "@/code/Lib/StreamingMetrics";
import { CHUNK_SHIFT } from "@/code/Lib/VoxelMath";
import { FarTileManager } from "../../FarTiles/FarTileManager";
import {
	LOD_OFFSET_KEYS,
	SETTING_PARAMS,
} from "../../Settings/SETTINGS_PARAMS";
import { Chunk } from "../Chunk";
import { ChunkWorkerPool } from "../ChunkWorkerPool";
import { packCoords } from "../DataStructures/ChunkCoords";
import { ChunkLodRuleSet } from "../LOD/ChunkLodRules";
import {
	maxLodForChunkY,
	UNDERGROUND_CULL_EXEMPT_RADIUS,
	UNDERGROUND_SKIP_LOD,
} from "../LOD/LODUtilities";
import { isStaleLodMesh } from "../LOD/LodCurrency";
import { createMeshFromData } from "../Meshing/ChunkMesher";
import { peekChunk } from "../Runtime/ChunkRegistry";
import {
	ChunkLifecycle,
	type ChunkLifecycleHost,
	deriveResidencyState,
	ResidencyState,
	setChunkLifecycleHost,
} from "./ChunkLifecycle";
import { chunkPriorityRelative } from "./ChunkPriority";
import {
	ChunkResidency,
	forgetChunkResidency,
	residencyForLod,
	setChunkResidency,
} from "./ChunkResidency";

function clampLodForY(chunkY: number, lod: number): number {
	const max = maxLodForChunkY(chunkY);
	return lod > max ? max : lod;
}

function resolveDesiredLod(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	hDist: number,
	vDist: number,
	previousLod: number,
	lodRuleSet: ChunkLodRuleSet,
	enforceCreation: boolean,
): number {
	if (chunkY < 0) {
		if (!undergroundDesired(chunkX, chunkY, chunkZ, hDist, vDist, lodRuleSet)) {
			return -1;
		}
		return clampLodForY(chunkY, lodRuleSet.horizontalLodForDistance(hDist));
	}
	const decision = lodRuleSet.resolveWithHysteresisFromDistance(
		hDist,
		vDist,
		previousLod,
	);
	if (enforceCreation && !decision.allowsChunkCreation) return -1;
	return clampLodForY(chunkY, decision.lodLevel);
}

function absI(n: number): number {
	return n < 0 ? -n : n;
}

function chebyH(x: number, z: number): number {
	const ax = absI(x);
	const az = absI(z);
	return ax > az ? ax : az;
}

function isBuriedCullable(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	hDist: number,
	caveState: boolean,
): boolean {
	return (
		!caveState &&
		hDist > UNDERGROUND_CULL_EXEMPT_RADIUS &&
		chunkY < columnProfile(chunkX, chunkZ).buriedTopY
	);
}


function undergroundDesired(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	hDist: number,
	vDist: number,
	lodRuleSet: ChunkLodRuleSet,
): boolean {
	if (chunkY >= 0) return false;
	if (lodRuleSet.horizontalLodForDistance(hDist) >= UNDERGROUND_SKIP_LOD) {
		return false;
	}
	if (buriedChunkCulled(chunkX, chunkY, chunkZ, hDist)) {
		return false;
	}

	let verticalCap = undergroundVerticalRange(lodRuleSet);
	if (isOceanFloorBandChunk(chunkX, chunkY, chunkZ)) {
		const surfaceWindow = lodRuleSet.verticalRadiusFor(0);
		if (surfaceWindow > verticalCap) verticalCap = surfaceWindow;
	}

	return vDist <= verticalCap;
}

function undergroundVerticalRange(lodRuleSet: ChunkLodRuleSet): number {
	return (
		lodRuleSet.undergroundVerticalCap ??
		Math.max(
			lodRuleSet.verticalRadiusFor(0),
			lodRuleSet.verticalRadiusFor(UNDERGROUND_SKIP_LOD - 1),
		)
	);
}

function undergroundScanVerticalRange(lodRuleSet: ChunkLodRuleSet): number {
	const undergroundRange = undergroundVerticalRange(lodRuleSet);
	const surfaceRange = lodRuleSet.verticalRadiusFor(0);
	return undergroundRange > surfaceRange ? undergroundRange : surfaceRange;
}

export type QueuedChunkRequest = {
	chunk: Chunk;
	desiredLod: number;
	revision: number;
	includeVoxelData: boolean;
	priority: number;
	cancelled?: boolean;
};

function compareQueuedChunkRequestPriority(
	a: QueuedChunkRequest,
	b: QueuedChunkRequest,
): number {
	return a.priority - b.priority;
}

const _queryScratch: Chunk[] = [];
const _unloadScratch: Chunk[] = [];
const _verifyScratch: Chunk[] = [];

const _orphanSweepResolved: Chunk[] = [];

function packOffsetKey(
	rx: number,
	ry: number,
	rz: number,
	chunkY: number,
	chunkLod: number,
): number {
	return (
		((rz + 2048) & 0xfff) * 16777216 +
		((rx + 2048) & 0xfff) * 4096 +
		((ry + 128) & 0xff) * 16 +
		((chunkY < 0 ? 1 : 0) << 3) +
		(chunkLod & 7)
	);
}

function packLodRevision(lod: number, revision: number): number {
	return lod + revision * 8;
}

function unpackRevision(packed: number): number {
	return Math.floor(packed / 8);
}

export interface ChunkStreamingControllerAdapter {
	getLoadQueue(): QueuedChunkRequest[];
	getUnloadQueueSet(): Set<Chunk>;
	isInUnloadBatch?(chunk: Chunk): boolean;
	onQueueSnapshotChanged?(): void;
}

export interface ColumnProfile {
	topY: number;
	buriedTopY: number;
}

const COLUMN_CACHE_BITS = 16;
const COLUMN_CACHE_SIZE = 1 << COLUMN_CACHE_BITS;
const COLUMN_CACHE_MASK = COLUMN_CACHE_SIZE - 1;

const columnCacheSlots: (ColumnProfile | null)[] = new Array(
	COLUMN_CACHE_SIZE,
).fill(null);
const columnCacheX = new Int32Array(COLUMN_CACHE_SIZE);
const columnCacheZ = new Int32Array(COLUMN_CACHE_SIZE);
let columnProfileSeed = -1;

function columnSlot(x: number, z: number): number {
	let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(z, 0x85ebca6b);
	h ^= h >>> 15;
	h = Math.imul(h, 0x2c1b3c6d);
	h ^= h >>> 13;
	return h & COLUMN_CACHE_MASK;
}

let frameInCaveCache = false;
let frameCacheActive = false;

function noteChunkEvicted(chunk: Chunk, buried: boolean): void {
	setChunkResidency(
		chunk.id,
		buried ? ChunkResidency.Persisted : residencyForLod(chunk.lodLevel),
	);
}

const BURIED_SAFETY_MARGIN = Chunk.SIZE / 2 + SURFACE_DENSITY_INFLUENCE_RANGE;

function ensureColumnProfileSeed(): void {
	const seed = getTerrainSeedAsInt();
	if (seed !== columnProfileSeed) {
		columnProfileSeed = seed;
		columnCacheSlots.fill(null);
	}
}

function columnProfile(x: number, z: number): ColumnProfile {
	const slot = columnSlot(x, z);
	const cached = columnCacheSlots[slot];
	if (cached !== null && columnCacheX[slot] === x && columnCacheZ[slot] === z) {
		return cached;
	}

	const seed = getTerrainSeedAsInt();

	const centerH = getFinalTerrainHeight(
		x * Chunk.SIZE + 16,
		z * Chunk.SIZE + 16,
	);
	const minH = columnMinHeight(x, z);

	const structureTop =
		seed === 0
			? -1
			: structureColumnTopY(x * Chunk.SIZE + 16, z * Chunk.SIZE + 16, seed);
	const lakeTop = getLakeColumnTopY(x * Chunk.SIZE + 16, z * Chunk.SIZE + 16);
	const surfaceTop = Math.max(
		structureTop > centerH ? structureTop : centerH,
		lakeTop,
	);

	const profile: ColumnProfile = {
		topY: effectiveColumnTopChunkY(surfaceTop),
		buriedTopY: Math.floor((minH - BURIED_SAFETY_MARGIN) / Chunk.SIZE),
	};

	columnCacheSlots[slot] = profile;
	columnCacheX[slot] = x;
	columnCacheZ[slot] = z;

	return profile;
}

function buriedChunkCulled(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	hDist: number,
): boolean {
	if (hDist <= UNDERGROUND_CULL_EXEMPT_RADIUS) return false;
	if (frameCacheActive) {
		if (frameInCaveCache) return false;
	} else {
		if (isInCave()) return false;
	}
	return chunkY < columnProfile(chunkX, chunkZ).buriedTopY;
}

export class ChunkStreamingController {
	private static readonly DESIRED_STATE_REVISION_RETENTION = 8;
	private static readonly DESIRED_PRUNE_SLICE = 1 << 13;
	private static readonly OUTER_SCAN_INTERVAL = 4;

	private static readonly LOADED_REFRESH_FRAME_BUDGET_MS = 3.5;

	private static readonly FREE_REQUEST_POOL_MAX = 512;

	private static readonly ORPHAN_SWEEP_MAX_PER_PASS = 128;

	private static readonly ORPHAN_SWEEP_INTERVAL_MS = 250;

	private streamRevision = 0;

	private _pcx = 0;
	private _pcy = 0;
	private _pcz = 0;

	private lastMoveDx = 0;
	private lastMoveDz = 0;

	public getLastOrphanSweepRescued(): number {
		return this._lastOrphanSweepRescued;
	}

	public getTotalOrphanSweepRescued(): number {
		return this._totalOrphanSweepRescued;
	}

	private _desired = new Uint32Array(1 << 16);
	private _desiredCount = 0;
	private readonly _desiredMax = 1 << 24;
	private _desiredFallback = new Map<number, number>();
	private _desiredPruneCursor = 0;

	private loadQueueRequestMap = new Map<number, QueuedChunkRequest>();
	private readonly _freeRequests: QueuedChunkRequest[] = [];
	private _loadQueueSortDirty = true;

	private readonly _loadRequestsInFlight = new Set<number>();

	private readonly _inFlightRequests = new Map<number, QueuedChunkRequest>();

	private readonly _lifecycleHost: ChunkLifecycleHost = {
		isQueuedForLoad: (view) =>
			this.loadQueueRequestMap.has((view as Chunk).numericId),
		isLoadInFlight: (view) =>
			this._loadRequestsInFlight.has((view as Chunk).numericId),
		isGenerating: (view) =>
			ChunkWorkerPool.getInstance().isChunkGenerating(view as Chunk),
		isUnloading: (view) =>
			this.adapter.getUnloadQueueSet().has(view as Chunk) ||
			this.adapter.isInUnloadBatch?.(view as Chunk) === true,
		isRemeshInFlight: (view) =>
			ChunkWorkerPool.getInstance().isRemeshInFlightFor(view as Chunk),

		moveLoadToInFlight: (view) => {
			const chunk = view as Chunk;
			const retained = this.loadQueueRequestMap.get(chunk.numericId);
			if (retained !== undefined) {
				this._inFlightRequests.set(chunk.numericId, retained);
			}
			this.loadQueueRequestMap.delete(chunk.numericId);
			this._loadRequestsInFlight.add(chunk.numericId);
			this._orphanCandidates.delete(chunk);
		},
		clearInFlight: (view) => {
			const numericId = (view as Chunk).numericId;
			this._loadRequestsInFlight.delete(numericId);
			this._inFlightRequests.delete(numericId);
		},
		enqueueUnload: (view) => {
			this.adapter.getUnloadQueueSet().add(view as Chunk);
		},
		dequeueUnload: (view) => {
			this.adapter.getUnloadQueueSet().delete(view as Chunk);
		},
		dropFromLoadPath: (view) => {
			const chunk = view as Chunk;
			const request = this.loadQueueRequestMap.get(chunk.numericId);
			this.loadQueueRequestMap.delete(chunk.numericId);
			this._loadRequestsInFlight.delete(chunk.numericId);
			this._inFlightRequests.delete(chunk.numericId);
			if (request) request.cancelled = true;
		},
		discardQueuedLoad: (view) => {
			const chunk = view as Chunk;
			this.loadQueueRequestMap.delete(chunk.numericId);
			this._orphanCandidates.delete(chunk);
		},
		enqueueLoad: (view, request) => {
			if (!request) return;
			const chunk = view as Chunk;
			const desiredLod = clampLodForY(chunk.chunkY, request.desiredLod);
			const revision = request.revision;
			const includeVoxelData =
				request.includeVoxelData ?? request.desiredLod <= 1;

			this.trackDesiredState(
				chunk.numericId,
				packLodRevision(desiredLod, revision),
				revision,
			);

			const loadQueue = this.adapter.getLoadQueue();
			const numericId = chunk.numericId;
			let req = this.loadQueueRequestMap.get(numericId);
			if (req) {
				req.desiredLod = desiredLod;
				req.revision = revision;
				req.includeVoxelData = includeVoxelData;
				req.priority = this.computePriority(
					chunk,
					desiredLod,
					this._pcx,
					this._pcy,
					this._pcz,
				);
				req.cancelled = false;
			} else {
				const pooled = this._freeRequests.pop();
				if (pooled !== undefined) {
					pooled.chunk = chunk;
					pooled.desiredLod = desiredLod;
					pooled.revision = revision;
					pooled.includeVoxelData = includeVoxelData;
					pooled.priority = this.computePriority(
						chunk,
						desiredLod,
						this._pcx,
						this._pcy,
						this._pcz,
					);
					pooled.cancelled = false;
					req = pooled;
				} else {
					req = {
						chunk,
						desiredLod,
						revision,
						includeVoxelData,
						priority: this.computePriority(
							chunk,
							desiredLod,
							this._pcx,
							this._pcy,
							this._pcz,
						),
						cancelled: false,
					};
				}
				loadQueue.push(req);
				this.loadQueueRequestMap.set(numericId, req);
			}

			const unloadSet = this.adapter.getUnloadQueueSet();
			if (unloadSet.has(chunk)) {
				unloadSet.delete(chunk);
			}

			this._orphanCandidates.delete(chunk);

			chunk.isTerrainScheduled = true;
		},
		moveInFlightToLoad: (view) => {
			const chunk = view as Chunk;
			const numericId = chunk.numericId;
			const retained = this._inFlightRequests.get(numericId);
			this._inFlightRequests.delete(numericId);
			this._loadRequestsInFlight.delete(numericId);
			if (retained?.chunk) {
				if (!this.loadQueueRequestMap.has(numericId)) {
					retained.cancelled = false;
					retained.priority = this.computePriority(
						chunk,
						retained.desiredLod,
						this._pcx,
						this._pcy,
						this._pcz,
					);
					this.loadQueueRequestMap.set(numericId, retained);
					this.adapter.getLoadQueue().push(retained);
				}
				this._orphanCandidates.delete(chunk);
			} else {
				this.markPotentialOrphan(chunk);
			}
		},
	};

	private loadedRefreshQueue: Chunk[] = [];
	private loadedRefreshQueueSet = new Set<number>();
	private loadedRefreshQueueHead = 0;

	private _lastOrphanSweepMs = -Infinity;

	private _lastOrphanSweepRescued = 0;
	private _totalOrphanSweepRescued = 0;

	private _totalOrphanCandidatesInspected = 0;

	public getTotalOrphanCandidatesInspected(): number {
		return this._totalOrphanCandidatesInspected;
	}

	private readonly _orphanCandidates = new Set<Chunk>();

	public markPotentialOrphan(chunk: Chunk): void {
		if (chunk.isTerrainScheduled) {
			this._orphanCandidates.add(chunk);
		}
	}

	public clearPotentialOrphan(chunk: Chunk): void {
		this._orphanCandidates.delete(chunk);
	}

	public isOrphanCandidate(chunk: Chunk): boolean {
		return this._orphanCandidates.has(chunk);
	}

	public getOrphanCandidateCount(): number {
		return this._orphanCandidates.size;
	}

	private _cachedCaveLodRuleSet: ChunkLodRuleSet | null = null;
	private _cachedOutdoorLodRuleSet: ChunkLodRuleSet | null = null;

	private _caveRenderDistance = -1;
	private _caveVerticalRadius = -1;
	private _caveOffsetsGen = -1;
	private _outdoorRenderDistance = -1;
	private _outdoorVerticalRadius = -1;
	private _outdoorOffsetsGen = -1;

	private _activeRuleSet: ChunkLodRuleSet | null = null;

	private readonly _lodOffsets: number[] = new Array(
		LOD_OFFSET_KEYS.length,
	).fill(Number.NaN);
	private _offsetsGen = 0;

	private _ruleSetGeneration = 0;
	private _refreshArr: Int8Array | null = null;
	private _refreshFallback = new Map<number, number>();
	private _rH = 0;
	private _rZ = 0;
	private _rV = 0;

	private _lastBandGen = -1;
	private _lastMaxH = 0;
	private _desiredWrites = 0;
	private _scanCave = false;
	private _scanGen = -1;
	private _lastBandCave = false;

	public constructor(
		private readonly adapter: ChunkStreamingControllerAdapter,
	) {
		setChunkLifecycleHost(this._lifecycleHost);
	}

	public getDesiredState(id: number): number | undefined {
		let packed: number;
		if (id < this._desired.length) {
			const v = this._desired[id];
			if (v === 0) {
				const m = this._desiredFallback.get(id);
				if (m === undefined) return undefined;
				packed = m;
			} else packed = v - 1;
		} else {
			const m = this._desiredFallback.get(id);
			if (m === undefined) return undefined;
			packed = m;
		}
		if (
			unpackRevision(packed) <
			this.streamRevision -
				2 * ChunkStreamingController.DESIRED_STATE_REVISION_RETENTION
		)
			return undefined;
		return packed;
	}

	public getDesiredStateCount(): number {
		return this._desiredCount;
	}

	private trackDesiredState(
		numericId: number,
		packed: number,
		revision: number,
	): void {
		this._desiredWrites++;
		if (numericId >= this._desiredMax) {
			if (!this._desiredFallback.has(numericId)) {
				this._desiredCount++;
			}
			this._desiredFallback.set(numericId, packed);
			return;
		}
		if (numericId >= this._desired.length) {
			const next = new Uint32Array(
				Math.min(
					this._desiredMax,
					Math.max(numericId + 1, this._desired.length * 2),
				),
			);
			next.set(this._desired);
			this._desired = next;
		}
		if (
			numericId < this._desired.length &&
			this._desired[numericId] === 0 &&
			!this._desiredFallback.has(numericId)
		)
			this._desiredCount++;
		this._desired[numericId] = packed + 1;
	}

	private pruneDesiredStates(currentRevision: number): void {
		const staleBefore =
			currentRevision -
			2 * ChunkStreamingController.DESIRED_STATE_REVISION_RETENTION;

		const desired = this._desired;
		const start = this._desiredPruneCursor;
		const end = Math.min(
			desired.length,
			start + ChunkStreamingController.DESIRED_PRUNE_SLICE,
		);

		for (let i = start; i < end; i++) {
			const value = desired[i];
			if (value === 0 || unpackRevision(value - 1) >= staleBefore) continue;
			desired[i] = 0;
			this._desiredCount--;
		}

		if (end < desired.length) {
			this._desiredPruneCursor = end;
			return;
		}

		this._desiredPruneCursor = 0;

		if (this._desiredFallback.size === 0) return;

		for (const [id, value] of this._desiredFallback) {
			if (unpackRevision(value) >= staleBefore) continue;
			this._desiredFallback.delete(id);
			this._desiredCount--;
		}
	}

	private nextRuleGeneration(): number {
		this._ruleSetGeneration++;
		this.invalidateRefreshCache();
		return this._ruleSetGeneration;
	}

	private activateRuleSet(
		ruleSet: ChunkLodRuleSet,
		justBuilt: boolean,
	): ChunkLodRuleSet {
		if (this._activeRuleSet !== ruleSet) {
			if (!justBuilt) {
				this.invalidateRefreshCache();
			}
			this._activeRuleSet = ruleSet;
		}

		this.ensureRefreshArray(ruleSet);
		return ruleSet;
	}

	private getLodRuleSet(
		caveState: boolean,
		renderDistance: number,
		verticalRadius: number,
	): ChunkLodRuleSet {
		const keys = LOD_OFFSET_KEYS;
		const lastOffsets = this._lodOffsets;

		let offsetsChanged = false;

		for (let i = 0; i < keys.length; i++) {
			const value = SETTING_PARAMS[keys[i]] as number;

			if (lastOffsets[i] !== value) {
				lastOffsets[i] = value;
				offsetsChanged = true;
			}
		}

		if (offsetsChanged) {
			this._offsetsGen++;
		}

		const offsetsGen = this._offsetsGen;

		if (caveState) {
			let rebuilt = false;

			if (
				this._cachedCaveLodRuleSet === null ||
				this._caveRenderDistance !== renderDistance ||
				this._caveVerticalRadius !== verticalRadius ||
				this._caveOffsetsGen !== offsetsGen
			) {
				this._cachedCaveLodRuleSet = ChunkLodRuleSet.fromCaveRenderRadii(
					renderDistance,
					verticalRadius,
					this.nextRuleGeneration(),
				);

				this._caveRenderDistance = renderDistance;
				this._caveVerticalRadius = verticalRadius;
				this._caveOffsetsGen = offsetsGen;
				this._activeRuleSet = this._cachedCaveLodRuleSet;
				rebuilt = true;
			}

			return this.activateRuleSet(this._cachedCaveLodRuleSet!, rebuilt);
		}

		let rebuilt = false;

		if (
			this._cachedOutdoorLodRuleSet === null ||
			this._outdoorRenderDistance !== renderDistance ||
			this._outdoorVerticalRadius !== verticalRadius ||
			this._outdoorOffsetsGen !== offsetsGen
		) {
			this._cachedOutdoorLodRuleSet = ChunkLodRuleSet.fromRenderRadii(
				renderDistance,
				verticalRadius,
				this.nextRuleGeneration(),
			);

			this._outdoorRenderDistance = renderDistance;
			this._outdoorVerticalRadius = verticalRadius;
			this._outdoorOffsetsGen = offsetsGen;
			this._activeRuleSet = this._cachedOutdoorLodRuleSet;
			rebuilt = true;
		}

		return this.activateRuleSet(this._cachedOutdoorLodRuleSet!, rebuilt);
	}

	private invalidateRefreshCache(): void {
		if (this._refreshArr !== null) {
			this._refreshArr.fill(-1);
		} else {
			this._refreshFallback.clear();
		}
	}

	private ensureRefreshArray(lodRuleSet: ChunkLodRuleSet): void {
		const rH = lodRuleSet.maxHorizontalRadius() + 2;
		const rV = lodRuleSet.maxVerticalRadius() + 2;
		const size = (2 * rH + 1) * (2 * rH + 1) * (2 * rV + 1) * 8;
		if (
			this._refreshArr === null ||
			this._refreshArr.length !== size ||
			this._rH !== rH ||
			this._rV !== rV
		) {
			this.buildRefreshCache(lodRuleSet);
		}
	}

	private buildRefreshCache(lodRuleSet: ChunkLodRuleSet): void {
		const rH = lodRuleSet.maxHorizontalRadius() + 2;
		const rV = lodRuleSet.maxVerticalRadius() + 2;
		const wX = 2 * rH + 1;
		const wZ = 2 * rH + 1;
		const wY = 2 * rV + 1;
		const size = wX * wZ * wY * 8;
		this._rH = rH;
		this._rZ = this._rH;
		this._rV = rV;
		if (size > 0 && size <= 4_000_000) {
			this._refreshArr = new Int8Array(size);
			this._refreshArr.fill(-1);
		} else {
			this._refreshArr = null;
			this._refreshFallback.clear();
		}
	}

	private refreshIndex(
		rx: number,
		ry: number,
		rz: number,
		prevLod: number,
	): number {
		const ax = rx + this._rH,
			az = rz + this._rH,
			ay = ry + this._rV;
		const wX = 2 * this._rH + 1,
			wY = 2 * this._rV + 1;
		if (ax < 0 || ax >= wX || az < 0 || az >= wX || ay < 0 || ay >= wY)
			return -1;
		return ((ay * wX + az) * wX + ax) * 8 + (prevLod & 7);
	}

	private getCachedDecisionLod(
		rx: number,
		ry: number,
		rz: number,
		chunkY: number,
		prevLod: number,
		isDirty: boolean,
	): number {
		if (isDirty || chunkY < 0) return -1;
		const arr = this._refreshArr;
		if (arr !== null) {
			const i = this.refreshIndex(rx, ry, rz, prevLod);
			return i < 0 ? -1 : arr[i];
		}
		const v = this._refreshFallback.get(
			packOffsetKey(rx, ry, rz, chunkY, prevLod),
		);
		return v === undefined ? -1 : v;
	}

	private setCachedDecisionLod(
		rx: number,
		ry: number,
		rz: number,
		chunkY: number,
		prevLod: number,
		lod: number,
		isDirty: boolean,
	): void {
		if (isDirty || chunkY < 0) return;
		const arr = this._refreshArr;
		if (arr !== null) {
			const i = this.refreshIndex(rx, ry, rz, prevLod);
			if (i >= 0) arr[i] = lod;
			return;
		}
		this._refreshFallback.set(packOffsetKey(rx, ry, rz, chunkY, prevLod), lod);
	}

	public updateChunksAround(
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
		const t0 = performance.now();
		const revision = ++this.streamRevision;

		this._pcx = chunkX;
		this._pcy = chunkY;
		this._pcz = chunkZ;


		if (prevChunkX !== undefined && prevChunkZ !== undefined) {
			const moveX = chunkX - prevChunkX;
			const moveZ = chunkZ - prevChunkZ;

			if (absI(moveX) <= 8 && absI(moveZ) <= 8) {
				this.lastMoveDx = moveX > 0 ? 1 : moveX < 0 ? -1 : 0;
				this.lastMoveDz = moveZ > 0 ? 1 : moveZ < 0 ? -1 : 0;
			} else {
				this.lastMoveDx = 0;
				this.lastMoveDz = 0;
			}
		} else {
			this.lastMoveDx = 0;
			this.lastMoveDz = 0;
		}

		const caveState = isInCave();

		ensureColumnProfileSeed();
		frameInCaveCache = caveState;
		frameCacheActive = true;

		const distantTerrainX = playerWorldX ?? chunkX << CHUNK_SHIFT;
		const distantTerrainZ = playerWorldZ ?? chunkZ << CHUNK_SHIFT;

		try {
			if (isDistantTerrainReady()) {
				updateDistantTerrain(distantTerrainX, distantTerrainZ);
			}

			FarTileManager.update(distantTerrainX, distantTerrainZ);

			const lodRuleSet = this.getLodRuleSet(
				caveState,
				renderDistance,
				verticalRadius,
			);

			const operationalRadius = lodRuleSet.maxHorizontalRadius();
			this._lastMaxH = operationalRadius;
			const operationalVerticalRadius = lodRuleSet.maxVerticalRadius();

			const lod0HorizontalRadius = lodRuleSet.horizontalRadiusFor(0);
			const lod1HorizontalRadius = lodRuleSet.horizontalRadiusFor(1);
			const lod0VerticalRadius = lodRuleSet.verticalRadiusFor(0);
			const lod1VerticalRadius = lodRuleSet.verticalRadiusFor(1);

			const nearZoneRadius =
				(lod0HorizontalRadius > lod1HorizontalRadius
					? lod0HorizontalRadius
					: lod1HorizontalRadius) + 2;

			const nearZoneVertical =
				(lod0VerticalRadius > lod1VerticalRadius
					? lod0VerticalRadius
					: lod1VerticalRadius) + 2;

			const loadQueue = this.adapter.getLoadQueue();
			const unloadQueueSet = this.adapter.getUnloadQueueSet();
			const requestMap = this.loadQueueRequestMap;

			let writeIndex = 0;

			for (
				let readIndex = 0, readLength = loadQueue.length;
				readIndex < readLength;
				readIndex++
			) {
				const request = loadQueue[readIndex];

				if (request.cancelled === true) {
					this.poolCulledRequest(request);
					continue;
				}

				const chunk = request.chunk;

				const chunkXValue = chunk.chunkX;
				const chunkYValue = chunk.chunkY;
				const chunkZValue = chunk.chunkZ;

				const relX = chunkXValue - chunkX;
				const relY = chunkYValue - chunkY;
				const relZ = chunkZValue - chunkZ;

				const absX = relX < 0 ? -relX : relX;
				const absZ = relZ < 0 ? -relZ : relZ;
				const hDist = absX > absZ ? absX : absZ;
				const vDist = relY < 0 ? -relY : relY;
				const isUnderground = chunkYValue < 0;

				if (
					hDist > operationalRadius ||
					(!isUnderground && vDist > operationalVerticalRadius)
				) {
					chunk.isTerrainScheduled = false;
					this.poolCulledRequest(request);
					continue;
				}

				const isDirty = chunk.isDirty;
				let desiredLod = request.desiredLod;

				if (isDirty || (hDist <= nearZoneRadius && vDist <= nearZoneVertical)) {
					const previousLod = chunk.lodLevel ?? desiredLod;
					desiredLod = isDirty
						? -1
						: this.getCachedDecisionLod(
								relX,
								relY,
								relZ,
								chunkYValue,
								previousLod,
								false,
							);

					if (desiredLod < 0) {
						desiredLod = resolveDesiredLod(
							chunkXValue,
							chunkYValue,
							chunkZValue,
							hDist,
							vDist,
							previousLod,
							lodRuleSet,
							true,
						);

						if (desiredLod < 0) {
							chunk.isTerrainScheduled = false;
							this.poolCulledRequest(request);
							continue;
						}

						if (!isDirty) {
							this.setCachedDecisionLod(
								relX,
								relY,
								relZ,
								chunkYValue,
								previousLod,
								desiredLod,
								false,
							);
						}
					}
				} else {
					let undesired: boolean;

					if (isUnderground) {
						undesired = !undergroundDesired(
							chunkXValue,
							chunkYValue,
							chunkZValue,
							hDist,
							vDist,
							lodRuleSet,
						);
					} else {
						undesired = buriedChunkCulled(
							chunkXValue,
							chunkYValue,
							chunkZValue,
							hDist,
						);
					}

					if (undesired) {
						chunk.isTerrainScheduled = false;
						this.poolCulledRequest(request);
						continue;
					}

					desiredLod = clampLodForY(chunkYValue, desiredLod);
				}

				request.desiredLod = desiredLod;
				request.revision = revision;
				request.includeVoxelData = desiredLod <= 1;
				request.priority = this.computePriority(
					chunk,
					desiredLod,
					chunkX,
					chunkY,
					chunkZ,
				);

				const numericId = chunk.numericId;

				this.trackDesiredState(
					numericId,
					packLodRevision(desiredLod, revision),
					revision,
				);

				loadQueue[writeIndex++] = request;
			}

			loadQueue.length = writeIndex;

			if (import.meta.env?.DEV && requestMap.size !== loadQueue.length) {
				// eslint-disable-next-line no-console
				console.warn(
					"[ChunkStreamingController] requestMap.size !== loadQueue.length",
					requestMap.size,
					loadQueue.length,
				);
			}


			for (const chunk of unloadQueueSet) {
				const chunkXValue = chunk.chunkX;
				const chunkYValue = chunk.chunkY;
				const chunkZValue = chunk.chunkZ;

				const relX = chunkXValue - chunkX;
				const relY = chunkYValue - chunkY;
				const relZ = chunkZValue - chunkZ;

				const absX = relX < 0 ? -relX : relX;
				const absZ = relZ < 0 ? -relZ : relZ;
				const hDist = absX > absZ ? absX : absZ;
				const vDist = relY < 0 ? -relY : relY;

				let keep: boolean;

				if (chunkYValue < 0) {
					keep = undergroundDesired(
						chunkXValue,
						chunkYValue,
						chunkZValue,
						hDist,
						vDist,
						lodRuleSet,
					);
				} else {
					keep =
						hDist <= operationalRadius &&
						vDist <= operationalVerticalRadius &&
						!buriedChunkCulled(chunkXValue, chunkYValue, chunkZValue, hDist);
				}

				if (keep) {
					unloadQueueSet.delete(chunk);
				}
			}


			let canUseDelta = false;

			if (
				prevChunkX !== undefined &&
				prevChunkY !== undefined &&
				prevChunkZ !== undefined
			) {
				const deltaX = chunkX - prevChunkX;
				const deltaY = chunkY - prevChunkY;
				const deltaZ = chunkZ - prevChunkZ;

				canUseDelta =
					deltaX >= -1 &&
					deltaX <= 1 &&
					deltaY >= -1 &&
					deltaY <= 1 &&
					deltaZ >= -1 &&
					deltaZ <= 1;
			}

			if (canUseDelta) {
				this.processMovementRings(
					chunkX,
					chunkY,
					chunkZ,
					prevChunkX!,
					prevChunkY!,
					prevChunkZ!,
					lodRuleSet,
				);
			} else if (SETTING_PARAMS.COLUMN_STREAMING_ENABLED) {
				this.processInitialShellColumnOrdered(
					chunkX,
					chunkY,
					chunkZ,
					lodRuleSet,
				);
			} else {
				this.processInitialShell(chunkX, chunkY, chunkZ, lodRuleSet);
			}

			const DEV_VERIFY_DELTAS = false;
			const fullBand =
				!canUseDelta ||
				lodRuleSet.revision !== this._lastBandGen ||
				caveState !== this._lastBandCave;
			if (fullBand) {
				this.ensureUndergroundBand(chunkX, chunkY, chunkZ, lodRuleSet);
			} else {
				this.ensureUndergroundBandDelta(
					chunkX - prevChunkX!,
					chunkY - prevChunkY!,
					chunkZ - prevChunkZ!,
					chunkX,
					chunkY,
					chunkZ,
					lodRuleSet,
				);
			}
			if (DEV_VERIFY_DELTAS && !fullBand)
				this.verifyBandDelta(chunkX, chunkY, chunkZ, lodRuleSet);
			this._lastBandGen = lodRuleSet.revision;
			this._lastBandCave = caveState;


			const unloadBuffer = SETTING_PARAMS.CHUNK_UNLOAD_DISTANCE_BUFFER + 8;

			const unloadScanRadius = operationalRadius + unloadBuffer;

			const minimumVerticalScan = chunkY - SETTING_PARAMS.MIN_CHUNK_Y;

			const bufferedVerticalScan = operationalVerticalRadius + unloadBuffer;

			const unloadScanVertical =
				bufferedVerticalScan > minimumVerticalScan
					? bufferedVerticalScan
					: minimumVerticalScan;

			const queryScratch = _queryScratch;
			queryScratch.length = 0;

			const includeOuterBands =
				revision % ChunkStreamingController.OUTER_SCAN_INTERVAL === 0;

			const fullScan =
				!canUseDelta ||
				includeOuterBands ||
				caveState !== this._scanCave ||
				lodRuleSet.revision !== this._scanGen;

			if (fullScan) {
				Chunk.loadedChunkIndex.queryCollect(
					chunkX,
					chunkY,
					chunkZ,
					unloadScanRadius,
					unloadScanVertical,
					queryScratch,
				);
			} else {
				const nearH = lodRuleSet.horizontalRadiusFor(2) + 2;
				const nearV = lodRuleSet.verticalRadiusFor(2) + 2;
				Chunk.loadedChunkIndex.queryCollect(
					chunkX,
					chunkY,
					chunkZ,
					nearH,
					nearV,
					queryScratch,
				);
			}

			this.enqueueLoadedChunksForRefresh(
				chunkX,
				chunkY,
				chunkZ,
				lodRuleSet,
				includeOuterBands,
			);

			this._loadQueueSortDirty = true;

			const unloadScratch = fullScan ? queryScratch : _unloadScratch;

			if (!fullScan) {
				unloadScratch.length = 0;

				const dx = canUseDelta ? chunkX - prevChunkX! : 0;
				const dy = canUseDelta ? chunkY - prevChunkY! : 0;
				const dz = canUseDelta ? chunkZ - prevChunkZ! : 0;
				const buf = SETTING_PARAMS.CHUNK_UNLOAD_DISTANCE_BUFFER;
				const R0 = operationalRadius + buf;
				const V0 = operationalVerticalRadius + buf;
				const R1 = lodRuleSet.undergroundHorizontalRadius();
				const V1 = undergroundScanVerticalRange(lodRuleSet);
				unloadScratch.length = 0;
				this.collectTrailing(
					chunkX,
					chunkY,
					chunkZ,
					dx,
					dy,
					dz,
					R0,
					V0,
					false,
					unloadScratch,
				);
				this.collectTrailing(
					chunkX,
					chunkY,
					chunkZ,
					dx,
					dy,
					dz,
					R1,
					V1,
					false,
					unloadScratch,
				);
				this.collectTrailing(
					chunkX,
					chunkY,
					chunkZ,
					dx,
					dy,
					dz,
					UNDERGROUND_CULL_EXEMPT_RADIUS,
					V0,
					true,
					unloadScratch,
				);
			}

			this._scanCave = caveState;
			this._scanGen = lodRuleSet.revision;

			this.queueUnloading(
				chunkX,
				chunkY,
				chunkZ,
				operationalRadius,
				operationalVerticalRadius,
				lodRuleSet,
				unloadScratch,
			);

			if (!caveState) {
				ChunkWorkerPool.getInstance().scheduleBackgroundLodPrecompute(
					chunkX,
					chunkY,
					chunkZ,
				);
			}

			if (
				this._desiredCount !== 0 &&
				revision % ChunkStreamingController.DESIRED_STATE_REVISION_RETENTION ===
					0
			) {
				this.pruneDesiredStates(revision);
			}

			this.adapter.onQueueSnapshotChanged?.();
		} finally {
			frameCacheActive = false;
			recordUpdateChunksMs(performance.now() - t0);
		}
	}

	private enqueueLoadedChunksForRefresh(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		lodRuleSet: ChunkLodRuleSet,
		includeOuterBands: boolean,
	): void {
		const maxH = lodRuleSet.maxHorizontalRadius() + 2;
		const maxV = lodRuleSet.maxVerticalRadius() + 2;
		const nearH = lodRuleSet.horizontalRadiusFor(2) + 2;
		const nearV = lodRuleSet.verticalRadiusFor(2) + 2;

		for (let i = 0; i < _queryScratch.length; i++) {
			const chunk = _queryScratch[i];
			const numericId = chunk.numericId;

			if (this.loadedRefreshQueueSet.has(numericId)) continue;

			const relX = chunk.chunkX - chunkX;
			const relY = chunk.chunkY - chunkY;
			const relZ = chunk.chunkZ - chunkZ;

			const hDist = chebyH(relX, relZ);
			const vDist = absI(relY);

			if (hDist > maxH || vDist > maxV) continue;
			if (!includeOuterBands && (hDist > nearH || vDist > nearV)) {
				continue;
			}

			if (buriedChunkCulled(chunk.chunkX, chunk.chunkY, chunk.chunkZ, hDist)) {
				continue;
			}

			const chunkLod = chunk.lodLevel ?? 3;
			let decisionLod = this.getCachedDecisionLod(
				relX,
				relY,
				relZ,
				chunk.chunkY,
				chunkLod,
				chunk.isDirty,
			);

			if (decisionLod < 0) {
				decisionLod = resolveDesiredLod(
					chunk.chunkX,
					chunk.chunkY,
					chunk.chunkZ,
					hDist,
					vDist,
					chunkLod,
					lodRuleSet,
					false,
				);
				if (decisionLod < 0) continue;
				this.setCachedDecisionLod(
					relX,
					relY,
					relZ,
					chunk.chunkY,
					chunkLod,
					decisionLod,
					chunk.isDirty,
				);
			}

			if (
				chunk.lodLevel === decisionLod &&
				!chunk.isDirty &&
				!(decisionLod <= 1 && !chunk.hasVoxelData)
			) {
				continue;
			}

			this.loadedRefreshQueueSet.add(numericId);
			this.loadedRefreshQueue.push(chunk);
		}
	}

	public processLoadedRefreshQueue(
		playerChunkX: number,
		playerChunkY: number,
		playerChunkZ: number,
		renderDistance = SETTING_PARAMS.RENDER_DISTANCE,
		verticalRadius = SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
		maxChunks = SETTING_PARAMS.CHUNK_LOAD_BATCH_LIMIT,
	): void {
		if (this.loadedRefreshQueueHead >= this.loadedRefreshQueue.length) {
			return;
		}

		const caveState = isInCave();
		const lodRuleSet = this.getLodRuleSet(
			caveState,
			renderDistance,
			verticalRadius,
		);

		ensureColumnProfileSeed();
		const wasActive = frameCacheActive;
		if (!wasActive) {
			frameCacheActive = true;
		}
		frameInCaveCache = caveState;
		let processed = 0;

		const startMs = performance.now();
		const budgetMs = ChunkStreamingController.LOADED_REFRESH_FRAME_BUDGET_MS;

		try {
			while (processed < maxChunks) {
				if (
					processed !== 0 &&
					(!FRAME_WORK_BUDGET.canContinue(FrameWorkKind.Streaming, budgetMs) ||
						performance.now() - startMs >= budgetMs)
				) {
					break;
				}

				const chunk = this.dequeueLoadedRefreshChunk();
				if (chunk === undefined) break;

				this.loadedRefreshQueueSet.delete(chunk.numericId);

				if (!chunk.isLoaded) {
					continue;
				}

				const workStartMs = performance.now();

				this.processTargetChunkCoordinate(
					chunk.chunkX,
					chunk.chunkY,
					chunk.chunkZ,
					playerChunkX,
					playerChunkY,
					playerChunkZ,
					lodRuleSet,
				);

				FRAME_WORK_BUDGET.record(
					FrameWorkKind.Streaming,
					performance.now() - workStartMs,
				);
				processed++;
			}
		} finally {
			if (!wasActive) frameCacheActive = false;
		}
	}

	public prefetchColumnProfiles(
		pcx: number,
		pcz: number,
		budgetMs: number,
	): void {
		const mx = this.lastMoveDx,
			mz = this.lastMoveDz;
		if (mx === 0 && mz === 0) return;
		if (!FRAME_WORK_BUDGET.canContinue(FrameWorkKind.Streaming, budgetMs))
			return;
		ensureColumnProfileSeed();
		const R = this._lastMaxH;
		const t0 = performance.now();
		let n = 0;
		for (let k = 1; k <= 3; k++) {
			if (mx !== 0) {
				const x = pcx + mx * (R + k);
				for (let z = pcz - R; z <= pcz + R; z++) {
					columnProfile(x, z);
					if ((++n & 15) === 0 && performance.now() - t0 >= budgetMs) {
						FRAME_WORK_BUDGET.record(
							FrameWorkKind.Streaming,
							performance.now() - t0,
						);
						return;
					}
				}
			}
			if (mz !== 0) {
				const z = pcz + mz * (R + k);
				for (let x = pcx - R; x <= pcx + R; x++) {
					columnProfile(x, z);
					if ((++n & 15) === 0 && performance.now() - t0 >= budgetMs) {
						FRAME_WORK_BUDGET.record(
							FrameWorkKind.Streaming,
							performance.now() - t0,
						);
						return;
					}
				}
			}
		}
		FRAME_WORK_BUDGET.record(FrameWorkKind.Streaming, performance.now() - t0);
	}

	public sweepOrphanedChunks(): number {
		ensureColumnProfileSeed();
		const nowMs = performance.now();
		if (
			nowMs - this._lastOrphanSweepMs <
			ChunkStreamingController.ORPHAN_SWEEP_INTERVAL_MS
		) {
			return this._lastOrphanSweepRescued;
		}
		this._lastOrphanSweepMs = nowMs;

		const candidates = this._orphanCandidates;

		if (candidates.size === 0) {
			this._lastOrphanSweepRescued = 0;
			return 0;
		}

		const requestMap = this.loadQueueRequestMap;

		const pool = ChunkWorkerPool.getInstance();
		const unloadQueueSet = this.adapter.getUnloadQueueSet();
		const revision = this.streamRevision;
		const budgetMs = ChunkStreamingController.LOADED_REFRESH_FRAME_BUDGET_MS;
		const startedMs = nowMs;

		let rescued = 0;
		let inspected = 0;
		const resolved = _orphanSweepResolved;

		for (const chunk of candidates) {
			if (rescued >= ChunkStreamingController.ORPHAN_SWEEP_MAX_PER_PASS) {
				break;
			}
			if (
				rescued !== 0 &&
				(!FRAME_WORK_BUDGET.canContinue(FrameWorkKind.Streaming, budgetMs) ||
					performance.now() - startedMs >= budgetMs)
			) {
				break;
			}

			if (!chunk.isTerrainScheduled) {
				resolved.push(chunk);
				continue;
			}
			if (requestMap.has(chunk.numericId)) {
				resolved.push(chunk);
				continue;
			}

			if (unloadQueueSet.has(chunk)) {
				resolved.push(chunk);
				continue;
			}

			if (this._loadRequestsInFlight.has(chunk.numericId)) {
				resolved.push(chunk);
				continue;
			}

			if (!chunk.isLoaded) {
				if (pool.isTerrainTaskQueued(chunk)) {
					resolved.push(chunk);
					continue;
				}

				this.rescueChunkLoad(chunk, revision);
				rescued++;
				continue;
			}

			if (chunk.lodLevel <= 1 && !chunk.hasVoxelData) {
				this.rescueChunkLoad(chunk, revision);
				rescued++;
				continue;
			}

			resolved.push(chunk);
			inspected++;
		}

		for (let i = 0; i < resolved.length; i++) {
			candidates.delete(resolved[i]);
		}
		resolved.length = 0;

		this._lastOrphanSweepRescued = rescued;
		this._totalOrphanSweepRescued += rescued;
		this._totalOrphanCandidatesInspected += inspected;

		if (rescued > 0) {
			this.adapter.onQueueSnapshotChanged?.();
		}

		return rescued;
	}

	private rescueChunkLoad(chunk: Chunk, revision: number): void {
		const desired = this.getDesiredState(chunk.numericId);
		const desiredLod = desired !== undefined ? desired & 0b111 : chunk.lodLevel;

		this.ensureChunkQueuedForLoad(chunk, desiredLod, revision, desiredLod <= 1);
	}

	private dequeueLoadedRefreshChunk(): Chunk | undefined {
		const queue = this.loadedRefreshQueue;
		const head = this.loadedRefreshQueueHead;

		if (head >= queue.length) {
			return undefined;
		}

		const chunk = queue[head];

		queue[head] = undefined as unknown as Chunk;

		const nextHead = head + 1;

		if (nextHead >= queue.length) {
			queue.length = 0;
			this.loadedRefreshQueueHead = 0;
		} else if (nextHead > 1024 && nextHead * 2 >= queue.length) {
			queue.copyWithin(0, nextHead);
			queue.length -= nextHead;
			this.loadedRefreshQueueHead = 0;
		} else {
			this.loadedRefreshQueueHead = nextHead;
		}

		return chunk;
	}

	public processTargetChunkCoordinate(
		x: number,
		y: number,
		z: number,
		playerChunkX: number,
		playerChunkY: number,
		playerChunkZ: number,
		lodRuleSet: ChunkLodRuleSet,
		profile?: ColumnProfile,
	): void {
		ensureColumnProfileSeed();
		const relX = x - playerChunkX;
		const relY = y - playerChunkY;
		const relZ = z - playerChunkZ;
		const hDist = chebyH(relX, relZ);
		const vDist = absI(relY);

		const p = profile ?? columnProfile(x, z);
		if (y >= 0 && y > p.topY + 1) {
			return;
		}

		const caveNow = frameCacheActive ? frameInCaveCache : isInCave();
		if (
			hDist > UNDERGROUND_CULL_EXEMPT_RADIUS &&
			!caveNow &&
			y < p.buriedTopY
		) {
			return;
		}

		const chunk = peekChunk(x, y, z);
		const previousLod = chunk?.lodLevel ?? 3;
		const isDirty = chunk?.isDirty === true;

		let desiredLod = this.getCachedDecisionLod(
			relX,
			relY,
			relZ,
			y,
			previousLod,
			isDirty,
		);

		if (desiredLod < 0) {
			desiredLod = resolveDesiredLod(
				x,
				y,
				z,
				hDist,
				vDist,
				previousLod,
				lodRuleSet,
				true,
			);
			if (desiredLod < 0) return;

			this.setCachedDecisionLod(
				relX,
				relY,
				relZ,
				y,
				previousLod,
				desiredLod,
				isDirty,
			);
		}

		this.applyTargetChunkDecision(x, y, z, chunk, previousLod, desiredLod);
	}
	private applyTargetChunkDecision(
		x: number,
		y: number,
		z: number,
		existingChunk: Chunk | undefined,
		previousLod: number,
		desiredLod: number,
	): void {
		let chunk = existingChunk;

		if (!chunk) {
			chunk = Chunk.obtain(x, y, z);
		}

		const revision = this.streamRevision;

		if (chunk.isLoaded && previousLod === desiredLod) {
			if (desiredLod <= 1 && !chunk.hasVoxelData) {
				this.ensureChunkQueuedForLoad(chunk, desiredLod, revision, true);
				this.tryApplyCachedLodTransitionMesh(chunk, desiredLod);
			} else if (chunk.isDirty && !chunk.hasVoxelData && desiredLod >= 2) {
				if (this.tryApplyCachedLodTransitionMesh(chunk, desiredLod)) {
					chunk.isDirty = false;
				}
			} else if (
				chunk.hasVoxelData &&
				isStaleLodMesh(chunk) &&
				!chunk.remeshQueued
			) {
				chunk.scheduleRemesh(true);
			}

			return;
		}

		const includeVoxelData = desiredLod <= 1;

		this.trackDesiredState(
			chunk.numericId,
			packLodRevision(desiredLod, revision),
			revision,
		);

		if (chunk.isLoaded && previousLod !== desiredLod) {
			const hasTargetCachedMesh = chunk.hasCachedLODMesh(desiredLod);

			if (!chunk.hasVoxelData) {
				if (desiredLod <= 1) {
					chunk.lodLevel = desiredLod;
					this.ensureChunkQueuedForLoad(chunk, desiredLod, revision, true);

					if (!hasTargetCachedMesh) {
						return;
					}
				}

				if (desiredLod >= 2 && !hasTargetCachedMesh) {
					chunk.lodLevel = desiredLod;

					if (this.tryApplyCachedLodTransitionMesh(chunk, desiredLod)) {
						return;
					}

					this.ensureChunkQueuedForLoad(chunk, desiredLod, revision, true);
					return;
				}
			}

			chunk.lodLevel = desiredLod;

			if (this.tryApplyCachedLodTransitionMesh(chunk, desiredLod)) {
				return;
			}

			if (
				previousLod <= 1 ||
				desiredLod <= 1 ||
				!hasTargetCachedMesh ||
				chunk.isDirty
			) {
				chunk.scheduleRemesh(true);
			}

			return;
		}

		chunk.lodLevel = desiredLod;

		if (!chunk.isLoaded) {
			this.ensureChunkQueuedForLoad(
				chunk,
				desiredLod,
				revision,
				includeVoxelData,
			);
		}
	}

	private scanUndergroundColumn(
		x: number,
		z: number,
		cx: number,
		cy: number,
		cz: number,
		startY: number,
		endY: number,
		caveState: boolean,
		rules: ChunkLodRuleSet,
	): void {
		const hDist = chebyH(x - cx, z - cz);
		const profile = columnProfile(x, z);
		let y0 = startY;
		if (
			!caveState &&
			hDist > UNDERGROUND_CULL_EXEMPT_RADIUS &&
			y0 < profile.buriedTopY
		) {
			y0 = profile.buriedTopY;
		}
		for (let y = y0; y <= endY; y++) {
			this.processTargetChunkCoordinate(x, y, z, cx, cy, cz, rules, profile);
		}
	}

	private ensureUndergroundBand(
		cx: number,
		cy: number,
		cz: number,
		rules: ChunkLodRuleSet,
	): void {
		const r = rules.undergroundHorizontalRadius();
		const vr = undergroundScanVerticalRange(rules);
		const endY = Math.min(-1, cy + vr);
		if (endY < SETTING_PARAMS.MIN_CHUNK_Y) return;
		const startY = Math.max(SETTING_PARAMS.MIN_CHUNK_Y, cy - vr);
		if (startY > endY) return;
		const caveState = frameCacheActive ? frameInCaveCache : isInCave();
		for (let x = cx - r; x <= cx + r; x++)
			for (let z = cz - r; z <= cz + r; z++)
				this.scanUndergroundColumn(
					x,
					z,
					cx,
					cy,
					cz,
					startY,
					endY,
					caveState,
					rules,
				);
	}

	private scanUndergroundSlabs(
		h: number,
		dx: number,
		dz: number,
		cx: number,
		cy: number,
		cz: number,
		startY: number,
		endY: number,
		caveState: boolean,
		rules: ChunkLodRuleSet,
	): void {
		const skipX = dx !== 0 ? cx + (dx > 0 ? h : -h) : 0;
		const skipZ = dz !== 0 ? cz + (dz > 0 ? h : -h) : 0;
		if (dx !== 0)
			for (let z = cz - h; z <= cz + h; z++)
				this.scanUndergroundColumn(
					skipX,
					z,
					cx,
					cy,
					cz,
					startY,
					endY,
					caveState,
					rules,
				);
		if (dz !== 0)
			for (let x = cx - h; x <= cx + h; x++) {
				if (dx !== 0 && x === skipX) continue;
				this.scanUndergroundColumn(
					x,
					skipZ,
					cx,
					cy,
					cz,
					startY,
					endY,
					caveState,
					rules,
				);
			}
	}

	private ensureUndergroundBandDelta(
		dx: number,
		dy: number,
		dz: number,
		cx: number,
		cy: number,
		cz: number,
		rules: ChunkLodRuleSet,
	): void {
		const r = rules.undergroundHorizontalRadius();
		const vr = undergroundScanVerticalRange(rules);
		const endY = Math.min(-1, cy + vr);
		if (endY < SETTING_PARAMS.MIN_CHUNK_Y) return;
		const startY = Math.max(SETTING_PARAMS.MIN_CHUNK_Y, cy - vr);
		if (startY > endY) return;
		const caveState = frameCacheActive ? frameInCaveCache : isInCave();

		this.scanUndergroundSlabs(
			r,
			dx,
			dz,
			cx,
			cy,
			cz,
			startY,
			endY,
			caveState,
			rules,
		);
		const e = UNDERGROUND_CULL_EXEMPT_RADIUS;
		if (!caveState && e < r && (dx !== 0 || dz !== 0)) {
			this.scanUndergroundSlabs(
				e,
				dx,
				dz,
				cx,
				cy,
				cz,
				startY,
				endY,
				caveState,
				rules,
			);
		}

		if (dy !== 0) {
			const y = dy > 0 ? endY : startY;
			for (let x = cx - r; x <= cx + r; x++)
				for (let z = cz - r; z <= cz + r; z++)
					this.scanUndergroundColumn(x, z, cx, cy, cz, y, y, caveState, rules);
		}
	}

	private verifyBandDelta(
		cx: number,
		cy: number,
		cz: number,
		rules: ChunkLodRuleSet,
	): void {
		const w0 = this._desiredWrites;
		const n0 = Chunk.chunkInstances.size + this.loadQueueRequestMap.size;
		this.ensureUndergroundBand(cx, cy, cz, rules);
		if (
			this._desiredWrites !== w0 ||
			Chunk.chunkInstances.size + this.loadQueueRequestMap.size !== n0
		) {
			console.error(
				"[band-delta] full scan still found work at " +
					cx +
					"," +
					cy +
					"," +
					cz +
					" (writes +" +
					(this._desiredWrites - w0) +
					")",
			);
		}
	}

	private processMovementRings(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		prevChunkX: number,
		prevChunkY: number,
		prevChunkZ: number,
		lodRuleSet: ChunkLodRuleSet,
	): void {
		const dx = chunkX - prevChunkX;
		const dy = chunkY - prevChunkY;
		const dz = chunkZ - prevChunkZ;

		const r = lodRuleSet.maxHorizontalRadius();
		const ry = lodRuleSet.maxVerticalRadius();

		const downwardRy = ry;

		const minY = SETTING_PARAMS.MIN_CHUNK_Y;
		const maxY = minY + SETTING_PARAMS.MAX_CHUNK_HEIGHT;

		const skipX = dx !== 0 ? (dx > 0 ? chunkX + r : chunkX - r) : 0;
		const skipZ = dz !== 0 ? (dz > 0 ? chunkZ + r : chunkZ - r) : 0;

		if (dx !== 0) {
			const x = skipX;

			for (let y = chunkY - downwardRy; y <= chunkY + ry; y++) {
				if (y < minY || y >= maxY) continue;

				for (let z = chunkZ - r; z <= chunkZ + r; z++) {
					this.processTargetChunkCoordinate(
						x,
						y,
						z,
						chunkX,
						chunkY,
						chunkZ,
						lodRuleSet,
					);
				}
			}
		}

		if (dz !== 0) {
			const z = skipZ;

			for (let y = chunkY - downwardRy; y <= chunkY + ry; y++) {
				if (y < minY || y >= maxY) continue;

				for (let x = chunkX - r; x <= chunkX + r; x++) {
					if (dx !== 0 && x === skipX) continue;

					this.processTargetChunkCoordinate(
						x,
						y,
						z,
						chunkX,
						chunkY,
						chunkZ,
						lodRuleSet,
					);
				}
			}
		}

		if (dy !== 0) {
			const y = dy > 0 ? chunkY + ry : chunkY - downwardRy;

			if (y >= minY && y < maxY) {
				for (let x = chunkX - r; x <= chunkX + r; x++) {
					if (dx !== 0 && x === skipX) continue;

					for (let z = chunkZ - r; z <= chunkZ + r; z++) {
						if (dz !== 0 && z === skipZ) continue;

						this.processTargetChunkCoordinate(
							x,
							y,
							z,
							chunkX,
							chunkY,
							chunkZ,
							lodRuleSet,
						);
					}
				}
			}
		}
	}

	private processInitialShell(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		lodRuleSet: ChunkLodRuleSet,
	): void {
		const r = lodRuleSet.maxHorizontalRadius();
		const ry = lodRuleSet.maxVerticalRadius();

		const downwardRy = ry;

		const minY = SETTING_PARAMS.MIN_CHUNK_Y;
		const maxY = minY + SETTING_PARAMS.MAX_CHUNK_HEIGHT;

		const startX = chunkX - r;
		const endX = chunkX + r;
		const startZ = chunkZ - r;
		const endZ = chunkZ + r;
		const startY = chunkY - downwardRy;
		const endY = chunkY + ry;

		for (let x = startX; x <= endX; x++) {
			const relX = x - chunkX;

			for (let y = startY; y <= endY; y++) {
				if (y < minY || y >= maxY) continue;

				const relY = y - chunkY;
				const vDist = absI(relY);

				for (let z = startZ; z <= endZ; z++) {
					const relZ = z - chunkZ;
					const hDist = chebyH(relX, relZ);

					if (buriedChunkCulled(x, y, z, hDist)) {
						continue;
					}

					const existing = peekChunk(x, y, z);
					const previousLod = existing?.lodLevel ?? 3;
					const isDirty = existing?.isDirty === true;
					let desiredLod = this.getCachedDecisionLod(
						relX,
						relY,
						relZ,
						y,
						previousLod,
						isDirty,
					);

					if (desiredLod < 0) {
						desiredLod = resolveDesiredLod(
							x,
							y,
							z,
							hDist,
							vDist,
							previousLod,
							lodRuleSet,
							true,
						);
						if (desiredLod < 0) continue;

						this.setCachedDecisionLod(
							relX,
							relY,
							relZ,
							y,
							previousLod,
							desiredLod,
							isDirty,
						);
					}

					if (
						existing?.isLoaded &&
						!isDirty &&
						existing.lodLevel === desiredLod &&
						!(desiredLod <= 1 && !existing.hasVoxelData)
					) {
						continue;
					}

					this.applyTargetChunkDecision(
						x,
						y,
						z,
						existing,
						previousLod,
						desiredLod,
					);
				}
			}
		}
	}

	private collectTrailing(
		cx: number,
		cy: number,
		cz: number,
		dx: number,
		dy: number,
		dz: number,
		R: number,
		V: number,
		horizontalOnly: boolean,
		out: Chunk[],
	): void {
		const idx = Chunk.loadedChunkIndex;
		const m = 1;
		if (dx !== 0) {
			const x = dx > 0 ? cx - R - 1 : cx + R + 1;
			idx.queryCollectBox(
				x - m,
				x + m,
				cy - V - m,
				cy + V + m,
				cz - R - m,
				cz + R + m,
				out,
			);
		}
		if (dz !== 0) {
			const z = dz > 0 ? cz - R - 1 : cz + R + 1;
			idx.queryCollectBox(
				cx - R - m,
				cx + R + m,
				cy - V - m,
				cy + V + m,
				z - m,
				z + m,
				out,
			);
		}
		if (dy !== 0 && !horizontalOnly) {
			const y = dy > 0 ? cy - V - 1 : cy + V + 1;
			idx.queryCollectBox(
				cx - R - m,
				cx + R + m,
				y - m,
				y + m,
				cz - R - m,
				cz + R + m,
				out,
			);
		}
	}

	private verifyUnloadSlab(
		cx: number,
		cy: number,
		cz: number,
		R: number,
		V: number,
		rules: ChunkLodRuleSet,
	): void {
		const set = this.adapter.getUnloadQueueSet();
		const before = set.size;
		_verifyScratch.length = 0;
		const buf = SETTING_PARAMS.CHUNK_UNLOAD_DISTANCE_BUFFER;
		Chunk.loadedChunkIndex.queryCollect(
			cx,
			cy,
			cz,
			R + buf + 8,
			V + buf + 8,
			_verifyScratch,
		);
		this.queueUnloading(cx, cy, cz, R, V, rules, _verifyScratch);
		if (set.size !== before)
			console.error(
				"[unload-slab] full scan evicted " +
					(set.size - before) +
					" the slab missed",
			);
	}

	public queueUnloading(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		renderDistance: number,
		verticalRadius: number,
		lodRuleSet: ChunkLodRuleSet,
		scratch: Chunk[] = _queryScratch,
	): void {
		const unloadQueueSet = this.adapter.getUnloadQueueSet();

		const unloadBuffer = SETTING_PARAMS.CHUNK_UNLOAD_DISTANCE_BUFFER;
		const removeRadius = renderDistance + unloadBuffer;
		const verticalRemoveRadius = verticalRadius + unloadBuffer;

		const undergroundHorizontalRadius =
			lodRuleSet.undergroundHorizontalRadius();
		const undergroundVerticalRadius = undergroundVerticalRange(lodRuleSet);
		const surfaceVerticalRadius = lodRuleSet.verticalRadiusFor(0);
		const oceanFloorVerticalRadius =
			undergroundVerticalRadius > surfaceVerticalRadius
				? undergroundVerticalRadius
				: surfaceVerticalRadius;
		const caveState = isInCave();

		for (let i = 0, length = scratch.length; i < length; i++) {
			const chunk = scratch[i];

			if (chunk.isBoatChunk || unloadQueueSet.has(chunk)) {
				continue;
			}

			const dx = chunk.chunkX - chunkX;
			const dy = chunk.chunkY - chunkY;
			const dz = chunk.chunkZ - chunkZ;

			const absY = absI(dy);

			const hDist = chebyH(dx, dz);

			if (chunk.chunkY < 0) {
				const outsideHorizontalBand = hDist > undergroundHorizontalRadius;

				let outsideVerticalBand = absY > undergroundVerticalRadius;

				if (
					!outsideHorizontalBand &&
					outsideVerticalBand &&
					absY <= oceanFloorVerticalRadius &&
					isOceanFloorBandChunk(chunk.chunkX, chunk.chunkY, chunk.chunkZ)
				) {
					outsideVerticalBand = false;
				}

				const fullyBuriedAndCullable = isBuriedCullable(
					chunk.chunkX,
					chunk.chunkY,
					chunk.chunkZ,
					hDist,
					caveState,
				);

				if (
					outsideHorizontalBand ||
					outsideVerticalBand ||
					fullyBuriedAndCullable
				) {
					noteChunkEvicted(chunk, fullyBuriedAndCullable);
					ChunkLifecycle.requestUnload(chunk);
				}

				continue;
			}

			const fullyBuriedAndCullable = isBuriedCullable(
				chunk.chunkX,
				chunk.chunkY,
				chunk.chunkZ,
				hDist,
				caveState,
			);

			if (
				hDist > removeRadius ||
				absY > verticalRemoveRadius ||
				fullyBuriedAndCullable
			) {
				noteChunkEvicted(chunk, fullyBuriedAndCullable);
				ChunkLifecycle.requestUnload(chunk);
			}
		}
	}
	public tryApplyCachedLodTransitionMesh(
		chunk: Chunk,
		targetLod: number,
	): boolean {
		const cached = chunk.getCachedLODMesh(targetLod);

		if (!cached || (!cached.opaque && !cached.water && !cached.cutout)) {
			return false;
		}

		createMeshFromData(
			chunk,
			cached.opaque ?? null,
			cached.water ?? null,
			cached.cutout ?? null,
			targetLod,
		);

		chunk.isDirty = false;
		return true;
	}

	public ensureChunkQueuedForLoad(
		chunk: Chunk,
		desiredLod: number,
		revision: number,
		includeVoxelData = desiredLod <= 1,
	): void {
		ChunkLifecycle.requestLoad(chunk, {
			desiredLod,
			revision,
			includeVoxelData,
		});
	}

	public onLoadRequestsDequeued(
		requests: ReadonlyArray<QueuedChunkRequest>,
	): void {
		for (let i = 0; i < requests.length; i++) {
			const req = requests[i];
			const chunk = req.chunk;
			if (!chunk) continue;
			const id = chunk.numericId;
			if (this.loadQueueRequestMap.get(id) === req) {
				this._inFlightRequests.set(id, req);
				this.loadQueueRequestMap.delete(id);
				this._loadRequestsInFlight.add(id);
				this._orphanCandidates.delete(chunk);
			}
		}
	}

	public onLoadRequestsRecovered(
		requests: ReadonlyArray<QueuedChunkRequest>,
	): void {
		for (let i = 0; i < requests.length; i++) {
			const request = requests[i];
			if (request.chunk) {
				this.loadQueueRequestMap.set(request.chunk.numericId, request);
				this._loadRequestsInFlight.delete(request.chunk.numericId);
				this._inFlightRequests.delete(request.chunk.numericId);
				this._orphanCandidates.delete(request.chunk);
			}
		}
	}

	public onLoadRequestsAbandoned(
		requests: ReadonlyArray<QueuedChunkRequest>,
	): void {
		for (let i = 0; i < requests.length; i++) {
			const request = requests[i];
			if (!request.chunk) continue;

			const numericId = request.chunk.numericId;
			if (
				this._inFlightRequests.has(numericId) &&
				deriveResidencyState(request.chunk, this._lifecycleHost) ===
					ResidencyState.Loading
			) {
				ChunkLifecycle.abandonLoad(request.chunk, "requeue");
				continue;
			}

			this._loadRequestsInFlight.delete(numericId);
			this._inFlightRequests.delete(numericId);

			if (this.loadQueueRequestMap.get(numericId) === request) {
				this.loadQueueRequestMap.delete(numericId);
			}

			this.markPotentialOrphan(request.chunk);
		}
	}

	public recycleQueuedRequests(
		requests: ReadonlyArray<QueuedChunkRequest>,
	): void {
		const freeRequests = this._freeRequests;
		const requestMap = this.loadQueueRequestMap;
		const inFlight = this._loadRequestsInFlight;
		const maxPoolSize = ChunkStreamingController.FREE_REQUEST_POOL_MAX;

		for (let i = 0; i < requests.length; i++) {
			const request = requests[i];
			const chunk = request.chunk;

			if (!chunk) {
				continue;
			}

			const numericId = chunk.numericId;

			inFlight.delete(numericId);
			this._inFlightRequests.delete(numericId);

			if (requestMap.get(numericId) === request) {
				continue;
			}

			if (freeRequests.length >= maxPoolSize) {
				continue;
			}

			freeRequests.push(request);
		}
	}

	public onChunkDisposed(chunk: Chunk): void {
		const queued = this.loadQueueRequestMap.get(chunk.numericId);
		if (queued !== undefined) {
			queued.cancelled = true;
			this.loadQueueRequestMap.delete(chunk.numericId);
		}
		this.loadedRefreshQueueSet.delete(chunk.numericId);
		this._loadRequestsInFlight.delete(chunk.numericId);
		this._inFlightRequests.delete(chunk.numericId);
		this._orphanCandidates.delete(chunk);
	}
	public forgetResidency(chunkX: number, chunkY: number, chunkZ: number): void {
		forgetChunkResidency(packCoords(chunkX, chunkY, chunkZ));
	}

	private poolCulledRequest(request: QueuedChunkRequest): void {
		const numericId = request.chunk ? request.chunk.numericId : -1;
		if (
			numericId !== -1 &&
			this.loadQueueRequestMap.get(numericId) === request
		) {
			this.loadQueueRequestMap.delete(numericId);
		}
		if (import.meta.env?.DEV && this._freeRequests.includes(request)) {
			throw new Error("double pool");
		}
		if (
			this._freeRequests.length >=
			ChunkStreamingController.FREE_REQUEST_POOL_MAX
		) {
			return;
		}
		this._freeRequests.push(request);
	}

	public ensureLoadQueueSorted(): void {
		if (!this._loadQueueSortDirty) return;
		this._loadQueueSortDirty = false;
		this.sortLoadQueue();
	}

	private sortLoadQueue(): void {
		const loadQueue = this.adapter.getLoadQueue();
		if (loadQueue.length <= 64) return;
		let sorted = true;
		for (let i = 1; i < loadQueue.length; i++) {
			if (loadQueue[i].priority < loadQueue[i - 1].priority) {
				sorted = false;
				break;
			}
		}
		if (sorted) return;
		loadQueue.sort(compareQueuedChunkRequestPriority);
	}

	private computePriority(
		chunk: Chunk,
		desiredLod: number,
		pcx: number,
		pcy: number,
		pcz: number,
	): number {
		const dx = chunk.chunkX - pcx;
		const dy = chunk.chunkY - pcy;
		const dz = chunk.chunkZ - pcz;
		let p = chunkPriorityRelative(dx, dy, dz, desiredLod, 0);
		if (SETTING_PARAMS.COLUMN_STREAMING_ENABLED) {
			const mx = this.lastMoveDx,
				mz = this.lastMoveDz;
			if ((mx !== 0 || mz !== 0) && dx * mx + dz * mz > 0)
				p -= SETTING_PARAMS.COLUMN_AHEAD_BONUS;
		}
		return p;
	}

	private processInitialShellColumnOrdered(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		lodRuleSet: ChunkLodRuleSet,
	): void {
		const radius = lodRuleSet.maxHorizontalRadius();
		const verticalRadius = lodRuleSet.maxVerticalRadius();

		if (radius < 0) {
			return;
		}

		const worldMinY = SETTING_PARAMS.MIN_CHUNK_Y;
		const worldMaxYExclusive = worldMinY + SETTING_PARAMS.MAX_CHUNK_HEIGHT;

		const globalStartY = Math.max(worldMinY, chunkY - verticalRadius);
		const globalEndY = Math.min(
			worldMaxYExclusive - 1,
			chunkY + verticalRadius,
		);

		if (globalStartY > globalEndY) {
			return;
		}

		const moveDx = this.lastMoveDx;
		const moveDz = this.lastMoveDz;
		const hasMovement = moveDx !== 0 || moveDz !== 0;

		const caveState = frameCacheActive ? frameInCaveCache : isInCave();
		const cullRadius = UNDERGROUND_CULL_EXEMPT_RADIUS;

		this.processInitialColumnRange(
			chunkX,
			chunkZ,
			0,
			chunkX,
			chunkY,
			chunkZ,
			globalStartY,
			globalEndY,
			caveState,
			cullRadius,
			lodRuleSet,
		);

		for (let ring = 1; ring <= radius; ring++) {
			const minX = chunkX - ring;
			const maxX = chunkX + ring;
			const minZ = chunkZ - ring;
			const maxZ = chunkZ + ring;

			const passCount = hasMovement ? 2 : 1;

			for (let pass = 0; pass < passCount; pass++) {
				const requireAhead = hasMovement && pass === 0;

				for (let x = minX; x <= maxX; x++) {
					const relX = x - chunkX;

					const northAhead = relX * moveDx - ring * moveDz > 0;

					if (!hasMovement || northAhead === requireAhead) {
						this.processInitialColumnRange(
							x,
							minZ,
							ring,
							chunkX,
							chunkY,
							chunkZ,
							globalStartY,
							globalEndY,
							caveState,
							cullRadius,
							lodRuleSet,
						);
					}

					const southAhead = relX * moveDx + ring * moveDz > 0;

					if (!hasMovement || southAhead === requireAhead) {
						this.processInitialColumnRange(
							x,
							maxZ,
							ring,
							chunkX,
							chunkY,
							chunkZ,
							globalStartY,
							globalEndY,
							caveState,
							cullRadius,
							lodRuleSet,
						);
					}
				}

				for (let z = minZ + 1; z < maxZ; z++) {
					const relZ = z - chunkZ;

					const westAhead = -ring * moveDx + relZ * moveDz > 0;

					if (!hasMovement || westAhead === requireAhead) {
						this.processInitialColumnRange(
							minX,
							z,
							ring,
							chunkX,
							chunkY,
							chunkZ,
							globalStartY,
							globalEndY,
							caveState,
							cullRadius,
							lodRuleSet,
						);
					}

					const eastAhead = ring * moveDx + relZ * moveDz > 0;

					if (!hasMovement || eastAhead === requireAhead) {
						this.processInitialColumnRange(
							maxX,
							z,
							ring,
							chunkX,
							chunkY,
							chunkZ,
							globalStartY,
							globalEndY,
							caveState,
							cullRadius,
							lodRuleSet,
						);
					}
				}
			}
		}
	}

	private processInitialColumnRange(
		x: number,
		z: number,
		hDist: number,
		playerChunkX: number,
		playerChunkY: number,
		playerChunkZ: number,
		globalStartY: number,
		globalEndY: number,
		caveState: boolean,
		cullRadius: number,
		lodRuleSet: ChunkLodRuleSet,
	): void {
		const profile = columnProfile(x, z);

		let startY = globalStartY;
		let endY = globalEndY;

		if (endY >= 0) {
			const highestSurfaceChunkY = profile.topY + 1;

			if (startY >= 0) {
				if (startY > highestSurfaceChunkY) {
					return;
				}

				if (endY > highestSurfaceChunkY) {
					endY = highestSurfaceChunkY;
				}
			} else {
				endY = Math.min(endY, Math.max(highestSurfaceChunkY, -1));
			}
		}

		if (!caveState && hDist > cullRadius && startY < profile.buriedTopY) {
			startY = profile.buriedTopY;
		}

		for (let y = startY; y <= endY; y++) {
			this.processTargetChunkCoordinate(
				x,
				y,
				z,
				playerChunkX,
				playerChunkY,
				playerChunkZ,
				lodRuleSet,
				profile,
			);
		}
	}
}
