import {
	addToScene,
	createMeshFromData,
	createStorageBuffer,
	disposeMeshGpu,
	disposeStorageBuffer,
	type EngineContext,
	getCameraPosition,
	getViewProjectionMatrix,
	type Mat4,
	type Mesh,
	onBeforeRender,
	onSceneDispose,
	removeFromScene,
	type SceneContext,
	type ShaderMaterial,
	type StorageBuffer,
	setShaderStorageBuffer,
	setShaderTexture,
	setShaderUniform,
	setThinInstances,
	updateStorageBuffer,
} from "@/code/Engine";
import { isInCave, onCaveStateChanged } from "@/code/Lib/GameRuntimeState";
import MapFog from "@/code/Maps/MapFog";
import { getEyeLiquid } from "@/code/Maps/UnderWaterEffect";
import {
	type LiquidDefinition,
	WATER_LIQUID,
} from "@/code/World/Liquid/LiquidRegistry";
import { GLOBAL_VALUES } from "@/code/World/Settings/GLOBAL_VALUES";
import { frameProfiler } from "../../Lib/FrameProfiler";
import { ChunkWorkerPool } from "../Chunk/ChunkWorkerPool";
import type { FarTileGeneratedMessage } from "../Chunk/DataStructures/WorkerMessageType";
import { setMeshBaseVisible } from "../Occlusion/MeshVisibility";
import {
	bindFarTileBuffers,
	createFarTileTerrainMaterial,
	createFarTileWaterMaterial,
} from "../Shader/FarTileShaderLite";
import {
	getGpuPressureFactor,
	onGpuWorkDone,
} from "../Shader/liteGpuBuffer.js";
import {
	atlasTileSize,
	getDiffuseTexture2D,
} from "../Texture/TextureAtlasFactory";
import { farTilePushDirtyRange } from "./FarTileDirtyRanges";
import { FAR_TILE_MAX_ORIGIN_SLOTS } from "./FarTileFaceFormat";
import type { FarTileLevelDef } from "./FarTileLadder";
import {
	BASE_CHUNK_SIZE,
	getFarTileLadderSignature,
	getFarTileLevels,
	isFarTilesEnabled,
} from "./FarTileLadder";
import {
	estimateFarTileFaceCapacity,
	farTileLoadWindow,
	farTileRetentionWindow,
	farTileRingTileCount,
	packTileKey,
	tileChebyshevDistanceChunks,
} from "./FarTileRingMath";

const MAX_TILE_REQUESTS_PER_UPDATE = 24;

const FT_FACE_WORDS = 4;
const FT_FACE_BYTES = FT_FACE_WORDS * 4;

function writeFarFrustumPlane(
	out: Float32Array,
	off: number,
	nx: number,
	ny: number,
	nz: number,
	d: number,
): void {
	const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
	out[off] = nx / len;
	out[off + 1] = ny / len;
	out[off + 2] = nz / len;
	out[off + 3] = d / len;
}

function extractFarFrustumPlanes(vp: Mat4, out: Float32Array): void {
	const m = vp as unknown as ArrayLike<number>;
	writeFarFrustumPlane(
		out,
		0,
		m[3] + m[0],
		m[7] + m[4],
		m[11] + m[8],
		m[15] + m[12],
	);
	writeFarFrustumPlane(
		out,
		4,
		m[3] - m[0],
		m[7] - m[4],
		m[11] - m[8],
		m[15] - m[12],
	);
	writeFarFrustumPlane(
		out,
		8,
		m[3] + m[1],
		m[7] + m[5],
		m[11] + m[9],
		m[15] + m[13],
	);
	writeFarFrustumPlane(
		out,
		12,
		m[3] - m[1],
		m[7] - m[5],
		m[11] - m[9],
		m[15] - m[13],
	);
	writeFarFrustumPlane(out, 16, m[2], m[6], m[10], m[14]);
	writeFarFrustumPlane(
		out,
		20,
		m[3] - m[2],
		m[7] - m[6],
		m[11] - m[10],
		m[15] - m[14],
	);
}

const FAR_INSTANCE_STRIDE = 16;

const QUAD_POSITIONS = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]);
const QUAD_NORMALS = new Float32Array(12);

let _farUploadBytesThisFrame = 0;

let _farInstanceBytesThisFrame = 0;
let _farInstanceFullUploads = 0;
let _farInstanceRangedUploads = 0;
let _farInstanceCalls = 0;

interface FarSlot {
	base: number;
	count: number;
}

interface FarMeshLike extends Mesh {
	thinInstances?: {
		matrices: Float32Array;
		count: number;
		compact?: boolean;
		_capacity: number;
		_version: number;
		_gpuBuffer: GPUBuffer | null;
		_gpuBufferStorage: boolean;
		_gpuVersion: number;
		_dirtyMin: number;
		_dirtyMax: number;
	};
}

const QUANTIZE_SCALE = 256;

function quantize256(value: number): number {
	return Math.round(value * QUANTIZE_SCALE) / QUANTIZE_SCALE;
}

let engineRef: EngineContext | null = null;

function disposeBufferAfterGpuWork(buffer: StorageBuffer): void {
	if (!engineRef) return;
	void onGpuWorkDone(engineRef).then(() => disposeStorageBuffer(buffer));
}

function disposeWindingMesh(scene: SceneContext, wm: WindingMesh): void {
	const mesh = wm.mesh;

	if (!mesh) return;

	wm.mesh = null;

	removeFromScene(scene, mesh);

	if (engineRef) {
		void onGpuWorkDone(engineRef).then(() => disposeMeshGpu(mesh));
	}
}

class FaceWordArena {
	cpu: Uint32Array = new Uint32Array(0);
	buffer: StorageBuffer | null = null;
	capacityFaces = 0;
	appendedFaces = 0;
	holes: FarSlot[] = [];

	private dirtyStarts: number[] = [];
	private dirtyCounts: number[] = [];

	public hasDirty(): boolean {
		return this.dirtyStarts.length > 0;
	}

	readonly initialCapacity: number;
	bufferRebound = false;

	constructor(initialCapacity: number) {
		this.initialCapacity = initialCapacity;
	}

	private ensureCpu(faceCount: number): void {
		if (faceCount <= this.capacityFaces && this.buffer !== null) {
			return;
		}

		const maxFaces = maxFarFacesPerArena();

		let capacity: number;

		if (this.buffer === null) {
			capacity = Math.min(
				Math.max(this.capacityFaces, faceCount, 256),
				maxFaces,
			);
		} else {
			const grownCapacity =
				this.capacityFaces > 0 ? this.capacityFaces * 2 : this.initialCapacity;
			capacity = Math.min(Math.max(faceCount, grownCapacity, 256), maxFaces);
		}

		const next = new Uint32Array(capacity * FT_FACE_WORDS);
		next.set(this.cpu.subarray(0, this.appendedFaces * FT_FACE_WORDS));

		this.cpu = next;
		this.capacityFaces = capacity;

		const oldBuffer = this.buffer;
		this.buffer = createStorageBuffer(engineRef!, this.cpu, {
			label: "farTileFaces",
			cpuShadow: "source",
		});

		if (oldBuffer) {
			disposeBufferAfterGpuWork(oldBuffer);
		}

		this.bufferRebound = true;
	}

	alloc(count: number): FarSlot | null {
		if (count === 0) {
			return { base: 0, count: 0 };
		}

		if (count > maxFarFacesPerArena()) {
			return null;
		}

		const holes = this.holes;

		let bestIndex = -1;
		let bestCount = Number.POSITIVE_INFINITY;

		for (let i = 0; i < holes.length; i++) {
			const hole = holes[i];
			const holeCount = hole.count;

			if (holeCount < count || holeCount >= bestCount) {
				continue;
			}

			bestIndex = i;
			bestCount = holeCount;

			if (holeCount === count) {
				break;
			}
		}

		if (bestIndex >= 0) {
			const hole = holes[bestIndex];
			const base = hole.base;
			const remaining = hole.count - count;

			if (remaining === 0) {
				holes.splice(bestIndex, 1);
			} else {
				hole.base += count;
				hole.count = remaining;
			}

			return { base, count };
		}

		const required = this.appendedFaces + count;

		if (required > this.capacityFaces) {
			this.ensureCpu(required);

			if (required > this.capacityFaces) {
				return null;
			}
		}

		const slot = {
			base: this.appendedFaces,
			count,
		};

		this.appendedFaces = required;
		return slot;
	}

	insertHole(base: number, count: number): void {
		if (count <= 0) return;

		const holes = this.holes;
		let index = 0;

		while (index < holes.length && holes[index].base < base) {
			index++;
		}

		const previous = index > 0 ? holes[index - 1] : null;
		const next = index < holes.length ? holes[index] : null;

		if (previous && previous.base + previous.count >= base) {
			const end = Math.max(previous.base + previous.count, base + count);
			previous.count = end - previous.base;

			if (next && previous.base + previous.count >= next.base) {
				const mergedEnd = Math.max(
					previous.base + previous.count,
					next.base + next.count,
				);
				previous.count = mergedEnd - previous.base;
				holes.splice(index, 1);
			}

			return;
		}

		if (next && base + count >= next.base) {
			const end = Math.max(base + count, next.base + next.count);
			next.base = base;
			next.count = end - base;
			return;
		}

		holes.splice(index, 0, { base, count });
	}

	free(slot: FarSlot): void {
		if (slot.count === 0) return;

		const wordStart = slot.base * FT_FACE_WORDS;
		const wordEnd = wordStart + slot.count * FT_FACE_WORDS;

		this.cpu.fill(0, wordStart, wordEnd);
		this.insertHole(slot.base, slot.count);

		const holes = this.holes;

		while (holes.length > 0) {
			const last = holes[holes.length - 1];

			if (last.base + last.count !== this.appendedFaces) {
				break;
			}

			this.appendedFaces = last.base;
			holes.pop();
		}
	}

