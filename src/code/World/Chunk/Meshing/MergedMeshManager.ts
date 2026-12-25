import type { Mesh } from "@/code/Engine";
import { frameClock } from "@/code/Lib/FrameClock";
import { FRAME_WORK_BUDGET, FrameWorkKind } from "@/code/Lib/FrameWorkBudget";
import { notePipelineWork } from "@/code/Lib/PipelineStats";
import { CHUNK_SIZE } from "@/code/Lib/VoxelMath";
import {
	ChunkPipelineStage,
	completeChunkLatency,
	noteChunkRendered,
	noteChunkStage,
} from "@/code/World/Chunk/Loading/ChunkPipeline";
import {
	OCTREE_GROUP_EXTENT,
	octreeClear,
	octreeInsert,
	octreeRemove,
} from "../../Occlusion/GroupOctree";
import type { Chunk } from "../Chunk";
import { packCoords } from "../DataStructures/ChunkCoords";
import type { MeshData } from "../DataStructures/MeshData";
import {
	disposePackedMesh,
	flushIndirectArgs,
	getTotalFaceUploadBytes,
	maxFacesPerArena,
} from "./PackedChunkMesh.js";

// Lite `Mesh` has no `.dispose()` — free its packed-arena slices, unregister
// from the scene, then free GPU resources.
function disposeGroupMesh(mesh: Mesh): void {
	if (!mesh) return;
	disposePackedMesh(mesh);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChunkMemberData {
	chunkId: number;
	chunk: Chunk;
	opaqueData: MeshData | null;
	waterData: MeshData | null;
	cutoutData: MeshData | null;
	localIndex: number; // 0-63 within the group
	// Stable per-layer slot regions (in merged-FACE units). Offsets only move
	// when the member's own slot class changes — never because a NEIGHBOR
	// resized. The merged buffer is AUTHORITATIVE: every group rebuild re-copies
	// each member's MeshData into its slot in place (no per-member
	// reference-equality skip), so a moved or refreshed slot is always
	// re-written and the upload path is a single memcpy per member per rebuild.
	slotOpaqueOffset: number;
	slotOpaqueFaces: number;
	slotWaterOffset: number;
	slotWaterFaces: number;
	slotCutoutOffset: number;
	slotCutoutFaces: number;
}

export interface MergedVertexData {
	/** Interleaved face records (12 bytes = 3 u32 words per face). */
	faceData: Uint8Array;
	faceCount: number;
}

export interface MergedFaceRange {
	start: number; // first face index in merged-face coordinates
	count: number;
}

interface SlotHole {
	offset: number; // in merged faces
	faces: number;
}

interface SlotLayerState {
	holes: SlotHole[];
	released: SlotHole[];
	appendedFaces: number;
}

export interface MergedMeshGroup {
	groupKey: number;
	gridX: number;
	gridY: number;
	gridZ: number;
	lodBucket: number;
	minLodLevel: number;

	/*
	 * Fixed 64-slot member table indexed by localIndex (the chunk's 4-bit
	 * position within the 4×4×4 cell — unique per chunk in a group). Replaces
	 * the old Map<number, ChunkMemberData> + parallel membersArray: lookup is
	 * O(1) without a hash, insert/remove touch no Map internals, and the
	 * rebuild loops scan a fixed, densely-shaped array instead of a growing
	 * JS array. memberCount tracks live entries (slots are null when free).
	 */
	members: (ChunkMemberData | null)[];
	memberCount: number;

	/*
	 * Stamp of the last BFS query in which any member chunk of this group was
	 * visited by the occlusion culler's BFS. Maintained O(1) per group by the
	 * culler: resetChunkBfs writes it whenever it stamps a chunk, and
	 * assignChunkToGroup folds in a late stamp when a chunk joins (or re-joins)
	 * a group *after* the BFS has already reached it. Replaces the old
	 * per-sweep O(members) scan of membersArray checking each chunk's
	 * bfsQueryId. 0 = never reached (initial / pre-BFS state).
	 */
	bfsQueryId: number;

	/*
	 * The culled state last APPLIED to this group's three meshes by the culler
	 * (applyGroupCulled in OcclusionCuller). Lets that apply skip the three
	 * setMeshCulled calls entirely when the decision is unchanged (the common
	 * case for a stationary camera). A fresh group starts not-culled
	 * (visible), matching the freshly-created mesh. A mesh replacement
	 * inherits the same state via carryMeshCulled, and first-time layer
	 * creation re-applies it in the ChunkMesher rebuild consumer, so this
	 * stays consistent without extra bookkeeping.
	 */
	lastCulled: boolean;

	totalOpaqueFaces: number;
	totalWaterFaces: number;
	totalCutoutFaces: number;
	chunkOffsets: Float32Array; // 64 * 3 = 192 floats
	cachedOpaque: MergedVertexData | null;
	cachedWater: MergedVertexData | null;
	cachedCutout: MergedVertexData | null;

	opaqueCapacityFaces: number;
	waterCapacityFaces: number;
	cutoutCapacityFaces: number;

	// One interleaved face-record buffer per layer (12 bytes per face).
	// Replaces the old opaqueA/B/C SoA triple: member assembly is a single
	// memcpy, and the chunk-index OR pass strides through one u32 view.
	opaqueData: Uint8Array | null;
	waterData: Uint8Array | null;
	cutoutData: Uint8Array | null;

	opaqueVertexData: MergedVertexData | null;
	waterVertexData: MergedVertexData | null;
	cutoutVertexData: MergedVertexData | null;

	dirty: boolean;

	// Stable-slot allocator state per layer. `appendedFaces` is the high-water
	// extent of handed-out slot regions (= the merged mesh's face count);
	// `holes` are freed regions available for reuse (sorted by offset);
	// `released` are regions freed by member removal that still need a
	// zero-fill + upload on the next rebuild before they can be reused.
	opaqueSlots: SlotLayerState;
	waterSlots: SlotLayerState;
	cutoutSlots: SlotLayerState;

	dirtyOpaqueRanges: MergedFaceRange[] | null;
	dirtyWaterRanges: MergedFaceRange[] | null;
	dirtyCutoutRanges: MergedFaceRange[] | null;

	/*
	 * Cached Uint32 word views over the layer buffers, for the chunk-index OR
	 * pass in rebuildGroupData. Previously a fresh `new Uint32Array(...)` view
	 * was allocated per rebuild (up to 3x), which churned the GC during
	 * streaming. The view is valid as long as the wrapping buffer (the layer
	 * data array) is unchanged, so each cache is keyed on that array's
	 * identity — a grow/shrink replaces the array, which invalidates the cache
	 * automatically (no explicit teardown needed).
	 */
	opaqueWordView: Uint32Array | null;
	opaqueWordViewSrc: Uint8Array | null;
	waterWordView: Uint32Array | null;
	waterWordViewSrc: Uint8Array | null;
	cutoutWordView: Uint32Array | null;
	cutoutWordViewSrc: Uint8Array | null;

	/*
	 * Marker: is this group currently held in the flush distance-rings? The
	 * rings are a scheduling overlay on the authoritative `dirtyGroups` Set;
	 * this flag is what reconcileFlushRings() checks to detect drift and
	 * rebuild. Never true for a group that is not in dirtyGroups.
	 */
	inFlushRing: boolean;
	/**
	 * Index into `_flushRings` while `inFlushRing`, else -1. Lets removal find
	 * the group's ring directly instead of scanning every ring.
	 */
	flushRing: number;

	opaqueMeshRef: any | null;
	waterMeshRef: any | null;
	cutoutMeshRef: any | null;

	/**
	 * Lazily derived, then immutable for the group's lifetime: does the group's
	 * fixed 4×4×4 chunk block contain an ocean-floor band chunk? Cached on the
	 * group itself so the culler never re-walks members or re-runs heightmap
	 * noise after an unrelated group mutation.
	 */
	oceanFloorBand?: boolean;
}

export class MergedMeshMeta {
	chunkOffsets: Float32Array | null = null;
	chunkOffsetsArray: number[] | null = null;
	isMerged = true;
	__lodLevel = 0;
}

// ---------------------------------------------------------------------------
// Constants & Module State
// ---------------------------------------------------------------------------

// Merged groups are keyed by chunkX/Y/Z >> 2 and rendered as 4x4x4 chunks.
// Keep this in sync with ChunkMesher and GroupOctree.
const GROUP_SIZE = 4;
const MAX_GROUP_MEMBERS = GROUP_SIZE * GROUP_SIZE * GROUP_SIZE;

const groups = new Map<number, MergedMeshGroup>();
const dirtyGroups = new Set<MergedMeshGroup>();

/*
 * Topology-change tracking (replaces the old `_groupsMutatedSinceSweep`
 * blanket flag).
 *
 * The old design set a module flag on EVERY `markGroupDirty` call (i.e. on
 * every chunk assign/remove — every streaming frame) and the culler turned that
 * into a full O(all groups) pass, which defeated both the 3-frame sweep
 * amortization and the octree culled-subtree cache during streaming.
 *
 * Now this flag is set ONLY when group topology actually changes: a group is
 * created (its first chunk joins) or destroyed (its last chunk leaves). Those
 * are the cases that move which subtrees exist and that introduce a fresh
 * VISIBLE mesh the culler must reach. They are rare relative to per-chunk
 * dirties, so the culler can safely turn them into a full pass without the
 * per-frame cost the old blanket flag caused.
 *
 * Rebuilt meshes need no such flag: a replaced mesh inherits its culled state
 * via carryMeshCulled, and the octree marks its own path dirty on group
 * create/destroy so a cached-culled subtree is re-emitted.
 */
let _topologyChangedSinceSweep = false;

export function consumeTopologyChanged(): boolean {
	const changed = _topologyChangedSinceSweep;
	_topologyChangedSinceSweep = false;
	return changed;
}

function noteTopologyChanged(): void {
	_topologyChangedSinceSweep = true;
}

/*
 * Distance-ordered flush queue (replaces the old per-flush whole-set snapshot
 * copy, which was O(backlog) every frame during deep streaming).
 *
 * `dirtyGroups` (the Set) stays the AUTHORITATIVE record of what is dirty. The
 * rings below are a pure SCHEDULING structure over it: dirty groups are
 * distributed into coarse distance rings (one ring per 8-group block from the
 * camera) so a flush processes the NEAREST dirty groups first — which is what
 * keeps the visible frustum current while a backlog drains — and re-queues the
 * rest.
 *
 * The win vs the snapshot:
 *  - Inserting a newly-dirty group is O(1) (a ring push + a marker) instead of
 *    being part of a full O(backlog) array rebuild. When the camera is
 *    stationary (the common streaming case) the rings are built once and then
 *    only O(1)-pushed on — the exact O(all groups)/frame cost the review
 *    called out.
 *  - A flush iterates the rings directly instead of copying the whole set, so
 *    there is no O(backlog) snapshot allocation/copy.
 *
 * Safety: the rings can never LOSE a group. Every flush begins with a reconcile
 * that compares the ring contents against the authoritative Set (via the
 * `inFlushRing` marker) and rebuilds the rings from the Set if they disagree,
 * so the worst case degrades to today's Set-ordered behavior, never to a
 * frozen group. The camera position (in group units) is updated by the
 * occlusion culler each frame; when it moves and groups are pending, the rings
 * are rebuilt around the new camera so the nearest-first order stays correct.
 *
 * Each ring is its own contiguous array (no shared storage / head offsets), so
 * removal is a standard in-place swap-with-tail and insertion is a push.
 */
const MAX_FLUSH_RINGS = 64;
const _flushRings: MergedMeshGroup[][] = new Array(MAX_FLUSH_RINGS);
for (let _ringInit = 0; _ringInit < MAX_FLUSH_RINGS; _ringInit++) {
	_flushRings[_ringInit] = [];
}

// Camera position in GROUP units (group = 4 chunks), set each frame by the
// occlusion culler. -1 = unknown (first frame); the first flush with a real
// camera orders the rings nearest-first around it.
let _camGroupX = -1;
let _camGroupY = -1;
let _camGroupZ = -1;

/**
 * Tells the flush scheduler where the camera is, in WORLD units. Called once
 * per frame by the occlusion culler (which already reads the camera position
 * for its sweep) so MergedMeshManager never has to reach for the camera
 * itself. The position is quantized to group units: closer than one group
 * block does not change any group's ring, so the rings are only rebuilt when
 * the camera crosses an 8-chunk boundary — not on every sub-pixel move.
 */
export function notifyMergedFlushCamera(
	worldX: number,
	worldY: number,
	worldZ: number,
): void {
	const groupExtent = OCTREE_GROUP_EXTENT;
	const groupX = Math.floor(worldX / groupExtent);
	const groupY = Math.floor(worldY / groupExtent);
	const groupZ = Math.floor(worldZ / groupExtent);

	const changed =
		groupX !== _camGroupX || groupY !== _camGroupY || groupZ !== _camGroupZ;

	_camGroupX = groupX;
	_camGroupY = groupY;
	_camGroupZ = groupZ;

	if (changed && _flushRingTotalCount() > 0) {
		// The camera crossed a group block, so the rings' nearest-first order
		// is stale. Rebuild from the (unchanged) dirty set around the new
		// camera.
		rebuildFlushRings();
	}
}

function _flushRingTotalCount(): number {
	let total = 0;
	for (let r = 0; r < MAX_FLUSH_RINGS; r++) {
		total += _flushRings[r]!.length;
	}
	return total;
}

function flushRingFor(group: MergedMeshGroup): number {
	const dx = group.gridX - _camGroupX;
	const dy = group.gridY - _camGroupY;
	const dz = group.gridZ - _camGroupZ;

	// Coarse Chebyshev distance (one ring per 8-group block). Cheaper than a
	// sqrt and fine for scheduling order (ties within a ring are irrelevant).
	let d = dx < 0 ? -dx : dx;
	const ay = dy < 0 ? -dy : dy;
	const az = dz < 0 ? -dz : dz;

	if (ay > d) d = ay;
	if (az > d) d = az;

	let ring = d >> 3;

	if (ring < 0) ring = 0;
	if (ring >= MAX_FLUSH_RINGS) ring = MAX_FLUSH_RINGS - 1;

	return ring;
}

function rebuildFlushRings(): void {
	// Clear stale markers from the old rings (same group objects are reused).
	for (let r = 0; r < MAX_FLUSH_RINGS; r++) {
		const ring = _flushRings[r]!;

		for (let i = 0; i < ring.length; i++) {
			ring[i]!.inFlushRing = false;
			ring[i]!.flushRing = -1;
			ring[i] = null as unknown as MergedMeshGroup;
		}

		ring.length = 0;
	}

	for (const group of dirtyGroups) {
		const ringIndex = flushRingFor(group);

		_flushRings[ringIndex]!.push(group);
		group.inFlushRing = true;
		group.flushRing = ringIndex;
	}
}

function insertIntoFlushRings(group: MergedMeshGroup): void {
	if (group.inFlushRing) return;

	const ringIndex = flushRingFor(group);

	_flushRings[ringIndex]!.push(group);
	group.inFlushRing = true;
	group.flushRing = ringIndex;
}

/**
 * Removes a group from whichever ring holds it (in-place swap-with-tail).
 * Returns false if the group is not present — callers fall back to the Set as
 * truth.
 */
function removeFromFlushRings(group: MergedMeshGroup): boolean {
	const ringIndex = group.flushRing;

	group.inFlushRing = false;
	group.flushRing = -1;

	if (ringIndex < 0) return false;

	const ring = _flushRings[ringIndex]!;
	const length = ring.length;

	for (let i = 0; i < length; i++) {
		if (ring[i] === group) {
			const last = ring[length - 1]!;
			ring[i] = last;
			last.inFlushRing = true;
			ring.length = length - 1;
			return true;
		}
	}

	// Ring and marker disagreed: report a miss so the caller falls back to
	// the authoritative Set (reconcileFlushRings rebuilds the rings).
	return false;
}

/**
 * Runs once per flush to guarantee the rings can never drift from the
 * authoritative `dirtyGroups` Set. If the counts agree and every Set member is
 * marked in the rings, the rings are consistent (a ring entry is always a Set
 * member — insertion only happens alongside a Set add — so membership implies
 * count match). A mismatch rebuilds the rings from the Set — degrading to Set
 * order, never to a lost group.
 */
function reconcileFlushRings(): void {
	if (_flushRingTotalCount() !== dirtyGroups.size) {
		rebuildFlushRings();
		return;
	}

	for (const group of dirtyGroups) {
		if (!group.inFlushRing) {
			rebuildFlushRings();
			return;
		}
	}
}

const _opaqueFaceCounts = new Uint32Array(MAX_GROUP_MEMBERS);
const _waterFaceCounts = new Uint32Array(MAX_GROUP_MEMBERS);
const _cutoutFaceCounts = new Uint32Array(MAX_GROUP_MEMBERS);

// ---------------------------------------------------------------------------
// Allocation-light constants and scratch state
// ---------------------------------------------------------------------------

const FACE_BYTES = 12;
const FACE_WORDS = 3;
const MIN_SLOT_FACES = 32;
const COMPACT_MIN_WASTE_FACES = 1024;
const LAYER_SHRINK_MIN_CAPACITY_FACES = 2048;

/*
 * Capacity classes (size-class pooling).
 *
 * A layer's backing buffer is sized to a fixed ladder of face counts (1.25x
 * growth steps, bottomed at 256 faces and capped at the arena limit) instead of
 * the exact needed count or a raw 2x doubling. Grow and shrink both snap to the
 * nearest class, so same-sized buffers are byte-identical and the Uint8 pool
 * below reuses them across groups (the pool is keyed by byte length). Without
 * classes, every group grew to its own arbitrary size and the pool saw a unique
 * key per allocation — the whole point of size-class pooling is to collapse
 * those into a small number of shared sizes.
 *
 * The 1.25x step also gives ~1.25x headroom above the current extent, so an
 * extent wiggling within a class no longer triggers a grow (the old 2x doubling
 * left up to 2x slack in the buffer).
 */
const CAPACITY_MIN_FACES = 256;
const CAPACITY_GROWTH = 1.25;

/**
 * Built LAZILY on first use, not at module load: the top of the ladder is the
 * arena limit (maxFacesPerArena), which is derived from the GPU device's
 * storage-binding size and is only known after PackedChunkMesh has
 * initialized. Building at import time would bake in the 128 MB default and
 * silently mis-cap every buffer. disposeAll resets it so a rebuilt world
 * (potentially on a different device/limit) rebuilds a correct ladder.
 */
let _capacityLadder: number[] | null = null;

function buildCapacityLadder(maxFaces: number): number[] {
	const ladder: number[] = [];

	for (let size = CAPACITY_MIN_FACES; ; ) {
		if (size >= maxFaces) {
			ladder.push(maxFaces);
			break;
		}
		ladder.push(size);
		size = Math.ceil(size * CAPACITY_GROWTH);
	}

	return ladder;
}

function capacityLadder(): number[] {
	// biome-ignore lint/suspicious/noAssignInExpressions: <explanation>
	return (_capacityLadder ??= buildCapacityLadder(maxFacesPerArena()));
}

/**
 * Smallest capacity class that holds `faceCount` faces. Always within the
 * ladder's bounds (top class == the arena limit), so a caller whose
 * `maximumFaces` is the arena limit does not need an extra clamp.
 */
function capacityClassFor(faceCount: number): number {
	const ladder = capacityLadder();
	let lo = 0;
	let hi = ladder.length - 1;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;

		if (ladder[mid]! < faceCount) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	return ladder[lo]!;
}

// rebuildGroupData is synchronous, so one module-level result is sufficient.
const _slotResult: SlotResult = { offset: 0, faces: 0 };

interface SlotResult {
	offset: number;
	faces: number;
}

// ---------------------------------------------------------------------------
// SlotHole pool
// ---------------------------------------------------------------------------

const _slotHolePool: SlotHole[] = [];
const MAX_POOLED_SLOT_HOLES = 1024;

function allocSlotHole(offset: number, faces: number): SlotHole {
	const hole = _slotHolePool.pop();

	if (hole) {
		hole.offset = offset;
		hole.faces = faces;
		return hole;
	}

	return { offset, faces };
}

function releaseSlotHole(hole: SlotHole): void {
	if (_slotHolePool.length >= MAX_POOLED_SLOT_HOLES) return;

	hole.offset = 0;
	hole.faces = 0;
	_slotHolePool.push(hole);
}

function clearSlotHoleArray(array: SlotHole[]): void {
	for (let i = 0; i < array.length; i++) {
		releaseSlotHole(array[i]);
	}

	array.length = 0;
}

// ---------------------------------------------------------------------------
// ChunkMemberData pool
// ---------------------------------------------------------------------------

const _memberDataPool: ChunkMemberData[] = [];
const MAX_POOLED_MEMBER_DATA = 1024;

/**
 * Acquire (or reuse) a ChunkMemberData. Pooled so a chunk streaming in and out
 * of a group does not allocate a fresh 15-field object every time — the old
 * design built one per assignChunkToGroup call.
 */
function makeChunkMemberData(
	chunk: Chunk,
	opaqueData: MeshData | null,
	waterData: MeshData | null,
	cutoutData: MeshData | null,
	localIndex: number,
): ChunkMemberData {
	const memberData = _memberDataPool.pop();

	if (memberData) {
		memberData.chunkId = chunk.numericId;
		memberData.chunk = chunk;
		memberData.opaqueData = opaqueData;
		memberData.waterData = waterData;
		memberData.cutoutData = cutoutData;
		memberData.localIndex = localIndex;
		memberData.slotOpaqueOffset = 0;
		memberData.slotOpaqueFaces = 0;
		memberData.slotWaterOffset = 0;
		memberData.slotWaterFaces = 0;
		memberData.slotCutoutOffset = 0;
		memberData.slotCutoutFaces = 0;
		return memberData;
	}

	return {
		chunkId: chunk.numericId,
		chunk,
		opaqueData,
		waterData,
		cutoutData,
		localIndex,
		slotOpaqueOffset: 0,
		slotOpaqueFaces: 0,
		slotWaterOffset: 0,
		slotWaterFaces: 0,
		slotCutoutOffset: 0,
		slotCutoutFaces: 0,
	};
}

function releaseChunkMemberData(memberData: ChunkMemberData): void {
	if (_memberDataPool.length >= MAX_POOLED_MEMBER_DATA) return;

	// Null the Chunk/MeshData refs so a pooled record never keeps a chunk (and
	// its block arrays) alive while it sits in the pool.
	memberData.chunk = null as unknown as Chunk;
	memberData.chunkId = 0;
	memberData.opaqueData = null;
	memberData.waterData = null;
	memberData.cutoutData = null;
	memberData.localIndex = 0;
	memberData.slotOpaqueOffset = 0;
	memberData.slotOpaqueFaces = 0;
	memberData.slotWaterOffset = 0;
	memberData.slotWaterFaces = 0;
	memberData.slotCutoutOffset = 0;
	memberData.slotCutoutFaces = 0;
	_memberDataPool.push(memberData);
}

/**
 * Releases every live member of a group's member table and nulls the slots.
 * Used by disposeAll / clearDiscardedGroup when a group is being torn down.
 */
function clearMemberTable(group: MergedMeshGroup): void {
	const members = group.members;

	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const memberData = members[i]!;

		if (memberData !== null) {
			releaseChunkMemberData(memberData);
			members[i] = null;
		}
	}

	group.memberCount = 0;
}

