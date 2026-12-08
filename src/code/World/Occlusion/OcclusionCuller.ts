/**
 * Advanced Cave Culling: graph-based BFS occlusion culler.
 *
 * BFS state is stored directly on Chunk objects. Fixed-capacity ring buffers
 * hold Chunk references and are cleared as entries are consumed.
 *
 * Queue overflow is handled fail-open. An incomplete BFS must never classify
 * potentially reachable terrain as occluded.
 */

import type { FreeCamera, Mat4 } from "@babylonjs/lite";
import { getCameraPosition, getViewProjectionMatrix } from "@babylonjs/lite";
import { GenerationParams } from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { isOceanFloorBandChunk } from "@/code/Generation/Surface/TerrainHeightMap";
import { isInCave } from "@/code/Lib/GameRuntimeState";
import { Map1 } from "@/code/Maps/Map1";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import { Chunk } from "../Chunk/Chunk";
import { facePairIndex } from "../Chunk/Meshing/ChunkFaceMasks";
import {
	consumeTopologyChanged,
	getAllGroups,
	getGroupCount,
	type MergedMeshGroup,
	notifyMergedFlushCamera,
} from "../Chunk/Meshing/MergedMeshManager";
import { pendingConnectivity } from "../Chunk/Runtime/ChunkConnectivityQueue";
import { getChunkFast } from "../Chunk/Runtime/ChunkRegistry";
import {
	FrustumHint,
	getOctreeGroupCount,
	type OctreeGroupLike,
	type OctreeTraverseStats,
	traverseGroupOctree,
} from "./GroupOctree";
import { setMeshCulled } from "./MeshVisibility";

export interface OcclusionStats {
	total: number;
	occluded: number;
	timeMs: number;
}

// ---------------------------------------------------------------------------
// Tuning and sizing
// ---------------------------------------------------------------------------

const NEAR_CHUNKS = 1;
const MAX_BFS_STEPS = 32;

/**
 * Widest configured LOD band, read live: the settings menu can change the LOD
 * offsets while a world is running, so this must not be cached at module load.
 */
function maxRenderRadius(): number {
	return (
		SETTING_PARAMS.RENDER_DISTANCE +
		Math.max(
			SETTING_PARAMS.LOD_1_OFFSET,
			SETTING_PARAMS.LOD_2_OFFSET,
			SETTING_PARAMS.LOD_3_OFFSET,
			SETTING_PARAMS.LOD_4_OFFSET,
			SETTING_PARAMS.LOD_5_OFFSET,
		) +
		2
	);
}

const SEA_LEVEL = GenerationParams.SEA_LEVEL;
const FRUSTUM_MARGIN = 32;
const GROUP_CHUNKS = 4;

const DISABLE_FRUSTUM_CULL = false;

const BFS_FRAME_BUDGET = 1500;
const BFS_CAP = 32768;
const BFS_MASK = BFS_CAP - 1;
const BFS_ORIGIN_BIT = 1 << 7;

// ---------------------------------------------------------------------------
// Face-pair connectivity tables
// ---------------------------------------------------------------------------

const FACE_PAIR_MASK_FLAT = new Int32Array(36);

let _facePairTableInitialized = false;

function initFacePairTable(): void {
	for (let entryFace = 0; entryFace < 6; entryFace++) {
		const row = entryFace * 6;

		for (let exitFace = 0; exitFace < 6; exitFace++) {
			const min = entryFace < exitFace ? entryFace : exitFace;
			const max = entryFace > exitFace ? entryFace : exitFace;
			const pair = facePairIndex(min, max);

			FACE_PAIR_MASK_FLAT[row + exitFace] = 1 << pair;
		}
	}

	_facePairTableInitialized = true;
}

// ---------------------------------------------------------------------------
// BFS ring buffers
// ---------------------------------------------------------------------------

const _bfsChunks = new Array<Chunk | null>(BFS_CAP).fill(null);
const _bfsEntry = new Int8Array(BFS_CAP);
const _bfsSteps = new Uint16Array(BFS_CAP);

const _incBfsChunks = new Array<Chunk | null>(BFS_CAP).fill(null);
const _incBfsEntry = new Int8Array(BFS_CAP);
const _incBfsSteps = new Uint16Array(BFS_CAP);

const _nearbyChunksScratch: Chunk[] = [];

// ---------------------------------------------------------------------------
// Frustum state
// ---------------------------------------------------------------------------

const _frustumPacked = new Float32Array(24);
const _lastVP = new Float32Array(16);

let _frustumValid = false;

function setFrustumPlane(
	offset: number,
	nx: number,
	ny: number,
	nz: number,
	d: number,
): void {
	const length = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;

	_frustumPacked[offset] = nx / length;
	_frustumPacked[offset + 1] = ny / length;
	_frustumPacked[offset + 2] = nz / length;
	_frustumPacked[offset + 3] = d / length;
}

