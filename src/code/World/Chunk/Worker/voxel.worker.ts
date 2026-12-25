
import { MeshEmitters } from "../../MeshPipeline/core/MeshEmitters";
import {
	createEmptyWorkerInternalMeshData,
	MeshBuildSession,
	type PaddedGrids,
	type WorkerMeshInput,
} from "../../MeshPipeline/core/WorkerMeshHelpers";
import { packCoords } from "../DataStructures/ChunkCoords";
import { MeshData } from "../DataStructures/MeshData";
import { expandPalette } from "../DataStructures/PaletteExpander";
import type { ResizableTypedArray } from "../DataStructures/ResizableTypedArray";
import type { WorkerInternalMeshData } from "../DataStructures/WorkerInternalMeshData";
import {
	type FullMeshMessage,
	type GenerateFullMeshRequest,
	type RelightMeshMissMessage,
	type RelightMeshRequest,
	type VoxelRecycleBuffersRequest,
	type VoxelRegisterChunkBatchRequest,
	type VoxelRegisterChunkRequest,
	type VoxelUnregisterChunkBatchRequest,
	type VoxelUnregisterChunkRequest,
	type VoxelUpdateChunkBuffersRequest,
	WorkerTaskType,
} from "../DataStructures/WorkerMessageType";

export type VoxelWorkerRequest =
	| GenerateFullMeshRequest
	| RelightMeshRequest
	| VoxelRegisterChunkRequest
	| VoxelRegisterChunkBatchRequest
	| VoxelUnregisterChunkRequest
	| VoxelUnregisterChunkBatchRequest
	| VoxelUpdateChunkBuffersRequest
	| VoxelRecycleBuffersRequest
	| { type: WorkerTaskType.InitWorkerChannel; port: MessagePort };

type VoxelRegistration = {
	blockSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer | null;
	blockU8: Uint8Array | null;
	blockU16: Uint16Array | null;
	palette: Uint16Array | null;
	light: Uint8Array | null;
	blockBytesPerElement: 1 | 2;
	isUniform: boolean;
	uniformBlockId: number;
};

const _pendingChannelData = new Map<bigint, VoxelRegistration>();
const _pendingMetadata = new Map<
	bigint,
	{ isUniform: boolean; uniformBlockId: number }
>();

const _voxelRegistrations = new Map<bigint, VoxelRegistration>();


const NEIGHBOR_DX = new Int8Array(26);
const NEIGHBOR_DY = new Int8Array(26);
const NEIGHBOR_DZ = new Int8Array(26);

{
	let slot = 0;

	for (let dz = -1; dz <= 1; dz++) {
		for (let dy = -1; dy <= 1; dy++) {
			for (let dx = -1; dx <= 1; dx++) {
				if (dx === 0 && dy === 0 && dz === 0) continue;

				NEIGHBOR_DX[slot] = dx;
				NEIGHBOR_DY[slot] = dy;
				NEIGHBOR_DZ[slot] = dz;
				slot++;
			}
		}
	}
}

const _MAX_BORDER = 32 * 32;

const _blockBorderScratch: Uint16Array[] = new Array(26);
const _lightBorderScratch: Uint8Array[] = new Array(26);

for (let i = 0; i < 26; i++) {
	_blockBorderScratch[i] = new Uint16Array(_MAX_BORDER);
	_lightBorderScratch[i] = new Uint8Array(_MAX_BORDER);
}

const _neighborBlocks: (Uint16Array | undefined)[] = new Array(26);
const _neighborLights: (Uint8Array | undefined)[] = new Array(26);

const _PRESENT = new Uint16Array(0);

const _presenceMaskCache = new Map<number, (Uint16Array | undefined)[]>();
const _PRESENCE_MASK_CACHE_MAX = 64;

function presenceFromMask(mask: number): (Uint16Array | undefined)[] {
	const normalizedMask = mask >>> 0;
	const cached = _presenceMaskCache.get(normalizedMask);

	if (cached !== undefined) {
		_presenceMaskCache.delete(normalizedMask);
		_presenceMaskCache.set(normalizedMask, cached);
		return cached;
	}

	const presence = new Array<Uint16Array | undefined>(26);
	let bits = normalizedMask;

	for (let i = 0; i < 26; i++) {
		presence[i] = (bits & 1) !== 0 ? _PRESENT : undefined;
		bits >>>= 1;
	}

	if (_presenceMaskCache.size >= _PRESENCE_MASK_CACHE_MAX) {
		const oldest = _presenceMaskCache.keys().next();

		if (!oldest.done) {
			_presenceMaskCache.delete(oldest.value);
		}
	}

	_presenceMaskCache.set(normalizedMask, presence);
	return presence;
}


