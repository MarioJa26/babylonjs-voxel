/**
 * GPU face-decoding mesh layer (indirect-draw variant).
 *
 * Every chunk face is drawn as one instance of a single shared quad
 * (4 vertices / 6 indices). Packed face data lives in a global storage buffer
 * (faceData) and per-group chunk origins in a second global buffer
 * (chunkOffsets). The vertex shader selects the face with
 * `@builtin(instance_index)` plus a per-mesh face base carried in the
 * position stream (see writeIndirectArgs for why `firstInstance` is not
 * used for this).
 *
 * Each face is 3 u32 words (12 bytes — see QuadBuffer.ts for the bit layout);
 * the per-face local chunk index (0..63) is OR'd into word2 byte 3 during
 * merged-group assembly.
 *
 * Draw arguments live in one shared `drawIndexedIndirect` allocation
 * (`setMeshIndexedIndirect`). The per-draw constants (arena index,
 * chunkOffsets base, face base) ride in a shared params arena addressed by
 * the indirect record's `baseVertex`; the vertex shader reads them as
 * ordinary vertex data. There is no thin-instance metadata buffer.
 *
 * Because `setShaderStorageBuffer` is material-wide, all meshes share ONE
 * arena set.
 */
import {
	addToScene,
	createMeshFromStorageBuffer,
	createStorageBuffer,
	type EngineContext,
	type Mesh,
	onBeforeRender,
	rebuildSceneRenderables,
	removeFromScene,
	type SceneContext,
	type ShaderMaterial,
	type StorageBuffer,
	setMeshIndexedIndirect,
	setShaderStorageBuffer,
	updateStorageBuffer,
} from "@/code/Engine";
import { GPU_RETIREMENT_QUEUE } from "@/code/Lib/GpuRetirementQueue";
import { noteFaceUpload } from "@/code/Lib/PipelineStats";
import {
	ChunkPipelineStage,
	noteChunkStage,
} from "@/code/World/Chunk/Loading/ChunkPipeline";
import { setMeshBaseVisible } from "../../Occlusion/MeshVisibility.js";
import { SETTING_PARAMS } from "../../Settings/SETTINGS_PARAMS";
import type { MergedFaceRange } from "./MergedMeshManager.js";

// Babylon Lite's public type surface omits the device handle this module
// reads for its limits. This local extension describes the real shape.
interface EngineWithDevice extends EngineContext {
	_device: GPUDevice;
}

export const USE_GPU_FACE_DECODING = true;

const MAX_LOCAL = 64; // subchunks per group (GROUP_SIZE^3)
const OFFSETS_PER_GROUP = MAX_LOCAL; // vec4 entries per group block
// log2(OFFSETS_PER_GROUP) — OFFSETS_PER_GROUP (== MAX_LOCAL) must stay a
// power of two for allocOffsetBlock/freeOffsetBlock's shifts below to stay
// equivalent to `* OFFSETS_PER_GROUP` / `/ OFFSETS_PER_GROUP`.
const OFFSETS_PER_GROUP_SHIFT = 6;

const SHARED_QUAD_INDICES = new Uint32Array([0, 2, 1, 0, 3, 2]);

// Indirect draw arguments (WebGPU `drawIndexedIndirect` layout), one record
// per packed mesh: indexCount, instanceCount, firstIndex, baseVertex,
// firstInstance. firstInstance is always zero (see writeIndirectArgs);
// baseVertex addresses the mesh's slot in the shared params arena, and the
// vertex shader selects faces with `faceBase + @builtin(instance_index)`.
const INDIRECT_WORDS_PER_DRAW = 5;
const INDIRECT_BYTES_PER_DRAW = INDIRECT_WORDS_PER_DRAW * 4;

// Position stream layout: four vertices of (arena, offsetBase, faceBase). The vertex
// shader reads the two constants from it (see VertexShaderOptions
// `vertexParams`), which is what lets the draw stay indexed-indirect without a
// thin-instance attribute.
const PARAMS_VERTEX_COUNT = 4;
const PARAMS_VERTEX_FLOATS = 3;
const PARAMS_BYTES = PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS * 4;

// Shared params arena capacity in slots (one slot per mesh, indexed by the
// indirect slot). Sized to cover any realistic live mesh count; meshes
// beyond it fall back to per-mesh buffers.
const PARAMS_SHARED_SLOTS = 1 << 15;

const MAX_FREE_INTERVAL_POOL_SIZE = 4096;

interface FreeInterval {
	base: number;
	count: number;
}

interface PackedMeshState {
	faceArena: number;
	faceBase: number;
	faceCount: number;
	/**
	 * Allocated block size in faces (≥ faceCount; includes slack from
	 * desiredCapacity). The block is freed at this size on realloc/dispose;
	 * shrink keeps it, growth within it updates in place.
	 */
	blockCapacity: number;
	offsetBase: number;

	/**
	 * Four-vertex position stream carrying (arena, offsetBase, faceBase).
	 * Null in shared mode: the stream lives in the shared params buffer at
	 * slot `indirectSlot` (baseVertex = indirectSlot * PARAMS_VERTEX_COUNT).
	 * Non-null only for fallback meshes beyond shared capacity.
	 */
	paramsBuffer: StorageBuffer | null;
	/** Slot in the shared indirect-arguments buffer (also the params slot). */
	indirectSlot: number;

	boundMin?: [number, number, number];
	boundMax?: [number, number, number];

	_compactMoved?: boolean;

	/**
	 * Last revision observed per metadata aspect.
	 *
	 * PERF: `applyMeshMeta` used to re-derive and re-write bounds, material and
	 * position on EVERY update, including the overwhelmingly common same-count
	 * update where none of them had changed. That's 8 unconditional writes plus
	 * a `setMeshBaseVisible` call per flush, for a group whose geometry alone
	 * was updated.
	 *
	 * Separating the aspects matters more than the counters themselves: bounds,
	 * material and position now change independently, so an update can skip any
	 * subset that is genuinely untouched rather than re-deriving all three to
	 * discover that.
	 */
	boundsRevision: number;
	materialRevision: number;
	positionRevision: number;
	offsetRevision: number;
}

const meshState = new Map<Mesh, PackedMeshState>();

// ── Arena state ──────────────────────────────────────────────────────────────
let engineRef: EngineContext | null = null;
let sceneRef: SceneContext | null = null;

// PERF/BUGFIX: Deferred GPU resource disposal. disposeMeshGpu() and
// disposeStorageBuffer() destroy GPU buffers immediately, but the GPU may
// still be rendering with them from a previously-submitted command buffer.
// This causes "buffer used in submit while destroyed" WebGPU validation
// errors, so every retired resource goes through the shared queue, which
// coalesces them behind ONE onGpuWorkDone() fence per frame instead of one
// promise and one fence per resource. Ordering is FIFO within a kind, which
// arena growth depends on: a regrow installs the new buffer before freeing
// the old one, and freeing out of order can strand a buffer still referenced
// by the new mesh.

function scheduleDeferredDisposal(mesh: Mesh): void {
	GPU_RETIREMENT_QUEUE.retireMesh(mesh);
}

// The face data is split across several storage buffers ("arenas"). A single
// GPU storage-buffer BINDING is capped at `maxStorageBufferBindingSize`
// (default 128 MiB ≈ 8.4M faces). To hold more loaded faces than that, we
// allocate additional arenas, each under the cap, and the shader selects the
// right one via a per-instance `arenaIndex`. `faceData0..faceData{N-1}` are
// bound to every packed material.
interface FaceArena {
	cpu: Uint32Array; // faceCount * 3 u32 (vec3<u32> per face)
	buffer: StorageBuffer;
	capacity: number; // in faces
	used: number; // in faces
	free: Array<{ base: number; count: number }>;
	// PERF: running sum of free[].count. Lets allocFaces skip an arena whose
	// holes cannot possibly satisfy a request with one comparison instead of
	// linear-scanning every hole first-fit (O(total holes) after fragmentation).
	// Maintained at every mutation site; merges don't change the sum.
	freeCount: number;
	/** False until the arena's buffer has been bound to all materials. */
	bound: boolean;
}

let faceArenas: FaceArena[] = [];
let maxFaceArenas = 1;

let offsetBuffer: StorageBuffer | null = null;

// Recycles {base,count} nodes discarded by merges instead of allocating a
// fresh literal on every freeFaces() call. Under steady-state churn (roughly
// as many merges as frees) the pool stays warm and converges to near-zero
// allocation for unload bursts.
const _freeIntervalPool: FreeInterval[] = [];

function acquireInterval(base: number, count: number): FreeInterval {
	const last = _freeIntervalPool.length - 1;

	if (last >= 0) {
		const node = _freeIntervalPool[last];
		_freeIntervalPool.length = last;
		node.base = base;
		node.count = count;
		return node;
	}

	return { base, count };
}

function releaseInterval(node: FreeInterval): void {
	if (_freeIntervalPool.length < MAX_FREE_INTERVAL_POOL_SIZE) {
		_freeIntervalPool.push(node);
	}
}
function removeIntervalAt(free: FreeInterval[], index: number): FreeInterval {
	const node = free[index];
	free.splice(index, 1);
	return node;
}
function insertIntervalAt(
	free: FreeInterval[],
	index: number,
	node: FreeInterval,
): void {
	free.splice(index, 0, node);
}

let offsetCpu = new Float32Array(0);
let offsetCapacityGroups = 0;
let offsetUsedGroups = 0;
const offsetFree: number[] = []; // free block indices

// ── Indirect draw arguments ─────────────────────────────────────────────────
// One shared allocation holds every packed mesh's `drawIndexedIndirect`
// record, and one shared index allocation holds the quad topology for all
// meshes. This replaces per-mesh thin-instance metadata entirely: the
// vertex shader reads (arena, offsetBase, faceBase) from the mesh's
// position stream and selects faces via instance_index (firstInstance is
// always zero — see writeIndirectArgs).
let sharedQuadIndexBuffer: StorageBuffer | null = null;
let sharedParamsBuffer: StorageBuffer | null = null;

let indirectBuffer: StorageBuffer | null = null;
let indirectCpu = new Uint32Array(0);
let indirectCapacity = 0;
let indirectHighWater = 0;
const indirectFreeSlots: number[] = [];

// Dirty-slot coalescing for indirect-argument uploads. writeIndirectArgs/
// clearIndirectArgs update the CPU mirror synchronously and mark the slot;
// a microtask flushes merged runs (gap <= INDIRECT_MERGE_GAP_SLOTS) with a
// handful of writeBuffer calls instead of one 20-byte call per mesh update
// (thousands per streaming burst). The microtask runs before the next
// rendered frame, and queue ordering keeps writes ahead of draws.
let indirectDirtyFlags = new Uint8Array(0);
const indirectDirtyList: number[] = [];
// CPU mirror of the shared params arena (slot = indirect slot).
let paramsCpu = new Float32Array(0);
let paramsDirtyFlags = new Uint8Array(0);
const paramsDirtyList: number[] = [];
let drawFlushQueued = false;
let drawFlushScene: SceneContext | null = null;
const DRAW_FLUSH_MERGE_GAP_SLOTS = 16;

function markIndirectDirty(slot: number): void {
	if (slot >= indirectDirtyFlags.length) return;
	if (indirectDirtyFlags[slot]) return;
	indirectDirtyFlags[slot] = 1;
	indirectDirtyList.push(slot);
	queueDrawFlush();
}

function markParamsDirty(slot: number): void {
	if (slot >= paramsDirtyFlags.length) return;
	if (paramsDirtyFlags[slot]) return;
	paramsDirtyFlags[slot] = 1;
	paramsDirtyList.push(slot);
	queueDrawFlush();
}

function queueDrawFlush(): void {
	if (!drawFlushQueued) {
		drawFlushQueued = true;
		queueMicrotask(flushDrawState);
	}
}

/**
 * Flush coalesced indirect + params writes together. Deterministic call
 * sites (onBeforeRender hook, end of merged-group flush) run this before
 * render so a frame never pairs new faces/params with a stale
 * instanceCount; the microtask is the fallback for other call sites.
 */
