import type { MeshData } from "./MeshData";

export const enum TaskType {
	Terrain,
	Remesh,
	LodPrecompute,
	DistantTerrain,
	Relight,
	FarTile,
}

export const enum WorkerTaskType {
	GenerateTerrain,
	GenerateFullMesh,
	RelightMesh,
	GenerateDistantTerrain_Generated,
	GenerateDistantTerrain,
	InitDistantTerrainShared,
	WorkerReady,
	GenerateFarTile,
	InitLightShared,
	LightSetClosedFaceMask,
	LightRegisterChunk,
	LightRegisterChunkBatch,
	LightUnregisterChunk,
	LightUnregisterChunkBatch,
	LightUpdateChunkBuffers,
	LightMutate,
	LightMutateBatch,
	LightAddEmission,
	LightSkyReconcile,
	LightPropagateDeferred,
	LightDirty,
	InitWorkerChannel,
	VoxelRegisterChunk,
	VoxelRegisterChunkBatch,
	VoxelUnregisterChunk,
	VoxelUnregisterChunkBatch,
	VoxelUpdateChunkBuffers,
	VoxelRecycleBuffers,
	SetWorldSeed,
}



export interface SerializedLightSeedState {
	queue: Uint16Array;
	length: number;
}

export type GenerateTerrainRequest = {
	type: WorkerTaskType.GenerateTerrain;
	chunkId: bigint;
	chunkX: number;
	chunkY: number;
	chunkZ: number;

	deferLighting?: boolean;

	skipDecorations?: boolean;
};

export type GenerateFullMeshRequest = {
	type: WorkerTaskType.GenerateFullMesh;
	chunkId: bigint;
	meshRevision: number;

	lod?: number;

	generation?: number;
	blockRevision?: number;

	chunkX: number;
	chunkY: number;
	chunkZ: number;

	neighborMask: number;

	uniformBlockId?: number;

	chunk_size: number;

	borderSkirtSides?: number;
	borderSkirtNearInset?: number;
};

export type RelightMeshRequest = {
	type: WorkerTaskType.RelightMesh;
	chunkId: bigint;
	meshRevision: number;
	lod: number;
	chunk_size: number;

	generation: number;
	blockRevision: number;

	chunkX: number;
	chunkY: number;
	chunkZ: number;
	neighborMask: number;

	borderSkirtSides?: number;
	borderSkirtNearInset?: number;
};

export type DistantTerrainTask = {
	requestId: number;
	centerChunkX: number;
	centerChunkZ: number;
	radius: number;
	renderDistance: number;
	gridStep: number;
};

export type InitDistantTerrainSharedRequest = {
	type: WorkerTaskType.InitDistantTerrainShared;
	positionsBuffer: SharedArrayBuffer;
	normalsBuffer: SharedArrayBuffer;
	surfaceTilesBuffer: SharedArrayBuffer;
	radius: number;
	gridStep: number;
};

export type GenerateDistantTerrainRequest = {
	type: WorkerTaskType.GenerateDistantTerrain;
	requestId: number;
	centerChunkX: number;
	centerChunkZ: number;
	radius: number;
	gridStep: number;
	renderDistance: number;
};

export type GenerateFarTileRequest = {
	type: WorkerTaskType.GenerateFarTile;
	requestId: number;
	generation: number;
	levelIndex: number;
	tileX: number;
	tileZ: number;
};

export type FarTileGeneratedMessage = {
	type: WorkerTaskType.GenerateFarTile;
	requestId: number;
	generation: number;
	levelIndex: number;
	tileX: number;
	tileZ: number;
	opaqueFaces: Uint32Array;
	waterFaces: Uint32Array;
};

export type SetWorldSeedRequest = {
	type: WorkerTaskType.SetWorldSeed;
	seed: string;
};

export type WorkerRequestData =
	| GenerateTerrainRequest
	| GenerateFullMeshRequest
	| RelightMeshRequest
	| GenerateDistantTerrainRequest
	| InitDistantTerrainSharedRequest
	| GenerateFarTileRequest
	| InitLightSharedRequest
	| LightSetClosedFaceMaskRequest
	| LightRegisterChunkRequest
	| LightRegisterChunkBatchRequest
	| LightUnregisterChunkRequest
	| LightUnregisterChunkBatchRequest
	| LightUpdateChunkBuffersRequest
	| LightMutateRequest
	| LightMutateBatchRequest
	| LightAddEmissionRequest
	| LightSkyReconcileRequest
	| LightPropagateDeferredRequest
	| VoxelRegisterChunkRequest
	| VoxelRegisterChunkBatchRequest
	| VoxelUnregisterChunkRequest
	| VoxelUnregisterChunkBatchRequest
	| VoxelUpdateChunkBuffersRequest
	| VoxelRecycleBuffersRequest
	| SetWorldSeedRequest;


export type InitLightSharedRequest = {
	type: WorkerTaskType.InitLightShared;
	headerBuffer: SharedArrayBuffer;
};

export type LightSetClosedFaceMaskRequest = {
	type: WorkerTaskType.LightSetClosedFaceMask;
	maskBuffer: SharedArrayBuffer;
};

export type LightRegisterChunkRequest = {
	type: WorkerTaskType.LightRegisterChunk;
	seq: number;
	chunkId: bigint;
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	headerSlot: number;
	blockSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer;
	paletteSAB: SharedArrayBuffer | null;
	blockStorageBytesPerElement: 1 | 2;
	skipSkyReconcile?: boolean;
};