function createVoxelRegistration(args: {
	blockSAB?: SharedArrayBuffer | null;
	paletteSAB?: SharedArrayBuffer | null;
	lightSAB?: SharedArrayBuffer | null;
	blockBytesPerElement: 1 | 2;
	isUniform: boolean;
	uniformBlockId: number;
}): VoxelRegistration {
	const blockSAB = args.blockSAB ?? null;
	const paletteSAB = args.paletteSAB ?? null;
	const lightSAB = args.lightSAB ?? null;

	let blockU8: Uint8Array | null = null;
	let blockU16: Uint16Array | null = null;

	if (blockSAB !== null) {
		if (args.blockBytesPerElement === 1) {
			blockU8 = new Uint8Array(blockSAB);
		} else {
			blockU16 = new Uint16Array(blockSAB);
		}
	}

	return {
		blockSAB,
		paletteSAB,
		lightSAB,
		blockU8,
		blockU16,
		palette: paletteSAB === null ? null : new Uint16Array(paletteSAB),
		light: lightSAB === null ? null : new Uint8Array(lightSAB),
		blockBytesPerElement: args.blockBytesPerElement,
		isUniform: args.isUniform,
		uniformBlockId: args.uniformBlockId,
	};
}

function registerVoxel(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
	blockSAB: SharedArrayBuffer | null,
	paletteSAB: SharedArrayBuffer | null,
	lightSAB: SharedArrayBuffer | null,
	blockBytesPerElement: 1 | 2,
	isUniform: boolean,
	uniformBlockId: number,
	direct: boolean,
): void {
	const key = packCoords(chunkX, chunkY, chunkZ);

	if (direct) {
		_pendingMetadata.delete(key);
		_pendingChannelData.delete(key);

		_voxelRegistrations.set(
			key,
			createVoxelRegistration({
				blockSAB,
				paletteSAB,
				lightSAB,
				blockBytesPerElement,
				isUniform,
				uniformBlockId,
			}),
		);
		return;
	}

	const pending = _pendingChannelData.get(key);

	if (pending !== undefined) {
		_pendingChannelData.delete(key);

		pending.isUniform = isUniform;
		pending.uniformBlockId = uniformBlockId;

		_voxelRegistrations.set(key, pending);
		return;
	}

	const metadata = _pendingMetadata.get(key);

	if (metadata !== undefined) {
		metadata.isUniform = isUniform;
		metadata.uniformBlockId = uniformBlockId;
	} else {
		_pendingMetadata.set(key, {
			isUniform,
			uniformBlockId,
		});
	}
}

function _handleVoxelRegister(req: {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	blockSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer | null;
	blockStorageBytesPerElement: 1 | 2;
	isUniform: boolean;
	uniformBlockId: number;
	direct?: boolean;
}): void {
	registerVoxel(
		req.chunkX,
		req.chunkY,
		req.chunkZ,
		req.blockSAB,
		req.paletteSAB,
		req.lightSAB,
		req.blockStorageBytesPerElement,
		req.isUniform,
		req.uniformBlockId,
		req.direct === true,
	);
}

function unregisterVoxel(chunkX: number, chunkY: number, chunkZ: number): void {
	const key = packCoords(chunkX, chunkY, chunkZ);

	_voxelRegistrations.delete(key);
	_pendingChannelData.delete(key);
	_pendingMetadata.delete(key);

}

function _handleVoxelUnregister(req: VoxelUnregisterChunkRequest): void {
	unregisterVoxel(req.chunkX, req.chunkY, req.chunkZ);
}

