/// <reference lib="webworker" />

import { resetCacheAndTracking as resetDistantTerrainCache } from "@/code/Generation/DistantTerrain/DistantTerrainGenerator";
import type { GenerationParamsType } from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { GenerationParams } from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { setTerrainSeed } from "@/code/Generation/Surface/TerrainHeightMap";
import { WorldGenerator } from "@/code/Generation/WorldGenerator";
import { enableWasmNoise } from "@/code/Lib/WasmNoise";
import { packCoords } from "../DataStructures/ChunkCoords";
import {
	type LightRegisterChunkBatchRequest,
	type LightRegisterChunkRequest,
	WorkerTaskType,
} from "../DataStructures/WorkerMessageType";
import { WATER_BLOCK_ID } from "./ChunkMesherConstants";
import { LightTaskHandlers } from "./LightTaskHandlers";
import {
	handleGenerateDistantTerrain,
	handleGenerateFarTile,
	handleGenerateTerrain,
	handleInitDistantTerrainShared,
} from "./WorkerTaskHandlers";

interface PendingVoxelData {
	blocksSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer;
	blockBytesPerElement: 1 | 2;
}
const _pendingVoxelData = new Map<bigint, PendingVoxelData>();
const _pendingRegistrations = new Map<
	bigint,
	{ seq: number; chunkId: bigint; headerSlot: number }
>();

function _registerFromBoth(
	meta: {
		seq: number;
		chunkId: bigint;
		chunkX: number;
		chunkY: number;
		chunkZ: number;
		headerSlot: number;
	},
	voxel: PendingVoxelData,
): void {
	LightTaskHandlers.handleRegisterChunk({
		type: WorkerTaskType.LightRegisterChunk,
		seq: meta.seq,
		chunkId: meta.chunkId,
		chunkX: meta.chunkX,
		chunkY: meta.chunkY,
		chunkZ: meta.chunkZ,
		headerSlot: meta.headerSlot,
		blockSAB: voxel.blocksSAB,
		lightSAB: voxel.lightSAB,
		paletteSAB: voxel.paletteSAB,
		blockStorageBytesPerElement: voxel.blockBytesPerElement,
	});
}

function _handleChannelMessage(event: MessageEvent): void {
	const data = event.data;
	if (!data || (data as { _type?: string })._type !== "voxelData") return;
	const key = packCoords(data.chunkX | 0, data.chunkY | 0, data.chunkZ | 0);
	const voxel: PendingVoxelData = {
		blocksSAB: data.blocksSAB,
		paletteSAB: data.paletteSAB,
		lightSAB: data.lightSAB,
		blockBytesPerElement: data.blockBytesPerElement,
	};
	const meta = _pendingRegistrations.get(key);
	if (meta) {
		_pendingRegistrations.delete(key);
		_registerFromBoth(
			{
				seq: meta.seq,
				chunkId: meta.chunkId,
				chunkX: data.chunkX,
				chunkY: data.chunkY,
				chunkZ: data.chunkZ,
				headerSlot: meta.headerSlot,
			},
			voxel,
		);
	} else {
		_pendingVoxelData.set(key, voxel);
	}
}

let generator: WorldGenerator;


const MAX_PALETTE_SIZE = 16;
const BYTE_VALUE_COUNT = 256;

const _compressSeenStamp = new Uint32Array(BYTE_VALUE_COUNT);
const _compressPaletteIndex = new Uint8Array(BYTE_VALUE_COUNT);
const _compressUniqueIds = new Uint8Array(MAX_PALETTE_SIZE + 1);

let _compressStamp = 0;

function sharedU8(length: number): Uint8Array {
	return new Uint8Array(new SharedArrayBuffer(length));
}
function sharedU16(length: number): Uint16Array {
	const byteLength = length * Uint16Array.BYTES_PER_ELEMENT;
	return new Uint16Array(new SharedArrayBuffer(byteLength));
}

function nextCompressStamp(): number {
	let stamp = (_compressStamp + 1) >>> 0;

	if (stamp === 0) {
		_compressSeenStamp.fill(0);
		stamp = 1;
	}

	_compressStamp = stamp;
	return stamp;
}