function pushReleasedSlot(
	state: SlotLayerState,
	offset: number,
	faces: number,
): void {
	if (faces > 0) {
		state.released.push(allocSlotHole(offset, faces));
	}
}

function releaseSlotLayerState(state: SlotLayerState): void {
	clearSlotHoleArray(state.holes);
	clearSlotHoleArray(state.released);
	state.appendedFaces = 0;
}

/**
 * Inserts an already-owned SlotHole into the sorted hole list.
 *
 * Ownership is transferred to this function. It either stores the record in
 * state.holes or returns it to the pool after merging it into another record.
 */
function insertOwnedSlotHole(state: SlotLayerState, hole: SlotHole): void {
	const holes = state.holes;

	let lo = 0;
	let hi = holes.length;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;

		if (holes[mid].offset < hole.offset) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	// Prefer merging into the left record. If that merge bridges to the
	// right record, merge all three regions without losing the right size.
	if (lo > 0) {
		const left = holes[lo - 1];

		if (left.offset + left.faces === hole.offset) {
			left.faces += hole.faces;
			releaseSlotHole(hole);

			if (lo < holes.length) {
				const right = holes[lo];

				if (left.offset + left.faces === right.offset) {
					left.faces += right.faces;
					holes.splice(lo, 1);
					releaseSlotHole(right);
				}
			}

			return;
		}
	}

	// If only the right region is adjacent, extend it to the left.
	if (lo < holes.length) {
		const right = holes[lo];

		if (hole.offset + hole.faces === right.offset) {
			right.offset = hole.offset;
			right.faces += hole.faces;
			releaseSlotHole(hole);
			return;
		}
	}

	holes.splice(lo, 0, hole);
}