function cacheFrustumPlanes(vp: Mat4): void {
	const matrix = vp;

	setFrustumPlane(
		0,
		matrix[3] + matrix[0],
		matrix[7] + matrix[4],
		matrix[11] + matrix[8],
		matrix[15] + matrix[12],
	);

	setFrustumPlane(
		4,
		matrix[3] - matrix[0],
		matrix[7] - matrix[4],
		matrix[11] - matrix[8],
		matrix[15] - matrix[12],
	);

	setFrustumPlane(
		8,
		matrix[3] + matrix[1],
		matrix[7] + matrix[5],
		matrix[11] + matrix[9],
		matrix[15] + matrix[13],
	);

	setFrustumPlane(
		12,
		matrix[3] - matrix[1],
		matrix[7] - matrix[5],
		matrix[11] - matrix[9],
		matrix[15] - matrix[13],
	);

	setFrustumPlane(16, matrix[2], matrix[6], matrix[10], matrix[14]);

	setFrustumPlane(
		20,
		matrix[3] - matrix[2],
		matrix[7] - matrix[6],
		matrix[11] - matrix[10],
		matrix[15] - matrix[14],
	);

	_frustumValid = true;
}

function aabbInFrustum(
	minX: number,
	minY: number,
	minZ: number,
	maxX: number,
	maxY: number,
	maxZ: number,
): boolean {
	const negativeMargin = -FRUSTUM_MARGIN;

	for (let offset = 0; offset < 24; offset += 4) {
		const nx = _frustumPacked[offset];
		const ny = _frustumPacked[offset + 1];
		const nz = _frustumPacked[offset + 2];

		const px = nx >= 0 ? maxX : minX;
		const py = ny >= 0 ? maxY : minY;
		const pz = nz >= 0 ? maxZ : minZ;

		if (
			nx * px + ny * py + nz * pz + _frustumPacked[offset + 3] <
			negativeMargin
		) {
			return false;
		}
	}

	return true;
}

// ---------------------------------------------------------------------------
// BFS helpers
// ---------------------------------------------------------------------------

function getFStep(chunk: Chunk, face: number): number {
	const steps = face < 4 ? chunk.bfsSteps0 : chunk.bfsSteps1;
	return (steps >>> ((face & 3) * 8)) & 0xff;
}

function setFStep(chunk: Chunk, face: number, value: number): void {
	const shift = (face & 3) * 8;
	const mask = ~(0xff << shift);
	const encoded = (value & 0xff) << shift;

	if (face < 4) {
		chunk.bfsSteps0 = (chunk.bfsSteps0 & mask) | encoded;
	} else {
		chunk.bfsSteps1 = (chunk.bfsSteps1 & mask) | encoded;
	}
}

/**
 * Stamps a chunk as reached by the current BFS query and — O(1) — propagates
 * the stamp to the chunk's merged group. This is what makes per-sweep group
 * reachability a single integer comparison (MergedMeshGroup.bfsQueryId)
 * instead of an O(members) scan of the group's member table.
 */
function resetChunkBfs(chunk: Chunk, queryId: number): void {
	chunk.bfsQueryId = queryId;
	chunk.bfsVisitedFaces = 0;
	chunk.bfsSteps0 = 0;
	chunk.bfsSteps1 = 0;

	const group = chunk.mergedGroup;
	if (group !== null) {
		group.bfsQueryId = queryId;
	}
}

/**
 * A chunk is live iff it is loaded. Chunk.dispose() nulls the chunk's neighbor
 * refs BEFORE clearing isLoaded, and neighborRefs are maintained eagerly on
 * load (linkNeighbors) — so a stale neighbor reference can never outlive the
 * unload, and the old getChunkFast registry re-lookup per neighbor check was
 * redundant. This drops ~12 hash lookups per BFS step.
 */
function isLiveChunk(chunk: Chunk): boolean {
	return chunk.isLoaded;
}

function minFSteps(chunk: Chunk): number {
	let minimum = 255;

	for (let face = 0; face < 6; face++) {
		const steps = getFStep(chunk, face);

		if (steps > 0 && steps < minimum) {
			minimum = steps;
		}
	}

	return minimum === 255 ? 0 : minimum;
}

function hasConnectivity(
	visitedFaces: number,
	exitFace: number,
	connectivity: number,
): boolean {
	if ((visitedFaces & BFS_ORIGIN_BIT) !== 0) {
		return true;
	}

	let faces = visitedFaces & 0x3f;

	while (faces !== 0) {
		const faceBit = faces & -faces;
		const entryFace = 31 - Math.clz32(faceBit);

		if ((connectivity & FACE_PAIR_MASK_FLAT[entryFace * 6 + exitFace]) !== 0) {
			return true;
		}

		faces &= faces - 1;
	}

	return false;
}

function chunkWithinBfsRange(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	cameraX: number,
	cameraY: number,
	cameraZ: number,
	radius: number,
): boolean {
	return (
		chunkX >= cameraX - radius &&
		chunkX <= cameraX + radius &&
		chunkY >= cameraY - radius &&
		chunkY <= cameraY + radius &&
		chunkZ >= cameraZ - radius &&
		chunkZ <= cameraZ + radius
	);
}