function compressBlocks(blocks: Uint8Array): {
	isUniform: boolean;
	uniformBlockId: number;
	palette: Uint16Array | null;
	packedBlocks: Uint8Array | Uint16Array | null;
} {
	const length = blocks.length;

	if (length === 0) {
		return {
			isUniform: false,
			uniformBlockId: 0,
			palette: sharedU16(0),
			packedBlocks: sharedU8(0),
		};
	}

	const stamp = nextCompressStamp();
	const seenStamp = _compressSeenStamp;
	const uniqueIds = _compressUniqueIds;

	let uniqueCount = 0;

	for (let i = 0; i < length; i++) {
		const id = blocks[i];

		if (seenStamp[id] === stamp) continue;

		seenStamp[id] = stamp;
		uniqueIds[uniqueCount++] = id;

		if (uniqueCount > MAX_PALETTE_SIZE) {
			return {
				isUniform: false,
				uniformBlockId: 0,
				palette: null,
				packedBlocks: blocks,
			};
		}
	}

	if (uniqueCount === 1) {
		const id = uniqueIds[0];

		return {
			isUniform: true,
			uniformBlockId: id === WATER_BLOCK_ID ? WATER_BLOCK_ID : id,
			palette: null,
			packedBlocks: null,
		};
	}

	const palette = sharedU16(uniqueCount);
	const paletteIndex = _compressPaletteIndex;

	for (let i = 0; i < uniqueCount; i++) {
		const rawId = uniqueIds[i];

		palette[i] = rawId === WATER_BLOCK_ID ? WATER_BLOCK_ID : rawId;
		paletteIndex[rawId] = i;
	}

	const packedBlocks = sharedU8((length + 1) >>> 1);

	let inputIndex = 0;
	let outputIndex = 0;

	const unrolledEnd = length & ~3;

	for (; inputIndex < unrolledEnd; inputIndex += 4, outputIndex += 2) {
		packedBlocks[outputIndex] =
			paletteIndex[blocks[inputIndex]] |
			(paletteIndex[blocks[inputIndex + 1]] << 4);

		packedBlocks[outputIndex + 1] =
			paletteIndex[blocks[inputIndex + 2]] |
			(paletteIndex[blocks[inputIndex + 3]] << 4);
	}

	if (inputIndex + 1 < length) {
		packedBlocks[outputIndex++] =
			paletteIndex[blocks[inputIndex]] |
			(paletteIndex[blocks[inputIndex + 1]] << 4);

		inputIndex += 2;
	}

	if (inputIndex < length) {
		packedBlocks[outputIndex] = paletteIndex[blocks[inputIndex]];
	}

	return {
		isUniform: false,
		uniformBlockId: 0,
		palette,
		packedBlocks,
	};
}