/**
 * Drops holes that sit at the very end of the layer's extent.
 *
 * `appendedFaces` is the merged mesh's drawn face count, and the draw covers
 * it in full, so a hole parked against the high-water mark costs real GPU
 * instances and merged-draw faces for as long as it sits there. Without this,
 * the only way to reclaim that tail is a full compaction (which resets every
 * member's slot and forces a whole-layer upload).
 *
 * Holes are kept sorted by offset, so only the last element can ever reach
 * `appendedFaces`. Removing it can expose the one before it, hence the loop.
 *
 * Ownership: the trimmed records are returned to the pool.
 */
function trimTrailingSlotHoles(state: SlotLayerState): void {
	const holes = state.holes;

	while (holes.length > 0) {
		const lastIndex = holes.length - 1;
		const hole = holes[lastIndex];

		if (hole.offset + hole.faces !== state.appendedFaces) {
			break;
		}

		state.appendedFaces = hole.offset;
		holes.pop();
		releaseSlotHole(hole);
	}
}

/**
 * Writes the acquired slot into a caller-owned result.
 *
 * This avoids allocating `{ offset, faces }` for every slot acquisition.
 */
function acquireSlotInto(
	state: SlotLayerState,
	wantedFaces: number,
	result: SlotResult,
): void {
	const holes = state.holes;

	for (let i = 0; i < holes.length; i++) {
		const hole = holes[i];

		if (hole.faces < wantedFaces) continue;

		result.offset = hole.offset;
		result.faces = wantedFaces;

		if (hole.faces === wantedFaces) {
			holes.splice(i, 1);
			releaseSlotHole(hole);
		} else {
			hole.offset += wantedFaces;
			hole.faces -= wantedFaces;
		}

		return;
	}

	result.offset = state.appendedFaces;
	result.faces = wantedFaces;
	state.appendedFaces += wantedFaces;
}

/** Sum of free (hole) faces — the fragmentation metric for compaction. */
function slotWasteFaces(st: SlotLayerState): number {
	let sum = 0;
	for (let i = 0; i < st.holes.length; i++) sum += st.holes[i].faces;
	return sum;
}

// ---------------------------------------------------------------------------
// Bounded Uint8Array pool
// ---------------------------------------------------------------------------

const MAX_POOLED_ARRAYS_PER_SIZE = 4;
const MAX_POOLED_U8_BYTES = 32 * 1024 * 1024;

const _uint8Pool = new Map<number, Uint8Array[]>();
let _uint8PoolBytes = 0;

function allocPooledU8(bytes: number): Uint8Array {
	const list = _uint8Pool.get(bytes);

	if (list && list.length > 0) {
		const array = list.pop()!;
		_uint8PoolBytes -= bytes;

		if (list.length === 0) {
			_uint8Pool.delete(bytes);
		}

		return array;
	}

	return new Uint8Array(bytes);
}

function releasePooledU8(array: Uint8Array | null): void {
	if (!array || array.byteLength === 0) return;

	const bytes = array.byteLength;

	// Do not let one large allocation consume most of the retained pool.
	if (
		bytes > MAX_POOLED_U8_BYTES >>> 1 ||
		_uint8PoolBytes + bytes > MAX_POOLED_U8_BYTES
	) {
		return;
	}

	let list = _uint8Pool.get(bytes);

	if (!list) {
		list = [];
		_uint8Pool.set(bytes, list);
	} else if (list.length >= MAX_POOLED_ARRAYS_PER_SIZE) {
		return;
	}

	// CORRECTNESS: merged groups draw the full slot extent
	// (exposeLayerData sets faceCount = appendedFaces, and the shader reads
	// faceData[faceBase + instanceIndex] for every face in it), so holes and
	// per-member padding slack are rendered. They must read as zero records
	// (degenerate invisible quads) — without this fill, pooled arrays carry
	// stale faces from previous groups and render as ghost geometry at wrong
	// world offsets. Do not remove.
	array.fill(0);
	list.push(array);
	_uint8PoolBytes += bytes;
}

// ---------------------------------------------------------------------------
// Allocation-light copies
// ---------------------------------------------------------------------------

function copyFaceBytes(
	destination: Uint8Array,
	source: Uint8Array,
	byteCount: number,
	destinationByteOffset: number,
): void {
	// Whole-source copies are the common case (validated face counts exactly
	// fill faceData); skip the throwaway subarray view then.
	if (byteCount === source.length) {
		destination.set(source, destinationByteOffset);
		return;
	}

	destination.set(source.subarray(0, byteCount), destinationByteOffset);
}

function copyPrefix(
	destination: Uint8Array,
	source: Uint8Array,
	byteCount: number,
): void {
	destination.set(source.subarray(0, byteCount), 0);
}

// ---------------------------------------------------------------------------
// Slot sizing
// ---------------------------------------------------------------------------

function slotClassFor(count: number, maximumFaces: number): number {
	let size = MIN_SLOT_FACES;

	// PERF: 1.5x steps (32,48,72,108,...) instead of 2x — halves average
	// slack per member (e.g. 33 faces occupies 48 not 64) while keeping
	// amortized growth. Still capped by maximumFaces.
	while (size < count) {
		const next = Math.ceil((size * 3) / 2);

		if (next <= size) {
			return maximumFaces;
		}

		if (next > maximumFaces) {
			return maximumFaces;
		}

		size = next;
	}

	return size;
}

// ---------------------------------------------------------------------------
// Range pool & dirty-range helpers
// ---------------------------------------------------------------------------

const _rangePool: MergedFaceRange[] = [];
// Cap the pool so a long streaming session (where released ranges routinely
// outpace re-acquisition) does not retain a large number of tiny {start,
// count} objects for nothing. A group rebuild only ever needs a handful of
// ranges, so 4096 is far above any steady-state need yet bounds the worst case
// to ~100 KB of pooled objects.
const MAX_POOLED_RANGES = 4096;

function acquireRange(start: number, count: number): MergedFaceRange {
	const r = _rangePool.pop();
	if (r) {
		r.start = start;
		r.count = count;
		return r;
	}
	return { start, count };
}

function releaseRange(range: MergedFaceRange): void {
	if (_rangePool.length < MAX_POOLED_RANGES) {
		_rangePool.push(range);
	}
}

/**
 * How many unchanged faces may sit between two dirty ranges and still be
 * merged into one upload.
 *
 * Merged groups allocate each member a power-of-two slot, so a group's dirty
 * members are routinely separated by slack faces that were never touched.
 * Uploading that slack costs 12 B/face once; issuing an extra
 * `queue.writeBuffer` costs a native call plus validation, and measurement
 * showed 4728 of 6529 upload calls were small scattered ranges. Trading a
 * little redundant bytes for far fewer calls is the right side of that deal.
 *
 * 256 faces = 3 KiB of slack, which is still small beside the native call and
 * queue-validation overhead it avoids. The larger gap matters because the
 * current workload produces thousands of updates spread across neighboring
 * slots; 64 faces was still leaving most of those as separate writes. Set to
 * 0 to restore strict-adjacency merging.
 */
const DIRTY_RANGE_MERGE_GAP_FACES = 256;

function pushDirtyRange(
	ranges: MergedFaceRange[],
	start: number,
	count: number,
): void {
	if (count <= 0) return;

	_statDirtyFacesFlush += count;

	const gap = DIRTY_RANGE_MERGE_GAP_FACES;
	const end = start + count;
	const length = ranges.length;

	if (length === 0) {
		ranges.push(acquireRange(start, count));
		return;
	}

	/*
	 * Fast path for the common rebuild order.
	 *
	 * Member slots are normally visited in ascending offset order. In that
	 * case the new range can only interact with the final existing range:
	 *
	 * 1. Merge with the final range when overlapping or close enough.
	 * 2. Append directly when separated by more than `gap`.
	 *
	 * This avoids a binary search and splice for nearly every normal member
	 * update.
	 */
	const tail = ranges[length - 1];
	const tailEnd = tail.start + tail.count;

	if (start >= tail.start) {
		if (start <= tailEnd + gap) {
			if (end > tailEnd) {
				tail.count = end - tail.start;
			}

			return;
		}

		ranges.push(acquireRange(start, count));
		return;
	}

	/*
	 * Out-of-order fallback.
	 *
	 * Find the first range whose end, including the permitted merge gap, can
	 * reach the new range. The array remains sorted and fully coalesced.
	 */
	let lo = 0;
	let hi = length;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const range = ranges[mid];

		if (range.start + range.count + gap < start) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	const first = lo;

	/*
	 * No preceding range can merge with the new range. If the next range is
	 * also too far away, insert the new range directly.
	 */
	if (first === length || ranges[first].start > end + gap) {
		ranges.splice(first, 0, acquireRange(start, count));
		return;
	}

	let mergedStart = start;
	let mergedEnd = end;
	let last = first;

	/*
	 * Absorb every overlapping or nearby range. Updating mergedEnd during the
	 * scan preserves transitive merging:
	 *
	 * new range -> existing A -> existing B
	 */
	while (last < length) {
		const range = ranges[last];
		const rangeStart = range.start;

		if (rangeStart > mergedEnd + gap) {
			break;
		}

		const rangeEnd = rangeStart + range.count;

		if (rangeStart < mergedStart) {
			mergedStart = rangeStart;
		}

		if (rangeEnd > mergedEnd) {
			mergedEnd = rangeEnd;
		}

		last++;
	}

	/*
	 * Reuse the first absorbed range rather than allocating a replacement.
	 */
	const mergedRange = ranges[first];
	mergedRange.start = mergedStart;
	mergedRange.count = mergedEnd - mergedStart;

	const redundantCount = last - first - 1;

	if (redundantCount <= 0) {
		return;
	}

	for (let i = first + 1; i < last; i++) {
		releaseRange(ranges[i]!);
	}

	ranges.splice(first + 1, redundantCount);
}

/**
 * Replace every pending range with one full-extent range.
 *
 * Used when a layer undergoes a structural change (slot reallocation, extent
 * growth, release), which makes ALL of its faces dirty. Appending that range
 * to the per-member ranges that preceded it would leave those smaller ranges
 * in the list, and `uploadFaceRanges` would then upload the full extent plus
 * every redundant sub-range. Clearing first turns N+1 calls into 1.
 */
function pushFullDirtyRange(
	ranges: MergedFaceRange[],
	start: number,
	count: number,
): void {
	if (count <= 0) return;

	for (let i = 0; i < ranges.length; i++) {
		releaseRange(ranges[i]!);
	}
	ranges.length = 0;

	_statDirtyFacesFlush += count;
	_statFullExtentUploads++;
	ranges.push(acquireRange(start, count));
}

/**
 * Drops pending dirty ranges that fall outside a layer's final slot extent.
 *
 * Called after the trailing-hole trims have shrunk `appendedFaces`, which can
 * leave ranges describing faces the merged draw no longer covers. Ranges are
 * returned to the pool and survivors are compacted in place; the list stays
 * sorted because the input was.
 *
 * An empty result is a valid outcome and means "nothing to upload" — callers
 * distinguish that from a missing list (`null`), which means "upload
 * everything".
 */
function clipDirtyRanges(ranges: MergedFaceRange[], extentFaces: number): void {
	let writeIndex = 0;

	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i];

		if (range.start >= extentFaces) {
			releaseRange(range);
			continue;
		}

		const rangeEnd = range.start + range.count;

		if (rangeEnd > extentFaces) {
			range.count = extentFaces - range.start;
		}

		ranges[writeIndex++] = range;
	}

	ranges.length = writeIndex;
}