export type LightRegisterChunkBatchRequest = {
	type: WorkerTaskType.LightRegisterChunkBatch;
	chunks: Array<Omit<LightRegisterChunkRequest, "type">>;
};

export type LightUnregisterChunkRequest = {
	type: WorkerTaskType.LightUnregisterChunk;
	chunkId: bigint;
};

export type LightUnregisterChunkBatchRequest = {
	type: WorkerTaskType.LightUnregisterChunkBatch;
	chunkIds: bigint[];
};

export type LightUpdateChunkBuffersRequest = {
	type: WorkerTaskType.LightUpdateChunkBuffers;
	chunkId: bigint;
	headerSlot: number;
	blockSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer;
	blockStorageBytesPerElement: 1 | 2;
};

export type LightMutateRequest = {
	type: WorkerTaskType.LightMutate;
	chunkId: bigint;
	headerSlot: number;
	x: number;
	y: number;
	z: number;
	oldPacked: number;
	newPacked: number;
	seq: number;
};

export type LightMutateBatchRequest = {
	type: WorkerTaskType.LightMutateBatch;
	chunkId: bigint;
	headerSlot: number;
	muts: Uint32Array;
	seq: number;
};

export type LightAddEmissionRequest = {
	type: WorkerTaskType.LightAddEmission;
	chunkId: bigint;
	headerSlot: number;
	x: number;
	y: number;
	z: number;
	level: number;
	seq: number;
};

export type LightSkyReconcileRequest = {
	type: WorkerTaskType.LightSkyReconcile;
	chunkId: bigint;
	headerSlot: number;
	seq: number;
};

export type LightPropagateDeferredRequest = {
	type: WorkerTaskType.LightPropagateDeferred;
	chunkId: bigint;
	headerSlot: number;
	seedQueue: Uint16Array;
	seedLength: number;
	seq: number;
};

export type LightDirtyMessage = {
	type: WorkerTaskType.LightDirty;
	seq: number;
	dirtySlots: Uint32Array;
};


export type VoxelRegisterChunkRequest = {
	type: WorkerTaskType.VoxelRegisterChunk;
	chunkId: bigint;
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	isUniform: boolean;
	uniformBlockId: number;
	blockStorageBytesPerElement: 1 | 2;
	direct: boolean;
	blockSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer | null;
};

export type VoxelRegisterChunkBatchRequest = {
	type: WorkerTaskType.VoxelRegisterChunkBatch;
	chunkIds: BigInt64Array;
	coords: Int32Array;
	meta: Uint32Array;
	blockSABs: Array<SharedArrayBuffer | null>;
	paletteSABs: Array<SharedArrayBuffer | null>;
	lightSABs: Array<SharedArrayBuffer | null>;
};

export type VoxelUnregisterChunkRequest = {
	type: WorkerTaskType.VoxelUnregisterChunk;
	chunkX: number;
	chunkY: number;
	chunkZ: number;
};

export type VoxelUnregisterChunkBatchRequest = {
	type: WorkerTaskType.VoxelUnregisterChunkBatch;
	coords: Int32Array;
};

export type VoxelUpdateChunkBuffersRequest = {
	type: WorkerTaskType.VoxelUpdateChunkBuffers;
	chunkId: bigint;
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	isUniform: boolean;
	uniformBlockId: number;
	blockStorageBytesPerElement: 1 | 2;
	blockSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	lightSAB: SharedArrayBuffer | null;
};

export type VoxelRecycleBuffersRequest = {
	type: WorkerTaskType.VoxelRecycleBuffers;
	buffers: ArrayBuffer[];
};

export type FullMeshMessage = {
	type: WorkerTaskType.GenerateFullMesh;
	chunkId: bigint;
	meshRevision: number;
	lod: number;
	opaque: MeshData | null;
	water: MeshData | null;
	cutout: MeshData | null;
};

export type TerrainGeneratedMessage = {
	type: WorkerTaskType.GenerateTerrain;
	chunkId: bigint;
	block_array: Uint8Array | Uint16Array | null;
	light_array: Uint8Array;
	isUniform: boolean;
	uniformBlockId: number;
	palette?: Uint8Array | Uint16Array | null;
	lightSeedQueue?: Uint16Array;
	lightSeedLength?: number;
};

export type RelightMeshMissMessage = {
	type: WorkerTaskType.RelightMesh;
	chunkId: bigint;
	meshRevision: number;
	lod: number;
};

export type DistantTerrainGeneratedMessage = {
	type: WorkerTaskType.GenerateDistantTerrain_Generated;
	requestId: number;
	centerChunkX: number;
	centerChunkZ: number;
	failed?: boolean;
};

export type WorkerResponseData =
	| FullMeshMessage
	| TerrainGeneratedMessage
	| RelightMeshMissMessage
	| DistantTerrainGeneratedMessage
	| FarTileGeneratedMessage
	| { type: WorkerTaskType.InitDistantTerrainShared }
	| { type: WorkerTaskType.InitLightShared }
	| { type: WorkerTaskType.LightSetClosedFaceMask }
	| { type: WorkerTaskType.WorkerReady }
	| LightDirtyMessage;

export type MeshWorkerResponse = {
	chunkId: bigint;
	meshRevision: number;
	lod: number;
	opaque: MeshData | null;
	water: MeshData | null;
	cutout: MeshData | null;
};