function nextBfsStepCost(
	previousSteps: number,
	chunk: Chunk,
	chunkSize: number,
): number {
	let steps = previousSteps + 1;

	if (chunk.chunkY * chunkSize < SEA_LEVEL) {
		steps++;
	}

	if (chunk.isDarkCached()) {
		steps += 3;
	}

	return steps;
}

function clearChunkRing(
	chunks: Array<Chunk | null>,
	head: number,
	tail: number,
): void {
	while (head !== tail) {
		chunks[head] = null;
		head = (head + 1) & BFS_MASK;
	}
}

// ---------------------------------------------------------------------------
// Per-sweep scratch (avoids a per-frame processGroup closure)
// ---------------------------------------------------------------------------

interface SweepScratch {
	queryId: number;
	lastCompletedQueryId: number;
	fullPass: boolean;
	// camera / frustum
	camX: number;
	camY: number;
	camZ: number;
	groupExtent: number;
	groupHalf: number;
	nearDistanceSquared: number;
	activeSlot: number;
	slotCount: number;
	bfsGateActive: boolean;
	bfsInProgress: boolean;
	cameraUnderground: boolean;
	maxRenderRadius: number;
	camCX: number;
	camCY: number;
	camCZ: number;
	// counters
	groupTotal: number;
	groupHidden: number;
}

const _sweep: SweepScratch = {
	queryId: 0,
	lastCompletedQueryId: 0,
	fullPass: false,
	camX: 0,
	camY: 0,
	camZ: 0,
	groupExtent: 0,
	groupHalf: 0,
	nearDistanceSquared: 0,
	activeSlot: 0,
	slotCount: 0,
	bfsGateActive: false,
	bfsInProgress: false,
	cameraUnderground: false,
	maxRenderRadius: 0,
	camCX: 0,
	camCY: 0,
	camCZ: 0,
	groupTotal: 0,
	groupHidden: 0,
};

function hasOceanFloorGroupMember(group: MergedMeshGroup): boolean {
	const cached = group.oceanFloorBand;

	if (cached !== undefined) {
		return cached;
	}

	const baseX = group.gridX * GROUP_CHUNKS;
	const baseY = group.gridY * GROUP_CHUNKS;
	const baseZ = group.gridZ * GROUP_CHUNKS;

	let hasOceanFloor = false;

	if (baseY < 0) {
		const probeY = Math.min(baseY + GROUP_CHUNKS - 1, -1);

		for (let dx = 0; dx < GROUP_CHUNKS && !hasOceanFloor; dx++) {
			for (let dz = 0; dz < GROUP_CHUNKS; dz++) {
				if (isOceanFloorBandChunk(baseX + dx, probeY, baseZ + dz)) {
					hasOceanFloor = true;
					break;
				}
			}
		}
	}

	group.oceanFloorBand = hasOceanFloor;
	return hasOceanFloor;
}

/**
 * Shared per-sweep octree stats (reused every sweep instead of being allocated
 * in update()).
 */
const _traverseStats: OctreeTraverseStats = {
	visitedGroups: 0,
	culledSubtrees: 0,
	insideFastPath: 0,
	skippedCulledGroups: 0,
};

/**
 * Shared traversal callback (avoids a per-sweep arrow allocation).
 */
function visitGroup(group: OctreeGroupLike, hint: FrustumHint): void {
	processGroup(group as MergedMeshGroup, hint);
}

/**
 * Applies the group's culled state to its three meshes, but only when it has
 * actually changed since the last sweep (group.lastCulled). A stationary
 * camera's visible groups then cost zero mesh calls.
 */
function applyGroupCulled(group: MergedMeshGroup, culled: boolean): void {
	if (group.lastCulled === culled) {
		return;
	}

	group.lastCulled = culled;

	setMeshCulled(group.opaqueMeshRef, culled);
	setMeshCulled(group.waterMeshRef, culled);
	setMeshCulled(group.cutoutMeshRef, culled);
}

/**
 * Module-level group processor (hoisted out of update() so it is not
 * re-created as a closure on every sweep). Reads its per-sweep inputs from the
 * shared `_sweep` scratch object.
 */