function _handleChannelMessage(event: MessageEvent): void {
	const data = event.data;
	if (!data || (data as { _type?: string })._type !== "voxelData") return;

	const key = packCoords(data.chunkX | 0, data.chunkY | 0, data.chunkZ | 0);
	const meta = _pendingMetadata.get(key);

	const voxel = createVoxelRegistration({
		blockSAB: data.blocksSAB ?? null,
		paletteSAB: data.paletteSAB ?? null,
		lightSAB: data.lightSAB ?? null,
		blockBytesPerElement: data.blockBytesPerElement,
		isUniform: meta ? meta.isUniform : false,
		uniformBlockId: meta ? meta.uniformBlockId : 0,
	});

	if (meta) {
		_pendingMetadata.delete(key);
		_voxelRegistrations.set(key, voxel);
	} else {
		_pendingChannelData.set(key, voxel);
	}
}

function _handleVoxelUpdateBuffers(req: VoxelUpdateChunkBuffersRequest): void {
	const key = packCoords(req.chunkX, req.chunkY, req.chunkZ);

	_pendingMetadata.delete(key);
	_pendingChannelData.delete(key);

	_voxelRegistrations.set(
		key,
		createVoxelRegistration({
			blockSAB: req.blockSAB,
			paletteSAB: req.paletteSAB,
			lightSAB: req.lightSAB,
			blockBytesPerElement: req.blockStorageBytesPerElement,
			isUniform: req.isUniform,
			uniformBlockId: req.uniformBlockId,
		}),
	);
}


function extractBlockBorder(
	reg: VoxelRegistration,
	slot: number,
	size: number,
	dx: number,
	dy: number,
	dz: number,
): Uint16Array {
	const xCount = dx === 0 ? size : 1;
	const yCount = dy === 0 ? size : 1;
	const zCount = dz === 0 ? size : 1;
	const total = xCount * yCount * zCount;
	const out = _blockBorderScratch[slot];

	if (reg.isUniform) {
		out.fill(reg.uniformBlockId, 0, total);
		return out;
	}

	const lxStart = dx < 0 ? size - 1 : 0;
	const lyStart = dy < 0 ? size - 1 : 0;
	const lzStart = dz < 0 ? size - 1 : 0;
	const size2 = size * size;

	const dense16 = reg.blockU16;

	if (dense16 !== null) {
		let write = 0;

		for (let bz = 0; bz < zCount; bz++) {
			const zBase = (lzStart + bz) * size2;

			for (let by = 0; by < yCount; by++) {
				const rowBase = zBase + (lyStart + by) * size;

				if (dx !== 0) {
					out[write++] = dense16[rowBase + lxStart];
					continue;
				}

				const rowEnd = rowBase + xCount;

				for (let read = rowBase; read < rowEnd; read++) {
					out[write++] = dense16[read];
				}
			}
		}

		return out;
	}

	const packed = reg.blockU8;

	if (packed === null) {
		out.fill(0, 0, total);
		return out;
	}

	const palette = reg.palette;
	const paletteLength = palette?.length ?? 0;

	if (palette !== null && paletteLength > 1) {
		let write = 0;

		for (let bz = 0; bz < zCount; bz++) {
			const zBase = (lzStart + bz) * size2;

			for (let by = 0; by < yCount; by++) {
				const rowBase = zBase + (lyStart + by) * size;

				if (dx !== 0) {
					const blockIndex = rowBase + lxStart;
					const byte = packed[blockIndex >>> 1];
					const paletteIndex =
						(blockIndex & 1) === 0 ? byte & 0x0f : byte >>> 4;

					out[write++] =
						paletteIndex < paletteLength ? palette[paletteIndex] : 0;

					continue;
				}

				let blockIndex = rowBase;
				const rowEnd = rowBase + xCount;

				if ((blockIndex & 1) !== 0 && blockIndex < rowEnd) {
					const paletteIndex = packed[blockIndex >>> 1] >>> 4;

					out[write++] =
						paletteIndex < paletteLength ? palette[paletteIndex] : 0;

					blockIndex++;
				}

				while (blockIndex + 1 < rowEnd) {
					const byte = packed[blockIndex >>> 1];
					const low = byte & 0x0f;
					const high = byte >>> 4;

					out[write++] = low < paletteLength ? palette[low] : 0;
					out[write++] = high < paletteLength ? palette[high] : 0;

					blockIndex += 2;
				}

				if (blockIndex < rowEnd) {
					const paletteIndex = packed[blockIndex >>> 1] & 0x0f;

					out[write++] =
						paletteIndex < paletteLength ? palette[paletteIndex] : 0;
				}
			}
		}

		return out;
	}

	let write = 0;

	for (let bz = 0; bz < zCount; bz++) {
		const zBase = (lzStart + bz) * size2;

		for (let by = 0; by < yCount; by++) {
			const rowBase = zBase + (lyStart + by) * size;

			if (dx !== 0) {
				out[write++] = packed[rowBase + lxStart];
				continue;
			}

			const rowEnd = rowBase + xCount;

			for (let read = rowBase; read < rowEnd; read++) {
				out[write++] = packed[read];
			}
		}
	}

	return out;
}

