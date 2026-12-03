/**
 * GPU face-decoding mesh layer (thin-instance variant).
 *
 * Every chunk face is drawn as one instance of a single shared quad
 * (4 verts / 6 indices). Packed face data lives in a global storage buffer
 * (faceData) and per-group chunk origins in a second global buffer
 * (chunkOffsets). The vertex shader selects the face via
 * `@builtin(instance_index)` combined with a per-mesh `faceBase` offset that is
 * carried in the compact per-instance record (instData.x).
 *
 * Each face is 3 u32 words (12 bytes — see QuadBuffer.ts for the bit layout);
 * the per-face local chunk index (0..63) is OR'd into word2 byte 3 during
 * merged-group assembly, and the group's chunkOffsets base rides in the
 * instance record (instData.z), so no 4th word is needed.
 *
 * Babylon Lite 1.11 has no instanced-draw support in the plain ShaderMaterial
 * path (drawIndexed is called with no instance count), but it DOES support
 * thin instances: a mesh with `mesh.thinInstances` set is drawn `ti.count`
 * times, each with a `@builtin(instance_index)`, and the instance data is
 * supplied as a vertex buffer. We exploit that — and, via a patch-package
 * patch to lite ("compact instance mode", ti.compact), each instance carries
 * only ONE vec4<f32> instead of a full 4x4 matrix:
 *   instData.x = faceBase · instData.y = arena index · instData.z = offsetBase
 * Each mesh gets `ti.count = faceCount`. The patched Lite layout binds compact
 * metadata records as a per-vertex buffer. The four records are
 * identical, so every face reuses the same metadata while the shader reads
 * `faceData[faceBase + instanceIndex]`.
 *
 * Because `setShaderStorageBuffer` is material-wide, all meshes share ONE arena;
 * each mesh only carries its integer `faceBase` offset via the instance record.
 * No thin-instance colors, no identity-matrix arrays, no per-mesh storage
 * buffers.
 */
import {
	addToScene,
	createMeshFromData,
	createStorageBuffer,
	type EngineContext,
	type Mesh,
	removeFromScene,
	type SceneContext,
	type ShaderMaterial,
	type StorageBuffer,
	setShaderStorageBuffer,
	setThinInstances,
	updateStorageBuffer,
} from "@babylonjs/lite";
import { GPU_RETIREMENT_QUEUE } from "@/code/Lib/GpuRetirementQueue";
import { notePipelineWork } from "@/code/Lib/PipelineStats";
import {
	ChunkPipelineStage,
	noteChunkStage,
} from "@/code/World/Chunk/Loading/ChunkPipeline";
import { setMeshBaseVisible } from "../../Occlusion/MeshVisibility.js";
import { SETTING_PARAMS } from "../../Settings/SETTINGS_PARAMS";
import type { MergedFaceRange } from "./MergedMeshManager.js";

// Babylon Lite's public type surface omits the thinInstances field and a few
// runtime-only fields this module relies on. These local extension interfaces
// describe the real shape so we can use a single, direct cast.
interface EngineWithDevice extends EngineContext {
	_device: GPUDevice;
}
interface PackedMesh extends Mesh {
	thinInstances?: {
		matrices: Float32Array;
		count: number;
		/** Compact instance mode (patch-package patch to lite): each instance
		 *  is a single vec4<f32> (16 B) instead of a full mat4 (64 B). */
		compact?: boolean;
		/** Reuse the first compact record for every face instance. */
		compactConstant?: boolean;
		_capacity: number;
		_version: number;
		_gpuBuffer: GPUBuffer | null;
		_gpuBufferStorage: boolean;
		_gpuVersion: number;
		_dirtyMin: number;
		_dirtyMax: number;
		_colorVersion?: number;
		_colorDirtyMin?: number;
		_colorDirtyMax?: number;
		_colorGpuBuffer?: GPUBuffer | null;
		_colorGpuBufferStorage?: boolean;
		_colorGpuVersion?: number;
		_gpuCullingEnabled?: boolean;
	};
}

export const USE_GPU_FACE_DECODING = true;