function processGroup(group: MergedMeshGroup, hint: FrustumHint): void {
	const s = _sweep;

	const minGX = group.gridX * s.groupExtent;
	const minGY = group.gridY * s.groupExtent;
	const minGZ = group.gridZ * s.groupExtent;

	const maxGX = minGX + s.groupExtent;
	const maxGY = minGY + s.groupExtent;
	const maxGZ = minGZ + s.groupExtent;

	const centerGX = minGX + s.groupHalf;
	const centerGY = minGY + s.groupHalf;
	const centerGZ = minGZ + s.groupHalf;

	const dx = centerGX - s.camX;
	const dy = centerGY - s.camY;
	const dz = centerGZ - s.camZ;

	/*
	 * 3-frame amortization on a STABLE key (groupKey % slotCount), not the
	 * traversal-order ordinal — the latter shifts frame to frame as subtrees
	 * get skipped, which let a far group's slot drift and delayed its update.
	 *
	 * OUTSIDE groups bypass the amortization: they cost almost nothing (the
	 * lastCulled cache skips the mesh writes when the cull state is
	 * unchanged) and must NOT be deferred, because the octree's
	 * culled-subtree cache stamps the whole subtree once and then skips it —
	 * a far group amortized out of the emission frame would never get
	 * culled and would stay visible behind/around the frustum.
	 */
	if (!s.fullPass && hint !== FrustumHint.OUTSIDE) {
		const distanceSquared = dx * dx + dy * dy + dz * dz;

		if (
			distanceSquared > s.nearDistanceSquared &&
			group.groupKey % s.slotCount !== s.activeSlot
		) {
			return;
		}
	}

	const eyeInsideGroup =
		s.camX >= minGX &&
		s.camX <= maxGX &&
		s.camY >= minGY &&
		s.camY <= maxGY &&
		s.camZ >= minGZ &&
		s.camZ <= maxGZ;

	let inFrustum: boolean;

	if (eyeInsideGroup) {
		inFrustum = true;
	} else if (hint === FrustumHint.OUTSIDE) {
		inFrustum = false;
	} else {
		const minChunkX = group.gridX * GROUP_CHUNKS;
		const minChunkY = group.gridY * GROUP_CHUNKS;
		const minChunkZ = group.gridZ * GROUP_CHUNKS;

		const maxChunkX = minChunkX + GROUP_CHUNKS - 1;
		const maxChunkY = minChunkY + GROUP_CHUNKS - 1;
		const maxChunkZ = minChunkZ + GROUP_CHUNKS - 1;

		const inRange =
			minChunkX <= s.camCX + s.maxRenderRadius &&
			maxChunkX >= s.camCX - s.maxRenderRadius &&
			minChunkY <= s.camCY + s.maxRenderRadius &&
			maxChunkY >= s.camCY - s.maxRenderRadius &&
			minChunkZ <= s.camCZ + s.maxRenderRadius &&
			maxChunkZ >= s.camCZ - s.maxRenderRadius;

		if (!inRange) {
			inFrustum = false;
		} else if (hint === FrustumHint.INSIDE || DISABLE_FRUSTUM_CULL) {
			inFrustum = true;
		} else {
			inFrustum = aabbInFrustum(minGX, minGY, minGZ, maxGX, maxGY, maxGZ);
		}
	}

	if (!inFrustum) {
		s.groupTotal++;
		s.groupHidden++;
		applyGroupCulled(group, true);
		return;
	}

	const isSurfaceGroup = centerGY >= SEA_LEVEL;
	const isOceanFloorGroup = !isSurfaceGroup && hasOceanFloorGroupMember(group);

	const bypassBFS =
		!s.bfsGateActive ||
		(isSurfaceGroup && !s.cameraUnderground) ||
		isOceanFloorGroup;

	let visible: boolean;

	if (bypassBFS) {
		visible = true;
	} else {
		/*
		 * O(1) reachability from the group stamp instead of scanning the
		 * member table. A group is currently reachable iff its stamp equals the
		 * in-flight query; previously reachable iff the stamp matches the last
		 * completed query (or the query one before the current one — the
		 * in-between frame where the new query has started but is not complete).
		 */
		const gq = group.bfsQueryId;

		const currentlyReachable = gq === s.queryId;
		const previouslyReachable =
			!currentlyReachable &&
			((s.lastCompletedQueryId > 0 && gq === s.lastCompletedQueryId) ||
				gq === s.queryId - 1);

		if (!currentlyReachable && previouslyReachable && s.bfsInProgress) {
			s.groupTotal++;

			const mesh = group.opaqueMeshRef;

			if (mesh === null || mesh === undefined || mesh.visible === false) {
				s.groupHidden++;
			}

			return;
		}

		visible = currentlyReachable;
	}

	s.groupTotal++;

	if (!visible) {
		s.groupHidden++;
	}

	applyGroupCulled(group, !visible);
}

// ---------------------------------------------------------------------------
// Culler
// ---------------------------------------------------------------------------

export class OcclusionCuller {
	private _currentQueryId = 0;
	private _lastCompletedQueryId = 0;

	private _lastCamCX = -99999;
	private _lastCamCY = -99999;
	private _lastCamCZ = -99999;

	private _topoDirtyFrameCount = 0;

	private static readonly TOPO_THROTTLE_FRAMES = 3;

	private _lastTotal = 0;
	private _lastOccluded = 0;

	private _bfsInProgress = false;
	private _bfsQHead = 0;
	private _bfsQTail = 0;

	/**
	 * True when no usable seed exists, or when BFS overflow prevented a
	 * complete reachability result. In either case reachability fails open.
	 */
	private _bfsOriginMissing = true;

	/**
	 * Records fixed-ring saturation. It is cleared on every BFS restart.
	 */
	private _bfsQueueOverflowed = false;

	private static readonly SWEEP_AMORTIZE_FRAMES = 3;
	private static readonly SWEEP_NEAR_DIST_SQ = (10 * Chunk.SIZE) ** 2;

	private _sweepSlot = 0;