function extractLightBorder(
	reg: VoxelRegistration,
	slot: number,
	size: number,
	dx: number,
	dy: number,
	dz: number,
): Uint8Array | undefined {
	const light = reg.light;

	if (light === null) return undefined;

	const xCount = dx === 0 ? size : 1;
	const yCount = dy === 0 ? size : 1;
	const zCount = dz === 0 ? size : 1;
	const lxStart = dx < 0 ? size - 1 : 0;
	const lyStart = dy < 0 ? size - 1 : 0;
	const lzStart = dz < 0 ? size - 1 : 0;
	const size2 = size * size;

	const out = _lightBorderScratch[slot];
	let write = 0;

	for (let bz = 0; bz < zCount; bz++) {
		const zBase = (lzStart + bz) * size2;

		for (let by = 0; by < yCount; by++) {
			const rowBase = zBase + (lyStart + by) * size;

			if (dx === 0) {
				const rowEnd = rowBase + xCount;

				for (let read = rowBase; read < rowEnd; read++) {
					out[write++] = light[read];
				}
			} else {
				out[write++] = light[rowBase + lxStart];
			}
		}
	}

	return out;
}

function buildNeighborArrays(
	cx: number,
	cy: number,
	cz: number,
	size: number,
	mask: number,
	includeBlocks = true,
): void {
	const normalizedMask = mask >>> 0;
	const registrations = _voxelRegistrations;
	const neighborBlocks = _neighborBlocks;
	const neighborLights = _neighborLights;

	for (let i = 0; i < 26; i++) {
		if ((normalizedMask & (1 << i)) === 0) {
			neighborBlocks[i] = undefined;
			neighborLights[i] = undefined;
			continue;
		}

		const dx = NEIGHBOR_DX[i];
		const dy = NEIGHBOR_DY[i];
		const dz = NEIGHBOR_DZ[i];

		const reg = registrations.get(packCoords(cx + dx, cy + dy, cz + dz));

		if (reg === undefined) {
			neighborBlocks[i] = undefined;
			neighborLights[i] = undefined;
			continue;
		}

		neighborBlocks[i] = includeBlocks
			? extractBlockBorder(reg, i, size, dx, dy, dz)
			: undefined;

		neighborLights[i] = extractLightBorder(reg, i, size, dx, dy, dz);
	}
}


type DecodedBlocksEntry = {
	generation: number;
	blockRevision: number;
	blocks: Uint8Array | Uint16Array;
};

const DECODED_BLOCKS_CACHE_MAX = 32;
const decodedBlocksCache = new Map<bigint, DecodedBlocksEntry>();

function getDecodedCenterBlocks(
	reg: VoxelRegistration | undefined,
	chunkId: bigint,
	generation: number,
	blockRevision: number,
	size: number,
): Uint8Array | Uint16Array | null {
	if (reg === undefined || reg.blockSAB === null) return null;

	if (reg.blockU16 !== null) {
		return reg.blockU16;
	}

	const packed = reg.blockU8;

	if (packed === null) return null;

	const palette = reg.palette;

	if (palette === null || palette.length === 0) {
		return packed;
	}

	const totalBlocks = size * size * size;
	const cached = decodedBlocksCache.get(chunkId);

	if (
		cached !== undefined &&
		cached.generation === generation &&
		cached.blockRevision === blockRevision &&
		cached.blocks.length === totalBlocks
	) {
		decodedBlocksCache.delete(chunkId);
		decodedBlocksCache.set(chunkId, cached);
		return cached.blocks;
	}

	let blocks: Uint8Array | Uint16Array;

	if (palette.length === 1) {
		const blockId = palette[0];

		if (blockId === 0) return null;

		blocks = new Uint16Array(totalBlocks);
		blocks.fill(blockId);
	} else {
		blocks = expandPalette(packed, palette, totalBlocks);
	}

	if (decodedBlocksCache.size >= DECODED_BLOCKS_CACHE_MAX) {
		const oldest = decodedBlocksCache.keys().next();

		if (!oldest.done) {
			decodedBlocksCache.delete(oldest.value);
		}
	}

	const existing = cached;

	if (existing !== undefined) {
		existing.generation = generation;
		existing.blockRevision = blockRevision;
		existing.blocks = blocks;
		decodedBlocksCache.set(chunkId, existing);
	} else {
		decodedBlocksCache.set(chunkId, {
			generation,
			blockRevision,
			blocks,
		});
	}

	return blocks;
}