	reset(): void {
		this.appendedFaces = 0;
		this.holes.length = 0;
		this.dirtyStarts.length = 0;
		this.dirtyCounts.length = 0;
		this.bufferRebound = false;
	}

	pushDirty(start: number, count: number): void {
		if (count <= 0) return;

		farTilePushDirtyRange(this.dirtyStarts, this.dirtyCounts, start, count);
	}

	flushDirty(): void {
		const starts = this.dirtyStarts;
		const counts = this.dirtyCounts;
		const engine = engineRef;
		const buffer = this.buffer;

		if (!engine || !buffer) {
			starts.length = 0;
			counts.length = 0;
			return;
		}

		for (let i = 0; i < starts.length; i++) {
			const start = starts[i];
			const count = counts[i];
			const wordStart = start * FT_FACE_WORDS;
			const wordEnd = wordStart + count * FT_FACE_WORDS;

			updateStorageBuffer(
				engine,
				buffer,
				this.cpu.subarray(wordStart, wordEnd),
				start * FT_FACE_BYTES,
			);

			_farUploadBytesThisFrame += count * FT_FACE_BYTES;
		}

		starts.length = 0;
		counts.length = 0;
	}
}

interface TileEntry {
	levelIndex: number;
	tx: number;
	tz: number;
	opaque: FarSlot | null;
	water: FarSlot | null;
	originSlot: number | null;
}

const STRAIGHT_INDICES = new Uint32Array([0, 1, 2, 0, 2, 3]);
const REVERSED_INDICES = new Uint32Array([0, 2, 1, 0, 3, 2]);

let farTilesBaseVisible = true;

class WindingMesh {
	mesh: FarMeshLike | null = null;
	records = new Float32Array(4096);
	count = 0;
	capacityFaces = 1024;

	dirtyStarts: number[] = [];
	dirtyCounts: number[] = [];

	private recordsSortedByFaceIndex = true;

	private countDirty = false;

	readonly straight: boolean;

	private _prepareWrite: number = 0;
	private _prepareLastFaceIndex: number = Number.NEGATIVE_INFINITY;
	private _prepareRemainsSorted: boolean = true;

	constructor(straight: boolean, capacityFaces = 1024) {
		this.straight = straight;

		const lanes = Math.max(1024, Math.floor(capacityFaces)) * FT_FACE_WORDS;

		this.records = new Float32Array(lanes);
		this.capacityFaces = lanes >>> 2;
	}

	hasPendingSync(): boolean {
		return this.countDirty || this.dirtyStarts.length > 0;
	}

	appendContiguousFaces(faceBase: number, faceCount: number): void {
		if (faceCount <= 0) {
			return;
		}

		const oldCount = this.count;
		const newCount = oldCount + faceCount;

		this.ensureRecordCapacity(newCount);

		const records = this.records;
		let outputOffset = oldCount * FT_FACE_WORDS;

		if (
			this.recordsSortedByFaceIndex &&
			oldCount > 0 &&
			faceBase < records[(oldCount - 1) * FT_FACE_WORDS]
		) {
			this.recordsSortedByFaceIndex = false;
		}

		for (let face = 0; face < faceCount; face++) {
			records[outputOffset] = faceBase + face;
			records[outputOffset + 1] = 0;
			records[outputOffset + 2] = 0;
			records[outputOffset + 3] = 0;
			outputOffset += FT_FACE_WORDS;
		}

		this.count = newCount;
		this.countDirty = true;
		this.markDirty(oldCount, newCount);
	}

	appendFacesByWinding(
		faceBase: number,
		faces: Uint32Array,
		requiredBackFace: 0 | 1,
	): void {
		const faceCount = faces.length >>> 2;

		if (faceCount === 0) {
			return;
		}

		let addedCount = 0;

		for (
			let face = 0, word = 1;
			face < faceCount;
			face++, word += FT_FACE_WORDS
		) {
			if (((faces[word] >>> 20) & 1) === requiredBackFace) {
				addedCount++;
			}
		}

		if (addedCount === 0) {
			return;
		}

		const oldCount = this.count;
		const newCount = oldCount + addedCount;

		this.ensureRecordCapacity(newCount);

		const records = this.records;
		let write = oldCount;
		let lastFaceIndex =
			oldCount > 0
				? records[(oldCount - 1) * FT_FACE_WORDS]
				: Number.NEGATIVE_INFINITY;
		let remainsSorted = this.recordsSortedByFaceIndex;

		for (
			let localFaceIndex = 0, word = 1;
			localFaceIndex < faceCount;
			localFaceIndex++, word += FT_FACE_WORDS
		) {
			if (((faces[word] >>> 20) & 1) !== requiredBackFace) {
				continue;
			}

			const absoluteFaceIndex = faceBase + localFaceIndex;

			if (remainsSorted && absoluteFaceIndex < lastFaceIndex) {
				remainsSorted = false;
			}

			lastFaceIndex = absoluteFaceIndex;

			const offset = write * FT_FACE_WORDS;
			records[offset] = absoluteFaceIndex;
			records[offset + 1] = 0;
			records[offset + 2] = 0;
			records[offset + 3] = 0;
			write++;
		}

		this.count = newCount;
		this.countDirty = true;
		this.recordsSortedByFaceIndex = remainsSorted;
		this.markDirty(oldCount, newCount);
	}

	prepareAppend(addedCount: number): void {
		if (addedCount <= 0) return;
		const oldCount = this.count;
		const newCount = oldCount + addedCount;
		this.ensureRecordCapacity(newCount);
		this._prepareWrite = oldCount;
		this._prepareLastFaceIndex =
			oldCount > 0
				? this.records[(oldCount - 1) * FT_FACE_WORDS]
				: Number.NEGATIVE_INFINITY;
		this._prepareRemainsSorted = this.recordsSortedByFaceIndex;
	}

	appendFacePrepared(absoluteFaceIndex: number): void {
		if (
			this._prepareRemainsSorted &&
			absoluteFaceIndex < this._prepareLastFaceIndex
		) {
			this._prepareRemainsSorted = false;
		}
		this._prepareLastFaceIndex = absoluteFaceIndex;

		const offset = this._prepareWrite * FT_FACE_WORDS;
		const records = this.records;
		records[offset] = absoluteFaceIndex;
		records[offset + 1] = 0;
		records[offset + 2] = 0;
		records[offset + 3] = 0;
		this._prepareWrite++;
	}

	finishAppend(addedCount: number): void {
		if (addedCount <= 0) return;
		const oldCount = this.count;
		const newCount = oldCount + addedCount;
		this.count = newCount;
		this.countDirty = true;
		this.recordsSortedByFaceIndex = this._prepareRemainsSorted;
		this.markDirty(oldCount, newCount);
	}

	appendFace(faceIndex: number): void {
		this.ensureRecordCapacity(this.count + 1);

		const oldCount = this.count;

		if (
			this.recordsSortedByFaceIndex &&
			oldCount > 0 &&
			faceIndex < this.records[(oldCount - 1) * 4]
		) {
			this.recordsSortedByFaceIndex = false;
		}

		const offset = oldCount * 4;
		const records = this.records;

		records[offset] = faceIndex;
		records[offset + 1] = 0;
		records[offset + 2] = 0;
		records[offset + 3] = 0;

		this.count = oldCount + 1;
		this.countDirty = true;
		this.markDirty(oldCount, oldCount + 1);
	}

	removeSlot(slot: FarSlot): void {
		const oldCount = this.count;

		if (oldCount === 0 || slot.count <= 0) {
			return;
		}

		const removeStart = slot.base;
		const removeEnd = removeStart + slot.count;
		const records = this.records;

		let write = 0;
		let firstChanged = Number.POSITIVE_INFINITY;

		for (let read = 0; read < oldCount; read++) {
			const sourceOffset = read * 4;
			const faceIndex = records[sourceOffset];

			if (faceIndex >= removeStart && faceIndex < removeEnd) {
				if (firstChanged === Number.POSITIVE_INFINITY) {
					firstChanged = write;
				}

				continue;
			}

			if (write !== read) {
				const targetOffset = write * 4;

				records[targetOffset] = faceIndex;
				records[targetOffset + 1] = records[sourceOffset + 1];
				records[targetOffset + 2] = records[sourceOffset + 2];
				records[targetOffset + 3] = records[sourceOffset + 3];
			}

			write++;
		}

		if (write === oldCount) {
			return;
		}

		this.count = write;
		this.countDirty = true;

		if (firstChanged < write) {
			this.markDirty(firstChanged, write);
		}
	}