	update(out: OcclusionStats): OcclusionStats {
		const camera = (Map1.mainScene?.camera as FreeCamera) ?? null;

		if (camera === null) {
			out.total = 0;
			out.occluded = 0;
			out.timeMs = 0;
			return out;
		}

		const startTime = performance.now();
		const chunkSize = Chunk.SIZE;
		const cameraPosition = getCameraPosition(camera);

		/*
		 * The merged-mesh flush scheduler keeps dirty groups in distance rings
		 * ordered nearest-first around this camera. It quantizes to group units
		 * and no-ops when the camera has not crossed a group block, so the
		 * per-frame cost is a couple of floors and a comparison. (The culler
		 * reads the camera for its sweep anyway, which is what keeps
		 * MergedMeshManager free of any Babylon/camera dependency.)
		 */
		notifyMergedFlushCamera(
			cameraPosition.x,
			cameraPosition.y,
			cameraPosition.z,
		);

		const camCX = Math.floor(cameraPosition.x / chunkSize);
		const camCY = Math.floor(cameraPosition.y / chunkSize);
		const camCZ = Math.floor(cameraPosition.z / chunkSize);

		const loadedChunkCount = Chunk.loadedChunks.size;

		let topologyTrigger = false;

		if (pendingConnectivity.length > 0) {
			this._topoDirtyFrameCount++;

			if (this._topoDirtyFrameCount >= OcclusionCuller.TOPO_THROTTLE_FRAMES) {
				topologyTrigger = true;
				this._topoDirtyFrameCount = 0;
			}
		}

		const cameraMoved =
			camCX !== this._lastCamCX ||
			camCY !== this._lastCamCY ||
			camCZ !== this._lastCamCZ;

		const needInitialBFS = this._currentQueryId === 0 && loadedChunkCount > 0;

		if (cameraMoved || needInitialBFS || topologyTrigger) {
			this._lastCamCX = camCX;
			this._lastCamCY = camCY;
			this._lastCamCZ = camCZ;

			this._startBFS(camCX, camCY, camCZ);
		}

		const bfsWasInProgress = this._bfsInProgress;
		const overflowBeforeStep = this._bfsQueueOverflowed;

		this._stepBFS(BFS_FRAME_BUDGET);

		const bfsStateChanged =
			bfsWasInProgress !== this._bfsInProgress ||
			overflowBeforeStep !== this._bfsQueueOverflowed;

		const canvas = Map1.engine.canvas;
		const aspect = canvas.height > 0 ? canvas.width / canvas.height : 1;

		const viewProjection = getViewProjectionMatrix(camera, aspect);

		let viewProjectionChanged = !_frustumValid;

		if (!viewProjectionChanged) {
			for (let index = 0; index < 16; index++) {
				if (Math.abs(viewProjection[index] - _lastVP[index]) > 1e-6) {
					viewProjectionChanged = true;
					break;
				}
			}
		}

		if (viewProjectionChanged) {
			cacheFrustumPlanes(viewProjection);
			_lastVP.set(viewProjection);
		}

		/*
		 * Topology changes (a group created or destroyed) now force a full pass.
		 * This replaces the old _groupsMutatedSinceSweep flag, which was set on
		 * EVERY chunk assign/remove (every streaming frame) and forced a full
		 * O(all groups) sweep every frame — defeating the 3-frame amortization
		 * and the octree culled-subtree cache. Topology changes are rare; a
		 * plain mesh rebuild needs no full pass (the new mesh inherits its
		 * culled state via carryMeshCulled, and the octree marks its path dirty
		 * on create/destroy so cached-culled subtrees re-emit).
		 */
		const topologyChanged = consumeTopologyChanged();

		const needSweep =
			cameraMoved ||
			viewProjectionChanged ||
			bfsWasInProgress ||
			bfsStateChanged ||
			needInitialBFS ||
			topologyTrigger ||
			topologyChanged;

		if (!needSweep) {
			out.total = this._lastTotal;
			out.occluded = this._lastOccluded;
			out.timeMs = performance.now() - startTime;
			return out;
		}

		const groupExtent = GROUP_CHUNKS * chunkSize;
		const groupHalf = groupExtent * 0.5;

		const queryId = this._currentQueryId;
		const bfsInProgress = this._bfsInProgress;
		const cameraUnderground = isInCave();

		const bfsGateActive = !this._bfsOriginMissing && !this._bfsQueueOverflowed;

		const fullPass =
			topologyChanged ||
			needInitialBFS ||
			topologyTrigger ||
			bfsStateChanged ||
			this._bfsQueueOverflowed;

		const slotCount = OcclusionCuller.SWEEP_AMORTIZE_FRAMES;
		const activeSlot = this._sweepSlot;
		const nearDistanceSquared = OcclusionCuller.SWEEP_NEAR_DIST_SQ;

		/*
		 * The octree path is available when its group count matches the live
		 * group count (they mirror create/destroy), so no getAllGroups() copy is
		 * needed for the comparison. Fallback (count mismatch / no frustum) uses
		 * the array.
		 */
		const useOctree =
			_frustumValid && getOctreeGroupCount() === getGroupCount();

		// Populate the shared sweep scratch (module-level processGroup reads it).
		_sweep.queryId = queryId;
		_sweep.lastCompletedQueryId = this._lastCompletedQueryId;
		_sweep.fullPass = fullPass;
		_sweep.camX = cameraPosition.x;
		_sweep.camY = cameraPosition.y;
		_sweep.camZ = cameraPosition.z;
		_sweep.groupExtent = groupExtent;
		_sweep.groupHalf = groupHalf;
		_sweep.nearDistanceSquared = nearDistanceSquared;
		_sweep.activeSlot = activeSlot;
		_sweep.slotCount = slotCount;
		_sweep.bfsGateActive = bfsGateActive;
		_sweep.bfsInProgress = bfsInProgress;
		_sweep.cameraUnderground = cameraUnderground;
		_sweep.maxRenderRadius = maxRenderRadius();
		_sweep.camCX = camCX;
		_sweep.camCY = camCY;
		_sweep.camCZ = camCZ;
		_sweep.groupTotal = 0;
		_sweep.groupHidden = 0;

		/*
		 * Culled subtrees are only safe to skip when BFS is not actively
		 * growing: during an in-flight BFS a currently-culled group may become
		 * reachable later in the same frame and must be re-emitted so it
		 * un-culls. A full pass (topology / BFS-state change) must also re-emit
		 * everything. Otherwise OUTSIDE subtrees whose cull cache is still
		 * valid are skipped (their meshes are already culled), which drops the
		 * per-sweep cost from O(all groups) to O(visible + boundary groups).
		 */
		const skipCulled = useOctree && !bfsInProgress && !fullPass;

		let skippedCulled = 0;

		if (useOctree) {
			_traverseStats.visitedGroups = 0;
			_traverseStats.culledSubtrees = 0;
			_traverseStats.insideFastPath = 0;
			_traverseStats.skippedCulledGroups = 0;

			traverseGroupOctree(
				_frustumPacked,
				FRUSTUM_MARGIN,
				cameraPosition.x,
				cameraPosition.y,
				cameraPosition.z,
				visitGroup,
				skipCulled,
				_traverseStats,
			);

			/*
			 * Every group inside a skipped culled subtree is culled (the culler
			 * short-circuits to culled for OUTSIDE before any BFS check), so fold
			 * the skipped count into both totals to keep the "X/Y culled" HUD
			 * accurate without re-emitting them.
			 */
			skippedCulled = _traverseStats.skippedCulledGroups;
		} else {
			const allGroups = getAllGroups();

			for (let index = 0; index < allGroups.length; index++) {
				processGroup(allGroups[index], FrustumHint.INTERSECT);
			}
		}

		this._sweepSlot = (this._sweepSlot + 1) % slotCount;

		const total = _sweep.groupTotal + skippedCulled;
		const hidden = _sweep.groupHidden + skippedCulled;

		this._lastTotal = total;
		this._lastOccluded = hidden;

		out.total = total;
		out.occluded = hidden;
		out.timeMs = performance.now() - startTime;

		return out;
	}