function centerLightArray(
	reg: VoxelRegistration | undefined,
): Uint8Array | undefined {
	return reg?.light ?? undefined;
}

type RelightCacheEntry = {
	generation: number;
	blockRevision: number;
	grids: PaddedGrids;
	neighbors: (Uint16Array | undefined)[];
};

const RELIGHT_CACHE_MAX = 16;
const relightCache = new Map<bigint, RelightCacheEntry>();

function touchRelightEntry(chunkId: bigint, entry: RelightCacheEntry): void {
	relightCache.delete(chunkId);
	relightCache.set(chunkId, entry);
}

function getOrCreateRelightEntry(
	chunkId: bigint,
	generation: number,
	blockRevision: number,
	neighbors: (Uint16Array | undefined)[],
): RelightCacheEntry {
	const existing = relightCache.get(chunkId);
	if (existing) {
		existing.generation = generation;
		existing.blockRevision = blockRevision;
		existing.neighbors = neighbors;
		touchRelightEntry(chunkId, existing);
		return existing;
	}
	if (relightCache.size >= RELIGHT_CACHE_MAX) {
		const oldest = relightCache.keys().next();
		if (!oldest.done) relightCache.delete(oldest.value);
	}
	const entry: RelightCacheEntry = {
		generation,
		blockRevision,
		grids: {
			block: new Uint16Array(0),
			light: new Uint8Array(0),
			opaque: new Uint8Array(0),
			needsCustom: new Uint8Array(0),
			cellFlags: new Uint8Array(0),
			aoOcc: new Uint8Array(0),
			customList: new Int32Array(0),
			customCount: 0,
		},
		neighbors,
	};
	relightCache.set(chunkId, entry);
	return entry;
}

const _session = new MeshBuildSession();
const _opaqueOut = createEmptyWorkerInternalMeshData();
const _waterOut = createEmptyWorkerInternalMeshData();
const _cutoutOut = createEmptyWorkerInternalMeshData();

function resetMeshOut(): void {
	_opaqueOut.faceData.reset();
	_opaqueOut.faceCount = 0;
	_waterOut.faceData.reset();
	_waterOut.faceCount = 0;
	_cutoutOut.faceData.reset();
	_cutoutOut.faceCount = 0;
}

function buildVoxelMeshFromInput(
	input: WorkerMeshInput,
	size: number,
	lod: number,
	grids?: PaddedGrids,
	skipBlockFill = false,
): void {
	_session.begin(size, lod, input, grids, skipBlockFill);
	_session.borderSkirtSides = input.borderSkirtSides ?? 0xf;
	_session.borderSkirtNearInset = input.borderSkirtNearInset ?? 0;
	resetMeshOut();
	MeshEmitters.buildVoxelMesh(_session, _opaqueOut, _waterOut, _cutoutOut);
}

const _recyclePool = new Map<number, Uint8Array[]>();
let _recyclePoolBytes = 0;
let _recyclePoolCount = 0;
const RECYCLE_POOL_MAX_BUFFERS = 96;
const RECYCLE_POOL_MAX_BYTES = 12 * 1024 * 1024;

function takePooledMeshBuffer(byteLength: number): Uint8Array | null {
	const stack = _recyclePool.get(byteLength);
	if (stack === undefined || stack.length === 0) return null;
	const buf = stack.pop()!;
	_recyclePoolBytes -= byteLength;
	_recyclePoolCount--;
	return buf;
}