function flushDrawState(): void {
	drawFlushQueued = false;
	flushIndirectRuns();
	flushParamsRuns();
}

/** Upload all dirty indirect + params records as merged runs. */
export function flushIndirectArgs(): void {
	flushDrawState();
}

function flushIndirectRuns(): void {
	const list = indirectDirtyList;
	const n = list.length;

	if (n === 0) return;

	list.sort((a, b) => a - b);

	const engine = engineRef;
	const buffer = indirectBuffer;

	const emit = (from: number, to: number): void => {
		if (!engine || !buffer) return;

		updateStorageBuffer(
			engine,
			buffer,
			indirectCpu.subarray(
				from * INDIRECT_WORDS_PER_DRAW,
				(to + 1) * INDIRECT_WORDS_PER_DRAW,
			),
			from * INDIRECT_BYTES_PER_DRAW,
		);

		_instanceUploadBytes += (to - from + 1) * INDIRECT_BYTES_PER_DRAW;
		_instanceUploadCalls++;
	};

	let runStart = list[0];
	let prev = runStart;

	for (let i = 0; i < n; i++) {
		const slot = list[i];
		indirectDirtyFlags[slot] = 0;

		if (slot - prev > DRAW_FLUSH_MERGE_GAP_SLOTS) {
			emit(runStart, prev);
			runStart = slot;
		}

		prev = slot;
	}

	emit(runStart, prev);
	list.length = 0;
}

function flushParamsRuns(): void {
	const list = paramsDirtyList;
	const n = list.length;

	if (n === 0) return;

	list.sort((a, b) => a - b);

	const engine = engineRef;
	const buffer = sharedParamsBuffer;

	const emit = (from: number, to: number): void => {
		if (!engine || !buffer) return;

		updateStorageBuffer(
			engine,
			buffer,
			paramsCpu.subarray(
				from * PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS,
				(to + 1) * PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS,
			),
			from * PARAMS_BYTES,
		);

		_instanceUploadBytes += (to - from + 1) * PARAMS_BYTES;
		_instanceUploadCalls++;
	};

	let runStart = list[0];
	let prev = runStart;

	for (let i = 0; i < n; i++) {
		const slot = list[i];
		paramsDirtyFlags[slot] = 0;

		if (slot - prev > DRAW_FLUSH_MERGE_GAP_SLOTS) {
			emit(runStart, prev);
			runStart = slot;
		}

		prev = slot;
	}

	emit(runStart, prev);
	list.length = 0;
}

// Initial slot count. Sized so normal streaming never grows the allocation:
// growth rebinds every live mesh, and any render bundle recorded against the
// previous allocation keeps reading it until the next bundle rebuild, so a
// grow mid-stream can strand draws on a retired buffer. 32k slots is 640 KiB
// and covers the live mesh count (groups x 3 layers) with an order of
// magnitude to spare; the doubling path in ensureIndirectCapacity remains as
// a safety net and forces a renderable rebuild when it ever runs.
const INDIRECT_INITIAL_SLOTS = 1 << 15;

/**
 * Grow the indirect-arguments allocation, preserving live records.
 *
 * Every draw borrows a byte range of this buffer, so growth rebinds all live
 * meshes to the new allocation and rebuilds the scene renderables so cached
 * render bundles are re-recorded against it. The previous allocation is
 * retired through the shared GPU queue rather than destroyed while a
 * submitted frame may still read it.
 */
function ensureIndirectCapacity(slots: number): void {
	const engine = engineRef;

	if (!engine || slots <= indirectCapacity) return;

	let capacity =
		indirectCapacity === 0 ? INDIRECT_INITIAL_SLOTS : indirectCapacity;
	while (capacity < slots) capacity *= 2;

	const cpu = new Uint32Array(capacity * INDIRECT_WORDS_PER_DRAW);
	cpu.set(indirectCpu.subarray(0, indirectHighWater * INDIRECT_WORDS_PER_DRAW));

	const buffer = createStorageBuffer(engine, cpu.byteLength, {
		label: "packed-chunk-indirect",
		indirect: true,
	});

	updateStorageBuffer(engine, buffer, new Uint8Array(cpu.buffer));

	const previous = indirectBuffer;

	indirectBuffer = buffer;
	indirectCpu = cpu;
	indirectCapacity = capacity;

	// The full mirror was just uploaded to the new allocation, so pending
	// dirty marks are already satisfied.
	indirectDirtyFlags = new Uint8Array(capacity);
	indirectDirtyList.length = 0;

	if (previous) {
		console.warn(
			`[PackedChunkMesh] indirect-arguments buffer grew to ${capacity} ` +
				`slots; rebinding live meshes.`,
		);
		for (const [mesh, state] of meshState) {
			setMeshIndexedIndirect(
				mesh,
				buffer,
				state.indirectSlot * INDIRECT_BYTES_PER_DRAW,
			);
		}

		// Re-record render bundles against the new allocation. Only retire
		// the previous allocation AFTER the rebuild lands: bundles recorded
		// against it keep reading it until then, and destroying it while a
		// stale bundle is still live surfaces as "[Buffer] used in submit
		// while destroyed" on the next frame's submit — the retirement
		// fence alone cannot cover draws that have not been re-recorded yet.
		if (sceneRef) {
			const retired = previous;
			const retirePrevious = (): void => {
				GPU_RETIREMENT_QUEUE.retireStorageBuffer(retired);
			};
			void rebuildSceneRenderables(sceneRef).then(
				retirePrevious,
				retirePrevious,
			);
		} else {
			GPU_RETIREMENT_QUEUE.retireStorageBuffer(previous);
		}
	}
}

function allocIndirectSlot(): number {
	const reused = indirectFreeSlots.pop();

	if (reused !== undefined) return reused;

	const slot = indirectHighWater++;
	ensureIndirectCapacity(indirectHighWater);
	return slot;
}

function releaseIndirectSlot(slot: number): void {
	indirectFreeSlots.push(slot);
}

/**
 * Publish one mesh's draw arguments. Only the instance count varies.
 *
 * `firstInstance` is deliberately always zero: the face base rides in the
 * params stream instead (see writeParams). Empirically on this driver +
 * Lite's render-bundle path, any nonzero firstInstance suppresses the draw
 * entirely (verified by sweeping firstInstance 1..4M vs 0 in-page), while
 * the ordinal-only arithmetic (faceBase + instance_index in the shader) is
 * exactly what the previous thin-instance path used successfully.
 */
function writeIndirectArgs(state: PackedMeshState, faceCount: number): void {
	if (!indirectBuffer) {
		console.error(
			"[PackedChunkMesh] indirect arguments written before buffer init.",
		);
		return;
	}

	const slot = state.indirectSlot;
	const word = slot * INDIRECT_WORDS_PER_DRAW;
	const words = indirectCpu;

	words[word] = SHARED_QUAD_INDICES.length; // indexCount
	words[word + 1] = faceCount; // instanceCount
	words[word + 2] = 0; // firstIndex
	// baseVertex: shared-params slot offset (0 for per-mesh fallback buffers).
	words[word + 3] = state.paramsBuffer
		? 0
		: state.indirectSlot * PARAMS_VERTEX_COUNT;
	words[word + 4] = 0; // firstInstance (face base rides in params instead)

	markIndirectDirty(slot);
}

/**
 * Zero a slot's record so a stale recorded draw (if one executes before the
 * next bundle rebuild) draws nothing instead of another mesh's faces.
 */
function clearIndirectArgs(slot: number): void {
	if (!indirectBuffer) return;

	const word = slot * INDIRECT_WORDS_PER_DRAW;
	const words = indirectCpu;

	words[word] = SHARED_QUAD_INDICES.length;
	words[word + 1] = 0;
	words[word + 2] = 0;
	words[word + 3] = 0;
	words[word + 4] = 0;

	markIndirectDirty(slot);
}

/** Write (arena, offsetBase, faceBase) into a mesh's position stream. */
function writeParams(
	state: PackedMeshState,
	arena: number,
	offsetBase: number,
	faceBase: number,
): void {
	const engine = engineRef;

	if (!engine) return;

	if (state.paramsBuffer) {
		// Fallback per-mesh buffer (beyond shared capacity): immediate write.
		// Fresh array per call removes any aliasing doubt about reused
		// upload scratch; this path is rare.
		const data = new Float32Array(PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS);

		for (let vertex = 0; vertex < PARAMS_VERTEX_COUNT; vertex++) {
			const base = vertex * PARAMS_VERTEX_FLOATS;
			data[base] = arena;
			data[base + 1] = offsetBase;
			data[base + 2] = faceBase;
		}

		updateStorageBuffer(engine, state.paramsBuffer, data);
	} else if (sharedParamsBuffer && paramsCpu.length > 0) {
		// Shared mode: update the CPU mirror synchronously and defer the GPU
		// write to the coalesced draw-state flush (with indirect records).
		const base =
			state.indirectSlot * PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS;

		for (let vertex = 0; vertex < PARAMS_VERTEX_COUNT; vertex++) {
			const at = base + vertex * PARAMS_VERTEX_FLOATS;
			paramsCpu[at] = arena;
			paramsCpu[at + 1] = offsetBase;
			paramsCpu[at + 2] = faceBase;
		}

		markParamsDirty(state.indirectSlot);
	}
}

/** Per-mesh params buffer for meshes beyond shared-arena capacity. */
function createFallbackParamsBuffer(): StorageBuffer {
	return createStorageBuffer(engineRef!, PARAMS_BYTES, {
		label: "packed-face-params",
		vertex: true,
	});
}

// WebGPU writeBuffer size cap (bytes). Cached from the device at init; falls
// back to a conservative value if the device isn't reachable yet.
let maxWriteBytes = 64 * 1024 * 1024;

// PERF DIAGNOSTIC: storage-upload accounting for the two buffer paths this
// module drives. `writeBuffer` shows up as a single opaque native entry in
// DevTools, so these counters are the only way to tell a byte-bound upload
// (few calls, large ranges) from a call-bound one (many small ranges).
//
// Totals are CUMULATIVE and reads are non-destructive: the debug HUD is both
// visibility-gated and throttled, so a reset-on-read counter would aggregate
// across the throttle window (and grow unbounded while the panel is closed),
// which could step straight over the very spike being investigated. The peak
// field cannot be missed. resetPackedUploadStats() starts a fresh window.
let _faceUploadBytes = 0;
let _faceUploadCalls = 0;
let _faceRangeCalls = 0;
let _offsetUploadBytes = 0;
let _offsetUploadCalls = 0;
let _peakFaceUploadBytes = 0;

// PERF DIAGNOSTIC: indirect-argument upload accounting (20 B per draw
// record). Kept under the historical `instance*` names so the debug HUD
// layout is unchanged; the values now measure draw-argument writes.
let _instanceUploadBytes = 0;
let _instanceUploadCalls = 0;

// Monotonic, never-reset face-upload total. The merged-group flush loop
// samples this to apply a per-flush GPU byte budget: a CPU-time budget alone
// cannot bound GPU work, because a cheap rebuild can still enqueue hundreds
// of megabytes of uploads.
let _totalFaceUploadBytes = 0;

// Rare, expensive transitions. These are the events that produce the large
// full-range rewrites; counting them makes a spike attributable without
// reading the console.
let _arenaGrowCount = 0;
let _arenaCompactionCount = 0;
let _offsetGrowCount = 0;

// Per-path face-upload attribution. `_uploadPath` tags the update path whose
// uploads are in flight; uploadFaceRange credits bytes to it. This separates
// create / same-count / shrink / extend / realloc / restore / compact costs
// so streaming upload spikes can be attributed before optimizing.
type UploadPath =
	| "create"
	| "sameCountRanged"
	| "sameCountFull"
	| "shrinkRanged"
	| "shrinkFull"
	| "extendRanged"
	| "extendFull"
	| "realloc"
	| "restore"
	| "compact"
	| "other";