	removeSlots(slots: FarSlot[]): void {
		const oldCount = this.count;
		const slotCount = slots.length;

		if (oldCount === 0 || slotCount === 0) {
			return;
		}

		if (slotCount === 1) {
			this.removeSlot(slots[0]);
			return;
		}

		slots.sort(compareSlotsByBase);

		const mergedStarts: number[] = [];
		const mergedEnds: number[] = [];

		for (let i = 0; i < slotCount; i++) {
			const slot = slots[i];
			const slotCountFaces = slot.count;

			if (slotCountFaces <= 0) {
				continue;
			}

			const slotStart = slot.base;
			const slotEnd = slotStart + slotCountFaces;
			const mergedLength = mergedEnds.length;

			if (mergedLength > 0 && slotStart <= mergedEnds[mergedLength - 1]) {
				if (slotEnd > mergedEnds[mergedLength - 1]) {
					mergedEnds[mergedLength - 1] = slotEnd;
				}
			} else {
				mergedStarts.push(slotStart);
				mergedEnds.push(slotEnd);
			}
		}

		const mergedCount = mergedStarts.length;

		if (mergedCount === 0) {
			return;
		}

		const records = this.records;
		const recordsSorted = this.recordsSortedByFaceIndex;

		let write = 0;
		let intervalIndex = 0;
		let firstChanged = Number.POSITIVE_INFINITY;

		let previousKeptFaceIndex = Number.NEGATIVE_INFINITY;
		let keptRecordsRemainSorted = true;

		for (let read = 0; read < oldCount; read++) {
			const sourceOffset = read * 4;
			const faceIndex = records[sourceOffset];
			let remove = false;

			if (recordsSorted) {
				while (
					intervalIndex < mergedCount &&
					faceIndex >= mergedEnds[intervalIndex]
				) {
					intervalIndex++;
				}

				if (
					intervalIndex < mergedCount &&
					faceIndex >= mergedStarts[intervalIndex]
				) {
					remove = true;
				}
			} else {
				let low = 0;
				let high = mergedCount;

				while (low < high) {
					const middle = (low + high) >>> 1;

					if (mergedEnds[middle] <= faceIndex) {
						low = middle + 1;
					} else {
						high = middle;
					}
				}

				if (
					low < mergedCount &&
					faceIndex >= mergedStarts[low] &&
					faceIndex < mergedEnds[low]
				) {
					remove = true;
				}
			}

			if (remove) {
				if (firstChanged === Number.POSITIVE_INFINITY) {
					firstChanged = write;
				}

				continue;
			}

			if (faceIndex < previousKeptFaceIndex) {
				keptRecordsRemainSorted = false;
			}

			previousKeptFaceIndex = faceIndex;

			if (write !== read) {
				const targetOffset = write * 4;

				records[targetOffset] = faceIndex;
				records[targetOffset + 1] = records[sourceOffset + 1];
				records[targetOffset + 2] = records[sourceOffset + 2];
				records[targetOffset + 3] = records[sourceOffset + 3];
			}

			write++;
		}

		if (write === oldCount) {
			return;
		}

		this.count = write;
		this.countDirty = true;
		this.recordsSortedByFaceIndex = keptRecordsRemainSorted;

		if (firstChanged < write) {
			this.markDirty(firstChanged, write);
		}
	}

	sync(): void {
		const requiredLanes = this.count * 4;
		const currentLanes = this.records.length;

		if (requiredLanes > currentLanes) {
			let capacity = currentLanes > 0 ? currentLanes : 1024;

			while (capacity < requiredLanes) {
				capacity *= 2;
			}

			const next = new Float32Array(capacity);
			next.set(this.records);

			this.records = next;
			this.markDirty(0, this.count);
		} else if (currentLanes >= 16384 && requiredLanes * 8 <= currentLanes) {
			let capacity = 1024;
			const target = Math.max(1024, requiredLanes * 2);

			while (capacity < target) {
				capacity *= 2;
			}

			const next = new Float32Array(capacity);

			if (requiredLanes > 0) {
				next.set(this.records.subarray(0, requiredLanes));
			}

			this.records = next;
			this.markDirty(0, this.count);
		}

		this.capacityFaces = this.records.length >>> 2;
	}

	clearSyncState(): void {
		this.dirtyStarts.length = 0;
		this.dirtyCounts.length = 0;
		this.countDirty = false;
	}

	reset(): void {
		this.count = 0;
		this.recordsSortedByFaceIndex = true;
		this.clearSyncState();
	}

	private ensureRecordCapacity(requiredFaces: number): void {
		const requiredLanes = requiredFaces * 4;

		if (requiredLanes <= this.records.length) {
			return;
		}

		let capacity = this.records.length > 0 ? this.records.length : 1024;

		while (capacity < requiredLanes) {
			capacity *= 2;
		}

		const next = new Float32Array(capacity);

		if (this.count > 0) {
			next.set(this.records.subarray(0, this.count * 4));
		}

		this.records = next;
		this.capacityFaces = capacity >>> 2;

		if (this.count > 0) {
			this.markDirty(0, this.count);
		}
	}

	private markDirty(start: number, end: number): void {
		if (end <= start) {
			return;
		}

		farTilePushDirtyRange(
			this.dirtyStarts,
			this.dirtyCounts,
			start,
			end - start,
		);
	}
}

function compareSlotsByBase(a: FarSlot, b: FarSlot): number {
	return a.base - b.base;
}

class FarTileManagerImpl {
	private static instance: FarTileManagerImpl | null = null;

	public static getInstance(): FarTileManagerImpl {
		if (!FarTileManagerImpl.instance) {
			FarTileManagerImpl.instance = new FarTileManagerImpl();
		}
		return FarTileManagerImpl.instance;
	}

	public static peekInstance(): FarTileManagerImpl | null {
		return FarTileManagerImpl.instance;
	}

	private engine: EngineContext | null = null;
	private scene: SceneContext | null = null;

	private terrainMaterials: ShaderMaterial[] = [];
	private waterMaterial: ShaderMaterial | null = null;
	private terrainArenas: FaceWordArena[] = [];
	private terrainStraight: WindingMesh[] = [];
	private terrainReversed: WindingMesh[] = [];
	private waterArena = new FaceWordArena(16384);
	private waterReversed = new WindingMesh(false);

	private origins = new Float32Array(0);
	private originsBuffer: StorageBuffer | null = null;
	private originCapacitySlots = 0;
	private nextOriginSlot = 0;
	private originFreeSlots: number[] = [];
	private originsDirtyMin = Number.POSITIVE_INFINITY;
	private originsDirtyMax = 0;

	private farTilesVisible = true;

	private farTilesUnderwater = false;

	private farTilesInCave = false;
	private unsubscribeCaveState: (() => void) | null = null;

	private readonly tiles = new Map<number, TileEntry>();
	private readonly pendingByKey = new Set<number>();
	private readonly keyByRequestId = new Map<number, number>();

	private lastPlayerChunkX = Number.NaN;
	private lastPlayerChunkZ = Number.NaN;

	private generation = 0;

	private ladderSignature = "";

	private disposed = false;

	private originAllocated: Uint8Array | null = null;

	private _retentionInner: number[] = [];
	private _retentionOuter: number[] = [];

	private _wantedKeys: number[] = [];
	private _wantedLevels: number[] = [];
	private _wantedTx: number[] = [];
	private _wantedTz: number[] = [];
	private _wantedDist: number[] = [];
	private _evictKeys: number[] = [];
	private _evictEntries: TileEntry[] = [];
	private _evictWaterSlots: FarSlot[] = [];
	private _evictStraightByLevel: FarSlot[][] = [];
	private _evictReversedByLevel: FarSlot[][] = [];

	private fogInfosScratch = new Float32Array(4);
	private fogColorScratch = new Float32Array(3);
	private lightDirScratch = new Float32Array(3);
	private lastLx = Number.NaN;
	private lastLy = Number.NaN;
	private lastLz = Number.NaN;
	private lastSunIntensity = Number.NaN;
	private lastUnderWater: boolean | null = null;
	private lastFogStart = Number.NaN;
	private lastFogEnd = Number.NaN;
	private lastFogColorR = Number.NaN;
	private lastFogColorG = Number.NaN;
	private lastFogColorB = Number.NaN;
	private lastFogInvRange = Number.NaN;

	private frustumPlanesScratch = new Float32Array(24);
	private frustumPlanesBuffer: StorageBuffer | null = null;
	private lastFrustumVP = new Float32Array(16);
	private frustumPlanesInit = false;

	public init(engine: EngineContext, scene: SceneContext): void {
		if (!isFarTilesEnabled() || this.engine) {
			return;
		}

		this.engine = engine;
		this.scene = scene;
		engineRef = engine;
		this.disposed = false;

		if (import.meta.env?.DEV !== false && this.originAllocated === null) {
			this.originAllocated = new Uint8Array(FAR_TILE_MAX_ORIGIN_SLOTS);
		}

		const diffuse = getDiffuseTexture2D();
		const levels = getFarTileLevels();

		for (let i = 0; i < levels.length; i++) {
			const material = createFarTileTerrainMaterial({
				engine,
				scene,
				diffuseTexture: diffuse,
				atlasTileSize,
				textureScale: 32,
				nameSuffix: String(i),
			});

			this.terrainMaterials.push(material);

			const faceSeed = estimateLevelFaceCapacity(levels[i]);

			this.terrainArenas.push(new FaceWordArena(faceSeed));
			this.terrainStraight.push(new WindingMesh(true, faceSeed));
			this.terrainReversed.push(new WindingMesh(false, faceSeed));

			this._evictStraightByLevel.push([]);
			this._evictReversedByLevel.push([]);
		}

		this.waterMaterial = createFarTileWaterMaterial();

		const waterSeed = estimateWaterFaceCapacity(levels);

		if (waterSeed > this.waterArena.initialCapacity) {
			this.waterArena = new FaceWordArena(waterSeed);
			this.waterReversed = new WindingMesh(false, waterSeed);
		}
		this.ensureOrigins(4096);

		this.frustumPlanesBuffer = createStorageBuffer(
			engine,
			this.frustumPlanesScratch,
			{
				label: "farTileFrustumPlanes",
				cpuShadow: "source",
			},
		);
		for (const m of this.terrainMaterials) {
			setShaderStorageBuffer(m, "frustumPlanes", this.frustumPlanesBuffer);
		}
		setShaderStorageBuffer(
			this.waterMaterial,
			"frustumPlanes",
			this.frustumPlanesBuffer,
		);

		const pool = ChunkWorkerPool.getInstance();
		pool.onFarTileGenerated = (data) => this.handleResult(data);

		this.ladderSignature = getFarTileLadderSignature();

		this.unsubscribeCaveState = onCaveStateChanged((inCave) =>
			this.setFarTilesInCave(inCave),
		);
		this.setFarTilesInCave(isInCave());

		onBeforeRender(scene, () => this.frame());

		onSceneDispose(scene, () => {
			if (!this.disposed) {
				this.teardown(true);
			}
		});
	}