const MAX_LOCAL = 64; // subchunks per group (GROUP_SIZE^3)
const OFFSETS_PER_GROUP = MAX_LOCAL; // vec4 entries per group block
// log2(OFFSETS_PER_GROUP) — OFFSETS_PER_GROUP (== MAX_LOCAL) must stay a
// power of two for allocOffsetBlock/freeOffsetBlock's shifts below to stay
// equivalent to `* OFFSETS_PER_GROUP` / `/ OFFSETS_PER_GROUP`.
const OFFSETS_PER_GROUP_SHIFT = 6;

const SHARED_QUAD_POSITIONS = new Float32Array([
	0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1,
]);
const SHARED_QUAD_NORMALS = new Float32Array(12);
const SHARED_QUAD_INDICES = new Uint32Array([0, 2, 1, 0, 3, 2]);

// Compact per-instance record layout: one vec4<f32> (4 floats) per face,
// written by buildInstanceData and read by the shader as `instData`:
//   x = faceBase · y = arena index · z = chunkOffsets base · w = unused
const INSTANCE_FLOATS = 4;
// Compact thin-instance stride in bytes (one vec4<f32> per face). Mirrors
// lite's `thin-instance-gpu.js` so the diagnostic byte counts match what the
// driver actually receives.
const INSTANCE_STRIDE_BYTES = INSTANCE_FLOATS * 4;
const CONSTANT_INSTANCE_VERTEX_COUNT = 4;
const CONSTANT_INSTANCE_DATA_ELEMENTS =
	CONSTANT_INSTANCE_VERTEX_COUNT * INSTANCE_FLOATS;
const FACE_BASE_INSTANCE_INDEX = 0;
const ARENA_INSTANCE_INDEX = 1;
const OFFSET_BASE_INSTANCE_INDEX = 2;

// Retain the existing safety limit.
const MAX_INSTANCE_DATA_ELEMENTS = 1 << 23;

const MAX_FREE_INTERVAL_POOL_SIZE = 4096;

interface FreeInterval {
	base: number;
	count: number;
}

interface PackedMeshState {
	faceArena: number;
	faceBase: number;
	faceCount: number;
	offsetBase: number;

	instanceMatrices?: Float32Array;
	instanceLanesValid?: number;

	boundMin?: [number, number, number];
	boundMax?: [number, number, number];

	faceWords?: Uint32Array;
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
	const newLength = free.length - 1;

	for (let i = index; i < newLength; i++) {
		free[i] = free[i + 1];
	}

	free.length = newLength;
	return node;
}
function insertIntervalAt(
	free: FreeInterval[],
	index: number,
	node: FreeInterval,
): void {
	const oldLength = free.length;
	free.length = oldLength + 1;

	for (let i = oldLength; i > index; i--) {
		free[i] = free[i - 1];
	}

	free[index] = node;
}

let offsetCpu = new Float32Array(0);
let offsetCapacityGroups = 0;
let offsetUsedGroups = 0;
const offsetFree: number[] = []; // free block indices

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

// PERF DIAGNOSTIC: compact thin-instance (winding-record) upload accounting.
// This is the sibling of the far-tile counter, and it is the one that matches
// the DevTools `writeBuffer` entry: face words are uploaded inline by
// updateStorageBuffer (visible as `updateStorageBuffer`), but the 16 B/face
// instance records are only marked dirty HERE and then drained later by Lite's
// syncThinInstanceGpuData during _record() — surfacing as the opaque native
// `writeBuffer` charged to engine._renderFn. Counting only face bytes therefore
// misses the single largest upload source.
let _instanceUploadBytes = 0;
let _instanceUploadCalls = 0;
let _instanceFullUploads = 0;
let _instanceRangedUploads = 0;
let _peakInstanceUploadBytes = 0;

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
const FACE_WORD_BYTES = 12;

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
	const primaryCapacity = Math.max(1, Math.min(262_144, maxFaces));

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
	const maxFaces = Math.floor(maxStorageBindingBytes / FACE_BYTES);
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
// arena < 0 means allocation failed (all arenas full and no new arena could
// be created — e.g. maxFaceArenas reached).
interface FaceAlloc {
	arena: number;
	base: number;
}