	incrementalAdd(newChunk: Chunk): void {
		const queryId = this._currentQueryId;

		if (queryId === 0 || !isLiveChunk(newChunk)) {
			return;
		}

		if (!_facePairTableInitialized) {
			initFacePairTable();
		}

		const chunkSize = Chunk.SIZE;
		const camCX = this._lastCamCX;
		const camCY = this._lastCamCY;
		const camCZ = this._lastCamCZ;
		const radius = maxRenderRadius();

		if (
			!chunkWithinBfsRange(
				newChunk.chunkX,
				newChunk.chunkY,
				newChunk.chunkZ,
				camCX,
				camCY,
				camCZ,
				radius,
			)
		) {
			return;
		}

		if (newChunk.connectivityDirty) {
			newChunk.computeFaceConnectivity();
		}

		let queueHead = 0;
		let queueTail = 0;
		let overflowed = false;

		const initialNeighbors = newChunk.neighborRefs;

		for (let direction = 0; direction < 6; direction++) {
			const neighbor = initialNeighbors[direction];

			if (
				neighbor === null ||
				!isLiveChunk(neighbor) ||
				neighbor.bfsQueryId !== queryId
			) {
				continue;
			}

			const visitedFaces = neighbor.bfsVisitedFaces;

			if (
				!hasConnectivity(visitedFaces, direction, neighbor.faceConnectivity)
			) {
				continue;
			}

			const entryFace = direction ^ 1;
			const newSteps = nextBfsStepCost(
				minFSteps(neighbor),
				newChunk,
				chunkSize,
			);

			if (newSteps > MAX_BFS_STEPS) {
				continue;
			}

			if (newChunk.bfsQueryId !== queryId) {
				resetChunkBfs(newChunk, queryId);
			}

			const faceBit = 1 << entryFace;

			if (
				(newChunk.bfsVisitedFaces & faceBit) !== 0 &&
				newSteps >= getFStep(newChunk, entryFace)
			) {
				continue;
			}

			newChunk.bfsVisitedFaces |= faceBit;
			setFStep(newChunk, entryFace, newSteps);

			const nextTail = (queueTail + 1) & BFS_MASK;

			if (nextTail === queueHead) {
				overflowed = true;
				break;
			}

			_incBfsChunks[queueTail] = newChunk;
			_incBfsEntry[queueTail] = entryFace;
			_incBfsSteps[queueTail] = newSteps;
			queueTail = nextTail;
		}

		while (queueHead !== queueTail && !overflowed) {
			const slot = queueHead;
			const current = _incBfsChunks[slot];
			const entryFace = _incBfsEntry[slot];
			const steps = _incBfsSteps[slot];

			_incBfsChunks[slot] = null;
			queueHead = (queueHead + 1) & BFS_MASK;

			if (
				current === null ||
				current.bfsQueryId !== queryId ||
				!isLiveChunk(current)
			) {
				continue;
			}

			if (current.connectivityDirty) {
				current.computeFaceConnectivity();
			}

			const connectivity = current.faceConnectivity;
			const connectivityRow = entryFace * 6;
			const neighbors = current.neighborRefs;

			for (let direction = 0; direction < 6; direction++) {
				const neighbor = neighbors[direction];

				if (neighbor === null || !isLiveChunk(neighbor)) {
					continue;
				}

				if (
					!chunkWithinBfsRange(
						neighbor.chunkX,
						neighbor.chunkY,
						neighbor.chunkZ,
						camCX,
						camCY,
						camCZ,
						radius,
					)
				) {
					continue;
				}

				if (
					(connectivity & FACE_PAIR_MASK_FLAT[connectivityRow + direction]) ===
					0
				) {
					continue;
				}

				const nextEntry = direction ^ 1;
				const newSteps = nextBfsStepCost(steps, neighbor, chunkSize);

				if (newSteps > MAX_BFS_STEPS) {
					continue;
				}

				if (neighbor.bfsQueryId !== queryId) {
					resetChunkBfs(neighbor, queryId);
				}

				const faceBit = 1 << nextEntry;

				if (
					(neighbor.bfsVisitedFaces & faceBit) !== 0 &&
					newSteps >= getFStep(neighbor, nextEntry)
				) {
					continue;
				}

				neighbor.bfsVisitedFaces |= faceBit;
				setFStep(neighbor, nextEntry, newSteps);

				const nextTail = (queueTail + 1) & BFS_MASK;

				if (nextTail === queueHead) {
					overflowed = true;
					break;
				}

				_incBfsChunks[queueTail] = neighbor;
				_incBfsEntry[queueTail] = nextEntry;
				_incBfsSteps[queueTail] = newSteps;
				queueTail = nextTail;
			}
		}

		clearChunkRing(_incBfsChunks, queueHead, queueTail);

		if (overflowed) {
			this._startBFS(camCX, camCY, camCZ);
			return;
		}

		if (newChunk.bfsQueryId === queryId && newChunk.mesh) {
			/*
			 * Use the culler's culled gate (setMeshCulled) rather than forcing
			 * the mesh visible directly. The old setMeshVisible(..., true)
			 * ignored the gate state, so a mesh that should be culled or
			 * base-hidden got forced visible. setMeshCulled(mesh, false) clears
			 * the cull bit while preserving the base-visibility gate.
			 */
			setMeshCulled(newChunk.mesh, false);

			if (newChunk.waterMesh) {
				setMeshCulled(newChunk.waterMesh, false);
			}

			if (newChunk.cutoutMesh) {
				setMeshCulled(newChunk.cutoutMesh, false);
			}
		}
	}