	public isReady(): boolean {
		return this.engine != null;
	}

	public reset(): void {
		if (this.disposed) return;

		this.generation++;

		const straightByLevel = this._evictStraightByLevel;
		const reversedByLevel = this._evictReversedByLevel;
		const waterSlots = this._evictWaterSlots;

		waterSlots.length = 0;

		for (let i = 0; i < straightByLevel.length; i++) {
			straightByLevel[i].length = 0;
			reversedByLevel[i].length = 0;
		}

		for (const entry of this.tiles.values()) {
			const levelIndex = entry.levelIndex;
			const opaque = entry.opaque;
			const water = entry.water;

			if (opaque) {
				const arena = this.terrainArenas[levelIndex];

				if (arena) {
					arena.free(opaque);

					if (levelIndex < straightByLevel.length) {
						straightByLevel[levelIndex].push(opaque);
						reversedByLevel[levelIndex].push(opaque);
					} else {
						this.terrainStraight[levelIndex]?.removeSlot(opaque);
						this.terrainReversed[levelIndex]?.removeSlot(opaque);
					}
				}
			}

			if (water) {
				this.waterArena.free(water);
				waterSlots.push(water);
			}

			if (entry.originSlot !== null) {
				this.releaseOrigin(entry.originSlot);
			}
		}

		for (
			let levelIndex = 0;
			levelIndex < straightByLevel.length;
			levelIndex++
		) {
			const straightSlots = straightByLevel[levelIndex];

			if (straightSlots.length > 0) {
				this.terrainStraight[levelIndex]?.removeSlots(straightSlots);
			}

			const reversedSlots = reversedByLevel[levelIndex];

			if (reversedSlots.length > 0) {
				this.terrainReversed[levelIndex]?.removeSlots(reversedSlots);
			}
		}

		if (waterSlots.length > 0) {
			this.waterReversed.removeSlots(waterSlots);
		}

		this.tiles.clear();
		this.pendingByKey.clear();
		this.keyByRequestId.clear();

		for (const arena of this.terrainArenas) {
			arena.reset();
		}
		this.waterArena.reset();

		for (const wm of this.terrainStraight) {
			wm.reset();
		}
		for (const wm of this.terrainReversed) {
			wm.reset();
		}
		this.waterReversed.reset();

		this.resetOriginAllocator();

		this.lastPlayerChunkX = Number.NaN;
		this.lastPlayerChunkZ = Number.NaN;

		ChunkWorkerPool.getInstance().resetFarTileRequests();
	}

	private rebuildLevelResources(levels: FarTileLevelDef[]): void {
		const engine = this.engine;
		const scene = this.scene;

		if (!engine || !scene) return;

		for (let i = 0; i < this.terrainStraight.length; i++) {
			disposeWindingMesh(scene, this.terrainStraight[i]);
			disposeWindingMesh(scene, this.terrainReversed[i]);

			const arena = this.terrainArenas[i];

			if (arena?.buffer) {
				disposeBufferAfterGpuWork(arena.buffer);
				arena.buffer = null;
			}

			arena?.reset();
		}

		while (this.terrainMaterials.length < levels.length) {
			const material = createFarTileTerrainMaterial({
				engine,
				scene,
				diffuseTexture: getDiffuseTexture2D(),
				atlasTileSize,
				textureScale: 32,
				nameSuffix: String(this.terrainMaterials.length),
			});
			this.terrainMaterials.push(material);
		}

		this.terrainStraight.length = levels.length;
		this.terrainReversed.length = levels.length;
		this.terrainArenas.length = levels.length;
		this._evictStraightByLevel.length = levels.length;
		this._evictReversedByLevel.length = levels.length;

		for (let i = 0; i < levels.length; i++) {
			const faceSeed = estimateLevelFaceCapacity(levels[i]);
			const arena = this.terrainArenas[i];

			if (!arena || arena.initialCapacity < faceSeed) {
				this.terrainArenas[i] = new FaceWordArena(faceSeed);
			}

			if (
				!this.terrainStraight[i] ||
				this.terrainStraight[i].capacityFaces < faceSeed
			) {
				this.terrainStraight[i] = new WindingMesh(true, faceSeed);
			}

			if (
				!this.terrainReversed[i] ||
				this.terrainReversed[i].capacityFaces < faceSeed
			) {
				this.terrainReversed[i] = new WindingMesh(false, faceSeed);
			}

			if (!this._evictStraightByLevel[i]) {
				this._evictStraightByLevel[i] = [];
			}
			if (!this._evictReversedByLevel[i]) {
				this._evictReversedByLevel[i] = [];
			}
		}

		const waterSeed = estimateWaterFaceCapacity(levels);

		if (this.waterArena.initialCapacity < waterSeed) {
			const oldWaterBuffer = this.waterArena.buffer;

			if (oldWaterBuffer) {
				disposeBufferAfterGpuWork(oldWaterBuffer);
			}

			this.waterArena = new FaceWordArena(waterSeed);
		}

		if (this.waterReversed.capacityFaces < waterSeed) {
			disposeWindingMesh(scene, this.waterReversed);
			this.waterReversed = new WindingMesh(false, waterSeed);
		}

		const diffuse = getDiffuseTexture2D();

		for (const m of this.terrainMaterials) {
			setShaderTexture(m, "diffuseTexture", diffuse);
			setShaderUniform(m, "atlasTileSize", atlasTileSize);
			setShaderUniform(m, "textureScale", 32);
			setShaderStorageBuffer(m, "frustumPlanes", this.frustumPlanesBuffer);
			setShaderStorageBuffer(m, "tileOrigins", this.originsBuffer);
		}
	}

	private teardown(fromSceneDispose: boolean): void {
		this.disposed = true;
		this.generation++;

		const scene = this.scene;

		if (!fromSceneDispose && scene !== null) {
			for (const wm of this.terrainStraight) {
				disposeWindingMesh(scene, wm);
			}
			for (const wm of this.terrainReversed) {
				disposeWindingMesh(scene, wm);
			}
			disposeWindingMesh(scene, this.waterReversed);
		} else {
			for (const wm of this.terrainStraight) {
				wm.mesh = null;
			}
			for (const wm of this.terrainReversed) {
				wm.mesh = null;
			}
			this.waterReversed.mesh = null;
		}

		for (const arena of this.terrainArenas) {
			if (arena.buffer) {
				disposeBufferAfterGpuWork(arena.buffer);
				arena.buffer = null;
			}
			arena.reset();
		}
		this.waterArena.reset();
		if (this.waterArena.buffer) {
			disposeBufferAfterGpuWork(this.waterArena.buffer);
			this.waterArena.buffer = null;
		}

		if (this.originsBuffer) {
			disposeBufferAfterGpuWork(this.originsBuffer);
			this.originsBuffer = null;
		}
		if (this.frustumPlanesBuffer) {
			disposeBufferAfterGpuWork(this.frustumPlanesBuffer);
			this.frustumPlanesBuffer = null;
		}

		this.origins = new Float32Array(0);
		this.originCapacitySlots = 0;
		this.resetOriginAllocator();

		this.unsubscribeCaveState?.();
		this.unsubscribeCaveState = null;

		const pool = ChunkWorkerPool.getInstance();
		pool.onFarTileGenerated = null;
		this.tiles.clear();
		this.pendingByKey.clear();
		this.keyByRequestId.clear();

		this.terrainMaterials = [];
		this.waterMaterial = null;

		this.terrainArenas = [];
		this.terrainStraight = [];
		this.terrainReversed = [];
		this._evictStraightByLevel = [];
		this._evictReversedByLevel = [];

		this.engine = null;
		this.scene = null;
	}

	public dispose(): void {
		if (this.disposed) return;
		this.teardown(false);
	}