// Grow an existing arena in place up to the binding cap: reallocate its CPU
// array + GPU buffer (preserving existing faces) and rebind every material.
// The buffer identity changes, so materials re-bind; the group-build path
// keeps the instanced pipeline, so this is safe.
function growArena(arena: FaceArena, index: number): void {
	const maxFaces = Math.floor(maxStorageBindingBytes / FACE_BYTES);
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
	return Math.floor(maxStorageBindingBytes / FACE_BYTES);
}

// Aggregate cap on face storage across ALL arenas (CPU copy AND GPU mirror).
// Individually each arena may grow to its 128 MiB binding cap; with the usual
// 6 arenas that permits ~0.8 GB of face data — and heap snapshots showed
// exactly that: several full-capacity 134 MB arena buffers for what is
// typically tens of MB of live geometry. The budget gates GROWTH only: the
// initial 6 × 262k-face (~3 MiB) arenas always fit, and when growth is
// refused allocFaces returns arena:-1, which every caller already handles
// by skipping the mesh update with a warning.
const _arenaBudgetBytes = SETTING_PARAMS.ARENA_BUDGET_MB * 1024 * 1024;
let _arenaBudgetWarned = false;

function arenaBudgetFaces(): number {
	return Math.floor(_arenaBudgetBytes / FACE_BYTES);
}

function allocFaces(count: number): FaceAlloc {
	if (count <= 0) {
		return { arena: 0, base: 0 };
	}

	const maxFaces = maxFacesPerArena();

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
					const leftover = node.count - count;

					if (leftover > 0) {
						node.base = base + count;
						node.count = leftover;
					} else {
						free.splice(i, 1);
						releaseInterval(node);
					}

					arena.freeCount -= count;
					return { arena: ai, base };
				}
			}
		}

		// 2) Append to an arena tail, growing that arena first if possible.
		for (let ai = 0; ai < faceArenas.length; ai++) {
			const arena = faceArenas[ai];

			if (arena.used + count <= arena.capacity) {
				const base = arena.used;
				arena.used += count;
				return { arena: ai, base };
			}

			if (arena.capacity < maxFaces) {
				growArena(arena, ai);

				if (arena.used + count <= arena.capacity) {
					const base = arena.used;
					arena.used += count;
					return { arena: ai, base };
				}
			}
		}

		if (pass === 0 && !tryCompactFor(count)) break;
	}

	reportArenaExhaustion(count);
	return { arena: -1, base: -1 };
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
			cpu.copyWithin(
				runDestination * FACE_WORDS,
				runSource * FACE_WORDS,
				(runSource + runLength) * FACE_WORDS,
			);
		}

		if (movedCount === 0) {
			return false;
		}

		uploadFaceRange(index, 0, writeFace);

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

			if (!state._compactMoved) {
				continue;
			}

			state._compactMoved = false;

			const data = state.instanceMatrices;
			if (!data) continue;

			writeConstantInstanceMetadata(
				data,
				state.faceArena,
				state.faceBase,
				state.offsetBase,
			);

			setThinInstancesRange(entry.mesh, data, state.faceCount, 0, 1);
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
	if (bytes > _peakFaceUploadBytes) _peakFaceUploadBytes = bytes;

	notePipelineWork({ faceUploadBytes: bytes, faceUploadCalls: 1 });

	writeBufferChunked(
		a.buffer,
		a.cpu,
		base * FACE_WORD_BYTES,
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

	const flushActive = (): void => {
		if (activeStart < 0 || activeEnd <= activeStart) {
			return;
		}

		_faceRangeCalls++;
		uploadFaceRange(arena, faceBase + activeStart, activeEnd - activeStart);

		activeStart = -1;
		activeEnd = -1;
	};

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

		flushActive();
		activeStart = start;
		activeEnd = end;
	}

	flushActive();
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

function ensureFaceWordViews(
	state: PackedMeshState,
	input: PackedMeshInput,
): Uint32Array {
	const bytes = input.faceData;
	const wordLength = bytes.byteLength >>> 2;
	const cached = state.faceWords;

	if (
		cached &&
		cached.buffer === bytes.buffer &&
		cached.byteOffset === bytes.byteOffset &&
		cached.length === wordLength
	) {
		return cached;
	}

	const words = new Uint32Array(bytes.buffer, bytes.byteOffset, wordLength);

	state.faceWords = words;
	return words;
}