	private _startBFS(camCX: number, camCY: number, camCZ: number): void {
		if (!_facePairTableInitialized) {
			initFacePairTable();
		}

		clearChunkRing(_bfsChunks, this._bfsQHead, this._bfsQTail);

		let queryId = (this._currentQueryId + 1) >>> 0;

		if (queryId === 0) {
			queryId = 1;
		}

		this._currentQueryId = queryId;
		this._bfsQueueOverflowed = false;

		const dirty = pendingConnectivity;
		const dirtyLength = dirty.length;

		for (let index = 0; index < dirtyLength; index++) {
			const chunk = dirty[index];

			if (chunk.connectivityDirty) {
				chunk.computeFaceConnectivity();
			}

			chunk.bfsQueuedForConnectivity = false;
		}

		dirty.length = 0;

		let queueHead = 0;
		let queueTail = 0;

		const origin = getChunkFast(camCX, camCY, camCZ) ?? null;

		if (origin !== null && isLiveChunk(origin)) {
			if (origin.connectivityDirty) {
				origin.computeFaceConnectivity();
			}

			resetChunkBfs(origin, queryId);

			origin.bfsVisitedFaces = BFS_ORIGIN_BIT;

			const nextTail = (queueTail + 1) & BFS_MASK;
			if (nextTail === queueHead) {
				this._bfsQueueOverflowed = true;
			} else {
				_bfsChunks[queueTail] = origin;
				_bfsEntry[queueTail] = -1;
				_bfsSteps[queueTail] = 0;
				queueTail = nextTail;
			}
		} else {
			_nearbyChunksScratch.length = 0;

			Chunk.loadedChunkIndex.queryCollect(
				camCX,
				camCY,
				camCZ,
				NEAR_CHUNKS,
				NEAR_CHUNKS,
				_nearbyChunksScratch,
			);

			for (let index = 0; index < _nearbyChunksScratch.length; index++) {
				const chunk = _nearbyChunksScratch[index];

				if (!isLiveChunk(chunk) || chunk.bfsQueryId === queryId) {
					continue;
				}

				if (chunk.connectivityDirty) {
					chunk.computeFaceConnectivity();
				}

				resetChunkBfs(chunk, queryId);

				chunk.bfsVisitedFaces = BFS_ORIGIN_BIT;

				const nextTail = (queueTail + 1) & BFS_MASK;
				if (nextTail === queueHead) {
					this._bfsQueueOverflowed = true;
					break;
				}

				_bfsChunks[queueTail] = chunk;
				_bfsEntry[queueTail] = -1;
				_bfsSteps[queueTail] = 0;
				queueTail = nextTail;
			}

			_nearbyChunksScratch.length = 0;
		}

		if (this._bfsQueueOverflowed) {
			clearChunkRing(_bfsChunks, queueHead, queueTail);
			queueHead = 0;
			queueTail = 0;
		}

		this._bfsOriginMissing =
			queueHead === queueTail || this._bfsQueueOverflowed;

		this._bfsQHead = queueHead;
		this._bfsQTail = queueTail;

		this._bfsInProgress = queueHead !== queueTail && !this._bfsQueueOverflowed;
	}

