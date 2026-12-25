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

interface EngineWithDevice extends EngineContext {
	_device: GPUDevice;
}

export const USE_GPU_FACE_DECODING = true;

const MAX_LOCAL = 64;
const OFFSETS_PER_GROUP = MAX_LOCAL;
if ((OFFSETS_PER_GROUP & (OFFSETS_PER_GROUP - 1)) !== 0) {
	throw new Error(`MAX_LOCAL must be a power of two (got ${MAX_LOCAL})`);
}
const OFFSETS_PER_GROUP_SHIFT = Math.log2(OFFSETS_PER_GROUP);

const SHARED_QUAD_INDICES = new Uint32Array([0, 2, 1, 0, 3, 2]);

const INDIRECT_WORDS_PER_DRAW = 5;
const INDIRECT_BYTES_PER_DRAW = INDIRECT_WORDS_PER_DRAW * 4;

const PARAMS_VERTEX_COUNT = 4;
const PARAMS_VERTEX_FLOATS = 3;
const PARAMS_BYTES = PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS * 4;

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
	blockCapacity: number;
	offsetBase: number;

	paramsBuffer: StorageBuffer | null;
	indirectSlot: number;

	boundMin?: [number, number, number];
	boundMax?: [number, number, number];

	_compactMoved?: boolean;

	boundsRevision: number;
	materialRevision: number;
	positionRevision: number;
	offsetRevision: number;
}

const meshState = new Map<Mesh, PackedMeshState>();

let engineRef: EngineContext | null = null;
let sceneRef: SceneContext | null = null;

function scheduleDeferredDisposal(mesh: Mesh): void {
	GPU_RETIREMENT_QUEUE.retireMesh(mesh);
}

interface FaceArena {
	cpu: Uint32Array;
	buffer: StorageBuffer;
	capacity: number;
	used: number;
	free: Array<{ base: number; count: number }>;
	freeCount: number;
	bound: boolean;
}

let faceArenas: FaceArena[] = [];
let maxFaceArenas = 1;

let offsetBuffer: StorageBuffer | null = null;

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
const offsetFree: number[] = [];

let sharedQuadIndexBuffer: StorageBuffer | null = null;
let sharedParamsBuffer: StorageBuffer | null = null;

let indirectBuffer: StorageBuffer | null = null;
let indirectCpu = new Uint32Array(0);
let indirectCapacity = 0;
let indirectHighWater = 0;
const indirectFreeSlots: number[] = [];

let indirectDirtyFlags = new Uint8Array(0);
const indirectDirtyList: number[] = [];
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

function flushDrawState(): void {
	drawFlushQueued = false;
	flushIndirectRuns();
	flushParamsRuns();
}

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

const INDIRECT_INITIAL_SLOTS = 1 << 15;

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

	words[word] = SHARED_QUAD_INDICES.length;
	words[word + 1] = faceCount;
	words[word + 2] = 0;
	words[word + 3] = state.paramsBuffer
		? 0
		: state.indirectSlot * PARAMS_VERTEX_COUNT;
	words[word + 4] = 0;

	markIndirectDirty(slot);
}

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

function writeParams(
	state: PackedMeshState,
	arena: number,
	offsetBase: number,
	faceBase: number,
): void {
	const engine = engineRef;

	if (!engine) return;

	if (state.paramsBuffer) {
		const data = new Float32Array(PARAMS_VERTEX_COUNT * PARAMS_VERTEX_FLOATS);

		for (let vertex = 0; vertex < PARAMS_VERTEX_COUNT; vertex++) {
			const base = vertex * PARAMS_VERTEX_FLOATS;
			data[base] = arena;
			data[base + 1] = offsetBase;
			data[base + 2] = faceBase;
		}

		updateStorageBuffer(engine, state.paramsBuffer, data);
	} else if (sharedParamsBuffer && paramsCpu.length > 0) {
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

function createFallbackParamsBuffer(): StorageBuffer {
	return createStorageBuffer(engineRef!, PARAMS_BYTES, {
		label: "packed-face-params",
		vertex: true,
	});
}

let maxWriteBytes = 64 * 1024 * 1024;

let _faceUploadBytes = 0;
let _faceUploadCalls = 0;
let _faceRangeCalls = 0;
let _offsetUploadBytes = 0;
let _offsetUploadCalls = 0;
let _peakFaceUploadBytes = 0;

let _instanceUploadBytes = 0;
let _instanceUploadCalls = 0;

let _totalFaceUploadBytes = 0;

let _arenaGrowCount = 0;
let _arenaCompactionCount = 0;
let _offsetGrowCount = 0;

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
let _growthUploadBytes = 0;
let _meshCreateCount = 0;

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

let maxStorageBindingBytes = 128 * 1024 * 1024;

const FACE_BYTES = 12;
const FACE_WORDS = 3;

const OFFSET_WORDS = 4;
const OFFSET_ENTRY_BYTES = 16;

const registeredMaterials: ShaderMaterial[] = [];
const boundMaterials = new Set<ShaderMaterial>();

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
	const perStage = device.limits.maxStorageBuffersPerShaderStage;
	maxFaceArenas = Math.max(1, Math.min(perStage - 2, 16));

	if (!sharedQuadIndexBuffer) {
		sharedQuadIndexBuffer = createStorageBuffer(engine, SHARED_QUAD_INDICES, {
			label: "shared-quad-indices",
			index: true,
		});
	}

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

	if (drawFlushScene !== scene) {
		drawFlushScene = scene;
		onBeforeRender(scene, flushDrawState);
	}

	ensureArenas();
}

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
	const primaryCapacity = Math.max(1, Math.min(maxFaces, arenaBudgetFaces()));

	if (faceArenas.length === 0) {
		createFaceArena(primaryCapacity);
	}

	while (faceArenas.length < maxFaceArenas) {
		createFaceArena(1);
	}
}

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