// Engine perf: rebuild-path helper (chunk-rate, not voxel-rate). Drains one
// layer's dirty ranges back into the pool and returns a cleared live array,
// allocating only when the layer never had one. Explicit kind branches keep
// field access monomorphic.
function takeDirtyRanges(
	group: MergedMeshGroup,
	kind: 0 | 1 | 2,
): MergedFaceRange[] {
	let ranges =
		kind === 0
			? group.dirtyOpaqueRanges
			: kind === 1
				? group.dirtyWaterRanges
				: group.dirtyCutoutRanges;

	if (ranges) {
		for (let i = 0; i < ranges.length; i++) {
			releaseRange(ranges[i]!);
		}

		ranges.length = 0;
	} else {
		ranges = [];
		if (kind === 0) {
			group.dirtyOpaqueRanges = ranges;
		} else if (kind === 1) {
			group.dirtyWaterRanges = ranges;
		} else {
			group.dirtyCutoutRanges = ranges;
		}
	}

	return ranges;
}

// True while flushDirtyMergedGroups is inside its main loop. A markGroupDirty
// during the pass (a rebuild callback re-dirtying a group) must NOT insert
// into the rings yet: re-inserting at a ring's tail would let the in-progress
// pass revisit the group (rebuild, re-dirty, re-insert, revisit ...) — the
// exact unbounded loop the pass is structured to avoid. Instead, the group is
// collected in _requeue and re-inserted into the rings AFTER the loop ends,
// so it takes its turn on the next flush.
let _flushPassActive = false;
const _requeue: MergedMeshGroup[] = [];

function markGroupDirty(group: MergedMeshGroup): void {
	group.dirty = true;
	dirtyGroups.add(group);

	if (_flushPassActive) {
		_requeue.push(group);
	} else {
		insertIntoFlushRings(group);
	}

	_requestFlush?.();
}

// ---------------------------------------------------------------------------
// Module-level state continued
// ---------------------------------------------------------------------------

const _precomputedOffsets = (() => {
	const offsets = new Float32Array(MAX_GROUP_MEMBERS * 3);
	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const lx = i & 3;
		const ly = (i >> 2) & 3;
		const lz = i >> 4;
		const base = i * 3;
		offsets[base] = lx * CHUNK_SIZE;
		offsets[base + 1] = ly * CHUNK_SIZE;
		offsets[base + 2] = lz * CHUNK_SIZE;
	}
	return offsets;
})();

const _allGroupsReuse: MergedMeshGroup[] = [];

export type GroupMeshRebuildCallback = (group: MergedMeshGroup) => void;
let _onGroupMeshNeedsRebuild: GroupMeshRebuildCallback | null = null;

export function setOnGroupMeshNeedsRebuild(cb: GroupMeshRebuildCallback): void {
	_onGroupMeshNeedsRebuild = cb;
}

function getLodRenderBucket(lod: number): number {
	if (lod <= 1) return 0;
	if (lod === 2) return 2;
	if (lod === 3) return 3;
	// LOD4+ (lodStep > 1): dedicated bucket so these meshes get the slim
	// raw-units materials (Lod4ShaderLite) — their face words carry whole
	// blocks, not the ×8-scaled encoding the LOD0-3 shaders decode.
	return 4;
}

// Engine optimization: Bitwise shifts instead of multiplication to keep V8 SMIs (Small Integers)
// Field layout (little-endian digit order): lodBucket occupies 3 bits (0..7 —
// widened from 2 when the LOD4+ raw-units bucket was added), gz 10 bits,
// gy 11 bits, gx the remainder. All terms non-negative and disjoint.
function makeGroupKey(
	gx: number,
	gy: number,
	gz: number,
	lodBucket: number,
): number {
	return (gx + 512) * 16777216 + (gy + 512) * 8192 + (gz + 512) * 8 + lodBucket;
}

function getLocalIndex(chunkX: number, chunkY: number, chunkZ: number): number {
	const lx = chunkX & 3;
	const ly = chunkY & 3;
	const lz = chunkZ & 3;
	return lx | (ly << 2) | (lz << 4);
}

// Platform endianness check for SIMD bit-packing
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

let _requestFlush: (() => void) | null = null;

export function setRequestFlush(cb: () => void): void {
	_requestFlush = cb;
}

export function getAllGroups(): MergedMeshGroup[] {
	_allGroupsReuse.length = 0;
	for (const group of groups.values()) {
		_allGroupsReuse.push(group);
	}
	return _allGroupsReuse;
}

/**
 * Cheap group count for the culler's octree-vs-fallback decision. The octree
 * mirrors group create/destroy (octreeInsert/octreeRemove), so its count always
 * equals groups.size and the culler no longer needs to build the full array
 * (getAllGroups) just to compare lengths.
 */
export function getGroupCount(): number {
	return groups.size;
}

// ---------------------------------------------------------------------------
// Public: data management
// ---------------------------------------------------------------------------

export function assignChunkToGroup(
	chunk: Chunk,
	opaqueData: MeshData | null,
	waterData: MeshData | null,
	cutoutData: MeshData | null,
): MergedMeshGroup {
	const gx = chunk.chunkX >> 2;
	const gy = chunk.chunkY >> 2;
	const gz = chunk.chunkZ >> 2;

	const chunkLod = chunk.lodLevel ?? 0;
	const lodBucket = getLodRenderBucket(chunkLod);
	const groupKey = makeGroupKey(gx, gy, gz, lodBucket);

	/*
	 * Close the request → mesh pairing for this chunk.
	 *
	 * Returns -1 for a locally generated chunk or one whose request was already
	 * reaped, which is expected and not an error. Sampled with the shared frame
	 * clock: this runs inside the frame loop, unlike the provider's message
	 * handlers.
	 */
	const latencyMs = completeChunkLatency(
		packCoords(chunk.chunkX, chunk.chunkY, chunk.chunkZ),
		frameClock.nowMs,
	);
	if (latencyMs >= 0) noteChunkRendered(latencyMs);

	if (chunk.mergedGroupKey !== null && chunk.mergedGroupKey !== groupKey) {
		removeChunkFromGroup(chunk);
	}

	let group = groups.get(groupKey);

	if (!group) {
		group = {
			groupKey,
			gridX: gx,
			gridY: gy,
			gridZ: gz,
			lodBucket,
			minLodLevel: chunkLod,
			members: new Array(MAX_GROUP_MEMBERS).fill(null),
			memberCount: 0,
			bfsQueryId: 0,
			lastCulled: false,
			totalOpaqueFaces: 0,
			totalWaterFaces: 0,
			totalCutoutFaces: 0,
			chunkOffsets: _precomputedOffsets,
			cachedOpaque: null,
			cachedWater: null,
			cachedCutout: null,
			opaqueCapacityFaces: 0,
			waterCapacityFaces: 0,
			cutoutCapacityFaces: 0,
			opaqueData: null,
			waterData: null,
			cutoutData: null,
			opaqueVertexData: null,
			waterVertexData: null,
			cutoutVertexData: null,
			dirty: true,
			opaqueSlots: newSlotLayerState(),
			waterSlots: newSlotLayerState(),
			cutoutSlots: newSlotLayerState(),
			dirtyOpaqueRanges: null,
			dirtyWaterRanges: null,
			dirtyCutoutRanges: null,
			opaqueWordView: null,
			opaqueWordViewSrc: null,
			waterWordView: null,
			waterWordViewSrc: null,
			cutoutWordView: null,
			cutoutWordViewSrc: null,
			inFlushRing: false,
			flushRing: -1,
			opaqueMeshRef: null,
			waterMeshRef: null,
			cutoutMeshRef: null,
		};
		groups.set(groupKey, group);
		octreeInsert(group);
		// A brand-new group introduces a fresh (visible) mesh the culler must
		// reach; octreeInsert already flagged its path so the cached-culled
		// subtree re-emits, and this forces a sweep when the camera is still.
		noteTopologyChanged();
	}

	const localIndex = getLocalIndex(chunk.chunkX, chunk.chunkY, chunk.chunkZ);

	const existing = group.members[localIndex]!;

	if (existing) {
		/*
		 * A DIFFERENT Chunk instance can land on the same localIndex slot
		 * (same coordinates, replacement chunk object). The old Map was keyed
		 * by numericId, so a replacement chunk got a fresh entry; the fixed
		 * slot reuses the same record, so its chunk reference must be
		 * refreshed — otherwise the rebuild reads lodLevel from a stale
		 * (possibly pooled/recycled) chunk. Done BEFORE the early return
		 * below so a data-identical replacement still fixes the reference.
		 */
		if (existing.chunk !== chunk) {
			existing.chunk = chunk;
			existing.chunkId = chunk.numericId;
		}

		if (
			existing.opaqueData === opaqueData &&
			existing.waterData === waterData &&
			existing.cutoutData === cutoutData &&
			chunk.mergedGroupKey === groupKey
		) {
			return group;
		}
		existing.opaqueData = opaqueData;
		existing.waterData = waterData;
		existing.cutoutData = cutoutData;
	} else {
		group.members[localIndex] = makeChunkMemberData(
			chunk,
			opaqueData,
			waterData,
			cutoutData,
			localIndex,
		);
		group.memberCount++;
	}

	if (chunkLod < group.minLodLevel) {
		group.minLodLevel = chunkLod;
	}

	chunk.mergedGroupKey = groupKey;
	chunk.mergedGroup = group;

	/*
	 * A chunk can be reached by the BFS before it is (re)assigned here, in which
	 * case the group's stamp is still stale (older than the chunk's). Fold in the
	 * chunk's fresher stamp so the group does not look unreachable until the next
	 * BFS. This is the mirror of the culler's resetChunkBfs write.
	 */
	if (chunk.bfsQueryId > group.bfsQueryId) {
		group.bfsQueryId = chunk.bfsQueryId;
	}

	markGroupDirty(group);
	return group;
}

export function removeChunkFromGroup(chunk: Chunk): void {
	const groupKey = chunk.mergedGroupKey;
	if (groupKey === null) return;

	const group = groups.get(groupKey);
	chunk.mergedGroupKey = null;
	chunk.mergedGroup = null;

	if (!group) return;

	const localIndex = getLocalIndex(chunk.chunkX, chunk.chunkY, chunk.chunkZ);
	const member = group.members[localIndex]!;

	if (member) {
		pushReleasedSlot(
			group.opaqueSlots,
			member.slotOpaqueOffset,
			member.slotOpaqueFaces,
		);
		pushReleasedSlot(
			group.waterSlots,
			member.slotWaterOffset,
			member.slotWaterFaces,
		);
		pushReleasedSlot(
			group.cutoutSlots,
			member.slotCutoutOffset,
			member.slotCutoutFaces,
		);

		releaseChunkMemberData(member);
		group.members[localIndex] = null;
		group.memberCount--;
	}

	if (group.memberCount === 0) {
		if (group.opaqueMeshRef) {
			disposeGroupMesh(group.opaqueMeshRef);
		}

		if (group.waterMeshRef) {
			disposeGroupMesh(group.waterMeshRef);
		}

		if (group.cutoutMeshRef) {
			disposeGroupMesh(group.cutoutMeshRef);
		}

		releasePooledU8(group.opaqueData);
		releasePooledU8(group.waterData);
		releasePooledU8(group.cutoutData);

		releaseSlotLayerState(group.opaqueSlots);
		releaseSlotLayerState(group.waterSlots);
		releaseSlotLayerState(group.cutoutSlots);

		groups.delete(groupKey);
		dirtyGroups.delete(group);
		removeFromFlushRings(group);
		octreeRemove(group);

		clearDiscardedGroup(group);

		// The group is gone; octreeRemove flagged its path so a cached-culled
		// subtree re-emits (and now counts one fewer group).
		noteTopologyChanged();
		return;
	}

	/*
	 * The fixed member table needs no compaction — the departing slot is just
	 * nulled above. Recompute minLodLevel over the surviving members (the
	 * departing chunk's LOD might have been the minimum, so it can only go up).
	 */
	let minimumLod = Infinity;

	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const current = group.members[i]!;

		if (current === null) continue;

		const lod = current.chunk.lodLevel ?? 0;

		if (lod < minimumLod) {
			minimumLod = lod;
		}
	}

	group.minLodLevel = minimumLod;

	/*
	 * Only the departing member's slots changed, and those are already queued
	 * in each layer's `released` list — the rebuild zero-fills them and pushes
	 * exactly those ranges, then re-uploads the survivors' untouched slots. The
	 * departing member's slot is nulled in the member table, so there is nothing
	 * to invalidate: clearing its cache would only imply it takes part in the
	 * next rebuild.
	 */
	markGroupDirty(group);
}
function validateSettledSlotExtents(
	group: MergedMeshGroup,
	maximumFaces: number,
): boolean {
	const opaqueExtent = group.opaqueSlots.appendedFaces;
	const waterExtent = group.waterSlots.appendedFaces;
	const cutoutExtent = group.cutoutSlots.appendedFaces;

	if (
		opaqueExtent <= maximumFaces &&
		waterExtent <= maximumFaces &&
		cutoutExtent <= maximumFaces
	) {
		return true;
	}

	console.warn(
		`[MergedMeshManager] group (${group.gridX}, ${group.gridY}, ` +
			`${group.gridZ}) lod bucket ${group.lodBucket} exceeds the ` +
			`per-mesh arena limit after slot padding ` +
			`(opaque ${opaqueExtent}, water ${waterExtent}, ` +
			`cutout ${cutoutExtent}, max ${maximumFaces} faces).`,
	);

	return false;
}