let _uploadPath: UploadPath = "other";
const _pathBytes: Record<UploadPath, number> = {
	create: 0,
	sameCountRanged: 0,
	sameCountFull: 0,
	shrinkRanged: 0,
	shrinkFull: 0,
	extendRanged: 0,
	extendFull: 0,
	realloc: 0,
	restore: 0,
	compact: 0,
	other: 0,
};
const _pathCalls: Record<UploadPath, number> = {
	create: 0,
	sameCountRanged: 0,
	sameCountFull: 0,
	shrinkRanged: 0,
	shrinkFull: 0,
	extendRanged: 0,
	extendFull: 0,
	realloc: 0,
	restore: 0,
	compact: 0,
	other: 0,
};
// Bytes uploaded by arena growth's initial full-buffer upload (the mapped
// creation upload in growArena, not counted by uploadFaceRange).
let _growthUploadBytes = 0;
let _meshCreateCount = 0;

// Face-level diff collection for packFaceRanges/packFaces. Ranges are
// collected into a reused scratch array of pooled nodes (released back to
// the pool at the start of the next pack call; uploads consume them
// synchronously before then).
const _diffRanges: MergedFaceRange[] = [];
const _diffRangePool: MergedFaceRange[] = [];
let _diffRangeFaces = 0;
let _diffDirtyFaces = 0;
let _packDiffMs = 0;

function resetDiffRanges(): void {
	for (let i = 0; i < _diffRanges.length; i++) {
		_diffRangePool.push(_diffRanges[i]);
	}
	_diffRanges.length = 0;
}

function pushDiffRange(start: number, count: number): void {
	const node = _diffRangePool.pop() ?? { start: 0, count: 0 };
	node.start = start;
	node.count = count;
	_diffRanges.push(node);
}

// Maximum size (bytes) a single storage-buffer BINDING may have. WebGPU's
// default `maxStorageBufferBindingSize` is 128 MiB, and a storage buffer
// larger than this fails validation *silently* when the bind group is built —
// every dependent mesh then draws nothing and the screen goes black with no
// thrown error. We cap each arena at this limit and add more arenas as needed.
let maxStorageBindingBytes = 128 * 1024 * 1024;

// Bytes per face in the arena (vec3<u32>: 3 words × 4 bytes).
// Layout (little-endian, see QuadBuffer.ts):
//   w0 = sx | sy<<8 | sz<<16 | axisFace(3)<<24 | tint(3)<<27
//   w1 = sw | sh<<8 | tileX<<16 | tileY<<24
//   w2 = ao | light<<8 | meta<<16 | chunkIndex(6)<<24
// The per-face chunk index (0..63) is OR'd in at merge time; the group's
// offsetBase (where its 64 chunk offsets live in the global chunkOffsets
// buffer) rides in the per-instance record (instData.z) instead of a
// 4th word — that cut the arena stride from 16 to 12 bytes per face.
const FACE_BYTES = 12;
const FACE_WORDS = 3;

const OFFSET_WORDS = 4;
const OFFSET_ENTRY_BYTES = 16;

const registeredMaterials: ShaderMaterial[] = [];
// Materials already bound to the shared arena buffers. We bind each material's
// storage-buffer slots exactly once: re-binding bumps the material's visibility
// epoch, which makes Lite rebuild individual meshes through the plain
// (non-instanced) builder that omits the thin-instance matrix attributes our
// vertex shader reads. See registerPackedMaterial.
const boundMaterials = new Set<ShaderMaterial>();

// Materials for which we've forced an instanced group build. `buildScene` only
// runs the deferred group builders once (at registration), but packed chunk
// meshes are added later, so they would otherwise be rebuilt via
// `processMaterialSwaps` using a `_rebuildSingle` that was never set (the
// per-material group builder only sets it when it runs as a group). We force a
// single instanced group build per material to populate `_rebuildSingle`, after
// which `processMaterialSwaps` can build each mesh correctly.
const forcedBuilds = new Set<ShaderMaterial>();
function ensureInstancedBuild(material: ShaderMaterial, mesh: Mesh): void {
	if (forcedBuilds.has(material) || !sceneRef) return;
	forcedBuilds.add(material);
	const bg = (
		material as unknown as {
			_buildGroup?: (sc: unknown, meshes: Array<unknown>) => Promise<unknown>;
		}
	)._buildGroup;
	if (typeof bg === "function") {
		// Runs buildShaderGroup with a thin-instance mesh present, which makes the
		// builder capture an instanced-aware `_rebuildSingle`. The renderables it
		// returns are discarded here (not pushed); `processMaterialSwaps` pushes
		// the real ones once `_rebuildSingle` is populated.
		void bg(sceneRef, [mesh]).catch(() => {});
	}
}

export function initPackedChunkArenas(
	engine: EngineContext,
	scene: SceneContext,
): void {
	engineRef = engine;
	sceneRef = scene;
	const device = (engine as EngineWithDevice)._device;
	maxWriteBytes = device.limits.maxBufferSize;
	maxStorageBindingBytes = device.limits.maxStorageBufferBindingSize;
	// Faces are stored in `faceData0..N-1` (one storage buffer per arena) plus
	// the shared `chunkOffsets` buffer and (for LOD2/LOD3) a `tintLUT` buffer.
	// Reserve slots for those fixed bindings so we don't exceed the device's
	// per-shader-stage storage-buffer limit. Default limit is 8 → 6 face
	// arenas (~50M faces). Capped at 16 as a safety rail.
	const perStage = device.limits.maxStorageBuffersPerShaderStage;
	maxFaceArenas = Math.max(1, Math.min(perStage - 2, 16));

	// One topology allocation shared by every packed mesh: each draw is the
	// same six indices over the same four-vertex quad.
	if (!sharedQuadIndexBuffer) {
		sharedQuadIndexBuffer = createStorageBuffer(engine, SHARED_QUAD_INDICES, {
			label: "shared-quad-indices",
			index: true,
		});
	}

	// One shared params arena: slot i holds mesh i's (arena, offsetBase,
	// faceBase) quad, addressed via the indirect record's baseVertex.
	if (!sharedParamsBuffer) {
		sharedParamsBuffer = createStorageBuffer(
			engine,
			PARAMS_SHARED_SLOTS * PARAMS_BYTES,
			{ label: "packed-face-params-shared", vertex: true },
		);
		paramsCpu = new Float32Array(
			PARAMS_SHARED_SLOTS * PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS,
		);
		paramsDirtyFlags = new Uint8Array(PARAMS_SHARED_SLOTS);
	}

	// Flush coalesced draw-state (indirect + params) immediately before
	// render so a frame never pairs new faces/params with stale counts.
	if (drawFlushScene !== scene) {
		drawFlushScene = scene;
		onBeforeRender(scene, flushDrawState);
	}

	ensureArenas();
}

/** Number of face-data storage-buffer arenas bound to each material. */
export function getFaceArenaCount(): number {
	return Math.max(1, maxFaceArenas);
}

function ensureArenas(): void {
	if (!offsetBuffer) {
		offsetCapacityGroups = 1024;
		offsetCpu = new Float32Array(
			offsetCapacityGroups * OFFSETS_PER_GROUP * OFFSET_WORDS,
		);
		offsetBuffer = createStorageBuffer(engineRef!, offsetCpu, {
			label: "offset-set",
			cpuShadow: "source",
		});

		for (let i = 0; i < registeredMaterials.length; i++) {
			const material = registeredMaterials[i];
			setShaderStorageBuffer(material, "chunkOffsets", offsetBuffer);
			boundMaterials.add(material);
		}
	}

	const maxFaces = maxFacesPerArena();
	// Allocate the primary arena at full binding capacity up front. Growing
	// it later re-uploads the whole capacity at every doubling step
	// (262k -> 1M -> 4M -> cap faces) plus a full CPU array copy per growth.
	// The aggregate budget gate in growArena still bounds total memory.
	const primaryCapacity = Math.max(1, Math.min(maxFaces, arenaBudgetFaces()));

	if (faceArenas.length === 0) {
		createFaceArena(primaryCapacity);
	}

	// Every faceDataN binding must exist, but unused arenas do not need a
	// multi-megabyte initial CPU array and GPU buffer.
	while (faceArenas.length < maxFaceArenas) {
		createFaceArena(1);
	}
}

// Allocate one fresh face arena sized just under the binding limit. Never
// exceeds maxStorageBindingBytes — an oversized buffer silently fails to bind
// and blackscreens the world.
function createFaceArena(initialCapacity: number): FaceArena {
	const maxFaces = maxFacesPerArena();
	let capacity = initialCapacity;
	if (capacity < 1) capacity = 1;
	if (capacity > maxFaces) capacity = maxFaces;
	const cpu = new Uint32Array(capacity * 3);
	const buffer = createStorageBuffer(engineRef!, cpu, { cpuShadow: "source" });
	const arena: FaceArena = {
		cpu,
		buffer,
		capacity,
		used: 0,
		free: [],
		freeCount: 0,
		bound: false,
	};
	faceArenas.push(arena);
	bindArenaToMaterials(arena, faceArenas.length - 1);
	return arena;
}

// Bind a face arena's buffer to every registered material under its
// `faceDataN` slot. Called when the arena is created (materials may not all
// exist yet — registerPackedMaterial re-binds every arena to late materials).
function bindArenaToMaterials(arena: FaceArena, index: number): void {
	const name = `faceData${index}`;
	for (const m of registeredMaterials) {
		setShaderStorageBuffer(m, name, arena.buffer);
		boundMaterials.add(m);
	}
	arena.bound = true;
}

// Total faces currently allocated across all arenas (for diagnostics).
function totalFacesUsed(): number {
	let total = 0;
	for (const a of faceArenas) total += a.used;
	return total;
}
function totalFaceCapacity(): number {
	let total = 0;
	for (const a of faceArenas) total += a.capacity;
	return total;
}

// Result of a face allocation: which arena plus the base within that arena.
// `capacity` is the allocated block size in faces, which may exceed the
// requested count (slack for in-place growth — see desiredCapacity).
// arena < 0 means allocation failed (all arenas full and no new arena could
// be created — e.g. maxFaceArenas reached).
interface FaceAlloc {
	arena: number;
	base: number;
	capacity: number;
}

/**
 * Allocation size for a `count`-face block. Slack capacity was measured
 * (12.5% and 50%) against realloc churn during streaming bursts and showed
 * no reliable reduction — LOD-step growths (2-4x) dwarf any reasonable
 * slack, and held tails remove the adjacent holes other meshes extend
 * into. Allocation is therefore exact-size; this helper remains the single
 * knob if that ever changes. (Block capacity tracking in PackedMeshState
 * still applies: capacity == faceCount outside transient states.)
 */
function desiredCapacity(count: number): number {
	return count;
}

// Grow an existing arena in place up to the binding cap: reallocate its CPU
// array + GPU buffer (preserving existing faces) and rebind every material.
// The buffer identity changes, so materials re-bind; the group-build path
// keeps the instanced pipeline, so this is safe.
function growArena(arena: FaceArena, index: number): void {
	const maxFaces = maxFacesPerArena();
	// 4x steps: each grow is expensive (full CPU copy + new GPU storage
	// buffer + material rebinds), so halve the number of events during
	// wide-ring streaming even at the cost of extra VRAM slack.
	let newCapacity = Math.min(arena.capacity * 4, maxFaces);
	if (newCapacity <= arena.capacity) return;

	// Aggregate budget: refuse/shrink growth that would push the SUM of all
	// arena capacities past the cap. Other arenas' capacity is reserved —
	// only this arena's current capacity is replaceable within the budget.
	const othersCapacity = totalFaceCapacity() - arena.capacity;
	const budgetFaces = arenaBudgetFaces();
	if (othersCapacity + newCapacity > budgetFaces) {
		const fitCapacity = budgetFaces - othersCapacity;
		if (fitCapacity <= arena.capacity) {
			if (!_arenaBudgetWarned) {
				_arenaBudgetWarned = true;
				console.warn(
					`[PackedChunkMesh] arena growth budget reached ` +
						`(${SETTING_PARAMS.ARENA_BUDGET_MB} MiB across ` +
						`${faceArenas.length} arenas) — further growth refused. ` +
						`Far meshes will skip updates until geometry unloads.`,
				);
			}
			return;
		}
		newCapacity = fitCapacity;
	}

	const newCpu = new Uint32Array(newCapacity * 3);
	newCpu.set(arena.cpu.subarray(0, arena.used * 3));
	arena.cpu = newCpu;
	arena.capacity = newCapacity;
	_arenaGrowCount++;
	// The mapped creation upload below transfers the whole new capacity.
	_growthUploadBytes += newCapacity * FACE_BYTES;
	const old = arena.buffer;
	arena.buffer = createStorageBuffer(engineRef!, arena.cpu, {
		cpuShadow: "source",
	});
	bindArenaToMaterials(arena, index);
	if (old) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(old);
	}
}