	public update(playerWorldX: number, playerWorldZ: number): void {
		if (!this.engine || this.disposed) return;

		frameProfiler.begin("farTiles.update");

		try {
			const levels = getFarTileLevels();
			const signature = getFarTileLadderSignature();

			if (signature !== this.ladderSignature) {
				this.reset();
				this.rebuildLevelResources(levels);
				this.ladderSignature = signature;
			}

			const pcx = Math.floor(playerWorldX / 32);
			const pcz = Math.floor(playerWorldZ / 32);

			if (pcx === this.lastPlayerChunkX && pcz === this.lastPlayerChunkZ) {
				return;
			}

			this.lastPlayerChunkX = pcx;
			this.lastPlayerChunkZ = pcz;

			const wantedKeys = this._wantedKeys;
			const wantedLevels = this._wantedLevels;
			const wantedTx = this._wantedTx;
			const wantedTz = this._wantedTz;
			const wantedDist = this._wantedDist;

			wantedKeys.length = 0;
			wantedLevels.length = 0;
			wantedTx.length = 0;
			wantedTz.length = 0;
			wantedDist.length = 0;

			const pressureFactor = getGpuPressureFactor();
			const requestBudget =
				pressureFactor <= 0
					? 0
					: Math.min(
							MAX_TILE_REQUESTS_PER_UPDATE,
							Math.max(
								4,
								Math.ceil(MAX_TILE_REQUESTS_PER_UPDATE * pressureFactor),
							),
						);

			let wantedCount = 0;
			let worstIndex = -1;
			let worstDistance = Number.NEGATIVE_INFINITY;

			if (requestBudget > 0) {
				for (let levelIndex = 0; levelIndex < levels.length; levelIndex++) {
					const level = levels[levelIndex];
					const span = level.tileSizeChunks;

					const loadWindow = farTileLoadWindow(
						level.ringInnerChunks,
						level.ringOuterChunks,
					);

					const loadInner = loadWindow.inner;
					const loadOuter = loadWindow.outer;

					const txMin = Math.floor((pcx - loadOuter) / span);
					const txMax = Math.floor((pcx + loadOuter) / span);
					const tzMin = Math.floor((pcz - loadOuter) / span);
					const tzMax = Math.floor((pcz + loadOuter) / span);

					const playerTileZ = Math.floor(pcz / span);

					for (let tx = txMin; tx <= txMax; tx++) {
						const distanceX = tileChebyshevDistanceChunks(
							pcx,
							pcz,
							tx,
							playerTileZ,
							span,
						);

						if (distanceX >= loadOuter) {
							continue;
						}

						for (let tz = tzMin; tz <= tzMax; tz++) {
							const distance = tileChebyshevDistanceChunks(
								pcx,
								pcz,
								tx,
								tz,
								span,
							);

							if (distance < loadInner || distance >= loadOuter) {
								continue;
							}

							if (wantedCount >= requestBudget && distance >= worstDistance) {
								continue;
							}

							const key = packTileKey(levelIndex, tx, tz);

							if (this.tiles.has(key) || this.pendingByKey.has(key)) {
								continue;
							}

							if (wantedCount < requestBudget) {
								const index = wantedCount++;

								wantedKeys[index] = key;
								wantedLevels[index] = levelIndex;
								wantedTx[index] = tx;
								wantedTz[index] = tz;
								wantedDist[index] = distance;

								if (distance > worstDistance) {
									worstDistance = distance;
									worstIndex = index;
								}

								continue;
							}

							wantedKeys[worstIndex] = key;
							wantedLevels[worstIndex] = levelIndex;
							wantedTx[worstIndex] = tx;
							wantedTz[worstIndex] = tz;
							wantedDist[worstIndex] = distance;

							worstIndex = 0;
							worstDistance = wantedDist[0];

							for (let i = 1; i < wantedCount; i++) {
								if (wantedDist[i] > worstDistance) {
									worstDistance = wantedDist[i];
									worstIndex = i;
								}
							}
						}
					}
				}
			}

			for (let i = 1; i < wantedCount; i++) {
				const key = wantedKeys[i];
				const levelIndex = wantedLevels[i];
				const tx = wantedTx[i];
				const tz = wantedTz[i];
				const distance = wantedDist[i];

				let insertAt = i;

				while (insertAt > 0 && wantedDist[insertAt - 1] > distance) {
					wantedKeys[insertAt] = wantedKeys[insertAt - 1];
					wantedLevels[insertAt] = wantedLevels[insertAt - 1];
					wantedTx[insertAt] = wantedTx[insertAt - 1];
					wantedTz[insertAt] = wantedTz[insertAt - 1];
					wantedDist[insertAt] = wantedDist[insertAt - 1];
					insertAt--;
				}

				wantedKeys[insertAt] = key;
				wantedLevels[insertAt] = levelIndex;
				wantedTx[insertAt] = tx;
				wantedTz[insertAt] = tz;
				wantedDist[insertAt] = distance;
			}

			const pool = ChunkWorkerPool.getInstance();

			for (let i = 0; i < wantedCount; i++) {
				const key = wantedKeys[i];
				const requestId = pool.scheduleFarTile(
					wantedLevels[i],
					wantedTx[i],
					wantedTz[i],
					this.generation,
				);

				this.pendingByKey.add(key);
				this.keyByRequestId.set(requestId, key);
			}

			const retentionInner = this._retentionInner;
			const retentionOuter = this._retentionOuter;

			retentionInner.length = levels.length;
			retentionOuter.length = levels.length;

			for (let i = 0; i < levels.length; i++) {
				const retention = farTileRetentionWindow(
					levels[i].ringInnerChunks,
					levels[i].ringOuterChunks,
				);

				retentionInner[i] = retention.inner;
				retentionOuter[i] = retention.outer;
			}

			const evictKeys = this._evictKeys;
			const evictEntries = this._evictEntries;

			evictKeys.length = 0;
			evictEntries.length = 0;

			for (const [key, entry] of this.tiles) {
				const level = levels[entry.levelIndex];
				if (!level) continue;

				const distance = tileChebyshevDistanceChunks(
					pcx,
					pcz,
					entry.tx,
					entry.tz,
					level.tileSizeChunks,
				);

				if (
					distance < retentionInner[entry.levelIndex] ||
					distance >= retentionOuter[entry.levelIndex]
				) {
					evictKeys.push(key);
					evictEntries.push(entry);
				}
			}

			if (evictEntries.length === 0) {
				return;
			}

			const straightByLevel = this._evictStraightByLevel;
			const reversedByLevel = this._evictReversedByLevel;
			const waterSlots = this._evictWaterSlots;

			waterSlots.length = 0;

			for (
				let levelIndex = 0;
				levelIndex < straightByLevel.length;
				levelIndex++
			) {
				straightByLevel[levelIndex].length = 0;
				reversedByLevel[levelIndex].length = 0;
			}

			for (let i = 0; i < evictEntries.length; i++) {
				const entry = evictEntries[i];
				const levelIndex = entry.levelIndex;
				const opaque = entry.opaque;
				const water = entry.water;

				if (opaque) {
					const arena = this.terrainArenas[levelIndex];

					if (arena) {
						arena.free(opaque);
						straightByLevel[levelIndex].push(opaque);
						reversedByLevel[levelIndex].push(opaque);
					}
				}

				if (water) {
					this.waterArena.free(water);
					waterSlots.push(water);
				}

				if (entry.originSlot !== null) {
					this.releaseOrigin(entry.originSlot);
				}
			}

			for (
				let levelIndex = 0;
				levelIndex < straightByLevel.length;
				levelIndex++
			) {
				const straightSlots = straightByLevel[levelIndex];

				if (straightSlots.length !== 0) {
					this.terrainStraight[levelIndex].removeSlots(straightSlots);
				}

				const reversedSlots = reversedByLevel[levelIndex];

				if (reversedSlots.length !== 0) {
					this.terrainReversed[levelIndex].removeSlots(reversedSlots);
				}
			}

			if (waterSlots.length !== 0) {
				this.waterReversed.removeSlots(waterSlots);
			}

			for (let i = 0; i < evictKeys.length; i++) {
				this.tiles.delete(evictKeys[i]);
			}
		} finally {
			frameProfiler.end("farTiles.update");
		}
	}

	public handleResult(data: FarTileGeneratedMessage): void {
		if (this.disposed || data.generation !== this.generation) {
			return;
		}

		const requestId = data.requestId;
		const key = this.keyByRequestId.get(requestId);

		this.keyByRequestId.delete(requestId);

		if (key === undefined) {
			return;
		}

		this.pendingByKey.delete(key);

		const receivedKey = packTileKey(data.levelIndex, data.tileX, data.tileZ);

		if (receivedKey !== key) {
			console.warn(
				`[FarTileManager] mismatched worker result ` +
					`(scheduled ${key}, received ${receivedKey}) — dropping.`,
			);
			return;
		}

		if (
			!this.engine ||
			!this.pendingIsStillWanted(data.levelIndex, data.tileX, data.tileZ)
		) {
			return;
		}

		const levelIndex = data.levelIndex;
		const levels = getFarTileLevels();
		const level = levels[levelIndex];
		const opaqueArena = this.terrainArenas[levelIndex];

		if (!level || !opaqueArena) {
			return;
		}

		const opaqueFaces = data.opaqueFaces;
		const waterFaces = data.waterFaces;
		const opaqueCount = opaqueFaces.length >>> 2;
		const waterCount = waterFaces.length >>> 2;

		const opaqueSlot =
			opaqueCount !== 0 ? opaqueArena.alloc(opaqueCount) : null;
		const waterSlot =
			waterCount !== 0 ? this.waterArena.alloc(waterCount) : null;

		if (
			(opaqueCount !== 0 && opaqueSlot === null) ||
			(waterCount !== 0 && waterSlot === null)
		) {
			if (opaqueSlot) {
				opaqueArena.free(opaqueSlot);
			}

			if (waterSlot) {
				this.waterArena.free(waterSlot);
			}

			console.warn(
				`[FarTileManager] arena full, dropping tile ${key} ` +
					`(opaque ${opaqueCount}, water ${waterCount}).`,
			);
			return;
		}

		if (opaqueArena.bufferRebound) {
			this.rebindTerrainMaterial(levelIndex);
		}

		if (this.waterArena.bufferRebound) {
			this.rebindWaterMaterial();
		}

		const tileWorldScale = level.tileSizeChunks * 32;

		const hasFaces = opaqueCount !== 0 || waterCount !== 0;

		let originSlot = -1;

		if (hasFaces) {
			originSlot = this.allocOrigin(
				data.tileX * tileWorldScale,
				data.tileZ * tileWorldScale,
			);

			if (originSlot === -1) {
				if (opaqueSlot) {
					opaqueArena.free(opaqueSlot);
				}

				if (waterSlot) {
					this.waterArena.free(waterSlot);
				}

				console.warn(
					`[FarTileManager] origin slots exhausted (max ` +
						`${FAR_TILE_MAX_ORIGIN_SLOTS}), dropping tile ${key}.`,
				);
				return;
			}
		}

		if (opaqueSlot) {
			const opaqueBase = opaqueSlot.base;

			opaqueArena.cpu.set(opaqueFaces, opaqueBase * FT_FACE_WORDS);

			stampOriginSlot(opaqueArena.cpu, opaqueSlot, originSlot);

			opaqueArena.pushDirty(opaqueBase, opaqueCount);

			const straight = this.terrainStraight[levelIndex];
			const reversed = this.terrainReversed[levelIndex];

			let straightCount = 0;
			let reversedCount = 0;

			for (
				let face = 0, word = 1;
				face < opaqueCount;
				face++, word += FT_FACE_WORDS
			) {
				if (((opaqueFaces[word] >>> 20) & 1) === 1) {
					straightCount++;
				} else {
					reversedCount++;
				}
			}

			if (straightCount > 0) straight.prepareAppend(straightCount);
			if (reversedCount > 0) reversed.prepareAppend(reversedCount);

			for (
				let localFaceIndex = 0, word = 1;
				localFaceIndex < opaqueCount;
				localFaceIndex++, word += FT_FACE_WORDS
			) {
				const backFace = (opaqueFaces[word] >>> 20) & 1;
				const absoluteFaceIndex = opaqueBase + localFaceIndex;
				if (backFace === 1) {
					if (straightCount > 0) straight.appendFacePrepared(absoluteFaceIndex);
				} else {
					if (reversedCount > 0) reversed.appendFacePrepared(absoluteFaceIndex);
				}
			}

			if (straightCount > 0) straight.finishAppend(straightCount);
			if (reversedCount > 0) reversed.finishAppend(reversedCount);
		}

		if (waterSlot) {
			const waterBase = waterSlot.base;
			const waterArena = this.waterArena;

			waterArena.cpu.set(waterFaces, waterBase * FT_FACE_WORDS);

			stampOriginSlot(waterArena.cpu, waterSlot, originSlot);

			waterArena.pushDirty(waterBase, waterCount);

			this.waterReversed.appendContiguousFaces(waterBase, waterCount);
		}

		this.tiles.set(key, {
			levelIndex,
			tx: data.tileX,
			tz: data.tileZ,
			opaque: opaqueSlot,
			water: waterSlot,
			originSlot: originSlot === -1 ? null : originSlot,
		});
	}

