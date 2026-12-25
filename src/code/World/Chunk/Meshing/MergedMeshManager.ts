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

function disposeGroupMesh(mesh: Mesh): void {
	if (!mesh) return;
	disposePackedMesh(mesh);
}


export interface ChunkMemberData {
	chunkId: number;
	chunk: Chunk;
	opaqueData: MeshData | null;
	waterData: MeshData | null;
	cutoutData: MeshData | null;
	localIndex: number;
	slotOpaqueOffset: number;
	slotOpaqueFaces: number;
	slotWaterOffset: number;
	slotWaterFaces: number;
	slotCutoutOffset: number;
	slotCutoutFaces: number;
}

export interface MergedVertexData {
	faceData: Uint8Array;
	faceCount: number;
}

export interface MergedFaceRange {
	start: number;
	count: number;
}

interface SlotHole {
	offset: number;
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

	members: (ChunkMemberData | null)[];
	memberCount: number;

	bfsQueryId: number;

	lastCulled: boolean;

	totalOpaqueFaces: number;
	totalWaterFaces: number;
	totalCutoutFaces: number;
	chunkOffsets: Float32Array;
	cachedOpaque: MergedVertexData | null;
	cachedWater: MergedVertexData | null;
	cachedCutout: MergedVertexData | null;

	opaqueCapacityFaces: number;
	waterCapacityFaces: number;
	cutoutCapacityFaces: number;

	opaqueData: Uint8Array | null;
	waterData: Uint8Array | null;
	cutoutData: Uint8Array | null;

	opaqueVertexData: MergedVertexData | null;
	waterVertexData: MergedVertexData | null;
	cutoutVertexData: MergedVertexData | null;

	dirty: boolean;

	opaqueSlots: SlotLayerState;
	waterSlots: SlotLayerState;
	cutoutSlots: SlotLayerState;

	dirtyOpaqueRanges: MergedFaceRange[] | null;
	dirtyWaterRanges: MergedFaceRange[] | null;
	dirtyCutoutRanges: MergedFaceRange[] | null;

	opaqueWordView: Uint32Array | null;
	opaqueWordViewSrc: Uint8Array | null;
	waterWordView: Uint32Array | null;
	waterWordViewSrc: Uint8Array | null;
	cutoutWordView: Uint32Array | null;
	cutoutWordViewSrc: Uint8Array | null;

	inFlushRing: boolean;
	flushRing: number;

	opaqueMeshRef: any | null;
	waterMeshRef: any | null;
	cutoutMeshRef: any | null;

	oceanFloorBand?: boolean;
}

export class MergedMeshMeta {
	chunkOffsets: Float32Array | null = null;
	chunkOffsetsArray: number[] | null = null;
	isMerged = true;
	__lodLevel = 0;
}


const GROUP_SIZE = 4;
const MAX_GROUP_MEMBERS = GROUP_SIZE * GROUP_SIZE * GROUP_SIZE;

const groups = new Map<number, MergedMeshGroup>();
const dirtyGroups = new Set<MergedMeshGroup>();

let _topologyChangedSinceSweep = false;

export function consumeTopologyChanged(): boolean {
	const changed = _topologyChangedSinceSweep;
	_topologyChangedSinceSweep = false;
	return changed;
}

function noteTopologyChanged(): void {
	_topologyChangedSinceSweep = true;
}

const MAX_FLUSH_RINGS = 64;
const _flushRings: MergedMeshGroup[][] = new Array(MAX_FLUSH_RINGS);
for (let _ringInit = 0; _ringInit < MAX_FLUSH_RINGS; _ringInit++) {
	_flushRings[_ringInit] = [];
}

let _camGroupX = -1;
let _camGroupY = -1;
let _camGroupZ = -1;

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

	return false;
}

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


const FACE_BYTES = 12;
const FACE_WORDS = 3;
const MIN_SLOT_FACES = 32;
const COMPACT_MIN_WASTE_FACES = 1024;
const LAYER_SHRINK_MIN_CAPACITY_FACES = 2048;