// Total faces one arena may hold (the binding-size cap). All arenas are
// created up front (see ensureArenas) and grow toward this independently.
// Exported so MergedMeshManager can clamp merged-group capacity to what a
// single arena block can actually hold.
export function maxFacesPerArena(): number {
	// Clamped to 2^24: faceBase travels through a Float32Array params stream,
	// which represents integers exactly only up to 2^24. Devices reporting a
	// maxStorageBufferBindingSize above ~192 MiB would otherwise silently
	// get wrong face indices past that point.
	return Math.min(Math.floor(maxStorageBindingBytes / FACE_BYTES), 1 << 24);
}

// Aggregate cap on face storage across ALL arenas (CPU copy AND GPU mirror).
// Individually each arena may grow to its 128 MiB binding cap; with the usual
// 6 arenas that permits ~0.8 GB of face data — and heap snapshots showed
// exactly that: several full-capacity 134 MB arena buffers for what is
// typically tens of MB of live geometry. The budget gates GROWTH only: the
// primary arena starts at the binding cap (within budget) and the other
// arenas start as 1-face placeholders, and when growth is refused
// allocFaces returns arena:-1, which every caller already handles
// by skipping the mesh update with a warning.
const _arenaBudgetBytes = SETTING_PARAMS.ARENA_BUDGET_MB * 1024 * 1024;
let _arenaBudgetWarned = false;

function arenaBudgetFaces(): number {
	return Math.floor(_arenaBudgetBytes / FACE_BYTES);
}

function allocFaces(count: number): FaceAlloc {
	if (count <= 0) {
		return { arena: 0, base: 0, capacity: 0 };
	}

	const maxFaces = maxFacesPerArena();
	const desired = desiredCapacity(count);

	// Pass 0 may trigger defragmentation when free faces exist but no
	// contiguous hole fits; pass 1 rescans the normalized free lists.
	for (let pass = 0; pass < 2; pass++) {
		// 1) Reuse a freed hole in any existing arena.
		// Important: when splitting an existing free interval, mutate the existing
		// pooled node in place instead of replacing it with a new pooled object.
		// The old version leaked the old interval object from the pool path.
		for (let ai = 0; ai < faceArenas.length; ai++) {
			const arena = faceArenas[ai];

			// No hole in this arena can hold `count` faces — skip the scan.
			if (arena.freeCount < count) continue;

			const free = arena.free;

			for (let i = 0, len = free.length; i < len; i++) {
				const node = free[i];

				if (node.count >= count) {
					const base = node.base;
					// Take up to `desired` faces of slack; a hole smaller
					// than desired is taken whole (capacity = hole size).
					const take = Math.min(node.count, desired);
					const leftover = node.count - take;

					if (leftover > 0) {
						node.base = base + take;
						node.count = leftover;
					} else {
						free.splice(i, 1);
						releaseInterval(node);
					}

					arena.freeCount -= take;
					return { arena: ai, base, capacity: take };
				}
			}
		}

		// 2) Append to an arena tail, growing that arena first if possible.
		// Prefer allocating `desired` (with slack); fall back to exact
		// `count` when the tail cannot hold the slack.
		for (let ai = 0; ai < faceArenas.length; ai++) {
			const arena = faceArenas[ai];

			if (arena.used + desired <= arena.capacity) {
				const base = arena.used;
				arena.used += desired;
				return { arena: ai, base, capacity: desired };
			}

			if (arena.used + count <= arena.capacity) {
				const base = arena.used;
				arena.used += count;
				return { arena: ai, base, capacity: count };
			}

			if (arena.capacity < maxFaces) {
				growArena(arena, ai);

				if (arena.used + desired <= arena.capacity) {
					const base = arena.used;
					arena.used += desired;
					return { arena: ai, base, capacity: desired };
				}

				if (arena.used + count <= arena.capacity) {
					const base = arena.used;
					arena.used += count;
					return { arena: ai, base, capacity: count };
				}
			}
		}

		if (pass === 0 && !tryCompactFor(count)) break;
	}

	reportArenaExhaustion(count);
	return { arena: -1, base: -1, capacity: 0 };
}

// Grow an existing face block in place from `oldCount` to `newCount` faces,
// avoiding the allocFaces/freeFaces shuffle. Succeeds when the block ends at
// the arena tail (the streaming-append case) or when a free interval starts
// exactly where the block ends and is at least as large as the delta (the
// block was previously adjacent to a freed hole). On success the arena's
// used/free state is updated; the caller then packs + uploads only the dirty
// ranges. Returns false when the block can't grow in place (caller falls
// back to the full realloc path).
function tryExtendFaces(
	arena: FaceArena,
	arenaIndex: number,
	base: number,
	oldCount: number,
	newCount: number,
): boolean {
	if (newCount <= oldCount) return false;
	const delta = newCount - oldCount;
	const end = base + oldCount;

	if (end === arena.used) {
		if (base + newCount > arena.capacity) {
			growArena(arena, arenaIndex);
			if (base + newCount > arena.capacity) return false;
		}
		arena.used = base + newCount;
		return true;
	}

	// Block is not at the tail: look for a free interval starting at `end`.
	// `free` is sorted by base (freeFaceInterval keeps it ordered), so a
	// binary search finds the candidate in O(log n) instead of a scan.
	let lo = 0;
	let hi = arena.free.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (arena.free[mid].base < end) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	const node = arena.free[lo];
	if (node && node.base === end && node.count >= delta) {
		const leftover = node.count - delta;
		if (leftover > 0) {
			node.base = end + delta;
			node.count = leftover;
		} else {
			arena.free.splice(lo, 1);
			releaseInterval(node);
		}
		arena.freeCount -= delta;
		return true;
	}

	return false;
}

function freeFaceInterval(
	free: FreeInterval[],
	base: number,
	count: number,
): void {
	if (count <= 0) return;

	let lo = 0;
	let hi = free.length;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;

		if (free[mid].base < base) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	/*
	 * Merge directly with existing nodes where possible. The original
	 * implementation always acquired and inserted a node first, even when
	 * the interval was immediately merged away.
	 */
	const left = lo > 0 ? free[lo - 1] : undefined;
	const right = lo < free.length ? free[lo] : undefined;
	const joinsLeft = left !== undefined && left.base + left.count === base;
	const joinsRight = right !== undefined && base + count === right.base;

	if (joinsLeft) {
		left.count += count;

		if (joinsRight) {
			left.count += right.count;
			releaseInterval(removeIntervalAt(free, lo));
		}

		return;
	}

	if (joinsRight) {
		/*
		 * Reuse the right node rather than allocating a new interval.
		 */
		right.base = base;
		right.count += count;
		return;
	}

	insertIntervalAt(free, lo, acquireInterval(base, count));
}

function freeFaces(arenaIndex: number, base: number, count: number): void {
	if (count <= 0 || arenaIndex < 0 || arenaIndex >= faceArenas.length) {
		return;
	}

	const arena = faceArenas[arenaIndex];
	const end = base + count;

	/*
	 * Direkter Tail-Free: High-Water-Mark absenken und anschließend alle
	 * unmittelbar angrenzenden freien Intervalle ebenfalls einziehen.
	 */
	if (end === arena.used) {
		arena.used = base;

		const free = arena.free;

		while (free.length > 0) {
			const lastIndex = free.length - 1;
			const last = free[lastIndex];

			if (last.base + last.count !== arena.used) {
				break;
			}

			arena.used = last.base;
			arena.freeCount -= last.count;
			free.length = lastIndex;
			releaseInterval(last);
		}

		return;
	}

	freeFaceInterval(arena.free, base, count);
	arena.freeCount += count;
}

function freeOffsetBlock(base: number): void {
	// OFFSETS_PER_GROUP is a power of two (64): an unsigned right shift is
	// exact for non-negative `base` and skips the float division + `|0`
	// truncation the previous `(base / OFFSETS_PER_GROUP) | 0` did — same
	// idea as the "faster than Math.floor" comment already on this line.
	const blockIndex = base >>> OFFSETS_PER_GROUP_SHIFT;
	offsetFree.push(blockIndex);
}

function allocOffsetBlock(): number {
	if (offsetFree.length > 0) {
		const blockIndex = offsetFree.pop()!;
		return blockIndex << OFFSETS_PER_GROUP_SHIFT;
	}
	if (offsetUsedGroups + 1 > offsetCapacityGroups) growOffset();
	const blockIndex = offsetUsedGroups;
	offsetUsedGroups += 1;
	return blockIndex << OFFSETS_PER_GROUP_SHIFT;
}

// ── Arena defragmentation ───────────────────────────────────────────────────
// Streaming churn leaves scattered free holes; once the arenas sit near the
// aggregate budget, a large request can fail even though total free faces
// exceed it. compactArena slides every live block in one arena down to be
// contiguous from 0, turning ALL free faces into a single tail hole.

let _compacting = false;

function largestHoleFaces(a: FaceArena): number {
	let max = 0;
	for (let i = 0; i < a.free.length; i++) {
		if (a.free[i].count > max) max = a.free[i].count;
	}
	return max;
}
interface CompactEntry {
	mesh: Mesh;
	state: PackedMeshState;
}

const _compactEntries: CompactEntry[] = [];
function compactEntryCompare(a: CompactEntry, b: CompactEntry): number {
	return a.state.faceBase - b.state.faceBase;
}
function compactArena(index: number): boolean {
	const arena = faceArenas[index];

	if (
		!arena ||
		_compacting ||
		arena.freeCount <= 0 ||
		arena.free.length === 0
	) {
		return false;
	}

	_compacting = true;

	try {
		const entries = _compactEntries;
		let entryCount = 0;

		for (const [mesh, state] of meshState) {
			if (state.faceArena !== index || state.faceCount <= 0) {
				continue;
			}

			let entry = entries[entryCount];

			if (entry) {
				entry.mesh = mesh;
				entry.state = state;
			} else {
				entry = { mesh, state };
				entries[entryCount] = entry;
			}

			entryCount++;
		}

		if (entryCount === 0) {
			entries.length = 0;
			return false;
		}

		entries.length = entryCount;
		entries.sort(compactEntryCompare);

		// Destination ranges touched by run copies below. Only these ranges
		// diverge between the CPU mirror and GPU after compaction, so only
		// they need uploading (previously the whole used prefix was
		// re-uploaded — up to ~134 MB per compaction).
		resetDiffRanges();

		const cpu = arena.cpu;
		let writeFace = 0;
		let runDestination = 0;
		let runSource = 0;
		let runLength = 0;
		let movedCount = 0;

		for (let i = 0; i < entryCount; i++) {
			const state = entries[i].state;
			const sourceFace = state.faceBase;

			if (sourceFace === writeFace) {
				writeFace += state.faceCount;
				continue;
			}

			if (
				runLength > 0 &&
				(runDestination + runLength !== writeFace ||
					runSource + runLength !== sourceFace)
			) {
				pushDiffRange(runDestination, runLength);
				cpu.copyWithin(
					runDestination * FACE_WORDS,
					runSource * FACE_WORDS,
					(runSource + runLength) * FACE_WORDS,
				);
				runLength = 0;
			}

			if (runLength === 0) {
				runDestination = writeFace;
				runSource = sourceFace;
			}

			runLength += state.faceCount;
			state.faceBase = writeFace;
			state._compactMoved = true;
			movedCount++;
			writeFace += state.faceCount;
		}

		if (runLength > 0) {
			pushDiffRange(runDestination, runLength);
			cpu.copyWithin(
				runDestination * FACE_WORDS,
				runSource * FACE_WORDS,
				(runSource + runLength) * FACE_WORDS,
			);
		}

		if (movedCount === 0) {
			return false;
		}

		{
			const previous = _uploadPath;
			_uploadPath = "compact";
			try {
				uploadFaceRanges(index, 0, writeFace, _diffRanges);
			} finally {
				_uploadPath = previous;
			}
		}

		_arenaCompactionCount++;
		arena.used = writeFace;

		for (let i = 0; i < arena.free.length; i++) {
			releaseInterval(arena.free[i]);
		}

		arena.free.length = 0;
		arena.freeCount = 0;

		const recoveredTail = arena.capacity - writeFace;

		for (let i = 0; i < entryCount; i++) {
			const entry = entries[i];
			const state = entry.state;

			// Compaction lays blocks out densely by faceCount: slack
			// capacity is surrendered for every mesh in the arena (moved
			// or not), otherwise unmoved meshes' tails would overlap the
			// next mesh's new home.
			state.blockCapacity = state.faceCount;

			if (!state._compactMoved) {
				continue;
			}

			state._compactMoved = false;

			writeParams(state, state.faceArena, state.offsetBase, state.faceBase);
			writeIndirectArgs(state, state.faceCount);
		}

		console.warn(
			`[PackedChunkMesh] defragmented face arena #${index}: relocated ` +
				`${movedCount} mesh(es), recovered ${recoveredTail}-face ` +
				`contiguous tail.`,
		);

		return true;
	} finally {
		/*
		 * Retain entry objects for reuse, but clear mesh and state references
		 * so disposed meshes are not accidentally kept alive by scratch data.
		 */
		for (let i = 0; i < _compactEntries.length; i++) {
			const entry = _compactEntries[i];
			entry.mesh = null as unknown as Mesh;
			entry.state = null as unknown as PackedMeshState;
		}

		_compacting = false;
	}
}