	private _stepBFS(budget: number): void {
		if (!this._bfsInProgress || budget <= 0) {
			return;
		}

		const queryId = this._currentQueryId;
		const chunkSize = Chunk.SIZE;

		const camCX = this._lastCamCX;
		const camCY = this._lastCamCY;
		const camCZ = this._lastCamCZ;
		const radius = maxRenderRadius();

		let queueHead = this._bfsQHead;
		let queueTail = this._bfsQTail;
		let processed = 0;
		let overflowed = this._bfsQueueOverflowed;

		while (queueHead !== queueTail && processed < budget && !overflowed) {
			const slot = queueHead;
			const current = _bfsChunks[slot];
			const entryFace = _bfsEntry[slot];
			const steps = _bfsSteps[slot];

			_bfsChunks[slot] = null;
			queueHead = (queueHead + 1) & BFS_MASK;
			processed++;

			if (
				current === null ||
				current.bfsQueryId !== queryId ||
				!isLiveChunk(current)
			) {
				continue;
			}

			if (current.connectivityDirty) {
				current.computeFaceConnectivity();
			}

			const connectivity = current.faceConnectivity;
			const neighbors = current.neighborRefs;
			const connectivityRow = entryFace >= 0 ? entryFace * 6 : -1;

			for (let direction = 0; direction < 6; direction++) {
				const neighbor = neighbors[direction];

				if (neighbor === null || !isLiveChunk(neighbor)) {
					continue;
				}

				if (
					!chunkWithinBfsRange(
						neighbor.chunkX,
						neighbor.chunkY,
						neighbor.chunkZ,
						camCX,
						camCY,
						camCZ,
						radius,
					)
				) {
					continue;
				}

				if (
					connectivityRow >= 0 &&
					(connectivity & FACE_PAIR_MASK_FLAT[connectivityRow + direction]) ===
						0
				) {
					continue;
				}

				const nextEntry = direction ^ 1;
				const newSteps = nextBfsStepCost(steps, neighbor, chunkSize);

				if (newSteps > MAX_BFS_STEPS) {
					continue;
				}

				if (neighbor.bfsQueryId !== queryId) {
					resetChunkBfs(neighbor, queryId);
				}

				const faceBit = 1 << nextEntry;

				if (
					(neighbor.bfsVisitedFaces & faceBit) !== 0 &&
					newSteps >= getFStep(neighbor, nextEntry)
				) {
					continue;
				}

				neighbor.bfsVisitedFaces |= faceBit;
				setFStep(neighbor, nextEntry, newSteps);

				const nextTail = (queueTail + 1) & BFS_MASK;

				if (nextTail === queueHead) {
					overflowed = true;
					break;
				}

				_bfsChunks[queueTail] = neighbor;
				_bfsEntry[queueTail] = nextEntry;
				_bfsSteps[queueTail] = newSteps;

				queueTail = nextTail;
			}
		}

		this._bfsQHead = queueHead;
		this._bfsQTail = queueTail;
		this._bfsQueueOverflowed = overflowed;

		if (overflowed) {
			clearChunkRing(_bfsChunks, queueHead, queueTail);

			this._bfsQHead = 0;
			this._bfsQTail = 0;
			this._bfsInProgress = false;
			this._bfsOriginMissing = true;

			return;
		}

		if (queueHead !== queueTail) {
			return;
		}

		this._bfsInProgress = false;
		this._lastCompletedQueryId = queryId;
	}
}