	public getDebugStats(): {
		tiles: number;
		pending: number;
		uploadBytes: number;
		instanceUploadBytes: number;
		instanceUploadFull: number;
		instanceUploadRanged: number;
		instanceUploadCalls: number;
		levels: {
			faces: number;
			capacity: number;
			straight: number;
			reversed: number;
		}[];
		water: { faces: number; capacity: number; instances: number };
		origins: { used: number; capacity: number; free: number };
	} {
		const levels = this.terrainArenas.map((arena, i) => ({
			faces: arena.appendedFaces,
			capacity: arena.capacityFaces,
			straight: this.terrainStraight[i]?.count ?? 0,
			reversed: this.terrainReversed[i]?.count ?? 0,
		}));
		return {
			tiles: this.tiles.size,
			pending: this.pendingByKey.size,
			uploadBytes: _farUploadBytesThisFrame,
			instanceUploadBytes: _farInstanceBytesThisFrame,
			instanceUploadFull: _farInstanceFullUploads,
			instanceUploadRanged: _farInstanceRangedUploads,
			instanceUploadCalls: _farInstanceCalls,
			levels,
			water: {
				faces: this.waterArena.appendedFaces,
				capacity: this.waterArena.capacityFaces,
				instances: this.waterReversed.count,
			},
			origins: {
				used: this.nextOriginSlot - this.originFreeSlots.length,
				capacity: this.originCapacitySlots,
				free: this.originFreeSlots.length,
			},
		};
	}

	private applyFarTilesVisibility(): void {
		const base =
			this.farTilesVisible && !this.farTilesUnderwater && !this.farTilesInCave;
		if (base === farTilesBaseVisible) return;
		farTilesBaseVisible = base;

		for (const wm of this.terrainStraight) {
			if (wm.mesh) setMeshBaseVisible(wm.mesh, base);
		}
		for (const wm of this.terrainReversed) {
			if (wm.mesh) setMeshBaseVisible(wm.mesh, base);
		}
		if (this.waterReversed.mesh) {
			setMeshBaseVisible(this.waterReversed.mesh, base);
		}
	}

	private setFarTilesInCave(inCave: boolean): void {
		if (inCave === this.farTilesInCave) return;
		this.farTilesInCave = inCave;
		this.applyFarTilesVisibility();
	}

	public setFarTilesVisible(visible: boolean): void {
		this.farTilesVisible = visible;
		this.applyFarTilesVisibility();
	}

	public isFarTilesVisible(): boolean {
		return this.farTilesVisible;
	}

	private pendingIsStillWanted(
		levelIndex: number,
		tx: number,
		tz: number,
	): boolean {
		if (Number.isNaN(this.lastPlayerChunkX)) return false;

		const levels = getFarTileLevels();
		const lv = levels[levelIndex];
		if (!lv) return false;

		const retention = farTileRetentionWindow(
			lv.ringInnerChunks,
			lv.ringOuterChunks,
		);

		const distance = tileChebyshevDistanceChunks(
			this.lastPlayerChunkX,
			this.lastPlayerChunkZ,
			tx,
			tz,
			lv.tileSizeChunks,
		);

		return distance >= retention.inner && distance < retention.outer;
	}

	private frame(): void {
		if (!this.engine || this.disposed) return;

		frameProfiler.begin("farTiles.frame");

		try {
			_farUploadBytesThisFrame = 0;
			_farInstanceBytesThisFrame = 0;
			_farInstanceFullUploads = 0;
			_farInstanceRangedUploads = 0;
			_farInstanceCalls = 0;

			this.updateUniforms();

			if (!this.farTilesVisible) return;

			if (!this.hasPendingFarWork()) return;

			for (const arena of this.terrainArenas) {
				arena.flushDirty();
			}
			this.waterArena.flushDirty();
			for (const wm of this.terrainStraight) wm.sync();
			for (const wm of this.terrainReversed) wm.sync();
			this.waterReversed.sync();
			this.flushOrigins();

			for (let i = 0; i < this.terrainArenas.length; i++) {
				this.ensureLevelMesh(i);
			}
			this.ensureWaterMesh();
		} finally {
			frameProfiler.end("farTiles.frame");
		}
	}

	private hasPendingFarWork(): boolean {
		for (let i = 0; i < this.terrainArenas.length; i++) {
			const arena = this.terrainArenas[i];

			if (arena.hasDirty()) {
				return true;
			}

			if (arena.bufferRebound) {
				return true;
			}

			if (
				arena.buffer &&
				arena.appendedFaces > 0 &&
				(!this.terrainStraight[i]?.mesh || !this.terrainReversed[i]?.mesh)
			) {
				return true;
			}

			if (this.terrainStraight[i].hasPendingSync()) {
				return true;
			}

			if (this.terrainReversed[i].hasPendingSync()) {
				return true;
			}
		}

		if (this.waterArena.hasDirty() || this.waterArena.bufferRebound) {
			return true;
		}

		if (Number.isFinite(this.originsDirtyMin)) {
			return true;
		}

		if (this.waterReversed.hasPendingSync()) {
			return true;
		}

		if (
			this.waterArena.buffer &&
			this.waterArena.appendedFaces > 0 &&
			!this.waterReversed.mesh
		) {
			return true;
		}

		return false;
	}

	private rebindTerrainMaterial(levelIndex: number): void {
		const material = this.terrainMaterials[levelIndex];
		const arena = this.terrainArenas[levelIndex];

		if (!material || !arena?.buffer || !this.originsBuffer) {
			return;
		}

		bindFarTileBuffers(
			material,
			arena.buffer,
			this.originsBuffer,
			this.frustumPlanesBuffer,
		);
	}

	private rebindWaterMaterial(): void {
		if (!this.waterMaterial || !this.waterArena.buffer || !this.originsBuffer) {
			return;
		}

		bindFarTileBuffers(
			this.waterMaterial,
			this.waterArena.buffer,
			this.originsBuffer,
			this.frustumPlanesBuffer,
		);
	}

	private ensureLevelMesh(levelIndex: number): void {
		if (!this.engine || !this.scene) return;
		const arena = this.terrainArenas[levelIndex];
		const material = this.terrainMaterials[levelIndex];
		const straight = this.terrainStraight[levelIndex];
		const reversed = this.terrainReversed[levelIndex];
		if (!arena || !material || !arena.buffer || !this.originsBuffer) return;

		if (!straight.mesh) {
			attachFarTileMesh(
				this.engine,
				this.scene,
				straight,
				`farTilesLod${6 + levelIndex}s`,
				STRAIGHT_INDICES,
				material,
				90,
				arena.buffer,
				this.originsBuffer,
				this.frustumPlanesBuffer,
			);
		}
		if (!reversed.mesh) {
			attachFarTileMesh(
				this.engine,
				this.scene,
				reversed,
				`farTilesLod${6 + levelIndex}r`,
				REVERSED_INDICES,
				material,
				90,
				arena.buffer,
				this.originsBuffer,
				this.frustumPlanesBuffer,
			);
		}
		if (arena.bufferRebound) {
			bindFarTileBuffers(
				material,
				arena.buffer,
				this.originsBuffer,
				this.frustumPlanesBuffer,
			);
		}
		const straightMesh = straight.mesh;
		const reversedMesh = reversed.mesh;
		if (straightMesh) syncThinInstanceCount(straightMesh, straight);
		if (reversedMesh) syncThinInstanceCount(reversedMesh, reversed);
		arena.bufferRebound = false;
	}

	private ensureWaterMesh(): void {
		if (!this.engine || !this.scene || !this.waterMaterial) return;
		const arena = this.waterArena;
		if (!arena.buffer || !this.originsBuffer) return;

		if (!this.waterReversed.mesh) {
			attachFarTileMesh(
				this.engine,
				this.scene,
				this.waterReversed,
				"farTilesWater",
				REVERSED_INDICES,
				this.waterMaterial,
				95,
				arena.buffer,
				this.originsBuffer,
				this.frustumPlanesBuffer,
			);
		} else if (arena.bufferRebound) {
			bindFarTileBuffers(
				this.waterMaterial,
				arena.buffer,
				this.originsBuffer,
				this.frustumPlanesBuffer,
			);
		}
		const waterMesh = this.waterReversed.mesh;
		if (waterMesh) syncThinInstanceCount(waterMesh, this.waterReversed);
		arena.bufferRebound = false;
	}