// Compaction candidate: an arena with enough total free faces for `count`
// whose free space is actually fragmented (largest hole much smaller than the
// total). Returns false when compaction cannot plausibly help.
function tryCompactFor(count: number): boolean {
	if (_compacting) return false;
	let totalFree = 0;
	for (let i = 0; i < faceArenas.length; i++) {
		const a = faceArenas[i];
		totalFree += a.freeCount + (a.capacity - a.used);
	}
	if (totalFree < count) return false;

	let best = -1;
	let bestFragmented = 0;
	for (let ai = 0; ai < faceArenas.length; ai++) {
		const a = faceArenas[ai];
		const tail = a.capacity - a.used;
		const total = a.freeCount + tail;
		if (total < count) continue;
		const largest = Math.max(largestHoleFaces(a), tail);
		const fragmented = total - largest;
		if (fragmented > bestFragmented) {
			bestFragmented = fragmented;
			best = ai;
		}
	}
	if (best < 0) return false;
	return compactArena(best);
}

// Detailed exhaustion report: distinguishes genuine capacity exhaustion
// ("live" dominates) from fragmentation ("free" dominates, small largest
// hole). `used` alone is a high-water mark and misleads — freed interior
// holes still count toward it.
function reportArenaExhaustion(count: number): void {
	let liveTotal = 0;
	let freeTotal = 0;
	const parts: string[] = [];
	for (let ai = 0; ai < faceArenas.length; ai++) {
		const a = faceArenas[ai];
		const live = a.used - a.freeCount;
		const tail = a.capacity - a.used;
		liveTotal += live;
		freeTotal += a.freeCount + tail;
		const largest = Math.max(largestHoleFaces(a), tail);
		parts.push(
			`  #${ai}: cap ${a.capacity}, live ${live}, highWater ${a.used}, ` +
				`free ${a.freeCount} + tail ${tail} (largest hole ${largest})`,
		);
	}
	console.error(
		`[PackedChunkMesh] face arenas exhausted (request ${count} faces): ` +
			`live ${liveTotal} + free ${freeTotal} of ${totalFaceCapacity()} ` +
			`capacity (${faceArenas.length} arenas, maxFaceArenas=` +
			`${maxFaceArenas}, budget ${SETTING_PARAMS.ARENA_BUDGET_MB} MiB).\n` +
			parts.join("\n") +
			`\nIf "live" dominates, loaded geometry exceeds the arena budget; ` +
			`if "free" dominates with small holes, churn fragmented the arenas.`,
	);
}

function growOffset(): void {
	const newCapacity = offsetCapacityGroups * 2;
	const newCpu = new Float32Array(newCapacity * OFFSETS_PER_GROUP * 4);
	newCpu.set(offsetCpu.subarray(0, offsetUsedGroups * OFFSETS_PER_GROUP * 4));
	offsetCpu = newCpu;
	offsetCapacityGroups = newCapacity;
	_offsetGrowCount++;
	const old = offsetBuffer;
	offsetBuffer = createStorageBuffer(engineRef!, offsetCpu, {
		label: "offset-set",
		cpuShadow: "source",
	});
	for (const m of registeredMaterials) {
		setShaderStorageBuffer(m, "chunkOffsets", offsetBuffer);
		boundMaterials.add(m);
	}
	if (old) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(old);
	}
}
function uploadFaceRange(arena: number, base: number, count: number): void {
	const a = faceArenas[arena];
	if (!a || count <= 0) return;

	const bytes = count * FACE_BYTES;
	_faceUploadBytes += bytes;
	_totalFaceUploadBytes += bytes;
	_faceUploadCalls++;
	_pathBytes[_uploadPath] += bytes;
	_pathCalls[_uploadPath]++;
	if (bytes > _peakFaceUploadBytes) _peakFaceUploadBytes = bytes;

	noteFaceUpload(bytes, 1);

	writeBufferChunked(
		a.buffer,
		a.cpu,
		base * FACE_BYTES,
		base * FACE_WORDS,
		count * FACE_WORDS,
	);
}

const FACE_UPLOAD_MERGE_GAP_FACES = 16;

// Upload only the given arena face ranges (arena-face coordinates).
// Nearby dirty ranges are merged when their gap is within
// FACE_UPLOAD_MERGE_GAP_FACES faces: many small writeBuffer calls are more
// expensive than a few extra bytes. `ranges` must be sorted by start;
// sorting happens in the merged-mesh manager, not in this hot upload path.
// Ranges are clamped to `faceCount` so a stale/mismatched list can never
// overwrite another mesh's arena block.
function uploadFaceRanges(
	arena: number,
	faceBase: number,
	faceCount: number,
	ranges: readonly MergedFaceRange[],
): void {
	if (faceCount <= 0 || ranges.length === 0) {
		return;
	}

	let activeStart = -1;
	let activeEnd = -1;

	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i];

		let start = range.start;
		let count = range.count;

		if (start < 0) {
			count += start;
			start = 0;
		}

		if (count <= 0 || start >= faceCount) {
			continue;
		}

		let end = start + count;

		if (end > faceCount) {
			end = faceCount;
		}

		if (activeStart < 0) {
			activeStart = start;
			activeEnd = end;
			continue;
		}

		if (start <= activeEnd + FACE_UPLOAD_MERGE_GAP_FACES) {
			if (end > activeEnd) {
				activeEnd = end;
			}
			continue;
		}

		if (activeStart >= 0 && activeEnd > activeStart) {
			_faceRangeCalls++;
			uploadFaceRange(arena, faceBase + activeStart, activeEnd - activeStart);
		}

		activeStart = start;
		activeEnd = end;
	}

	if (activeStart >= 0 && activeEnd > activeStart) {
		_faceRangeCalls++;
		uploadFaceRange(arena, faceBase + activeStart, activeEnd - activeStart);
	}
}

/**
 * Upload a mesh's packed faces: only the diff-collected ranges when
 * available, otherwise the full range (previous behavior when no copy —
 * and therefore no diff — happened).
 */
function uploadDiffOrFull(
	path: UploadPath,
	arena: number,
	faceBase: number,
	faceCount: number,
	diff: readonly MergedFaceRange[] | null,
): void {
	const previous = _uploadPath;
	_uploadPath = path;
	try {
		if (diff) {
			uploadFaceRanges(arena, faceBase, faceCount, diff);
		} else {
			uploadFaceRange(arena, faceBase, faceCount);
		}
	} finally {
		_uploadPath = previous;
	}
}

function uploadOffsetRange(base: number): void {
	if (!offsetBuffer) return;

	_offsetUploadBytes += OFFSETS_PER_GROUP * OFFSET_ENTRY_BYTES;
	_offsetUploadCalls++;

	writeBufferChunked(
		offsetBuffer,
		offsetCpu,
		base * OFFSET_ENTRY_BYTES,
		base * OFFSET_WORDS,
		OFFSETS_PER_GROUP * OFFSET_WORDS,
	);
}

// Splits a large upload into chunks no larger than the device's maxWriteBufferSize,
// which a single writeBuffer call would reject.
function writeBufferChunked(
	buffer: StorageBuffer,
	data: Uint32Array | Float32Array,
	dstByteOffset: number,
	srcElementOffset: number,
	elementCount: number,
): void {
	if (!engineRef || elementCount <= 0) return;

	const bytesPerElement = 4;
	const maxElements = Math.max(1, (maxWriteBytes / bytesPerElement) | 0);

	if (elementCount <= maxElements) {
		updateStorageBuffer(
			engineRef,
			buffer,
			data.subarray(srcElementOffset, srcElementOffset + elementCount),
			dstByteOffset,
		);
		return;
	}

	let remaining = elementCount;
	let dst = dstByteOffset;
	let src = srcElementOffset;

	while (remaining > 0) {
		const n = remaining > maxElements ? maxElements : remaining;

		updateStorageBuffer(engineRef, buffer, data.subarray(src, src + n), dst);

		dst += n * bytesPerElement;
		src += n;
		remaining -= n;
	}
}

/** Bind a material to the shared arenas (idempotent). */
export function registerPackedMaterial(material: ShaderMaterial): void {
	if (registeredMaterials.includes(material)) return;
	ensureArenas();
	registeredMaterials.push(material);

	// Babylon Lite's shader group builder is a SINGLETON (`getShaderGroupBuilder`).
	// Its `_rebuildSingle` is set by the *first* `buildShaderGroup` call for that
	// builder. In this app the first shader-material group built is the set of
	// non-instanced meshes (sky, cracks, highlights, ...), so the singleton's
	// `_rebuildSingle` becomes the PLAIN (non-thin-instance) rebuild. Every
	// 	shader mesh added later — including our thin-instance packed chunks — is
	// 	then rebuilt through that plain path, which omits the `instData` vertex
	// 	attribute our shader reads, producing a "struct member instData not found"
	// 	WGSL error.
	//
	// Fix: give every packed material its OWN independent `_buildGroup` (delegating
	// to the shared Lite builder but capturing its own `_rebuildSingle`). Each
	// packed material therefore builds its meshes through a dedicated group: when
	// that group is built it sees `thinInstances` and produces an instanced-aware
	// `_rebuildSingle`, which can no longer be clobbered by the plain singleton.
	type BuildGroupFn = ((
		sc: unknown,
		meshes: Array<unknown>,
	) => Promise<{
		renderables: unknown[];
		rebuildSingle?: (...a: unknown[]) => unknown;
	}>) & {
		_rebuildSingle?: (...a: unknown[]) => unknown;
		_materialFamily?: string;
	};
	const matAny = material as unknown as { _buildGroup?: BuildGroupFn };
	const shared = matAny._buildGroup;
	if (shared) {
		const own = (async (
			sc: unknown,
			meshes: Array<unknown>,
		): Promise<{
			renderables: unknown[];
			rebuildSingle?: (...a: unknown[]) => unknown;
		}> => {
			const result = await shared(sc, meshes);
			// Capture this group's instanced-aware rebuild as our own, separate
			// from the shared singleton's (which may be plain).
			own._rebuildSingle = result.rebuildSingle ?? shared._rebuildSingle;
			own._materialFamily = "shader";
			return result;
		}) as BuildGroupFn;
		own._materialFamily = "shader";
		own._rebuildSingle = shared._rebuildSingle;
		matAny._buildGroup = own;
	}

	// Bind the storage buffers exactly once per material. setShaderStorageBuffer
	// bumps the material's visibility epoch, which makes Lite rebuild individual
	// meshes; with the dedicated group above those rebuilds stay instanced.
	if (!boundMaterials.has(material)) {
		for (let i = 0; i < faceArenas.length; i++) {
			setShaderStorageBuffer(material, `faceData${i}`, faceArenas[i]?.buffer);
			faceArenas[i]!.bound = true;
		}
		if (offsetBuffer) {
			setShaderStorageBuffer(material, "chunkOffsets", offsetBuffer);
		}
		boundMaterials.add(material);
	}
}