function bindArenaToMaterials(arena: FaceArena, index: number): void {
	const name = `faceData${index}`;
	for (const m of registeredMaterials) {
		setShaderStorageBuffer(m, name, arena.buffer);
		boundMaterials.add(m);
	}
	arena.bound = true;
}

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

interface FaceAlloc {
	arena: number;
	base: number;
	capacity: number;
}

function desiredCapacity(count: number): number {
	return count;
}

function growArena(arena: FaceArena, index: number): void {
	const maxFaces = maxFacesPerArena();
	let newCapacity = Math.min(arena.capacity * 4, maxFaces);
	if (newCapacity <= arena.capacity) return;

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

export function maxFacesPerArena(): number {
	return Math.min(Math.floor(maxStorageBindingBytes / FACE_BYTES), 1 << 24);
}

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

	for (let pass = 0; pass < 2; pass++) {
		for (let ai = 0; ai < faceArenas.length; ai++) {
			const arena = faceArenas[ai];

			if (arena.freeCount < count) continue;

			const free = arena.free;

			for (let i = 0, len = free.length; i < len; i++) {
				const node = free[i];

				if (node.count >= count) {
					const base = node.base;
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
		for (let i = 0; i < _compactEntries.length; i++) {
			const entry = _compactEntries[i];
			entry.mesh = null as unknown as Mesh;
			entry.state = null as unknown as PackedMeshState;
		}

		_compacting = false;
	}
}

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

export function registerPackedMaterial(material: ShaderMaterial): void {
	if (registeredMaterials.includes(material)) return;
	ensureArenas();
	registeredMaterials.push(material);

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
			own._rebuildSingle = result.rebuildSingle ?? shared._rebuildSingle;
			own._materialFamily = "shader";
			return result;
		}) as BuildGroupFn;
		own._materialFamily = "shader";
		own._rebuildSingle = shared._rebuildSingle;
		matAny._buildGroup = own;
	}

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
	faceData: Uint8Array;
	chunkOffsets: Float32Array;
	position: [number, number, number];
	boundsMin: [number, number, number];
	boundsMax: [number, number, number];

	boundsRevision?: number;
	materialRevision?: number;
	positionRevision?: number;
	offsetRevision?: number;
}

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

		return mesh;
	}

	let oldArenaIndex = state.faceArena;
	let oldBase = state.faceBase;
	const oldCount = state.faceCount;

	if (faceCount < oldCount) {
		const tailBase = oldBase + faceCount;
		const tailCount = oldCount - faceCount;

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

			writeIndirectArgs(state, faceCount);

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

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

			writeIndirectArgs(state, faceCount);

			applyMeshMeta(mesh, state, input);
			return mesh;
		}
	}

	let allocation = allocFaces(faceCount);

	oldArenaIndex = state.faceArena;
	oldBase = state.faceBase;

	let oldBlockFreed = false;
	let snapshot: Uint32Array | null = null;

	if (allocation.arena < 0 && oldCount > 0) {
		const oldArena = faceArenas[oldArenaIndex];

		if (oldArena) {
			snapshot = oldArena.cpu.slice(
				oldBase * FACE_WORDS,
				(oldBase + oldCount) * FACE_WORDS,
			);
		}

		freeFaces(oldArenaIndex, oldBase, state.blockCapacity);
		oldBlockFreed = true;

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

	const reallocDiff = packFaces(state, input);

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

function applyMeshMeta(
	mesh: Mesh,
	state: PackedMeshState,
	input: PackedMeshInput,
): void {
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

const livePackedMeshes = new Set<Mesh>();
let chunkMeshesVisible = true;

export function areChunkMeshesVisible(): boolean {
	return chunkMeshesVisible;
}

export function setChunkMeshesVisible(visible: boolean): boolean {
	chunkMeshesVisible = visible;
	for (const mesh of livePackedMeshes) {
		setMeshBaseVisible(mesh, visible);
	}
	return visible;
}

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

	const arenas = faceArenas;
	const offsets = offsetBuffer;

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

	engineRef = null;
	sceneRef = null;
}

export function getPackedMeshMemoryStats(): {
	meshes: number;
	instanceBytes: number;
	arenaCapacityFaces: number;
	arenaUsedFaces: number;
	arenaBytes: number;
	offsetBytes: number;
} {
	const meshes = meshState.size;

	let fallbackParams = 0;
	for (const state of meshState.values()) {
		if (state.paramsBuffer) fallbackParams++;
	}

	let instanceBytes = fallbackParams * PARAMS_BYTES;

	if (sharedParamsBuffer) {
		instanceBytes += PARAMS_SHARED_SLOTS * PARAMS_BYTES;
	}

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
		arenaBytes: arenaCapacityFaces * FACE_BYTES * 2,
		offsetBytes: offsetCpu.byteLength * 2,
	};
}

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
	faceBytesByPath: Record<UploadPath, number>;
	faceCallsByPath: Record<UploadPath, number>;
	growthUploadBytes: number;
	meshCreates: number;
	diffRangeFaces: number;
	diffDirtyFaces: number;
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

export function getTotalFaceUploadBytes(): number {
	return _totalFaceUploadBytes;
}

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