let _lastMergedFlushMs = 0;
let _mergedFlushTotalMs = 0;
let _mergedFlushCount = 0;
// Face bytes the most recent flush handed to the GPU, and whether it stopped
// on a budget (CPU time or GPU bytes) with work still queued.
let _lastMergedFlushGpuBytes = 0;
let _lastMergedFlushExhausted = false;

// PERF instrumentation for the stable-slot layout: how many member copies the
// skip-check avoided vs performed, and how many face bytes were marked dirty
// for GPU upload. Healthy numbers: copies ≪ members×layers during bursts,
// dirtyBytes ≈ actually-changed content (not whole-group rewrites).
let _statMembersSeen = 0;
let _statCopiesPerformed = 0;
let _statDirtyFacesFlush = 0;
let _statWasteFacesMax = 0;
// Count of whole-layer full-extent dirty ranges pushed (a full GPU rewrite of
// a layer). A healthy layout drives this toward zero: content edits and slot
// shuffles should upload only the affected slots, so a spike here means a
// compaction or an unavoidable structural rewrite is happening every flush.
let _statFullExtentUploads = 0;

export function getMergedSlotStats(): {
	membersSeen: number;
	copiesPerformed: number;
	dirtyFaces: number;
	wasteFacesMax: number;
	fullExtentUploads: number;
} {
	return {
		membersSeen: _statMembersSeen,
		copiesPerformed: _statCopiesPerformed,
		dirtyFaces: _statDirtyFacesFlush,
		wasteFacesMax: _statWasteFacesMax,
		fullExtentUploads: _statFullExtentUploads,
	};
}

export function getMergedMeshFlushStats(): {
	lastMs: number;
	avgMs: number;
	lastGpuBytes: number;
	budgetExhausted: boolean;
} {
	return {
		lastMs: _lastMergedFlushMs,
		avgMs: _mergedFlushCount > 0 ? _mergedFlushTotalMs / _mergedFlushCount : 0,
		lastGpuBytes: _lastMergedFlushGpuBytes,
		budgetExhausted: _lastMergedFlushExhausted,
	};
}

// Diagnostics: CPU bytes held by the three interleaved layer buffers.
// Each allocated face uses FACE_BYTES bytes. Compare against
// getPackedMeshMemoryStats().
export function getMergedLayerMemoryStats(): {
	groups: number;
	layerBytes: number;
} {
	let groupCount = 0;
	let layerBytes = 0;
	for (const g of groups.values()) {
		groupCount++;
		layerBytes +=
			(g.opaqueCapacityFaces + g.waterCapacityFaces + g.cutoutCapacityFaces) *
			FACE_BYTES;
	}
	return { groups: groupCount, layerBytes };
}

let _mergedFlushRafScheduled = false;

/**
 * Burst ceiling on face bytes a single flush may hand to `queue.writeBuffer`.
 *
 * The CPU-time budget below cannot bound GPU work: rebuilding a merged group
 * is cheap (measured ~0.3 ms for a whole flush) but each group also enqueues
 * face + instance uploads. When a deep streaming backlog drains in one
 * macrotask the flush can queue a very large amount of bytes at once, and the
 * next frame then stalls inside `writeBuffer` while Dawn's staging ring drains.
 *
 * That stall is invisible to the CPU-side frame profiler because it happens in
 * lite's `_record()`, after the onBeforeRender hooks have returned — which is
 * exactly the reported signature: Frame CPU ~4 ms, Thread Busy ~14%, every
 * queue empty, and yet the frame takes 2+ vsync intervals with a GPU queue
 * drain in the hundreds of ms.
 *
 * Budgeting bytes bounds queue DEPTH. It does not reduce total throughput, and
 * at measured steady-state rates (hundreds of KB per flush) this ceiling rarely
 * binds — it is a rail against bursts (first load, teleport, cache warm-up).
 *
 * Deferred groups stay in dirtyGroups and are processed on later flushes, so
 * no geometry is lost, and at least one group always runs so an oversized
 * group can never stall the pipeline.
 */
const DEFAULT_GPU_UPLOAD_BUDGET_BYTES = 2 * 1024 * 1024;

/**
 * Bytes a group would upload if flushed now, estimated from its dirty ranges.
 *
 * PERF/RATIONALE — this must never OVER-charge:
 *
 * A layer with no dirty-range record is being fully rewritten, so it is charged
 * that layer's own `appendedFaces`. Charging the sum of ALL THREE layers instead
 * (an earlier version did exactly that) multiplies the estimate by the number of
 * dirty layers, and most groups have dirty opaque but clean water and cutout.
 * Against a 2 MiB frame budget that made `takeUploadBytes` fail for nearly every
 * group, so `flushDirtyMergedGroups` stopped after its first group and chunks sat
 * in `dirtyGroups` — which presents as "chunks load slowly".
 *
 * Under-charging is bounded: the estimate only gates whether to attempt a group
 * now, and the flush's own time and byte deadlines still apply afterwards.
 */
function estimateGroupUploadBytes(group: MergedMeshGroup): number {
	/*
	 * Unrolled (no scratch-array allocation — this runs once per group per
	 * flush, so during a deep streaming backlog the two temporary arrays an
	 * earlier version built per call were pure GC churn). A layer with no
	 * dirty-range record is fully rewritten, so it charges its own
	 * `appendedFaces`; a missing range list charges ONLY its own layer.
	 */
	let faces = 0;

	const opaqueRanges = group.dirtyOpaqueRanges;

	if (
		opaqueRanges === null ||
		opaqueRanges === undefined ||
		opaqueRanges.length === 0
	) {
		faces += group.opaqueSlots.appendedFaces;
	} else {
		for (let i = 0; i < opaqueRanges.length; i++) {
			faces += opaqueRanges[i]!.count;
		}
	}

	const waterRanges = group.dirtyWaterRanges;

	if (
		waterRanges === null ||
		waterRanges === undefined ||
		waterRanges.length === 0
	) {
		faces += group.waterSlots.appendedFaces;
	} else {
		for (let i = 0; i < waterRanges.length; i++) {
			faces += waterRanges[i]!.count;
		}
	}

	const cutoutRanges = group.dirtyCutoutRanges;

	if (
		cutoutRanges === null ||
		cutoutRanges === undefined ||
		cutoutRanges.length === 0
	) {
		faces += group.cutoutSlots.appendedFaces;
	} else {
		for (let i = 0; i < cutoutRanges.length; i++) {
			faces += cutoutRanges[i]!.count;
		}
	}

	return faces * FACE_BYTES;
}

export function flushDirtyMergedGroups(
	maxBudgetMs = 5,
	maxGpuBytes = DEFAULT_GPU_UPLOAD_BUDGET_BYTES,
): void {
	if (dirtyGroups.size === 0) return;

	const startedAt = performance.now();
	const deadline =
		maxBudgetMs > 0 ? startedAt + maxBudgetMs : Number.POSITIVE_INFINITY;

	// Monotonic face-upload total sampled at entry; the loop stops once this
	// flush has itself enqueued maxGpuBytes. Always process at least one group
	// so a single oversized group can never stall the pipeline forever.
	const gpuBytesAtEntry = getTotalFaceUploadBytes();

	_statMembersSeen = 0;
	_statCopiesPerformed = 0;
	_statDirtyFacesFlush = 0;
	_statWasteFacesMax = 0;
	_statFullExtentUploads = 0;

	let processedCount = 0;
	let budgetExhausted = false;
	let gpuBudgetExhausted = false;
	let frameBudgetExhausted = false;

	/*
	 * Iterate the distance rings (nearest first) instead of the live Set or a
	 * snapshot copy. A JS Set visits entries added during iteration, and the
	 * old snapshot approach copied the whole backlog (O(all groups)) every
	 * flush. The rings give us nearest-first order with O(1) inserts and no
	 * per-flush copy: removal is a swap-with-tail inside the ring array (order-
	 * independent). A group left dirty after its rebuild (the arena-limit
	 * path) or re-dirtied by a rebuild callback is NOT re-inserted into the
	 * rings during the pass (that would let the pass revisit it — the
	 * unbounded retry loop the pass is structured to avoid). The post-pass
	 * requeue drain (below) re-inserts them once, after the loop, so they
	 * take their turn on the NEXT flush — the normal streaming cadence.
	 */
	_requeue.length = 0;
	_flushPassActive = true;

	// Reconcile first so a ring/Set drift (however it could arise) degrades to
	// Set order rather than dropping a group.
	reconcileFlushRings();

	let ringIndex = 0;
	let ringPos = 0;

	while (ringIndex < MAX_FLUSH_RINGS) {
		// Advance to the next ring that still has members.
		while (
			ringIndex < MAX_FLUSH_RINGS &&
			ringPos >= _flushRings[ringIndex]!.length
		) {
			ringIndex++;
			ringPos = 0;
		}

		if (ringIndex >= MAX_FLUSH_RINGS) {
			break;
		}

		const ring = _flushRings[ringIndex]!;
		const group = ring[ringPos]!;

		if (processedCount !== 0 && performance.now() >= deadline) {
			budgetExhausted = true;
			break;
		}

		// Checked BEFORE processing so the group stays queued. Note this
		// measures the PREVIOUS groups' uploads — the group about to be
		// processed is intentionally allowed to overshoot once, which is what
		// keeps progress guaranteed for oversized single groups.
		if (
			processedCount !== 0 &&
			maxGpuBytes > 0 &&
			getTotalFaceUploadBytes() - gpuBytesAtEntry >= maxGpuBytes
		) {
			gpuBudgetExhausted = true;
			break;
		}

		/*
		 * Frame-wide allowance. This flush's own cap above bounds ONE flush;
		 * these bound what every OTHER system may also spend in the same frame.
		 * Without them, a reconnect's chunk uploads plus a particle burst plus a
		 * fast-travel remesh can each individually respect their own budget and
		 * still produce a 200 ms frame.
		 *
		 * Charged BEFORE `rebuildGroupData`, which is the point that matters:
		 * nothing has been committed yet, so declining leaves the group dirty
		 * and fully retryable. Deferring after the commit would strand the
		 * group half-updated.
		 *
		 * Skipped for the first group, matching the guarantees above, so an
		 * oversized group can never stall the pipeline forever.
		 */
		if (processedCount !== 0) {
			if (!FRAME_WORK_BUDGET.takeMeshBuild()) {
				frameBudgetExhausted = true;
				break;
			}

			if (!FRAME_WORK_BUDGET.takeUploadBytes(estimateGroupUploadBytes(group))) {
				frameBudgetExhausted = true;
				break;
			}
		}

		// Detach from the ring + authoritative set before rebuilding, so a
		// re-dirty during the rebuild is a clean re-insert (never a revisit in
		// this pass) and a destroyed group cannot be rebuilt. Swap the tail of
		// this ring into ringPos (standard in-place removal); the tail group is
		// already marked inFlushRing, so it stays correctly flagged.
		dirtyGroups.delete(group);
		group.inFlushRing = false;
		group.flushRing = -1;
		{
			const last = ring[ring.length - 1]!;

			if (ringPos !== ring.length - 1) {
				ring[ringPos] = last;
			}

			ring.length = ring.length - 1;
		}

		/*
		 * Ignore groups that were removed or superseded after being queued.
		 * Checking Map identity also handles a newly created group that happens
		 * to reuse the same numeric key.
		 */
		if (!group.dirty || groups.get(group.groupKey) !== group) {
			continue;
		}

		rebuildGroupData(group);

		/*
		 * rebuildGroupData() can deliberately leave a group dirty when its
		 * settled slot extent exceeds the arena limit. It was already pulled
		 * out of `dirtyGroups` above, so defer its re-add to the post-pass
		 * requeue (below) — re-inserting it into the rings mid-pass would
		 * let the pass revisit it (the unbounded retry loop the pass is
		 * structured to avoid). Groups re-dirtied by a rebuild callback take
		 * the same path: markGroupDirty collects them in _requeue while the
		 * pass is active.
		 */
		if (group.dirty) {
			_requeue.push(group);
		} else {
			/*
			 * Counted here because this is the single point every completed group
			 * build passes through, so the counter cannot drift from the work
			 * actually done. Per-CHUNK, matching the chunk-level stage counters,
			 * so the two can be reconciled.
			 */
			noteChunkStage(ChunkPipelineStage.Meshing, group.memberCount);

			notePipelineWork({
				chunksMeshed: group.memberCount,
				facesGenerated:
					group.totalOpaqueFaces +
					group.totalWaterFaces +
					group.totalCutoutFaces,
			});

			_onGroupMeshNeedsRebuild?.(group);
		}

		processedCount++;
	}

	_flushPassActive = false;

	/*
	 * Re-add the groups left dirty by their rebuild (arena-limit) or
	 * re-dirtied by a rebuild callback. Both sources land in `_requeue`
	 * (markGroupDirty defers the ring insert while the pass is active, and
	 * the loop pushes arena-limit groups itself), so this drain is
	 * O(requeued) — NOT O(backlog) — and the common case (clean drain)
	 * costs a single length check. These groups take their turn on the NEXT
	 * flush, which is the normal streaming cadence. The group-Map identity
	 * check skips groups destroyed in the meantime; both Set-add and ring
	 * insert are idempotent, so duplicate queue entries are harmless.
	 */
	for (let i = 0; i < _requeue.length; i++) {
		const g = _requeue[i]!;
		if (g.dirty && groups.get(g.groupKey) === g) {
			dirtyGroups.add(g);
			insertIntoFlushRings(g);
		}
	}
	_requeue.length = 0;

	/*
	 * The Set already contains all unprocessed groups because entries are
	 * removed only immediately before they are processed. It may additionally
	 * contain groups dirtied during rebuild callbacks.
	 */
	if (dirtyGroups.size > 0) {
		if (_requestFlush) {
			_requestFlush();
		} else if (
			(budgetExhausted || gpuBudgetExhausted || frameBudgetExhausted) &&
			!_mergedFlushRafScheduled
		) {
			_mergedFlushRafScheduled = true;

			setTimeout(() => {
				_mergedFlushRafScheduled = false;
				flushDirtyMergedGroups(maxBudgetMs, maxGpuBytes);
			}, 0);
		}
	}

	const elapsed = performance.now() - startedAt;
	_lastMergedFlushMs = elapsed;
	_lastMergedFlushGpuBytes = getTotalFaceUploadBytes() - gpuBytesAtEntry;
	_lastMergedFlushExhausted =
		budgetExhausted || gpuBudgetExhausted || frameBudgetExhausted;
	_mergedFlushTotalMs += elapsed;
	_mergedFlushCount++;
	// Charge the upload work to the shared millisecond pool. The count and byte
	// reservations above already gate admission; this makes the flush's actual
	// cost visible to the other subsystems that share the frame, which is what
	// bounds the SUM rather than each part.
	FRAME_WORK_BUDGET.record(FrameWorkKind.Meshing, elapsed);

	// Deterministic flush of coalesced indirect-argument writes (the
	// microtask fallback covers writes from other call sites).
	flushIndirectArgs();
}