export interface PackedMeshInput {
	name: string;
	material: ShaderMaterial;
	/** Interleaved face records (12 bytes = 3 u32 words per face), already in
	 *  the arena's native layout — packing is a plain contiguous copy. */
	faceData: Uint8Array;
	chunkOffsets: Float32Array; // length 192, stride 3
	position: [number, number, number];
	boundsMin: [number, number, number];
	boundsMax: [number, number, number];

	/**
	 * Optional revision stamps. A consumer that omits one gets the original
	 * behaviour of always re-deriving that aspect, so adding these is purely
	 * additive — no call site breaks by not supplying them.
	 *
	 * Must be strictly monotonic per mesh across calls. Reusing a stamp after a
	 * real change would silently skip the write and leave stale metadata, which
	 * is worse than the unconditional write this replaces.
	 */
	boundsRevision?: number;
	materialRevision?: number;
	positionRevision?: number;
	offsetRevision?: number;
}

// Single-entry module cache for face-data word views. Previously each mesh
// state cached its own view, pinning the merged group's whole ArrayBuffer
// until that mesh's next update (a stale second retention path on top of
// the group's own cache). One shared entry retains at most one buffer, and
// cleared on arena teardown. Views are consumed synchronously by the pack
// functions, so sharing one entry is safe.
let _viewBuf: ArrayBufferLike | null = null;
let _viewOff = -1;
let _viewLen = -1;
let _viewWords: Uint32Array | null = null;

function ensureFaceWordViews(input: PackedMeshInput): Uint32Array {
	const bytes = input.faceData;
	const wordLength = bytes.byteLength >>> 2;

	if (
		_viewWords !== null &&
		_viewBuf === bytes.buffer &&
		_viewOff === bytes.byteOffset &&
		_viewLen === wordLength
	) {
		return _viewWords;
	}

	if ((bytes.byteOffset & 3) !== 0) {
		throw new Error(
			`[PackedChunkMesh] faceData byteOffset ${bytes.byteOffset} is not 4-byte aligned`,
		);
	}

	_viewBuf = bytes.buffer;
	_viewOff = bytes.byteOffset;
	_viewLen = wordLength;
	_viewWords = new Uint32Array(bytes.buffer, bytes.byteOffset, wordLength);
	return _viewWords;
}

/**
 * Copy the given ranges into the arena mirror, collecting the sub-ranges
 * whose words actually changed. Dirty ranges from the merged-mesh manager
 * are member-slot granularity; within a slot most faces are usually
 * identical after a remesh, so uploading only differing faces cuts upload
 * bytes substantially. Returns ranges in the reused scratch buffer (valid
 * until the next pack call) — or the caller's ranges unchanged when no copy
 * happened (missing arena / empty input), preserving previous behavior.
 * Runs tolerate clean gaps up to FACE_UPLOAD_MERGE_GAP_FACES, mirroring the
 * merge uploadFaceRanges would do anyway.
 */
function packFaceRanges(
	state: PackedMeshState,
	input: PackedMeshInput,
	ranges: readonly MergedFaceRange[],
): readonly MergedFaceRange[] {
	resetDiffRanges();

	if (ranges.length === 0) return _diffRanges;

	const arena = faceArenas[state.faceArena];
	if (!arena) return ranges;

	const faceCount = input.faceData.byteLength / FACE_BYTES;
	if (faceCount <= 0) return ranges;

	const words = ensureFaceWordViews(input);
	const destination = arena.cpu;
	const destinationBase = state.faceBase * FACE_WORDS;

	const diffT0 = performance.now();
	let runStart = -1;
	let runEnd = -1;
	let cleanStreak = 0;
	let examined = 0;
	let dirty = 0;

	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i];
		let start = range.start;
		let count = range.count;

		if (start < 0) {
			count += start;
			start = 0;
		}

		if (count <= 0 || start >= faceCount) {
			continue;
		}

		const end = start + count > faceCount ? faceCount : start + count;

		for (let face = start; face < end; face++) {
			examined++;
			const dw = destinationBase + face * FACE_WORDS;
			const sw = face * FACE_WORDS;

			if (
				destination[dw] !== words[sw] ||
				destination[dw + 1] !== words[sw + 1] ||
				destination[dw + 2] !== words[sw + 2]
			) {
				destination[dw] = words[sw];
				destination[dw + 1] = words[sw + 1];
				destination[dw + 2] = words[sw + 2];
				dirty++;

				if (runStart < 0) runStart = face;
				runEnd = face + 1;
				cleanStreak = 0;
			} else if (runStart >= 0) {
				cleanStreak++;
				if (cleanStreak > FACE_UPLOAD_MERGE_GAP_FACES) {
					pushDiffRange(runStart, runEnd - runStart);
					runStart = -1;
					cleanStreak = 0;
				}
			}
		}
	}

	if (runStart >= 0) {
		pushDiffRange(runStart, runEnd - runStart);
	}

	_packDiffMs += performance.now() - diffT0;
	_diffRangeFaces += examined;
	_diffDirtyFaces += dirty;

	return _diffRanges;
}

/**
 * Copy all faces into the arena mirror. With `collectDiff`, compares each
 * face against the mirror's current contents (which equal the GPU's) and
 * returns the differing ranges in the reused scratch buffer; without it,
 * uses the native bulk copy and returns null. Null also means "no copy
 * happened" (missing arena / short view) — callers fall back to a full
 * upload, preserving previous behavior.
 */
function packFaces(
	state: PackedMeshState,
	input: PackedMeshInput,
	collectDiff = false,
): readonly MergedFaceRange[] | null {
	const arena = faceArenas[state.faceArena];
	if (!arena) return null;

	const faceCount = input.faceData.byteLength / FACE_BYTES;
	if (faceCount <= 0) return null;

	const words = ensureFaceWordViews(input);
	const requiredWords = faceCount * FACE_WORDS;

	if (words.length < requiredWords) {
		console.warn(
			`[PackedChunkMesh] face-data view is shorter than expected: ` +
				`${words.length} words for ${faceCount} faces.`,
		);
		return null;
	}

	const destination = arena.cpu;
	const destinationBase = state.faceBase * FACE_WORDS;

	if (!collectDiff) {
		destination.set(words.subarray(0, requiredWords), destinationBase);
		return null;
	}

	resetDiffRanges();
	const diffT0 = performance.now();
	let runStart = -1;
	let runEnd = -1;
	let cleanStreak = 0;
	let dirty = 0;

	for (let face = 0; face < faceCount; face++) {
		const dw = destinationBase + face * FACE_WORDS;
		const sw = face * FACE_WORDS;

		if (
			destination[dw] !== words[sw] ||
			destination[dw + 1] !== words[sw + 1] ||
			destination[dw + 2] !== words[sw + 2]
		) {
			destination[dw] = words[sw];
			destination[dw + 1] = words[sw + 1];
			destination[dw + 2] = words[sw + 2];
			dirty++;

			if (runStart < 0) runStart = face;
			runEnd = face + 1;
			cleanStreak = 0;
		} else if (runStart >= 0) {
			cleanStreak++;
			if (cleanStreak > FACE_UPLOAD_MERGE_GAP_FACES) {
				pushDiffRange(runStart, runEnd - runStart);
				runStart = -1;
				cleanStreak = 0;
			}
		}
	}

	if (runStart >= 0) {
		pushDiffRange(runStart, runEnd - runStart);
	}

	_packDiffMs += performance.now() - diffT0;
	_diffRangeFaces += faceCount;
	_diffDirtyFaces += dirty;

	return _diffRanges;
}

/**
 * Offset packing with fixed source and destination indexing.
 *
 * This avoids maintaining two incrementing cursors and lets JavaScript
 * engines optimize the fixed-stride loop more consistently.
 */
function packOffsets(state: PackedMeshState, input: PackedMeshInput): void {
	const source = input.chunkOffsets;
	const destinationBase = state.offsetBase * OFFSET_WORDS;

	for (let local = 0; local < MAX_LOCAL; local++) {
		const src = local * 3;
		const dst = destinationBase + local * OFFSET_WORDS;

		offsetCpu[dst] = source[src];
		offsetCpu[dst + 1] = source[src + 1];
		offsetCpu[dst + 2] = source[src + 2];
		offsetCpu[dst + 3] = 0;
	}
}

/**
 * True when the mirror block already holds exactly `input.chunkOffsets`
 * (and the GPU mirror invariant makes the GPU copy identical). Group-slot
 * offsets are constant per group, so most realloc updates would otherwise
 * re-pack and re-upload an unchanged 1 KB block.
 */
function offsetsMatch(state: PackedMeshState, input: PackedMeshInput): boolean {
	const source = input.chunkOffsets;
	const destinationBase = state.offsetBase * OFFSET_WORDS;

	for (let local = 0; local < MAX_LOCAL; local++) {
		const src = local * 3;
		const dst = destinationBase + local * OFFSET_WORDS;

		if (
			offsetCpu[dst] !== source[src] ||
			offsetCpu[dst + 1] !== source[src + 1] ||
			offsetCpu[dst + 2] !== source[src + 2] ||
			offsetCpu[dst + 3] !== 0
		) {
			return false;
		}
	}

	return true;
}

function updateOffsetsIfNeeded(
	state: PackedMeshState,
	input: PackedMeshInput,
): void {
	const revision = input.offsetRevision;

	/*
	 * Ohne Revision bleibt das kompatible Always-Upload-Verhalten erhalten.
	 */
	if (revision !== undefined && revision === state.offsetRevision) {
		return;
	}

	if (!offsetsMatch(state, input)) {
		packOffsets(state, input);
		uploadOffsetRange(state.offsetBase);
	}

	state.offsetRevision = revision ?? Number.NaN;
}