const onMessageHandler = (event: MessageEvent) => {
	const { type } = event.data;

	switch (type) {
		case WorkerTaskType.GenerateTerrain: {
			const { payload, transferables } = handleGenerateTerrain(event.data, {
				generator,
				compressBlocks,
			});

			self.postMessage(payload, transferables);
			return;
		}

		case WorkerTaskType.InitDistantTerrainShared: {
			handleInitDistantTerrainShared(event.data);
			self.postMessage({ type: WorkerTaskType.InitDistantTerrainShared });
			return;
		}

		case WorkerTaskType.GenerateDistantTerrain: {
			try {
				const { payload, transferables } = handleGenerateDistantTerrain(
					event.data,
				);
				self.postMessage(payload, transferables);
			} catch (err) {
				console.error("GenerateDistantTerrain failed:", err);
				const { requestId, centerChunkX, centerChunkZ } = event.data;
				self.postMessage({
					type: WorkerTaskType.GenerateDistantTerrain_Generated,
					requestId,
					centerChunkX,
					centerChunkZ,
					failed: true,
				});
			}
			return;
		}

		case WorkerTaskType.GenerateFarTile: {
			try {
				const { payload, transferables } = handleGenerateFarTile(event.data);
				self.postMessage(payload, transferables);
			} catch (err) {
				console.error("GenerateFarTile failed:", err);
				self.postMessage({
					type: WorkerTaskType.GenerateFarTile,
					requestId: event.data.requestId,
					generation: event.data.generation,
					levelIndex: event.data.levelIndex,
					tileX: event.data.tileX,
					tileZ: event.data.tileZ,
					opaqueFaces: new Uint32Array(0),
					waterFaces: new Uint32Array(0),
				});
			}
			return;
		}

		case WorkerTaskType.InitLightShared: {
			LightTaskHandlers.handleInitLightShared(event.data);
			return;
		}
		case WorkerTaskType.LightSetClosedFaceMask: {
			LightTaskHandlers.handleSetClosedFaceMask(event.data);
			return;
		}
		case WorkerTaskType.LightRegisterChunk: {
			const req = event.data as LightRegisterChunkRequest;
			if (req.blockSAB !== null) {
				LightTaskHandlers.handleRegisterChunk(req);
				return;
			}
			const key = packCoords(req.chunkX, req.chunkY, req.chunkZ);
			const voxel = _pendingVoxelData.get(key);
			if (voxel) {
				_pendingVoxelData.delete(key);
				_registerFromBoth(
					{
						seq: req.seq,
						chunkId: req.chunkId,
						chunkX: req.chunkX,
						chunkY: req.chunkY,
						chunkZ: req.chunkZ,
						headerSlot: req.headerSlot,
					},
					voxel,
				);
			} else {
				_pendingRegistrations.set(key, {
					seq: req.seq,
					chunkId: req.chunkId,
					headerSlot: req.headerSlot,
				});
			}
			return;
		}
		case WorkerTaskType.LightRegisterChunkBatch: {
			const chunks = (event.data as LightRegisterChunkBatchRequest).chunks;
			for (let i = 0; i < chunks.length; i++) {
				const item = chunks[i];

				if (item.blockSAB !== null) {
					LightTaskHandlers.handleRegisterChunkFields(item);
					continue;
				}

				const key = packCoords(item.chunkX, item.chunkY, item.chunkZ);
				const voxel = _pendingVoxelData.get(key);
				if (voxel) {
					_pendingVoxelData.delete(key);
					_registerFromBoth(
						{
							seq: item.seq,
							chunkId: item.chunkId,
							chunkX: item.chunkX,
							chunkY: item.chunkY,
							chunkZ: item.chunkZ,
							headerSlot: item.headerSlot,
						},
						voxel,
					);
				} else {
					_pendingRegistrations.set(key, {
						seq: item.seq,
						chunkId: item.chunkId,
						headerSlot: item.headerSlot,
					});
				}
			}
			return;
		}

		case WorkerTaskType.InitWorkerChannel: {
			const port = (event.data as { port: MessagePort }).port;
			port.onmessage = _handleChannelMessage;
			port.start();
			return;
		}
		case WorkerTaskType.LightUnregisterChunk: {
			LightTaskHandlers.handleUnregisterChunk(event.data);
			return;
		}
		case WorkerTaskType.LightUnregisterChunkBatch: {
			LightTaskHandlers.handleUnregisterChunkBatch(event.data);
			return;
		}
		case WorkerTaskType.LightUpdateChunkBuffers: {
			LightTaskHandlers.handleUpdateBuffers(event.data);
			return;
		}
		case WorkerTaskType.LightMutate: {
			LightTaskHandlers.handleMutate(event.data);
			return;
		}
		case WorkerTaskType.LightMutateBatch: {
			LightTaskHandlers.handleMutateBatch(event.data);
			return;
		}
		case WorkerTaskType.LightAddEmission: {
			LightTaskHandlers.handleAddEmission(event.data);
			return;
		}
		case WorkerTaskType.LightSkyReconcile: {
			LightTaskHandlers.handleSkyReconcile(event.data);
			return;
		}
		case WorkerTaskType.LightPropagateDeferred: {
			LightTaskHandlers.handlePropagateDeferred(event.data);
			return;
		}

		case WorkerTaskType.SetWorldSeed: {
			const { seed } = event.data as { seed: string };
			setTerrainSeed(seed);
			resetDistantTerrainCache();
			generator = new WorldGenerator({
				...GenerationParams,
				SEED: seed,
			} as GenerationParamsType);
			self.postMessage({ type: WorkerTaskType.SetWorldSeed });
			return;
		}

		default:
			return;
	}
};

const _pendingMessages: MessageEvent[] = [];
let _wasmReady = false;

self.onmessage = (event: MessageEvent) => {
	if (_wasmReady) {
		onMessageHandler(event);
		return;
	}
	_pendingMessages.push(event);
};

void enableWasmNoise().finally(() => {
	generator = new WorldGenerator({
		...GenerationParams,
	} as GenerationParamsType);
	_wasmReady = true;
	for (const ev of _pendingMessages) {
		onMessageHandler(ev);
	}
	_pendingMessages.length = 0;
	self.postMessage({ type: WorkerTaskType.WorkerReady });
});