function packFaceRanges(
	state: PackedMeshState,
	input: PackedMeshInput,
	ranges: readonly MergedFaceRange[],
): void {
	if (ranges.length === 0) return;

	const arena = faceArenas[state.faceArena];
	if (!arena) return;

	const faceCount = input.faceData.byteLength / FACE_BYTES;
	if (faceCount <= 0) return;

	const words = ensureFaceWordViews(state, input);
	const destination = arena.cpu;
	const destinationBase = state.faceBase * FACE_WORDS;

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

		const sourceWordStart = start * FACE_WORDS;
		const sourceWordEnd = end * FACE_WORDS;

		/*
		 * TypedArray.set requires an array-like source. This subarray view is
		 * a small JavaScript object, not a copy of the underlying face bytes.
		 * No large temporary face buffer is created.
		 */
		destination.set(
			words.subarray(sourceWordStart, sourceWordEnd),
			destinationBase + sourceWordStart,
		);
	}
}

function packFaces(state: PackedMeshState, input: PackedMeshInput): void {
	const arena = faceArenas[state.faceArena];
	if (!arena) return;

	const faceCount = input.faceData.byteLength / FACE_BYTES;
	if (faceCount <= 0) return;

	const words = ensureFaceWordViews(state, input);
	const requiredWords = faceCount * FACE_WORDS;

	if (words.length < requiredWords) {
		console.warn(
			`[PackedChunkMesh] face-data view is shorter than expected: ` +
				`${words.length} words for ${faceCount} faces.`,
		);
		return;
	}

	arena.cpu.set(words, state.faceBase * FACE_WORDS);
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

	packOffsets(state, input);
	uploadOffsetRange(state.offsetBase);

	state.offsetRevision = revision ?? Number.NaN;
}

/**
 * Writes the compact metadata into the four vertex records consumed by the
 * shared quad.
 *
 * All records are identical because face selection comes from
 * @builtin(instance_index), not from unique per-instance metadata.
 */
function writeConstantInstanceMetadata(
	data: Float32Array,
	arena: number,
	faceBase: number,
	offsetBase: number,
): void {
	for (
		let index = 0;
		index < CONSTANT_INSTANCE_DATA_ELEMENTS;
		index += INSTANCE_FLOATS
	) {
		data[index + FACE_BASE_INSTANCE_INDEX] = faceBase;
		data[index + ARENA_INSTANCE_INDEX] = arena;
		data[index + OFFSET_BASE_INSTANCE_INDEX] = offsetBase;
		data[index + 3] = 0;
	}
}

/**
 * Build or update the compact-constant metadata shadow.
 *
 * The old implementation allocated count * 4 floats despite the GPU consuming
 * only four constant records. With 100,000 faces, that retained about 1.6 MiB
 * for one mesh. This version always retains exactly 16 floats, or 64 bytes.
 *
 * The signature is preserved so existing callers remain source-compatible.
 * `count` is still validated because it controls the actual draw count.
 * `start` is intentionally unused because metadata is constant across faces.
 */
function buildInstanceData(
	previous: Float32Array | undefined,
	arena: number,
	faceBase: number,
	offsetBase: number,
	count: number,
	_start: number,
): Float32Array | null {
	if (!Number.isInteger(count) || count < 0) {
		console.warn(
			`[PackedChunkMesh] refusing instance data: invalid face count ${count}.`,
		);
		return null;
	}

	const maxFaces = MAX_INSTANCE_DATA_ELEMENTS / INSTANCE_FLOATS;

	if (count > maxFaces) {
		console.warn(
			`[PackedChunkMesh] refusing instance data: ${count} faces exceeds ` +
				`the safe per-mesh limit of ${maxFaces}.`,
		);
		return null;
	}

	let data = previous;

	if (data === undefined || data.length !== CONSTANT_INSTANCE_DATA_ELEMENTS) {
		try {
			data = new Float32Array(CONSTANT_INSTANCE_DATA_ELEMENTS);
		} catch {
			console.warn(
				"[PackedChunkMesh] compact instance metadata allocation failed.",
			);
			return null;
		}
	}

	writeConstantInstanceMetadata(data, arena, faceBase, offsetBase);

	return data;
}
// ── Thin-instance range updates ─────────────────────────────────────────────
// Low-level replacement for the public setThinInstances(). Packed terrain
// uses one constant compact record per mesh, so count changes only update the
// draw count; metadata changes upload one 16-byte record.
/**
 * Updates compact thin-instance state.
 *
 * `count` is the draw-instance count and is independent of the metadata-buffer
 * capacity. The GPU metadata buffer always contains four records, one for each
 * vertex of the shared quad.
 */