export function disposeAll(): void {
	for (const group of groups.values()) {
		if (group.opaqueMeshRef) {
			disposeGroupMesh(group.opaqueMeshRef);
			group.opaqueMeshRef = null;
		}

		if (group.waterMeshRef) {
			disposeGroupMesh(group.waterMeshRef);
			group.waterMeshRef = null;
		}

		if (group.cutoutMeshRef) {
			disposeGroupMesh(group.cutoutMeshRef);
			group.cutoutMeshRef = null;
		}

		releasePooledU8(group.opaqueData);
		releasePooledU8(group.waterData);
		releasePooledU8(group.cutoutData);

		releaseSlotLayerState(group.opaqueSlots);
		releaseSlotLayerState(group.waterSlots);
		releaseSlotLayerState(group.cutoutSlots);

		group.cachedOpaque = null;
		group.cachedWater = null;
		group.cachedCutout = null;

		group.opaqueVertexData = null;
		group.waterVertexData = null;
		group.cutoutVertexData = null;

		group.opaqueData = null;
		group.waterData = null;
		group.cutoutData = null;

		group.opaqueCapacityFaces = 0;
		group.waterCapacityFaces = 0;
		group.cutoutCapacityFaces = 0;

		clearMemberTable(group);
	}

	groups.clear();
	dirtyGroups.clear();
	octreeClear();
	_allGroupsReuse.length = 0;

	/*
	 * The distance rings are a scheduling overlay on the (now empty) dirty
	 * set — drop them too so a rebuilt world starts with no stale markers.
	 */
	for (let r = 0; r < MAX_FLUSH_RINGS; r++) {
		_flushRings[r]!.length = 0;
	}

	/*
	 * Reset-and-reuse teardown (reached from disposeSharedResources), so the
	 * scheduler and diagnostic state go back to their initial values too —
	 * otherwise a rebuilt world inherits the previous session's timings.
	 *
	 * `_requestFlush` and `_onGroupMeshNeedsRebuild` are deliberately kept:
	 * both are registered exactly once for the process lifetime (pool
	 * constructor and ChunkMesher module load) and nothing re-registers them,
	 * so clearing them here would permanently stop merged groups from
	 * rebuilding or ever being rebuilt into meshes.
	 */
	_topologyChangedSinceSweep = false;
	_mergedFlushRafScheduled = false;

	/*
	 * Drop the lazily-built capacity ladder so a rebuilt world (which may run
	 * on a different device with a different storage-binding limit) rebuilds
	 * it from the correct maxFacesPerArena instead of the previous session's.
	 * The flush-ring camera is reset the same way — it is -1/"unknown" again
	 * until the culler reports a real position, and the first real flush
	 * reconciles the rings around it.
	 */
	_capacityLadder = null;
	_camGroupX = -1;
	_camGroupY = -1;
	_camGroupZ = -1;

	_lastMergedFlushMs = 0;
	_mergedFlushTotalMs = 0;
	_mergedFlushCount = 0;
	_lastMergedFlushGpuBytes = 0;
	_lastMergedFlushExhausted = false;

	_statMembersSeen = 0;
	_statCopiesPerformed = 0;
	_statDirtyFacesFlush = 0;
	_statWasteFacesMax = 0;
	_statFullExtentUploads = 0;
}

// ---------------------------------------------------------------------------
// Internal: rebuild combined vertex data
// ---------------------------------------------------------------------------

// Growth now WHOLESALE-COPIES the old buffers (`.set`) instead of handing back
// fresh zeroed arrays: slot contents stay valid, so no member invalidation and
// no mass recopy on the next pass. The slack above the slot extent is harmless
// — vertex data is exposed as a subarray limited to the slot extent, so the
// mesh's face count only changes when slots are acquired.

// Engine perf: single cold-path grow helper (explicit branches keep field
// access monomorphic; only runs on capacity grow, never in per-frame hot path).
function ensureLayerMergedCapacity(
	group: MergedMeshGroup,
	kind: 0 | 1 | 2,
	faceCount: number,
	maximumFaces: number,
): void {
	const capacity =
		kind === 0
			? group.opaqueCapacityFaces
			: kind === 1
				? group.waterCapacityFaces
				: group.cutoutCapacityFaces;
	if (capacity >= faceCount) return;

	/*
	 * Grow to a capacity class (see the ladder above). The class is always >=
	 * faceCount and <= the arena limit, so no extra clamp is needed. Snapping
	 * to the class (instead of exact/doubling) is what lets released buffers
	 * be reused by other groups' buffers of the same class.
	 */
	const newCapacity = Math.min(capacityClassFor(faceCount), maximumFaces);

	if (newCapacity <= capacity) return;

	const next = allocPooledU8(newCapacity * FACE_BYTES);
	const previous =
		kind === 0
			? group.opaqueData
			: kind === 1
				? group.waterData
				: group.cutoutData;

	if (previous) {
		next.set(previous);
		releasePooledU8(previous);
	}

	if (kind === 0) {
		group.opaqueData = next;
		group.opaqueCapacityFaces = newCapacity;
	} else if (kind === 1) {
		group.waterData = next;
		group.waterCapacityFaces = newCapacity;
	} else {
		group.cutoutData = next;
		group.cutoutCapacityFaces = newCapacity;
	}
}

/**
 * Returns a cached Uint32 word view over a layer buffer, allocating one only
 * when the backing array changed since the last call (see the cache fields on
 * MergedMeshGroup for the invalidation contract).
 */
function getLayerWordView(
	group: MergedMeshGroup,
	kind: 0 | 1 | 2,
	data: Uint8Array,
): Uint32Array {
	if (kind === 0) {
		if (group.opaqueWordViewSrc === data) {
			return group.opaqueWordView!;
		}
		const view = new Uint32Array(
			data.buffer,
			data.byteOffset,
			data.byteLength >>> 2,
		);
		group.opaqueWordView = view;
		group.opaqueWordViewSrc = data;
		return view;
	}

	if (kind === 1) {
		if (group.waterWordViewSrc === data) {
			return group.waterWordView!;
		}
		const view = new Uint32Array(
			data.buffer,
			data.byteOffset,
			data.byteLength >>> 2,
		);
		group.waterWordView = view;
		group.waterWordViewSrc = data;
		return view;
	}

	if (group.cutoutWordViewSrc === data) {
		return group.cutoutWordView!;
	}

	const view = new Uint32Array(
		data.buffer,
		data.byteOffset,
		data.byteLength >>> 2,
	);
	group.cutoutWordView = view;
	group.cutoutWordViewSrc = data;
	return view;
}

// Engine optimization: Inlined Meshkind enum switch to reduce branching in the hot path
function getValidatedFaceCount(
	data: MeshData | null,
	chunkId: number,
	lod: number,
	kindName: string,
): number {
	if (!data) return 0;
	const raw = data.faceCount;
	const byteLen = data.faceData.byteLength;
	if (Number.isInteger(raw) && raw >= 0 && raw * FACE_BYTES === byteLen) {
		return raw;
	}
	const derived = Math.floor(byteLen / FACE_BYTES);
	console.warn(
		`[MergedMeshManager] chunk #${chunkId} (lod ${lod}) ${kindName} faceCount (${raw}) inconsistent with buffer length (${byteLen} bytes) — using ${derived} instead.`,
	);
	return derived;
}

// ---------------------------------------------------------------------------
// Allocation-light shrinking
// ---------------------------------------------------------------------------

function shrinkGroupLayer(
	group: MergedMeshGroup,
	kind: 0 | 1 | 2,
	extentFaces: number,
): void {
	let data: Uint8Array | null;
	let capacityFaces: number;

	if (kind === 0) {
		data = group.opaqueData;
		capacityFaces = group.opaqueCapacityFaces;
	} else if (kind === 1) {
		data = group.waterData;
		capacityFaces = group.waterCapacityFaces;
	} else {
		data = group.cutoutData;
		capacityFaces = group.cutoutCapacityFaces;
	}

	if (
		!data ||
		capacityFaces < LAYER_SHRINK_MIN_CAPACITY_FACES ||
		extentFaces > capacityFaces ||
		extentFaces * 4 > capacityFaces
	) {
		return;
	}

	/*
	 * Shrink to the smallest capacity class that keeps ~2x headroom over the
	 * extent (the same ratio the growth guard uses: extent * 4 > capacity means
	 * the extent fell below 1/4 of the buffer, so 2x extent fits one class or
	 * fewer below the current one). Landing on a class, not an arbitrary size,
	 * is what makes the shrunk buffer pool-compatible with other groups.
	 */
	const newCapacity = Math.max(
		CAPACITY_MIN_FACES,
		capacityClassFor(extentFaces * 2),
	);

	if (newCapacity >= capacityFaces) return;

	const byteLength = newCapacity * FACE_BYTES;
	const next = allocPooledU8(byteLength);

	copyPrefix(next, data, byteLength);
	releasePooledU8(data);

	if (kind === 0) {
		group.opaqueData = next;
		group.opaqueCapacityFaces = newCapacity;
	} else if (kind === 1) {
		group.waterData = next;
		group.waterCapacityFaces = newCapacity;
	} else {
		group.cutoutData = next;
		group.cutoutCapacityFaces = newCapacity;
	}
}