	private ensureOrigins(slots: number): void {
		if (slots <= this.originCapacitySlots) return;
		const cap = Math.min(
			FAR_TILE_MAX_ORIGIN_SLOTS,
			Math.max(slots, this.originCapacitySlots * 2 || 1024),
		);

		if (cap <= this.originCapacitySlots) return;

		const next = new Float32Array(cap * 2);
		next.set(this.origins);
		this.origins = next;
		this.originCapacitySlots = cap;

		if (this.originsBuffer) {
			disposeBufferAfterGpuWork(this.originsBuffer);
		}
		this.originsBuffer = createStorageBuffer(this.engine!, this.origins, {
			label: "farTileOrigins",
			cpuShadow: "source",
		});
		for (const m of this.terrainMaterials) {
			setShaderStorageBuffer(m, "tileOrigins", this.originsBuffer);
		}
		if (this.waterMaterial) {
			setShaderStorageBuffer(
				this.waterMaterial,
				"tileOrigins",
				this.originsBuffer,
			);
		}
		this.originsDirtyMin = Number.POSITIVE_INFINITY;
		this.originsDirtyMax = 0;
	}

	private allocOrigin(worldX: number, worldZ: number): number {
		const popped = this.originFreeSlots.pop();
		const slot = popped !== undefined ? popped : this.nextOriginSlot;

		if (slot >= FAR_TILE_MAX_ORIGIN_SLOTS) {
			if (popped !== undefined) {
				this.originFreeSlots.push(slot);
			}
			return -1;
		}

		if (popped === undefined) {
			this.nextOriginSlot = slot + 1;
		}

		if (slot + 1 > this.originCapacitySlots) this.ensureOrigins(slot + 1);

		if (this.originAllocated !== null) {
			if (this.originAllocated[slot] !== 0) {
				console.warn(
					`[FarTileManager] origin slot ${slot} re-allocated while live`,
				);
			}
			this.originAllocated[slot] = 1;
		}

		this.origins[slot * 2] = worldX;
		this.origins[slot * 2 + 1] = worldZ;
		if (slot < this.originsDirtyMin) this.originsDirtyMin = slot;
		if (slot + 1 > this.originsDirtyMax) this.originsDirtyMax = slot + 1;
		return slot;
	}

	private releaseOrigin(slot: number): void {
		if (this.originAllocated !== null) {
			if (this.originAllocated[slot] === 0) {
				console.warn(`[FarTileManager] double release of origin slot ${slot}`);
				return;
			}
			this.originAllocated[slot] = 0;
		}

		this.originFreeSlots.push(slot);
	}

	private resetOriginAllocator(): void {
		this.nextOriginSlot = 0;
		this.originFreeSlots.length = 0;
		this.originsDirtyMin = Number.POSITIVE_INFINITY;
		this.originsDirtyMax = 0;

		this.originAllocated?.fill(0);
	}

	private flushOrigins(): void {
		if (
			!engineRef ||
			!this.originsBuffer ||
			!Number.isFinite(this.originsDirtyMin)
		) {
			return;
		}
		const lo = this.originsDirtyMin * 2;
		const hi = this.originsDirtyMax * 2;
		this.originsDirtyMin = Number.POSITIVE_INFINITY;
		this.originsDirtyMax = 0;
		updateStorageBuffer(
			engineRef,
			this.originsBuffer,
			this.origins.subarray(lo, hi),
			lo * 4,
		);
		_farUploadBytesThisFrame += (hi - lo) * 4;
	}

	private updateUniforms(): void {
		const waterMaterial = this.waterMaterial;
		const terrainMaterials = this.terrainMaterials;
		const terrainMaterialCount = terrainMaterials.length;

		if (terrainMaterialCount === 0 || !waterMaterial) {
			return;
		}

		const lightDir = GLOBAL_VALUES.skyLightDirection;
		const shaderDirY = -lightDir.y;

		const interpolation = (shaderDirY + 0.2) / 0.4;
		const clampedInterpolation =
			interpolation < 0 ? 0 : interpolation > 1 ? 1 : interpolation;

		const rawBlend = 1 - clampedInterpolation;
		const blend = rawBlend * rawBlend * (3 - 2 * rawBlend);
		const inverseBlend = 1 - blend;

		const lightX = -lightDir.x * inverseBlend;
		const lightY = -lightDir.y * inverseBlend + blend;
		const lightZ = -lightDir.z * inverseBlend;

		const rawIntensity = (-lightDir.y + 0.1) * 4;
		const intensity =
			rawIntensity < 0 ? 0 : rawIntensity > 1 ? 1 : rawIntensity;

		const lightXQuantized = quantize256(lightX);
		const lightYQuantized = quantize256(lightY);
		const lightZQuantized = quantize256(lightZ);
		const intensityQuantized = quantize256(intensity);

		const camera = this.scene?.camera;
		const cameraPosition = camera ? getCameraPosition(camera) : null;

		if (camera && this.engine) {
			const canvas = this.engine.canvas;
			const aspect =
				canvas && canvas.height > 0 ? canvas.width / canvas.height : 1;
			const vp = getViewProjectionMatrix(camera, aspect);
			let vpChanged = !this.frustumPlanesInit;
			if (!vpChanged) {
				for (let i = 0; i < 16; i++) {
					if (
						Math.abs(
							(vp as unknown as ArrayLike<number>)[i] - this.lastFrustumVP[i],
						) > 1e-6
					) {
						vpChanged = true;
						break;
					}
				}
			}
			if (vpChanged) {
				extractFarFrustumPlanes(vp, this.frustumPlanesScratch);
				this.lastFrustumVP.set(vp as unknown as ArrayLike<number>);
				this.frustumPlanesInit = true;
				if (this.frustumPlanesBuffer) {
					updateStorageBuffer(
						this.engine,
						this.frustumPlanesBuffer,
						this.frustumPlanesScratch,
						0,
					);
				}
			}
		}

		const liquid = cameraPosition
			? getEyeLiquid(cameraPosition.x, cameraPosition.y, cameraPosition.z)
			: null;
		const underWater = liquid !== null;

		if (underWater !== this.farTilesUnderwater) {
			this.farTilesUnderwater = underWater;
			this.applyFarTilesVisibility();
		}

		const liquidFog: LiquidDefinition | null =
			liquid !== null && liquid !== WATER_LIQUID ? liquid : null;
		const fogStart = liquidFog
			? liquidFog.fogStart
			: MapFog.getFogStart(underWater);
		const fogEnd = liquidFog ? liquidFog.fogEnd : MapFog.getFogEnd(underWater);
		const fogColor = liquidFog
			? liquidFog.fogColor
			: MapFog.getFogColor(underWater);
		const fogInverseRange = 1 / Math.max(fogEnd - fogStart, 1e-4);

		const lightingChanged =
			lightXQuantized !== this.lastLx ||
			lightYQuantized !== this.lastLy ||
			lightZQuantized !== this.lastLz ||
			intensityQuantized !== this.lastSunIntensity;

		const fogChanged =
			underWater !== this.lastUnderWater ||
			fogStart !== this.lastFogStart ||
			fogEnd !== this.lastFogEnd ||
			fogColor[0] !== this.lastFogColorR ||
			fogColor[1] !== this.lastFogColorG ||
			fogColor[2] !== this.lastFogColorB ||
			fogInverseRange !== this.lastFogInvRange;

		if (!lightingChanged && !fogChanged) {
			return;
		}

		if (lightingChanged) {
			const scratch = this.lightDirScratch;
			scratch[0] = lightXQuantized;
			scratch[1] = lightYQuantized;
			scratch[2] = lightZQuantized;

			this.lastLx = lightXQuantized;
			this.lastLy = lightYQuantized;
			this.lastLz = lightZQuantized;
			this.lastSunIntensity = intensityQuantized;

			for (let i = 0; i < terrainMaterialCount; i++) {
				const material = terrainMaterials[i];
				setShaderUniform(material, "lightDirection", scratch);
				setShaderUniform(material, "sunLightIntensity", intensityQuantized);
			}

			setShaderUniform(waterMaterial, "lightDirection", scratch);
			setShaderUniform(waterMaterial, "sunLightIntensity", intensityQuantized);
		}

		if (fogChanged) {
			const fogInfos = this.fogInfosScratch;
			fogInfos[0] = 0;
			fogInfos[1] = fogStart;
			fogInfos[2] = fogEnd;
			fogInfos[3] = 0;

			const fogColorScratch = this.fogColorScratch;
			fogColorScratch[0] = fogColor[0];
			fogColorScratch[1] = fogColor[1];
			fogColorScratch[2] = fogColor[2];

			this.lastUnderWater = underWater;
			this.lastFogStart = fogStart;
			this.lastFogEnd = fogEnd;
			this.lastFogColorR = fogColor[0];
			this.lastFogColorG = fogColor[1];
			this.lastFogColorB = fogColor[2];
			this.lastFogInvRange = fogInverseRange;

			for (let i = 0; i < terrainMaterialCount; i++) {
				const material = terrainMaterials[i];
				setShaderUniform(material, "fogInfos", fogInfos);
				setShaderUniform(material, "fogColor", fogColorScratch);
				setShaderUniform(material, "fogInvRange", fogInverseRange);
			}

			setShaderUniform(waterMaterial, "fogInfos", fogInfos);
			setShaderUniform(waterMaterial, "fogColor", fogColorScratch);
			setShaderUniform(waterMaterial, "fogInvRange", fogInverseRange);
		}
	}
}