function givePooledMeshBuffer(buf: Uint8Array): void {
	if (_recyclePoolCount >= RECYCLE_POOL_MAX_BUFFERS) return;
	if (_recyclePoolBytes + buf.length > RECYCLE_POOL_MAX_BYTES) return;
	let stack = _recyclePool.get(buf.length);
	if (stack === undefined) {
		stack = [];
		_recyclePool.set(buf.length, stack);
	}
	stack.push(buf);
	_recyclePoolBytes += buf.length;
	_recyclePoolCount++;
}


function copyMeshBytes(
	source: Uint8Array,
	target: Uint8Array,
	byteLength: number,
): void {
	target.set(source.subarray(0, byteLength), 0);
}

function fillMeshBuffer(
	rta: ResizableTypedArray<Uint8Array>,
	byteLength: number,
): Uint8Array {
	const pooled = takePooledMeshBuffer(byteLength);

	if (pooled !== null) {
		copyMeshBytes(rta.backingArray, pooled, byteLength);
		return pooled;
	}

	return rta.finalArray;
}

const _relightMissScratch: RelightMeshMissMessage = {
	type: WorkerTaskType.RelightMesh,
	chunkId: 0n,
	meshRevision: 0,
	lod: 0,
};

function postRelightMiss(
	chunkId: bigint,
	meshRevision: number,
	lod: number,
): void {
	const miss = _relightMissScratch;
	miss.chunkId = chunkId;
	miss.meshRevision = meshRevision;
	miss.lod = lod;
	self.postMessage(miss);
}

const _meshShellPool: MeshData[] = [];

function takeTransferableOutput(data: WorkerInternalMeshData): MeshData | null {
	if (data.faceCount <= 0) return null;

	const bytes = data.faceCount * 12;
	const out = _meshShellPool.pop() ?? new MeshData();
	out.faceCount = data.faceCount;
	out.faceData = fillMeshBuffer(data.faceData, bytes);
	return out;
}

const _meshResponseScratch: FullMeshMessage = {
	type: WorkerTaskType.GenerateFullMesh,
	chunkId: 0n,
	meshRevision: 0,
	lod: 0,
	opaque: null,
	water: null,
	cutout: null,
};
const _localTransferablesScratch: Transferable[] = [];

function postMeshResponse(
	chunkId: bigint,
	meshRevision: number,
	lod: number,
): void {
	const opaque = takeTransferableOutput(_opaqueOut);

	const water = takeTransferableOutput(_waterOut);

	const cutout = takeTransferableOutput(_cutoutOut);

	const response = _meshResponseScratch;
	response.type = WorkerTaskType.GenerateFullMesh;
	response.chunkId = chunkId;
	response.meshRevision = meshRevision;
	response.lod = lod;
	response.opaque = opaque;
	response.water = water;
	response.cutout = cutout;

	const localTransferables = _localTransferablesScratch;
	localTransferables.length = 0;

	if (opaque) {
		localTransferables.push(opaque.faceData.buffer);
	}

	if (water) {
		localTransferables.push(water.faceData.buffer);
	}

	if (cutout) {
		localTransferables.push(cutout.faceData.buffer);
	}

	self.postMessage(response, localTransferables);

	if (opaque) _meshShellPool.push(opaque);
	if (water) _meshShellPool.push(water);
	if (cutout) _meshShellPool.push(cutout);
}