export function createPackedChunkMesh(input: PackedMeshInput): Mesh | null {
	const engine = engineRef;
	const scene = sceneRef;

	if (!engine || !scene) {
		console.warn(
			"[PackedChunkMesh] cannot create mesh before arena initialization.",
		);
		return null;
	}

	const faceCount = input.faceData.byteLength / FACE_BYTES;

	if (!Number.isInteger(faceCount)) {
		console.warn(
			`[PackedChunkMesh] skipping mesh for "${input.name}": ` +
				`invalid face count ${faceCount}.`,
		);
		return null;
	}

	const allocation = allocFaces(faceCount);

	if (allocation.arena < 0) {
		console.warn(
			`[PackedChunkMesh] skipping mesh for "${input.name}": face arenas ` +
				`full (${totalFacesUsed()}/${totalFaceCapacity()}).`,
		);
		return null;
	}

	const offsetBase = allocOffsetBlock();

	const indirectSlot = allocIndirectSlot();
	const sharedParams =
		sharedParamsBuffer !== null && indirectSlot < PARAMS_SHARED_SLOTS;
	const paramsBuffer = sharedParams ? null : createFallbackParamsBuffer();

	const state: PackedMeshState = {
		faceArena: allocation.arena,
		faceBase: allocation.base,
		faceCount,
		blockCapacity: allocation.capacity,
		offsetBase,
		paramsBuffer,
		indirectSlot,
		// NaN never compares equal to an incoming number OR to undefined, so
		// the first applyMeshMeta always writes every aspect regardless of what
		// the caller supplied.
		boundsRevision: Number.NaN,
		materialRevision: Number.NaN,
		positionRevision: Number.NaN,
		offsetRevision: input.offsetRevision ?? Number.NaN,
	};

	writeParams(state, allocation.arena, offsetBase, allocation.base);

	packFaces(state, input);

	if (!offsetsMatch(state, input)) {
		packOffsets(state, input);
		uploadOffsetRange(offsetBase);
	}

	_meshCreateCount++;
	{
		const previous = _uploadPath;
		_uploadPath = "create";
		try {
			uploadFaceRange(allocation.arena, allocation.base, faceCount);
		} finally {
			_uploadPath = previous;
		}
	}

	let mesh: Mesh;

	try {
		mesh = createMeshFromStorageBuffer(engine, input.name, {
			storage: sharedParams ? sharedParamsBuffer! : paramsBuffer!,
			indices: sharedQuadIndexBuffer!,
			indexFormat: "uint32",
			indexCount: SHARED_QUAD_INDICES.length,
			vertexCount: PARAMS_VERTEX_COUNT,
			arrayStride: PARAMS_VERTEX_FLOATS * 4,
			baseVertex: sharedParams ? indirectSlot * PARAMS_VERTEX_COUNT : 0,
			boundMin: input.boundsMin,
			boundMax: input.boundsMax,
		});
	} catch (error) {
		freeFaces(allocation.arena, allocation.base, allocation.capacity);
		freeOffsetBlock(offsetBase);
		releaseIndirectSlot(indirectSlot);
		if (paramsBuffer) {
			GPU_RETIREMENT_QUEUE.retireStorageBuffer(paramsBuffer);
		}
		throw error;
	}

	mesh.material = input.material;
	mesh.pickable = false;

	/*
	 * Initialize the visibility-gate bitmask (see MeshVisibility) up front so
	 * every packed mesh shares one object shape from birth; setting it lazily
	 * on first gate would add a dynamic property and shift the hidden class.
	 * 0 = base visible, not culled — the default state.
	 */
	(mesh as { __vis?: number }).__vis = 0;

	applyMeshMeta(mesh, state, input);

	setMeshIndexedIndirect(
		mesh,
		indirectBuffer!,
		indirectSlot * INDIRECT_BYTES_PER_DRAW,
	);
	writeIndirectArgs(state, faceCount);

	addToScene(scene, mesh);
	meshState.set(mesh, state);
	livePackedMeshes.add(mesh);
	ensureInstancedBuild(input.material, mesh);

	/*
	 * The mesh is now in the scene with a real draw count and its face block
	 * uploaded — this is the point where "on screen" becomes true, so this is
	 * where end-to-end latency is meaningful.
	 */
	noteChunkStage(ChunkPipelineStage.UploadQueued);
	noteChunkStage(ChunkPipelineStage.Renderable);

	return mesh;
}

export function updatePackedChunkMesh(
	mesh: Mesh,
	input: PackedMeshInput,
	dirtyRanges?: readonly MergedFaceRange[] | null,
): Mesh {
	const state = meshState.get(mesh);

	if (!state) {
		return createPackedChunkMesh(input) ?? mesh;
	}

	const faceCount = input.faceData.byteLength / FACE_BYTES;

	if (!Number.isInteger(faceCount)) {
		console.warn(
			`[PackedChunkMesh] skipping update: face data length ` +
				`${input.faceData.byteLength} is not divisible by ${FACE_BYTES}.`,
		);
		return mesh;
	}

	if (faceCount === state.faceCount) {
		applyMeshMeta(mesh, state, input);

		if (dirtyRanges?.length === 0) {
			return mesh;
		}

		if (dirtyRanges && dirtyRanges.length > 0) {
			uploadDiffOrFull(
				"sameCountRanged",
				state.faceArena,
				state.faceBase,
				faceCount,
				packFaceRanges(state, input, dirtyRanges),
			);
		} else {
			uploadDiffOrFull(
				"sameCountFull",
				state.faceArena,
				state.faceBase,
				faceCount,
				packFaces(state, input, true),
			);
		}

		/*
		 * Offsets are intentionally not uploaded here. This preserves the
		 * original behavior, which treats same-count updates as face-only
		 * changes plus metadata changes.
		 */
		return mesh;
	}

	// `allocFaces` may compact an arena before returning. Keep these mutable so
	// the old block is always released at its post-compaction coordinates. Using
	// the coordinates captured before allocFaces() can release a different mesh's
	// relocated block and leaves the two meshes effectively transposed.
	let oldArenaIndex = state.faceArena;
	let oldBase = state.faceBase;
	const oldCount = state.faceCount;

	/*
	 * SHRINK fast path — keep the existing block head, release only its tail.
	 *
	 * Shrinkage is routine (LOD changes, occlusion, block edits) and the
	 * generic path below reallocates the block, which changes `faceBase`.
	 * Keeping the block head in place leaves the position stream untouched,
	 * so only the indirect draw's instance count has to move.
	 *
	 * The freed tail becomes an ordinary hole, so a later regrow finds it via
	 * tryExtendFaces and stays in place too.
	 */
	if (faceCount < oldCount) {
		const tailBase = oldBase + faceCount;
		const tailCount = oldCount - faceCount;

		// Only safe when the block is a contiguous allocation inside the arena.
		if (
			faceCount > 0 &&
			tailBase + tailCount <= (faceArenas[oldArenaIndex]?.used ?? 0)
		) {
			freeFaces(oldArenaIndex, tailBase, tailCount);
			state.faceCount = faceCount;
			state.blockCapacity = faceCount;

			if (dirtyRanges) {
				uploadDiffOrFull(
					"shrinkRanged",
					oldArenaIndex,
					oldBase,
					faceCount,
					packFaceRanges(state, input, dirtyRanges),
				);
			} else {
				uploadDiffOrFull(
					"shrinkFull",
					oldArenaIndex,
					oldBase,
					faceCount,
					packFaces(state, input, true),
				);
			}

			/*
			 * Count-only: the block head is unchanged, so the position stream
			 * still carries the right constants. Only the draw arguments move.
			 */
			writeIndirectArgs(state, faceCount);

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

	/*
	 * Fast path: growth within the block's allocated capacity, or extension
	 * into the arena tail / an adjacent free interval (with slack).
	 */
	if (faceCount > oldCount) {
		const arena = faceArenas[oldArenaIndex];
		let inPlace = false;

		if (arena) {
			if (faceCount <= state.blockCapacity) {
				inPlace = true;
			} else {
				const targetCapacity = desiredCapacity(faceCount);

				if (
					tryExtendFaces(
						arena,
						oldArenaIndex,
						oldBase,
						state.blockCapacity,
						targetCapacity,
					)
				) {
					state.blockCapacity = targetCapacity;
					inPlace = true;
				}
			}
		}

		if (inPlace) {
			state.faceCount = faceCount;

			if (dirtyRanges) {
				uploadDiffOrFull(
					"extendRanged",
					oldArenaIndex,
					oldBase,
					faceCount,
					packFaceRanges(state, input, dirtyRanges),
				);
			} else {
				uploadDiffOrFull(
					"extendFull",
					oldArenaIndex,
					oldBase,
					faceCount,
					packFaces(state, input, true),
				);
			}

			// The block head is unchanged; only the instance count moved.
			writeIndirectArgs(state, faceCount);

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

	let allocation = allocFaces(faceCount);

	/*
	 * allocFaces() can have moved this mesh while defragmenting. Refresh the
	 * source block coordinates before any free/snapshot below. The compacted
	 * draw constants were already patched by compactArena(), so only the
	 * coordinates need to be re-read here.
	 */
	oldArenaIndex = state.faceArena;
	oldBase = state.faceBase;

	let oldBlockFreed = false;
	let snapshot: Uint32Array | null = null;

	if (allocation.arena < 0 && oldCount > 0) {
		const oldArena = faceArenas[oldArenaIndex];

		/*
		 * This is the sole unavoidable large temporary allocation in the
		 * recovery path. It is needed because allocFaces may compact arenas
		 * while retrying, so merely remembering the old coordinates is not
		 * enough to restore the original geometry safely.
		 */
		if (oldArena) {
			snapshot = oldArena.cpu.slice(
				oldBase * FACE_WORDS,
				(oldBase + oldCount) * FACE_WORDS,
			);
		}

		freeFaces(oldArenaIndex, oldBase, state.blockCapacity);
		oldBlockFreed = true;

		/*
		 * The old block is now a hole. Hide it from a possible retry compaction;
		 * otherwise compactArena() would still collect this state as a live mesh
		 * and copy data out of the block that was just freed.
		 */
		state.faceCount = 0;
		state.blockCapacity = 0;
		allocation = allocFaces(faceCount);

		if (allocation.arena < 0) {
			const restore =
				snapshot === null
					? { arena: -1, base: -1, capacity: 0 }
					: allocFaces(oldCount);

			if (restore.arena >= 0 && snapshot !== null) {
				const restoreArena = faceArenas[restore.arena];
				restoreArena.cpu.set(snapshot, restore.base * FACE_WORDS);

				state.faceArena = restore.arena;
				state.faceBase = restore.base;
				state.faceCount = oldCount;
				state.blockCapacity = restore.capacity;

				{
					const previous = _uploadPath;
					_uploadPath = "restore";
					try {
						uploadFaceRange(restore.arena, restore.base, oldCount);
					} finally {
						_uploadPath = previous;
					}
				}

				if (restore.arena !== oldArenaIndex || restore.base !== oldBase) {
					writeParams(state, restore.arena, state.offsetBase, restore.base);
					writeIndirectArgs(state, oldCount);
				}

				console.warn(
					`[PackedChunkMesh] arenas exhausted for remesh ` +
						`(${oldCount} -> ${faceCount} faces); kept previous geometry.`,
				);

				return mesh;
			}

			setMeshBaseVisible(mesh, false);

			console.error(
				`[PackedChunkMesh] arena restore failed for ${faceCount}-face ` +
					`remesh; mesh hidden until its next successful update.`,
			);

			return mesh;
		}
	}

	if (allocation.arena < 0) {
		console.warn(
			`[PackedChunkMesh] skipping update for chunk mesh: face arenas ` +
				`full (${totalFacesUsed()}/${totalFaceCapacity()}).`,
		);
		return mesh;
	}

	if (!oldBlockFreed) {
		freeFaces(oldArenaIndex, oldBase, state.blockCapacity);
	}

	state.faceArena = allocation.arena;
	state.faceBase = allocation.base;
	state.faceCount = faceCount;
	state.blockCapacity = allocation.capacity;

	// No diff on realloc: the destination is a fresh/stale hole whose
	// contents are unrelated to the new faces, so diffing is a JS loop that
	// finds ~everything dirty. Native bulk copy + full upload instead
	// (diff stays for same-count/shrink/extend, where the block already
	// holds this mesh's previous geometry).
	const reallocDiff = packFaces(state, input);

	/*
	 * offsetBase does not change during remeshing, but chunkOffsets may.
	 */
	updateOffsetsIfNeeded(state, input);

	uploadDiffOrFull(
		"realloc",
		allocation.arena,
		allocation.base,
		faceCount,
		reallocDiff,
	);

	writeParams(state, allocation.arena, state.offsetBase, allocation.base);
	writeIndirectArgs(state, faceCount);

	applyMeshMeta(mesh, state, input);
	return mesh;
}

// Refresh the per-mesh transform/bounds/visibility state from `input`
// without allocating (reuses the retained bound arrays).
function applyMeshMeta(
	mesh: Mesh,
	state: PackedMeshState,
	input: PackedMeshInput,
): void {
	/*
	 * Revision-gated, aspect by aspect.
	 *
	 * Each aspect is skipped when the consumer reports the same revision as
	 * last time. A consumer that omits revisions passes `undefined`, which
	 * never compares equal, so it keeps the original always-write behaviour —
	 * this is additive and cannot silently skip a real change from a caller
	 * that did not opt in.
	 */
	const boundsRevision = input.boundsRevision;

	if (boundsRevision !== state.boundsRevision) {
		state.boundsRevision = boundsRevision ?? Number.NaN;

		let boundMin = state.boundMin;
		if (boundMin) {
			boundMin[0] = input.boundsMin[0];
			boundMin[1] = input.boundsMin[1];
			boundMin[2] = input.boundsMin[2];
		} else {
			boundMin = [input.boundsMin[0], input.boundsMin[1], input.boundsMin[2]];
			state.boundMin = boundMin;
		}

		let boundMax = state.boundMax;
		if (boundMax) {
			boundMax[0] = input.boundsMax[0];
			boundMax[1] = input.boundsMax[1];
			boundMax[2] = input.boundsMax[2];
		} else {
			boundMax = [input.boundsMax[0], input.boundsMax[1], input.boundsMax[2]];
			state.boundMax = boundMax;
		}

		mesh.boundMin = boundMin;
		mesh.boundMax = boundMax;

		// Respect the F7 diagnostic override: a rebuild must not silently
		// re-show geometry the operator has switched off. This only re-asserts
		// the `base` gate; a culled mesh stays culled.
		setMeshBaseVisible(mesh, chunkMeshesVisible);
	}

	if (input.materialRevision !== state.materialRevision) {
		state.materialRevision = input.materialRevision ?? Number.NaN;

		if (mesh.material !== input.material) {
			mesh.material = input.material;
		}
	}

	if (input.positionRevision !== state.positionRevision) {
		state.positionRevision = input.positionRevision ?? Number.NaN;

		const position = mesh.position;
		const x = input.position[0];
		const y = input.position[1];
		const z = input.position[2];

		if (position.x !== x || position.y !== y || position.z !== z) {
			position.set(x, y, z);
		}
	}
}

/*
 * PERF DIAGNOSTIC (F7): live packed chunk meshes, kept only so their draw
 * contribution can be switched off wholesale.
 *
 * When frame CPU is a few milliseconds, every queue is empty and frames are
 * still slow, the cost is on the GPU and the only way to attribute it is to
 * remove one class of draw at a time. `meshState` is a WeakMap (not
 * iterable), so this Set mirrors the live set purely for that purpose.
 * Nothing in the render path reads it.
 */
const livePackedMeshes = new Set<Mesh>();
let chunkMeshesVisible = true;

export function areChunkMeshesVisible(): boolean {
	return chunkMeshesVisible;
}

/**
 * Toggle visibility of every packed chunk mesh. Packed chunks are the bulk
 * of the world's draw work (hundreds of groups sharing a handful of arenas),
 * so this separates "chunk geometry/raster cost" from far tiles, sky and
 * distant terrain. Does not touch uploads or dirty state: arena contents and
 * group rebuilds survive, so re-enabling restores the full picture at once.
 */
export function setChunkMeshesVisible(visible: boolean): boolean {
	chunkMeshesVisible = visible;
	for (const mesh of livePackedMeshes) {
		setMeshBaseVisible(mesh, visible);
	}
	return visible;
}

/**
 * Point every live packed mesh using `from` at `to`, for a hot shader-variant
 * swap (e.g. toggling normal maps/reflections). Lite rebuilds each mesh's
 * renderable on the next material-swap drain. Returns the number swapped.
 */
export function replacePackedMeshMaterial(
	from: ShaderMaterial,
	to: ShaderMaterial,
): number {
	if (from === to) {
		return 0;
	}

	let swapped = 0;

	for (const mesh of livePackedMeshes) {
		if (mesh.material === from) {
			mesh.material = to;
			swapped++;
		}
	}

	return swapped;
}

export function disposePackedMesh(mesh: Mesh): void {
	const state = meshState.get(mesh);

	livePackedMeshes.delete(mesh);

	if (sceneRef && mesh) {
		removeFromScene(sceneRef, mesh);
	}

	if (state) {
		meshState.delete(mesh);

		freeFaces(state.faceArena, state.faceBase, state.blockCapacity);
		freeOffsetBlock(state.offsetBase);

		/*
		 * Zero the draw record before the slot can be reused, so a stale
		 * recorded draw executes as a no-op. The borrow itself is dropped by
		 * Lite's retirement observer when the mesh is disposed; the position
		 * stream is retired behind the shared GPU fence.
		 */
		clearIndirectArgs(state.indirectSlot);
		releaseIndirectSlot(state.indirectSlot);
		if (state.paramsBuffer) {
			GPU_RETIREMENT_QUEUE.retireStorageBuffer(state.paramsBuffer);
		}
	}

	scheduleDeferredDisposal(mesh);
}

export function destroyPackedArenas(): void {
	for (const mesh of meshState.keys()) {
		if (sceneRef) {
			removeFromScene(sceneRef, mesh);
		}

		scheduleDeferredDisposal(mesh);
	}

	for (const state of meshState.values()) {
		if (state.paramsBuffer) {
			GPU_RETIREMENT_QUEUE.retireStorageBuffer(state.paramsBuffer);
		}
	}

	meshState.clear();
	livePackedMeshes.clear();

	// Snapshot before the resets below. The queue holds its own references and
	// flushes on a later fence, so the live arrays may be emptied here.
	const arenas = faceArenas;
	const offsets = offsetBuffer;

	// The arenas and the offset set are torn down through the shared queue so
	// they share ONE fence with the meshes retired just above. Previously this
	// registered a second, independent onGpuWorkDone() continuation, which meant
	// two fences whose completion order was arbitrary — and the offset buffer is
	// still referenced by every packed material at this point.
	for (let i = 0; i < arenas.length; i++) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(arenas[i].buffer);
	}

	if (offsets) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(offsets);
	}

	if (indirectBuffer) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(indirectBuffer);
	}

	if (sharedQuadIndexBuffer) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(sharedQuadIndexBuffer);
	}

	if (sharedParamsBuffer) {
		GPU_RETIREMENT_QUEUE.retireStorageBuffer(sharedParamsBuffer);
	}

	faceArenas = [];
	offsetBuffer = null;
	offsetCpu = new Float32Array(0);
	offsetCapacityGroups = 0;
	offsetUsedGroups = 0;
	indirectBuffer = null;
	indirectCpu = new Uint32Array(0);
	indirectCapacity = 0;
	indirectHighWater = 0;
	indirectFreeSlots.length = 0;
	indirectDirtyFlags = new Uint8Array(0);
	indirectDirtyList.length = 0;
	paramsCpu = new Float32Array(0);
	paramsDirtyFlags = new Uint8Array(0);
	paramsDirtyList.length = 0;
	drawFlushQueued = false;
	drawFlushScene = null;
	sharedQuadIndexBuffer = null;
	sharedParamsBuffer = null;
	_viewBuf = null;
	_viewWords = null;
	_viewOff = -1;
	_viewLen = -1;

	offsetFree.length = 0;
	_freeIntervalPool.length = 0;
	_compactEntries.length = 0;

	registeredMaterials.length = 0;
	boundMaterials.clear();
	forcedBuilds.clear();

	/*
	 * Nothing further to drain here: the retired meshes, arenas and offset
	 * buffer are now referenced only by GPU_RETIREMENT_QUEUE, which keeps them
	 * alive until its fence resolves. They must NOT be released synchronously,
	 * because the GPU may still be reading them.
	 */
	engineRef = null;
	sceneRef = null;
}