function stampOriginSlot(
	cpu: Uint32Array,
	slot: FarSlot,
	originSlot: number,
): void {
	const mask = (originSlot & 0xffff) << 8;
	let w = slot.base * FT_FACE_WORDS + 3;
	for (let j = 0; j < slot.count; j++) {
		cpu[w] = (cpu[w] & 0xff) | mask;
		w += FT_FACE_WORDS;
	}
}

function attachFarTileMesh(
	engine: EngineContext,
	scene: SceneContext,
	holder: WindingMesh,
	name: string,
	indices: Uint32Array,
	material: ShaderMaterial,
	renderOrder: number,
	arenaBuffer: StorageBuffer,
	originsBuffer: StorageBuffer,
	frustumPlanesBuffer?: StorageBuffer | null,
): void {
	const mesh = createQuadInstanceMesh(engine, name, indices);
	mesh.material = material;
	mesh.pickable = false;
	mesh.renderOrder = renderOrder;
	bindFarTileBuffers(
		material,
		arenaBuffer,
		originsBuffer,
		frustumPlanesBuffer ?? undefined,
	);
	addToScene(scene, mesh);
	holder.mesh = mesh;
	setMeshBaseVisible(mesh, farTilesBaseVisible);
}

function createQuadInstanceMesh(
	engine: EngineContext,
	name: string,
	indices: Uint32Array,
): FarMeshLike {
	const mesh = createMeshFromData(
		engine,
		name,
		QUAD_POSITIONS,
		QUAD_NORMALS,
		indices,
	) as FarMeshLike;

	setThinInstances(mesh, new Float32Array(4), 1);
	const ti = (mesh as FarMeshLike).thinInstances;
	if (ti) {
		ti.compact = true;
		ti._capacity = 1;
		ti.count = 0;
		ti._dirtyMin = 0;
		ti._dirtyMax = 0;
	}
	return mesh;
}

function syncThinInstanceCount(mesh: FarMeshLike, wm: WindingMesh): void {
	const count = wm.count;
	const capacity = wm.capacityFaces;
	const existing = mesh.thinInstances;

	if (count === 0) {
		if (existing) {
			existing.count = 0;
		}

		wm.clearSyncState();
		return;
	}

	let thinInstances = existing;

	const needsGrowth =
		!thinInstances?._gpuBuffer || capacity > (thinInstances._capacity ?? 0);

	if (needsGrowth && capacity > 0) {
		setThinInstances(mesh, wm.records, capacity);
		thinInstances = mesh.thinInstances;

		if (thinInstances) {
			thinInstances.compact = true;
			thinInstances._capacity = capacity;
			thinInstances.count = count;
			thinInstances._dirtyMin = 0;
			thinInstances._dirtyMax = count;
		}

		_farInstanceBytesThisFrame += count * FAR_INSTANCE_STRIDE;
		_farInstanceFullUploads++;
		_farInstanceCalls++;

		wm.clearSyncState();
		return;
	}

	if (!thinInstances) {
		wm.clearSyncState();
		return;
	}

	if (!thinInstances.compact) {
		thinInstances.compact = true;
		thinInstances._gpuVersion = -1;
	}

	thinInstances.matrices = wm.records;
	thinInstances.count = count;

	if (wm.dirtyStarts.length > 0) {
		const gpuBuffer = thinInstances._gpuBuffer;
		const device = engineRef
			? (engineRef as EngineWithDevice)._device
			: undefined;
		const gpuIsCurrent = thinInstances._version === thinInstances._gpuVersion;

		if (gpuBuffer && device) {
			for (let i = 0; i < wm.dirtyStarts.length; i++) {
				const low = Math.max(0, wm.dirtyStarts[i]);
				const high = Math.min(count, wm.dirtyStarts[i] + wm.dirtyCounts[i]);

				if (high <= low) {
					continue;
				}

				writeThinInstanceRecords(device, gpuBuffer, low, high, wm.records);

				_farInstanceBytesThisFrame += (high - low) * FAR_INSTANCE_STRIDE;
				_farInstanceRangedUploads++;
				_farInstanceCalls++;
			}

			thinInstances._gpuVersion = thinInstances._version;
			wm.clearSyncState();

			return;
		}

		let bandLow = Number.POSITIVE_INFINITY;
		let bandHigh = 0;

		for (let i = 0; i < wm.dirtyStarts.length; i++) {
			const laneLow = Math.max(0, wm.dirtyStarts[i]);
			const laneHigh = Math.min(count, wm.dirtyStarts[i] + wm.dirtyCounts[i]);

			if (laneHigh <= laneLow) {
				continue;
			}

			if (laneLow < bandLow) {
				bandLow = laneLow;
			}

			if (laneHigh > bandHigh) {
				bandHigh = laneHigh;
			}
		}

		if (bandHigh > bandLow) {
			thinInstances._dirtyMin = gpuIsCurrent
				? bandLow
				: Math.min(thinInstances._dirtyMin, bandLow);

			thinInstances._dirtyMax = gpuIsCurrent
				? bandHigh
				: Math.max(thinInstances._dirtyMax, bandHigh);

			thinInstances._version++;

			const uploadLow = thinInstances._dirtyMin;
			const uploadHigh = Math.min(count, thinInstances._dirtyMax);
			const uploadCount = Math.max(0, uploadHigh - uploadLow);

			_farInstanceBytesThisFrame += uploadCount * FAR_INSTANCE_STRIDE;
			_farInstanceRangedUploads++;
			_farInstanceCalls++;
		}
	}

	wm.clearSyncState();
}

function maxFarFacesPerArena(): number {
	const engine = engineRef;
	if (!engine) return 1 << 20;
	const device = (engine as EngineWithDevice)._device;
	const limit =
		typeof device?.limits?.maxStorageBufferBindingSize === "number"
			? device.limits.maxStorageBufferBindingSize
			: 128 * 1024 * 1024;
	return Math.max(1, Math.floor(limit / FT_FACE_BYTES));
}

function computeCellsPerAxis(level: FarTileLevelDef): number {
	return Math.floor((level.tileSizeChunks * BASE_CHUNK_SIZE) / level.voxelStep);
}

const ESTIMATED_TERRAIN_FACES_PER_CELL = 2;
const ESTIMATED_FACES_PER_WATER_CELL = 1;

function estimateLevelFaceCapacity(level: FarTileLevelDef): number {
	return estimateFarTileFaceCapacity(
		level.ringInnerChunks,
		level.ringOuterChunks,
		level.tileSizeChunks,
		computeCellsPerAxis(level),
		ESTIMATED_TERRAIN_FACES_PER_CELL,
	);
}

function estimateWaterFaceCapacity(levels: readonly FarTileLevelDef[]): number {
	let waterCells = 0;

	for (const level of levels) {
		waterCells +=
			farTileRingTileCount(
				level.ringInnerChunks,
				level.ringOuterChunks,
				level.tileSizeChunks,
			) *
			computeCellsPerAxis(level) ** 2;
	}

	const CAP = 1 << 21;

	let seeded = 16384;

	while (seeded < waterCells && seeded < CAP) {
		seeded <<= 1;
	}

	return seeded;
}

const MAX_RECORD_INSTANCES_PER_WRITE = (256 * 1024) / FAR_INSTANCE_STRIDE;

function writeThinInstanceRecords(
	device: GPUDevice,
	gpuBuffer: GPUBuffer,
	low: number,
	high: number,
	records: Float32Array,
): void {
	let dstByteOffset = low * FAR_INSTANCE_STRIDE;
	let srcFloat = low * FT_FACE_WORDS;
	let remaining = high - low;

	while (remaining > 0) {
		const lanes = Math.min(remaining, MAX_RECORD_INSTANCES_PER_WRITE);

		device.queue.writeBuffer(
			gpuBuffer,
			dstByteOffset,
			records.buffer,
			records.byteOffset + srcFloat * 4,
			lanes * FAR_INSTANCE_STRIDE,
		);

		dstByteOffset += lanes * FAR_INSTANCE_STRIDE;
		srcFloat += lanes;
		remaining -= lanes;
	}
}

interface EngineWithDevice extends EngineContext {
	_device?: GPUDevice;
}

export const FarTileManager = {
	init(engine: EngineContext, scene: SceneContext): void {
		FarTileManagerImpl.getInstance().init(engine, scene);
	},

	update(playerWorldX: number, playerWorldZ: number): void {
		FarTileManagerImpl.getInstance().update(playerWorldX, playerWorldZ);
	},

	handleResult(data: FarTileGeneratedMessage): void {
		FarTileManagerImpl.getInstance().handleResult(data);
	},

	reset(): void {
		FarTileManagerImpl.peekInstance()?.reset();
	},

	dispose(): void {
		FarTileManagerImpl.peekInstance()?.dispose();
	},

	isInitialized(): boolean {
		return FarTileManagerImpl.peekInstance()?.isReady() === true;
	},

	getDebugStats(): {
		tiles: number;
		pending: number;
		uploadBytes: number;
		instanceUploadBytes: number;
		instanceUploadFull: number;
		instanceUploadRanged: number;
		instanceUploadCalls: number;
		levels: {
			faces: number;
			capacity: number;
			straight: number;
			reversed: number;
		}[];
		water: { faces: number; capacity: number; instances: number };
		origins: { used: number; capacity: number; free: number };
	} | null {
		const impl = FarTileManagerImpl.peekInstance();
		if (!impl) return null;
		return impl.getDebugStats();
	},

	setFarTilesVisible(visible: boolean): void {
		FarTileManagerImpl.peekInstance()?.setFarTilesVisible(visible);
	},

	isFarTilesVisible(): boolean {
		return FarTileManagerImpl.peekInstance()?.isFarTilesVisible() ?? true;
	},
};