/**
 * Smallest backing array worth handing back when a layer falls empty.
 *
 * Water and cutout geometry flickers constantly (tide, wave height, foliage
 * distance culling), so releasing unconditionally would churn the Uint8 pool
 * on every blip. Below this size the retention is cheap and the churn is not.
 */
const EMPTY_LAYER_RELEASE_MIN_CAPACITY_FACES = 2048;

/**
 * Drops the backing array of a layer that has no faces left.
 *
 * `shrinkGroupLayer` bottoms out at 256 faces, so a layer that emptied out
 * still held its allocation forever. Releasing it here returns the memory to
 * the pool and clears the vertex-data view, which makes the rebuild callback
 * dispose the now-empty mesh (it keys off `cached*` being null).
 *
 * Safe to re-acquire later: `ensureLayerMergedCapacity` allocates afresh and
 * `exposeLayerData` builds a new view when `*VertexData` is null.
 */
function releaseEmptyGroupLayer(group: MergedMeshGroup, kind: 0 | 1 | 2): void {
	if (kind === 0) {
		if (
			group.opaqueSlots.appendedFaces !== 0 ||
			group.opaqueCapacityFaces < EMPTY_LAYER_RELEASE_MIN_CAPACITY_FACES
		) {
			return;
		}

		releasePooledU8(group.opaqueData);
		group.opaqueData = null;
		group.opaqueCapacityFaces = 0;
		group.opaqueVertexData = null;
		group.cachedOpaque = null;
		return;
	}

	if (kind === 1) {
		if (
			group.waterSlots.appendedFaces !== 0 ||
			group.waterCapacityFaces < EMPTY_LAYER_RELEASE_MIN_CAPACITY_FACES
		) {
			return;
		}

		releasePooledU8(group.waterData);
		group.waterData = null;
		group.waterCapacityFaces = 0;
		group.waterVertexData = null;
		group.cachedWater = null;
		return;
	}

	if (
		group.cutoutSlots.appendedFaces !== 0 ||
		group.cutoutCapacityFaces < EMPTY_LAYER_RELEASE_MIN_CAPACITY_FACES
	) {
		return;
	}

	releasePooledU8(group.cutoutData);
	group.cutoutData = null;
	group.cutoutCapacityFaces = 0;
	group.cutoutVertexData = null;
	group.cachedCutout = null;
}

function maybeShrinkGroupLayers(group: MergedMeshGroup): void {
	shrinkGroupLayer(group, 0, group.opaqueSlots.appendedFaces);
	shrinkGroupLayer(group, 1, group.waterSlots.appendedFaces);
	shrinkGroupLayer(group, 2, group.cutoutSlots.appendedFaces);
}

// ---------------------------------------------------------------------------
// Vertex-data view reuse
// ---------------------------------------------------------------------------

function exposeLayerData(
	vertexData: MergedVertexData | null,
	backing: Uint8Array,
	faceCount: number,
): MergedVertexData {
	const byteLength = faceCount * FACE_BYTES;

	if (!vertexData) {
		return {
			faceData: backing.subarray(0, byteLength),
			faceCount,
		};
	}

	const current = vertexData.faceData;

	if (
		current.buffer !== backing.buffer ||
		current.byteOffset !== backing.byteOffset ||
		current.byteLength !== byteLength
	) {
		vertexData.faceData = backing.subarray(0, byteLength);
	}

	vertexData.faceCount = faceCount;
	return vertexData;
}

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

function newSlotLayerState(): SlotLayerState {
	return { holes: [], released: [], appendedFaces: 0 };
}