// Diagnostics: packed-mesh memory footprint (bytes). Instance bytes count the
// per-mesh params streams plus the shared indirect-arguments allocation;
// arenas count CPU copy + GPU mirror.
export function getPackedMeshMemoryStats(): {
	meshes: number;
	instanceBytes: number;
	arenaCapacityFaces: number;
	arenaUsedFaces: number;
	arenaBytes: number;
	offsetBytes: number;
} {
	const meshes = meshState.size;

	// Params: fixed shared arena (when allocated) plus per-mesh fallback
	// buffers for meshes beyond shared capacity.
	let fallbackParams = 0;
	for (const state of meshState.values()) {
		if (state.paramsBuffer) fallbackParams++;
	}

	let instanceBytes = fallbackParams * PARAMS_BYTES;

	if (sharedParamsBuffer) {
		instanceBytes += PARAMS_SHARED_SLOTS * PARAMS_BYTES;
	}

	// Shared indirect-argument records (allocated capacity, CPU mirror not
	// double-counted: the mirror is one word array over the same records).
	instanceBytes += indirectCapacity * INDIRECT_BYTES_PER_DRAW;

	let arenaCapacityFaces = 0;
	let arenaUsedFaces = 0;

	for (let i = 0; i < faceArenas.length; i++) {
		const arena = faceArenas[i];
		arenaCapacityFaces += arena.capacity;
		arenaUsedFaces += arena.used;
	}

	return {
		meshes,
		instanceBytes,
		arenaCapacityFaces,
		arenaUsedFaces,
		// CPU mirror plus GPU storage buffer.
		arenaBytes: arenaCapacityFaces * FACE_BYTES * 2,
		// CPU mirror plus GPU storage buffer.
		offsetBytes: offsetCpu.byteLength * 2,
	};
}

/**
 * Cumulative storage-upload accounting. Non-destructive — see the counter
 * block for why.
 *
 * `faceCalls` counts whole-range writes; `faceRangeCalls` counts the ranged
 * path where one flush issues one call per dirty range. A large
 * `faceRangeCalls` alongside modest `faceBytes` is the call-bound signature
 * (merging nearby dirty ranges would help). A large `peakFaceUploadBytes`
 * with few calls is the byte-bound signature (only uploading less helps).
 */
export function getPackedUploadStats(): {
	faceBytes: number;
	faceCalls: number;
	faceRangeCalls: number;
	peakFaceUploadBytes: number;
	instanceBytes: number;
	instanceCalls: number;
	offsetBytes: number;
	offsetCalls: number;
	arenaGrows: number;
	arenaCompactions: number;
	offsetGrows: number;
	/** Face-upload bytes attributed to each update path. */
	faceBytesByPath: Record<UploadPath, number>;
	/** uploadFaceRange calls attributed to each update path. */
	faceCallsByPath: Record<UploadPath, number>;
	/** Bytes uploaded by arena-growth mapped creation uploads. */
	growthUploadBytes: number;
	/** Successful packed mesh creations since reset. */
	meshCreates: number;
	/** Faces examined by pack diffing since reset. */
	diffRangeFaces: number;
	/** Of those, faces whose words actually changed. */
	diffDirtyFaces: number;
	/** Cumulative milliseconds spent in pack diff loops since reset. */
	packDiffMs: number;
} {
	return {
		faceBytes: _faceUploadBytes,
		faceCalls: _faceUploadCalls,
		faceRangeCalls: _faceRangeCalls,
		peakFaceUploadBytes: _peakFaceUploadBytes,
		instanceBytes: _instanceUploadBytes,
		instanceCalls: _instanceUploadCalls,
		offsetBytes: _offsetUploadBytes,
		offsetCalls: _offsetUploadCalls,
		arenaGrows: _arenaGrowCount,
		arenaCompactions: _arenaCompactionCount,
		offsetGrows: _offsetGrowCount,
		faceBytesByPath: { ..._pathBytes },
		faceCallsByPath: { ..._pathCalls },
		growthUploadBytes: _growthUploadBytes,
		meshCreates: _meshCreateCount,
		diffRangeFaces: _diffRangeFaces,
		diffDirtyFaces: _diffDirtyFaces,
		packDiffMs: _packDiffMs,
	};
}

/**
 * Monotonic count of every face byte ever uploaded. Never reset.
 *
 * The merged-group flush loop samples this to bound how much GPU upload work a
 * single flush may enqueue. It is monotonic on purpose: a reset-per-flush
 * counter would make the budget depend on read order.
 */
export function getTotalFaceUploadBytes(): number {
	return _totalFaceUploadBytes;
}

/** Begin a fresh measurement window (used by the F5 profiler dump). */
export function resetPackedUploadStats(): void {
	_faceUploadBytes = 0;
	_faceUploadCalls = 0;
	_faceRangeCalls = 0;
	_offsetUploadBytes = 0;
	_offsetUploadCalls = 0;
	_peakFaceUploadBytes = 0;
	_instanceUploadBytes = 0;
	_instanceUploadCalls = 0;
	_arenaGrowCount = 0;
	_arenaCompactionCount = 0;
	_offsetGrowCount = 0;
	for (const key of Object.keys(_pathBytes) as UploadPath[]) {
		_pathBytes[key] = 0;
		_pathCalls[key] = 0;
	}
	_growthUploadBytes = 0;
	_meshCreateCount = 0;
	_diffRangeFaces = 0;
	_diffDirtyFaces = 0;
	_packDiffMs = 0;
}