function setThinInstancesRange(
	mesh: Mesh,
	matrices: Float32Array,
	count: number,
	dirtyStart: number,
	dirtyEnd: number,
): void {
	if (!Number.isInteger(count) || count < 0) {
		console.error(`[PackedChunkMesh] invalid thin-instance count ${count}.`);
		return;
	}

	if (matrices.length < CONSTANT_INSTANCE_DATA_ELEMENTS) {
		console.error(
			`[PackedChunkMesh] compact metadata contains ${matrices.length} ` +
				`floats; ${CONSTANT_INSTANCE_DATA_ELEMENTS} are required.`,
		);
		return;
	}

	const anyMesh = mesh as PackedMesh;
	let ti = anyMesh.thinInstances;

	if (ti === undefined || ti.compactConstant !== true) {
		setThinInstances(mesh, matrices, CONSTANT_INSTANCE_VERTEX_COUNT);

		ti = anyMesh.thinInstances;
		if (ti === undefined) return;

		ti.compact = true;
		ti.compactConstant = true;
		ti.matrices = matrices;
		ti._capacity = CONSTANT_INSTANCE_VERTEX_COUNT;
		ti.count = count;

		ti._dirtyMin = 0;
		ti._dirtyMax = CONSTANT_INSTANCE_VERTEX_COUNT;

		const uploadBytes = INSTANCE_STRIDE_BYTES * CONSTANT_INSTANCE_VERTEX_COUNT;

		_instanceUploadBytes += uploadBytes;
		_instanceUploadCalls++;
		_instanceFullUploads++;

		if (uploadBytes > _peakInstanceUploadBytes) {
			_peakInstanceUploadBytes = uploadBytes;
		}

		return;
	}

	const previousCount = ti.count;
	const metadataBufferChanged = ti.matrices !== matrices;

	ti.matrices = matrices;
	ti.count = count;
	ti._capacity = CONSTANT_INSTANCE_VERTEX_COUNT;

	/*
	 * Metadata is dirty when the requested range includes record zero.
	 * In compact-constant mode that means all four vertex records must be
	 * uploaded, but the upload is still only 64 bytes.
	 */
	const metadataDirty =
		metadataBufferChanged || (dirtyStart <= 0 && dirtyEnd > 0);

	const metadataUploadPending =
		ti._dirtyMin <= 0 && ti._dirtyMax >= CONSTANT_INSTANCE_VERTEX_COUNT;

	if ((metadataDirty || ti._gpuBuffer === null) && !metadataUploadPending) {
		ti._dirtyMin = 0;
		ti._dirtyMax = CONSTANT_INSTANCE_VERTEX_COUNT;
		ti._version++;

		const uploadBytes = INSTANCE_STRIDE_BYTES * CONSTANT_INSTANCE_VERTEX_COUNT;

		_instanceUploadBytes += uploadBytes;
		_instanceUploadCalls++;
		_instanceRangedUploads++;

		if (uploadBytes > _peakInstanceUploadBytes) {
			_peakInstanceUploadBytes = uploadBytes;
		}

		return;
	}

	if (previousCount !== count && ti._version === ti._gpuVersion) {
		/*
		 * Count-only update. Increment the version so Lite refreshes draw
		 * arguments, but leave an empty dirty range to avoid a metadata upload.
		 */
		ti._dirtyMin = CONSTANT_INSTANCE_VERTEX_COUNT;
		ti._dirtyMax = 0;
		ti._version++;
	}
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

	if (
		!Number.isInteger(faceCount) ||
		faceCount * INSTANCE_FLOATS > MAX_INSTANCE_DATA_ELEMENTS
	) {
		console.warn(
			`[PackedChunkMesh] skipping mesh for "${input.name}": ` +
				`invalid or oversized face count ${faceCount}.`,
		);
		return null;
	}

	/*
	 * Allocate instance memory before consuming arena space. This matters
	 * under memory pressure because a failed instance allocation otherwise
	 * briefly reserves face and offset blocks that must be rolled back.
	 */
	const instanceMatrices = buildInstanceData(undefined, 0, 0, 0, faceCount, 0);

	if (!instanceMatrices) {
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

	/*
	 * The provisional instance data used zeros because arena allocation had
	 * not happened yet. Rewrite its records with the actual constants.
	 * No second typed array is allocated.
	 */
	writeConstantInstanceMetadata(
		instanceMatrices,
		allocation.arena,
		allocation.base,
		offsetBase,
	);

	const state: PackedMeshState = {
		faceArena: allocation.arena,
		faceBase: allocation.base,
		faceCount,
		offsetBase,
		instanceMatrices,
		instanceLanesValid: faceCount,
		// NaN never compares equal to an incoming number OR to undefined, so
		// the first applyMeshMeta always writes every aspect regardless of what
		// the caller supplied.
		boundsRevision: Number.NaN,
		materialRevision: Number.NaN,
		positionRevision: Number.NaN,
		offsetRevision: input.offsetRevision ?? Number.NaN,
	};

	packFaces(state, input);
	packOffsets(state, input);

	uploadFaceRange(allocation.arena, allocation.base, faceCount);
	uploadOffsetRange(offsetBase);

	let mesh: Mesh;

	try {
		mesh = createMeshFromData(
			engine,
			input.name,
			SHARED_QUAD_POSITIONS,
			SHARED_QUAD_NORMALS,
			SHARED_QUAD_INDICES,
		);
	} catch (error) {
		freeFaces(allocation.arena, allocation.base, faceCount);
		freeOffsetBlock(offsetBase);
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
	setThinInstancesRange(mesh, instanceMatrices, faceCount, 0, faceCount);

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
			packFaceRanges(state, input, dirtyRanges);
			uploadFaceRanges(state.faceArena, state.faceBase, faceCount, dirtyRanges);
		} else {
			packFaces(state, input);
			uploadFaceRange(state.faceArena, state.faceBase, faceCount);
		}

		/*
		 * Offsets are intentionally not uploaded here. This preserves the
		 * original behavior, which treats same-count updates as face-only
		 * changes plus metadata changes.
		 */
		return mesh;
	}

	if (faceCount * INSTANCE_FLOATS > MAX_INSTANCE_DATA_ELEMENTS) {
		console.warn(
			`[PackedChunkMesh] skipping mesh update: ${faceCount} faces ` +
				`exceeds the safe per-mesh limit of ` +
				`${MAX_INSTANCE_DATA_ELEMENTS / INSTANCE_FLOATS}.`,
		);
		return mesh;
	}

	// `allocFaces` may compact an arena before returning. Keep these mutable so
	// the old block is always released at its post-compaction coordinates. Using
	// the coordinates captured before allocFaces() can release a different mesh's
	// relocated block and leaves the two meshes effectively transposed.
	let oldArenaIndex = state.faceArena;
	let oldBase = state.faceBase;
	const oldCount = state.faceCount;
	const oldMatrices = state.instanceMatrices;
	const oldValid = state.instanceLanesValid ?? oldCount;

	/*
	 * SHRINK fast path — keep the existing block, release only its tail.
	 *
	 * Shrinkage is routine (LOD changes, occlusion, block edits) and the
	 * generic path below reallocates the block, which changes `faceBase` and
	 * therefore forces a full [0, faceCount) thin-instance rewrite. That
	 * rewrite is the single largest `writeBuffer` cost in the frame: DevTools
	 * showed 51 ms of a 56 ms frame inside it.
	 *
	 * Every lane of a packed mesh holds the SAME (faceBase, arena,
	 * offsetBase) — see buildInstanceData — so the instance buffer only needs
	 * rewriting when one of those three changes. Keeping the block head in
	 * place leaves all three untouched: the existing lanes are already
	 * correct, so only the DRAW COUNT has to move and the instance upload
	 * disappears entirely.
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
			state.instanceLanesValid = faceCount;

			if (dirtyRanges) {
				packFaceRanges(state, input, dirtyRanges);
				uploadFaceRanges(oldArenaIndex, oldBase, faceCount, dirtyRanges);
			} else {
				packFaces(state, input);
				uploadFaceRange(oldArenaIndex, oldBase, faceCount);
			}

			/*
			 * Count-only: bump _version so Lite's sync notices the new draw
			 * count, but deliberately leave _dirtyMin/_dirtyMax untouched so
			 * syncThinInstanceGpuData computes an EMPTY upload range. A
			 * previously pending range is preserved rather than clobbered.
			 */
			const ti = (mesh as PackedMesh).thinInstances;
			if (ti) {
				ti.count = faceCount;
				ti._version++;
			}

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

	/*
	 * Fast path for tail growth or growth into an adjacent free interval.
	 */
	if (faceCount > oldCount) {
		const candidateMatrices = buildInstanceData(
			oldMatrices,
			oldArenaIndex,
			oldBase,
			state.offsetBase,
			faceCount,
			oldValid,
		);

		if (!candidateMatrices) {
			return mesh;
		}

		const arena = faceArenas[oldArenaIndex];

		if (
			arena &&
			tryExtendFaces(arena, oldArenaIndex, oldBase, oldCount, faceCount)
		) {
			state.faceCount = faceCount;

			if (dirtyRanges) {
				packFaceRanges(state, input, dirtyRanges);
				uploadFaceRanges(oldArenaIndex, oldBase, faceCount, dirtyRanges);
			} else {
				packFaces(state, input);
				uploadFaceRange(oldArenaIndex, oldBase, faceCount);
			}

			const bufferChanged = candidateMatrices !== oldMatrices;

			state.instanceMatrices = candidateMatrices;
			state.instanceLanesValid = faceCount;

			setThinInstancesRange(
				mesh,
				candidateMatrices,
				faceCount,
				bufferChanged ? 0 : oldValid,
				faceCount,
			);

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

	/*
	 * Build or resize instance memory before freeing the current face block.
	 * This makes an allocation failure leave the old mesh fully intact.
	 *
	 * The arena constants are patched after the new face allocation succeeds.
	 */
	const candidateMatrices = buildInstanceData(
		oldMatrices,
		oldArenaIndex,
		oldBase,
		state.offsetBase,
		faceCount,
		0,
	);

	if (!candidateMatrices) {
		console.warn(
			`[PackedChunkMesh] skipping update for ${faceCount}-face mesh: ` +
				`instance allocation failed.`,
		);
		return mesh;
	}

	let allocation = allocFaces(faceCount);

	/*
	 * allocFaces() can have moved this mesh while defragmenting. Refresh the
	 * source block coordinates before any free/snapshot below. The compacted
	 * metadata was already patched by compactArena(), and candidateMatrices is
	 * the same retained array, so only the coordinates need to be re-read here.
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

		freeFaces(oldArenaIndex, oldBase, oldCount);
		oldBlockFreed = true;

		/*
		 * The old block is now a hole. Hide it from a possible retry compaction;
		 * otherwise compactArena() would still collect this state as a live mesh
		 * and copy data out of the block that was just freed.
		 */
		state.faceCount = 0;
		state.instanceLanesValid = 0;
		allocation = allocFaces(faceCount);

		if (allocation.arena < 0) {
			const restore =
				snapshot === null ? { arena: -1, base: -1 } : allocFaces(oldCount);

			if (restore.arena >= 0 && snapshot !== null) {
				const restoreArena = faceArenas[restore.arena];
				restoreArena.cpu.set(snapshot, restore.base * FACE_WORDS);

				state.faceArena = restore.arena;
				state.faceBase = restore.base;
				state.faceCount = oldCount;

				uploadFaceRange(restore.arena, restore.base, oldCount);

				if (restore.arena !== oldArenaIndex || restore.base !== oldBase) {
					const restoredMatrices = buildInstanceData(
						oldMatrices,
						restore.arena,
						restore.base,
						state.offsetBase,
						oldCount,
						0,
					);

					if (restoredMatrices) {
						state.instanceMatrices = restoredMatrices;
						state.instanceLanesValid = oldCount;
						setThinInstancesRange(
							mesh,
							restoredMatrices,
							oldCount,
							0,
							oldCount,
						);
					} else {
						setMeshBaseVisible(mesh, false);
					}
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

	/*
	 * Patch the retained instance buffer before committing state. This
	 * performs no allocations.
	 */
	writeConstantInstanceMetadata(
		candidateMatrices,
		allocation.arena,
		allocation.base,
		state.offsetBase,
	);

	if (!oldBlockFreed) {
		freeFaces(oldArenaIndex, oldBase, oldCount);
	}

	state.faceArena = allocation.arena;
	state.faceBase = allocation.base;
	state.faceCount = faceCount;
	state.instanceMatrices = candidateMatrices;
	state.instanceLanesValid = faceCount;

	packFaces(state, input);

	/*
	 * offsetBase does not change during remeshing, but chunkOffsets may.
	 */
	updateOffsetsIfNeeded(state, input);

	uploadFaceRange(allocation.arena, allocation.base, faceCount);

	setThinInstancesRange(mesh, candidateMatrices, faceCount, 0, faceCount);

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
	const anyMesh = mesh as PackedMesh;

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

		anyMesh.boundMin = boundMin;
		anyMesh.boundMax = boundMax;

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

export function disposePackedMesh(mesh: Mesh): void {
	const state = meshState.get(mesh);

	if (state) {
		meshState.delete(mesh);

		freeFaces(state.faceArena, state.faceBase, state.faceCount);
		freeOffsetBlock(state.offsetBase);
	}

	livePackedMeshes.delete(mesh);

	if (sceneRef && mesh) {
		removeFromScene(sceneRef, mesh);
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

	faceArenas = [];
	offsetBuffer = null;
	offsetCpu = new Float32Array(0);
	offsetCapacityGroups = 0;
	offsetUsedGroups = 0;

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

// Diagnostics: packed-mesh memory footprint (bytes). Instance buffers count
// the COMPACT stride (16 B/face); arenas count CPU copy + GPU mirror.
export function getPackedMeshMemoryStats(): {
	meshes: number;
	instanceBytes: number;
	arenaCapacityFaces: number;
	arenaUsedFaces: number;
	arenaBytes: number;
	offsetBytes: number;
} {
	let meshes = 0;
	let instanceBytes = 0;

	for (const state of meshState.values()) {
		meshes++;

		if (state.instanceMatrices) {
			instanceBytes += state.instanceMatrices.byteLength;
		}
	}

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
	instanceFullUploads: number;
	instanceRangedUploads: number;
	peakInstanceUploadBytes: number;
	offsetBytes: number;
	offsetCalls: number;
	arenaGrows: number;
	arenaCompactions: number;
	offsetGrows: number;
} {
	return {
		faceBytes: _faceUploadBytes,
		faceCalls: _faceUploadCalls,
		faceRangeCalls: _faceRangeCalls,
		peakFaceUploadBytes: _peakFaceUploadBytes,
		instanceBytes: _instanceUploadBytes,
		instanceCalls: _instanceUploadCalls,
		instanceFullUploads: _instanceFullUploads,
		instanceRangedUploads: _instanceRangedUploads,
		peakInstanceUploadBytes: _peakInstanceUploadBytes,
		offsetBytes: _offsetUploadBytes,
		offsetCalls: _offsetUploadCalls,
		arenaGrows: _arenaGrowCount,
		arenaCompactions: _arenaCompactionCount,
		offsetGrows: _offsetGrowCount,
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
	_instanceFullUploads = 0;
	_instanceRangedUploads = 0;
	_peakInstanceUploadBytes = 0;
	_arenaGrowCount = 0;
	_arenaCompactionCount = 0;
	_offsetGrowCount = 0;
}