function rebuildGroupData(group: MergedMeshGroup): void {
	/*
	 * The member table is a fixed 64-slot array keyed by localIndex (the chunk's
	 * position in the cell). Every loop below iterates the SAME index space, so
	 * the face-count scratch arrays (also sized 64) can be indexed by `i`
	 * directly — no separate membersArray and no per-loop compaction.
	 */
	const members = group.members;

	_statMembersSeen += group.memberCount;

	const opaqueRanges = takeDirtyRanges(group, 0);

	const waterRanges = takeDirtyRanges(group, 1);

	const cutoutRanges = takeDirtyRanges(group, 2);

	let totalOpaque = 0;
	let totalWater = 0;
	let totalCutout = 0;

	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const member = members[i]!;

		if (member === null) continue;

		const lod = member.chunk.lodLevel ?? 0;

		const opaqueCount = getValidatedFaceCount(
			member.opaqueData,
			member.chunkId,
			lod,
			"opaque",
		);
		const waterCount = getValidatedFaceCount(
			member.waterData,
			member.chunkId,
			lod,
			"water",
		);
		const cutoutCount = getValidatedFaceCount(
			member.cutoutData,
			member.chunkId,
			lod,
			"cutout",
		);

		_opaqueFaceCounts[i] = opaqueCount;
		_waterFaceCounts[i] = waterCount;
		_cutoutFaceCounts[i] = cutoutCount;

		totalOpaque += opaqueCount;
		totalWater += waterCount;
		totalCutout += cutoutCount;
	}

	group.totalOpaqueFaces = totalOpaque;
	group.totalWaterFaces = totalWater;
	group.totalCutoutFaces = totalCutout;

	const opaqueState = group.opaqueSlots;
	const waterState = group.waterSlots;
	const cutoutState = group.cutoutSlots;
	const maximumFaces = maxFacesPerArena();

	if (
		totalOpaque > maximumFaces ||
		totalWater > maximumFaces ||
		totalCutout > maximumFaces ||
		opaqueState.appendedFaces > maximumFaces ||
		waterState.appendedFaces > maximumFaces ||
		cutoutState.appendedFaces > maximumFaces
	) {
		console.warn(
			`[MergedMeshManager] group (${group.gridX}, ${group.gridY}, ` +
				`${group.gridZ}) lod bucket ${group.lodBucket} exceeds the ` +
				`per-mesh arena limit (opaque ${totalOpaque}/` +
				`${opaqueState.appendedFaces}, water ${totalWater}/` +
				`${waterState.appendedFaces}, cutout ${totalCutout}/` +
				`${cutoutState.appendedFaces}, max ${maximumFaces} faces).`,
		);

		group.dirty = false;
		return;
	}

	const opaqueWaste = slotWasteFaces(opaqueState);
	const waterWaste = slotWasteFaces(waterState);
	const cutoutWaste = slotWasteFaces(cutoutState);
	const totalWaste = opaqueWaste + waterWaste + cutoutWaste;

	if (totalWaste > _statWasteFacesMax) {
		_statWasteFacesMax = totalWaste;
	}

	/*
	 * Only compaction forces a whole-layer (full-extent) upload. A layer that
	 * is compacted has its contents reset to zero and every member re-acquired,
	 * so the entire extent genuinely changed. Every other change — a member
	 * moving slot (a face count crossing a boundary) or the high-water mark
	 * shifting as chunks stream in/out — is covered by the per-member slot
	 * ranges and the released-slot zero-fills pushed below, so it stays a
	 * ranged upload. That is the common case and used to force a full rewrite.
	 */
	let opaqueCompaction = false;
	let waterCompaction = false;
	let cutoutCompaction = false;

	if (
		opaqueState.appendedFaces > 0 &&
		opaqueWaste > COMPACT_MIN_WASTE_FACES &&
		opaqueWaste * 2 > opaqueState.appendedFaces
	) {
		clearSlotHoleArray(opaqueState.holes);
		clearSlotHoleArray(opaqueState.released);
		opaqueState.appendedFaces = 0;
		opaqueCompaction = true;

		group.opaqueData?.fill(0);

		for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
			const member = members[i]!;

			if (member === null) continue;

			member.slotOpaqueOffset = 0;
			member.slotOpaqueFaces = 0;
		}
	}

	if (
		waterState.appendedFaces > 0 &&
		waterWaste > COMPACT_MIN_WASTE_FACES &&
		waterWaste * 2 > waterState.appendedFaces
	) {
		clearSlotHoleArray(waterState.holes);
		clearSlotHoleArray(waterState.released);
		waterState.appendedFaces = 0;
		waterCompaction = true;

		group.waterData?.fill(0);

		for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
			const member = members[i]!;

			if (member === null) continue;

			member.slotWaterOffset = 0;
			member.slotWaterFaces = 0;
		}
	}

	if (
		cutoutState.appendedFaces > 0 &&
		cutoutWaste > COMPACT_MIN_WASTE_FACES &&
		cutoutWaste * 2 > cutoutState.appendedFaces
	) {
		clearSlotHoleArray(cutoutState.holes);
		clearSlotHoleArray(cutoutState.released);
		cutoutState.appendedFaces = 0;
		cutoutCompaction = true;

		group.cutoutData?.fill(0);

		for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
			const member = members[i]!;

			if (member === null) continue;

			member.slotCutoutOffset = 0;
			member.slotCutoutFaces = 0;
		}
	}

	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const member = members[i]!;

		if (member === null) continue;

		const opaqueCount = _opaqueFaceCounts[i];

		if (opaqueCount === 0) {
			if (member.slotOpaqueFaces > 0) {
				pushReleasedSlot(
					opaqueState,
					member.slotOpaqueOffset,
					member.slotOpaqueFaces,
				);

				member.slotOpaqueOffset = 0;
				member.slotOpaqueFaces = 0;
			}
		} else {
			const wantedFaces = slotClassFor(opaqueCount, maximumFaces);
			// Hysteresis: keep the current slot unless it is too small or
			// grossly oversized (>2x the needed class). A face count wiggling
			// within a class no longer frees + re-acquires the slot, which is
			// what used to force a whole-layer full upload on every edit.
			if (
				member.slotOpaqueFaces < wantedFaces ||
				member.slotOpaqueFaces > wantedFaces * 2
			) {
				pushReleasedSlot(
					opaqueState,
					member.slotOpaqueOffset,
					member.slotOpaqueFaces,
				);

				acquireSlotInto(opaqueState, wantedFaces, _slotResult);

				member.slotOpaqueOffset = _slotResult.offset;
				member.slotOpaqueFaces = _slotResult.faces;
			}
		}

		const waterCount = _waterFaceCounts[i];

		if (waterCount === 0) {
			if (member.slotWaterFaces > 0) {
				pushReleasedSlot(
					waterState,
					member.slotWaterOffset,
					member.slotWaterFaces,
				);

				member.slotWaterOffset = 0;
				member.slotWaterFaces = 0;
			}
		} else {
			const wantedFaces = slotClassFor(waterCount, maximumFaces);
			// Hysteresis (see opaque above): keep the slot unless it is too
			// small or grossly oversized, so a small face-count wiggle does not
			// churn the slot and force a whole-layer rewrite.
			if (
				member.slotWaterFaces < wantedFaces ||
				member.slotWaterFaces > wantedFaces * 2
			) {
				pushReleasedSlot(
					waterState,
					member.slotWaterOffset,
					member.slotWaterFaces,
				);

				acquireSlotInto(waterState, wantedFaces, _slotResult);

				member.slotWaterOffset = _slotResult.offset;
				member.slotWaterFaces = _slotResult.faces;
			}
		}

		const cutoutCount = _cutoutFaceCounts[i];

		if (cutoutCount === 0) {
			if (member.slotCutoutFaces > 0) {
				pushReleasedSlot(
					cutoutState,
					member.slotCutoutOffset,
					member.slotCutoutFaces,
				);

				member.slotCutoutOffset = 0;
				member.slotCutoutFaces = 0;
			}
		} else {
			const wantedFaces = slotClassFor(cutoutCount, maximumFaces);
			// Hysteresis (see opaque above).
			if (
				member.slotCutoutFaces < wantedFaces ||
				member.slotCutoutFaces > wantedFaces * 2
			) {
				pushReleasedSlot(
					cutoutState,
					member.slotCutoutOffset,
					member.slotCutoutFaces,
				);

				acquireSlotInto(cutoutState, wantedFaces, _slotResult);

				member.slotCutoutOffset = _slotResult.offset;
				member.slotCutoutFaces = _slotResult.faces;
			}
		}
	}

	/*
	 * This check must happen after slot acquisition because padding, not just
	 * actual face totals, determines backing-array size.
	 */
	if (!validateSettledSlotExtents(group, maximumFaces)) {
		/*
		 * Keep the group dirty so a higher-level fallback or arena resizing
		 * policy can retry it. Marking it clean here would silently freeze the
		 * previous mesh contents.
		 */
		group.dirty = true;
		return;
	}

	if (opaqueState.appendedFaces > 0) {
		ensureLayerMergedCapacity(
			group,
			0,
			opaqueState.appendedFaces,
			maximumFaces,
		);
	} else {
		group.cachedOpaque = null;
	}

	/*
	 * A released slot is zero-filled in place (it is now a hole the merged draw
	 * still reads), so its extent must be uploaded. Push it as a ranged dirty
	 * range here rather than forcing a whole-layer rewrite — this is the hole
	 * a slot shuffle / streaming out leaves behind.
	 */
	while (opaqueState.released.length > 0 && group.opaqueData) {
		const released = opaqueState.released.pop()!;
		const begin = released.offset * FACE_BYTES;
		const end = begin + released.faces * FACE_BYTES;

		group.opaqueData.fill(0, begin, end);
		pushDirtyRange(opaqueRanges, released.offset, released.faces);
		insertOwnedSlotHole(opaqueState, released);
	}

	trimTrailingSlotHoles(opaqueState);

	if (waterState.appendedFaces > 0) {
		ensureLayerMergedCapacity(group, 1, waterState.appendedFaces, maximumFaces);
	} else {
		group.cachedWater = null;
	}

	// Released (now-hole) water slots are zero-filled in place, so upload them
	// as ranged dirty ranges (see opaque above).
	while (waterState.released.length > 0 && group.waterData) {
		const released = waterState.released.pop()!;
		const begin = released.offset * FACE_BYTES;
		const end = begin + released.faces * FACE_BYTES;

		group.waterData.fill(0, begin, end);
		pushDirtyRange(waterRanges, released.offset, released.faces);
		insertOwnedSlotHole(waterState, released);
	}

	trimTrailingSlotHoles(waterState);

	if (cutoutState.appendedFaces > 0) {
		ensureLayerMergedCapacity(
			group,
			2,
			cutoutState.appendedFaces,
			maximumFaces,
		);
	} else {
		group.cachedCutout = null;
	}

	// Released (now-hole) cutout slots are zero-filled in place, so upload
	// them as ranged dirty ranges (see opaque above).
	while (cutoutState.released.length > 0 && group.cutoutData) {
		const released = cutoutState.released.pop()!;
		const begin = released.offset * FACE_BYTES;
		const end = begin + released.faces * FACE_BYTES;

		group.cutoutData.fill(0, begin, end);
		pushDirtyRange(cutoutRanges, released.offset, released.faces);
		insertOwnedSlotHole(cutoutState, released);
	}

	trimTrailingSlotHoles(cutoutState);

	/*
	 * The trailing trims above can push each layer's extent below ranges that
	 * were pushed moments ago (the drained released slot's own zero-fill is the
	 * obvious one). Those ranges describe faces the merged draw no longer
	 * covers, so drop them — otherwise they upload bytes the mesh does not draw
	 * and inflate the per-flush range-call count the HUD reports.
	 *
	 * Safe to run exactly here: `acquireSlotInto` is the only mutator of
	 * `appendedFaces` and it ran above, so every range pushed after this point
	 * (per-member slot ranges, compaction full-extent ranges) is already in
	 * bounds and needs no clipping.
	 */
	clipDirtyRanges(opaqueRanges, opaqueState.appendedFaces);
	clipDirtyRanges(waterRanges, waterState.appendedFaces);
	clipDirtyRanges(cutoutRanges, cutoutState.appendedFaces);

	const opaqueData = group.opaqueData;
	const waterData = group.waterData;
	const cutoutData = group.cutoutData;

	let opaqueWords: Uint32Array | null = null;
	let waterWords: Uint32Array | null = null;
	let cutoutWords: Uint32Array | null = null;

	for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
		const member = members[i]!;

		if (member === null) continue;

		// The table is keyed by localIndex, so the slot index IS the chunk's
		// local position — use it directly for the mask instead of a field read.
		const chunkMask = IS_LITTLE_ENDIAN ? i * 0x1000000 : i;

		const opaque = member.opaqueData;
		const opaqueFaceCount = _opaqueFaceCounts[i];

		if (
			opaqueData &&
			opaque &&
			opaqueFaceCount > 0 &&
			member.slotOpaqueFaces > 0
		) {
			const byteOffset = member.slotOpaqueOffset * FACE_BYTES;

			copyFaceBytes(
				opaqueData,
				opaque.faceData,
				opaqueFaceCount * FACE_BYTES,
				byteOffset,
			);

			/*
			 * The merged draw renders the WHOLE slot extent (content plus the
			 * slack faces up to slotOpaqueFaces), and that slack must read as a
			 * degenerate zero record. Zero it here: it can be stale both when
			 * the slot moved/grew (fresh bytes may still hold the previous
			 * occupant's faces) and when the member shrank within its slot
			 * (the tail is the old content).
			 */
			if (opaqueFaceCount < member.slotOpaqueFaces) {
				const slackStart = (byteOffset + opaqueFaceCount * FACE_BYTES) >>> 0;
				opaqueData.fill(
					0,
					slackStart,
					byteOffset + member.slotOpaqueFaces * FACE_BYTES,
				);
			}

			if (i !== 0) {
				opaqueWords = getLayerWordView(group, 0, opaqueData);

				let wordIndex = (byteOffset >>> 2) + 2;
				const wordEnd = wordIndex + opaqueFaceCount * FACE_WORDS;

				for (; wordIndex < wordEnd; wordIndex += FACE_WORDS) {
					opaqueWords[wordIndex] |= chunkMask;
				}
			}

			_statCopiesPerformed++;

			/*
			 * Upload the member's WHOLE slot extent (content + zeroed slack)
			 * as a ranged dirty range — not the whole layer. This is correct
			 * whether the slot moved or the member edited in place, and it
			 * keeps the upload bounded to one slot instead of the full layer.
			 * Compaction already marks the whole extent dirty, so skip it.
			 */
			if (!opaqueCompaction) {
				pushDirtyRange(
					opaqueRanges,
					member.slotOpaqueOffset,
					member.slotOpaqueFaces,
				);
			}
		}

		const water = member.waterData;
		const waterFaceCount = _waterFaceCounts[i];

		if (waterData && water && waterFaceCount > 0 && member.slotWaterFaces > 0) {
			const byteOffset = member.slotWaterOffset * FACE_BYTES;

			copyFaceBytes(
				waterData,
				water.faceData,
				waterFaceCount * FACE_BYTES,
				byteOffset,
			);

			// Zero the slot slack so the full slot extent reads as degenerate
			// (see opaque above).
			if (waterFaceCount < member.slotWaterFaces) {
				const slackStart = (byteOffset + waterFaceCount * FACE_BYTES) >>> 0;
				waterData.fill(
					0,
					slackStart,
					byteOffset + member.slotWaterFaces * FACE_BYTES,
				);
			}

			if (i !== 0) {
				waterWords = getLayerWordView(group, 1, waterData);

				let wordIndex = (byteOffset >>> 2) + 2;
				const wordEnd = wordIndex + waterFaceCount * FACE_WORDS;

				for (; wordIndex < wordEnd; wordIndex += FACE_WORDS) {
					waterWords[wordIndex] |= chunkMask;
				}
			}

			_statCopiesPerformed++;

			if (!waterCompaction) {
				pushDirtyRange(
					waterRanges,
					member.slotWaterOffset,
					member.slotWaterFaces,
				);
			}
		}

		const cutout = member.cutoutData;
		const cutoutFaceCount = _cutoutFaceCounts[i];

		if (
			cutoutData &&
			cutout &&
			cutoutFaceCount > 0 &&
			member.slotCutoutFaces > 0
		) {
			const byteOffset = member.slotCutoutOffset * FACE_BYTES;

			copyFaceBytes(
				cutoutData,
				cutout.faceData,
				cutoutFaceCount * FACE_BYTES,
				byteOffset,
			);

			// Zero the slot slack so the full slot extent reads as degenerate
			// (see opaque above).
			if (cutoutFaceCount < member.slotCutoutFaces) {
				const slackStart = (byteOffset + cutoutFaceCount * FACE_BYTES) >>> 0;
				cutoutData.fill(
					0,
					slackStart,
					byteOffset + member.slotCutoutFaces * FACE_BYTES,
				);
			}

			if (i !== 0) {
				cutoutWords = getLayerWordView(group, 2, cutoutData);

				let wordIndex = (byteOffset >>> 2) + 2;
				const wordEnd = wordIndex + cutoutFaceCount * FACE_WORDS;

				for (; wordIndex < wordEnd; wordIndex += FACE_WORDS) {
					cutoutWords[wordIndex] |= chunkMask;
				}
			}

			_statCopiesPerformed++;

			if (!cutoutCompaction) {
				pushDirtyRange(
					cutoutRanges,
					member.slotCutoutOffset,
					member.slotCutoutFaces,
				);
			}
		}
	}

	/*
	 * A full-extent rewrite is only required when a layer was compacted (its
	 * whole contents were reset and every member re-acquired). Slot shuffles
	 * and extent changes are fully covered by the per-member slot ranges and
	 * the released-slot zero-fills above, so they no longer reach here.
	 */
	if (opaqueCompaction && opaqueState.appendedFaces > 0) {
		pushFullDirtyRange(opaqueRanges, 0, opaqueState.appendedFaces);
	}

	if (waterCompaction && waterState.appendedFaces > 0) {
		pushFullDirtyRange(waterRanges, 0, waterState.appendedFaces);
	}

	if (cutoutCompaction && cutoutState.appendedFaces > 0) {
		pushFullDirtyRange(cutoutRanges, 0, cutoutState.appendedFaces);
	}

	maybeShrinkGroupLayers(group);

	/*
	 * Runs after the shrink pass so an emptied layer is released outright
	 * instead of being reallocated down to the 256-face shrink floor first.
	 */
	releaseEmptyGroupLayer(group, 0);
	releaseEmptyGroupLayer(group, 1);
	releaseEmptyGroupLayer(group, 2);

	const finalOpaqueData = group.opaqueData;
	const finalWaterData = group.waterData;
	const finalCutoutData = group.cutoutData;

	if (opaqueState.appendedFaces > 0 && finalOpaqueData) {
		const vertexData = exposeLayerData(
			group.opaqueVertexData,
			finalOpaqueData,
			opaqueState.appendedFaces,
		);

		group.opaqueVertexData = vertexData;
		group.cachedOpaque = vertexData;
	} else {
		group.cachedOpaque = null;
	}

	if (waterState.appendedFaces > 0 && finalWaterData) {
		const vertexData = exposeLayerData(
			group.waterVertexData,
			finalWaterData,
			waterState.appendedFaces,
		);

		group.waterVertexData = vertexData;
		group.cachedWater = vertexData;
	} else {
		group.cachedWater = null;
	}

	if (cutoutState.appendedFaces > 0 && finalCutoutData) {
		const vertexData = exposeLayerData(
			group.cutoutVertexData,
			finalCutoutData,
			cutoutState.appendedFaces,
		);

		group.cutoutVertexData = vertexData;
		group.cachedCutout = vertexData;
	} else {
		group.cachedCutout = null;
	}

	group.dirty = false;
}

function clearDiscardedGroup(group: MergedMeshGroup): void {
	clearMemberTable(group);

	group.cachedOpaque = null;
	group.cachedWater = null;
	group.cachedCutout = null;

	group.opaqueVertexData = null;
	group.waterVertexData = null;
	group.cutoutVertexData = null;

	group.opaqueData = null;
	group.waterData = null;
	group.cutoutData = null;

	group.opaqueCapacityFaces = 0;
	group.waterCapacityFaces = 0;
	group.cutoutCapacityFaces = 0;

	group.dirtyOpaqueRanges = null;
	group.dirtyWaterRanges = null;
	group.dirtyCutoutRanges = null;

	group.opaqueMeshRef = null;
	group.waterMeshRef = null;
	group.cutoutMeshRef = null;

	group.dirty = false;
}