const CAPACITY_MIN_FACES = 256;
const CAPACITY_GROWTH = 1.25;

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

const _slotResult: SlotResult = { offset: 0, faces: 0 };

interface SlotResult {
	offset: number;
	faces: number;
}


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


const _memberDataPool: ChunkMemberData[] = [];
const MAX_POOLED_MEMBER_DATA = 1024;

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

function slotWasteFaces(st: SlotLayerState): number {
	let sum = 0;
	for (let i = 0; i < st.holes.length; i++) sum += st.holes[i].faces;
	return sum;
}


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

	array.fill(0);
	list.push(array);
	_uint8PoolBytes += bytes;
}


function copyFaceBytes(
	destination: Uint8Array,
	source: Uint8Array,
	byteCount: number,
	destinationByteOffset: number,
): void {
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


function slotClassFor(count: number, maximumFaces: number): number {
	let size = MIN_SLOT_FACES;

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


const _rangePool: MergedFaceRange[] = [];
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

	if (first === length || ranges[first].start > end + gap) {
		ranges.splice(first, 0, acquireRange(start, count));
		return;
	}

	let mergedStart = start;
	let mergedEnd = end;
	let last = first;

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
	return 4;
}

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

export function getGroupCount(): number {
	return groups.size;
}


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
		noteTopologyChanged();
	}

	const localIndex = getLocalIndex(chunk.chunkX, chunk.chunkY, chunk.chunkZ);

	const existing = group.members[localIndex]!;

	if (existing) {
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

		noteTopologyChanged();
		return;
	}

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
let _lastMergedFlushGpuBytes = 0;
let _lastMergedFlushExhausted = false;

let _statMembersSeen = 0;
let _statCopiesPerformed = 0;
let _statDirtyFacesFlush = 0;
let _statWasteFacesMax = 0;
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

const DEFAULT_GPU_UPLOAD_BUDGET_BYTES = 2 * 1024 * 1024;

function estimateGroupUploadBytes(group: MergedMeshGroup): number {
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

	_requeue.length = 0;
	_flushPassActive = true;

	reconcileFlushRings();

	let ringIndex = 0;
	let ringPos = 0;

	while (ringIndex < MAX_FLUSH_RINGS) {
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

		if (
			processedCount !== 0 &&
			maxGpuBytes > 0 &&
			getTotalFaceUploadBytes() - gpuBytesAtEntry >= maxGpuBytes
		) {
			gpuBudgetExhausted = true;
			break;
		}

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

		if (!group.dirty || groups.get(group.groupKey) !== group) {
			continue;
		}

		rebuildGroupData(group);

		if (group.dirty) {
			_requeue.push(group);
		} else {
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

	for (let i = 0; i < _requeue.length; i++) {
		const g = _requeue[i]!;
		if (g.dirty && groups.get(g.groupKey) === g) {
			dirtyGroups.add(g);
			insertIntoFlushRings(g);
		}
	}
	_requeue.length = 0;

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
	FRAME_WORK_BUDGET.record(FrameWorkKind.Meshing, elapsed);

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

	for (let r = 0; r < MAX_FLUSH_RINGS; r++) {
		_flushRings[r]!.length = 0;
	}

	_topologyChangedSinceSweep = false;
	_mergedFlushRafScheduled = false;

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

const EMPTY_LAYER_RELEASE_MIN_CAPACITY_FACES = 2048;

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


function newSlotLayerState(): SlotLayerState {
	return { holes: [], released: [], appendedFaces: 0 };
}

function rebuildGroupData(group: MergedMeshGroup): void {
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

	if (!validateSettledSlotExtents(group, maximumFaces)) {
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

	while (cutoutState.released.length > 0 && group.cutoutData) {
		const released = cutoutState.released.pop()!;
		const begin = released.offset * FACE_BYTES;
		const end = begin + released.faces * FACE_BYTES;

		group.cutoutData.fill(0, begin, end);
		pushDirtyRange(cutoutRanges, released.offset, released.faces);
		insertOwnedSlotHole(cutoutState, released);
	}

	trimTrailingSlotHoles(cutoutState);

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