self.onmessage = (event: MessageEvent<VoxelWorkerRequest>): void => {
	const data = event.data;

	switch (data.type) {
		case WorkerTaskType.VoxelRegisterChunk: {
			_handleVoxelRegister(data);
			return;
		}

		case WorkerTaskType.VoxelRegisterChunkBatch: {
			const count = data.chunkIds.length;

			if (data.coords.length !== count * 3 || data.meta.length !== count * 3) {
				throw new Error(
					`bad VoxelRegisterChunkBatch lengths (ids ${count}, ` +
						`coords ${data.coords.length}, meta ${data.meta.length})`,
				);
			}

			for (let i = 0, offset = 0; i < count; i++, offset += 3) {
				registerVoxel(
					data.coords[offset],
					data.coords[offset + 1],
					data.coords[offset + 2],
					data.blockSABs[i],
					data.paletteSABs[i],
					data.lightSABs[i],
					data.meta[offset + 2] as 1 | 2,
					data.meta[offset] === 1,
					data.meta[offset + 1],
					true,
				);
			}

			return;
		}

		case WorkerTaskType.VoxelUnregisterChunk: {
			unregisterVoxel(data.chunkX, data.chunkY, data.chunkZ);
			return;
		}

		case WorkerTaskType.VoxelUnregisterChunkBatch: {
			const coords = data.coords;

			for (let offset = 0; offset + 2 < coords.length; offset += 3) {
				unregisterVoxel(coords[offset], coords[offset + 1], coords[offset + 2]);
			}

			return;
		}

		case WorkerTaskType.VoxelUpdateChunkBuffers: {
			_handleVoxelUpdateBuffers(data);
			return;
		}

		case WorkerTaskType.VoxelRecycleBuffers: {
			const buffers = data.buffers;

			for (let i = 0; i < buffers.length; i++) {
				givePooledMeshBuffer(new Uint8Array(buffers[i]));
			}

			return;
		}

		case WorkerTaskType.RelightMesh: {
			const entry = relightCache.get(data.chunkId);
			const size = data.chunk_size;
			const paddedSize = size + 2;
			const expectedPaddedVolume = paddedSize * paddedSize * paddedSize;

			if (
				entry === undefined ||
				entry.generation !== data.generation ||
				entry.blockRevision !== data.blockRevision ||
				entry.grids.block.length !== expectedPaddedVolume
			) {
				postRelightMiss(data.chunkId, data.meshRevision, data.lod);
				return;
			}

			touchRelightEntry(data.chunkId, entry);

			const reg = _voxelRegistrations.get(
				packCoords(data.chunkX, data.chunkY, data.chunkZ),
			);

			const centerLight = centerLightArray(reg);

			if (centerLight === undefined) {
				postRelightMiss(data.chunkId, data.meshRevision, data.lod);
				return;
			}

			buildNeighborArrays(
				data.chunkX,
				data.chunkY,
				data.chunkZ,
				size,
				data.neighborMask,
				false,
			);

			const currentNeighbors = presenceFromMask(data.neighborMask);

			buildVoxelMeshFromInput(
				{
					neighbors: currentNeighbors,
					light_array: centerLight,
					neighborLights: _neighborLights,
					borderSkirtSides: data.borderSkirtSides,
					borderSkirtNearInset: data.borderSkirtNearInset,
				},
				size,
				data.lod,
				entry.grids,
				true,
			);

			entry.neighbors = currentNeighbors;

			postMeshResponse(data.chunkId, data.meshRevision, data.lod);

			return;
		}

		case WorkerTaskType.InitWorkerChannel: {
			const port = data.port;
			port.onmessage = _handleChannelMessage;
			port.start();
			return;
		}

		case WorkerTaskType.GenerateFullMesh: {
			const size = data.chunk_size;
			const lod = data.lod ?? 0;
			const generation = data.generation ?? -1;
			const blockRevision = data.blockRevision ?? -1;

			const reg = _voxelRegistrations.get(
				packCoords(data.chunkX, data.chunkY, data.chunkZ),
			);

			buildNeighborArrays(
				data.chunkX,
				data.chunkY,
				data.chunkZ,
				size,
				data.neighborMask,
				true,
			);

			const uniformBlockId = data.uniformBlockId;
			const isUniform = uniformBlockId !== undefined;

			const centerBlockArray = isUniform
				? null
				: getDecodedCenterBlocks(
						reg,
						data.chunkId,
						generation,
						blockRevision,
						size,
					);

			const entry = getOrCreateRelightEntry(
				data.chunkId,
				generation,
				blockRevision,
				presenceFromMask(data.neighborMask),
			);

			buildVoxelMeshFromInput(
				{
					block_array: centerBlockArray,
					uniformFill: isUniform ? uniformBlockId : undefined,
					light_array: centerLightArray(reg),
					neighbors: _neighborBlocks,
					neighborLights: _neighborLights,
					borderSkirtSides: data.borderSkirtSides,
					borderSkirtNearInset: data.borderSkirtNearInset,
				},
				size,
				lod,
				entry.grids,
				false,
			);

			postMeshResponse(data.chunkId, data.meshRevision, lod);
			return;
		}

		default:
			return;
	}
};
