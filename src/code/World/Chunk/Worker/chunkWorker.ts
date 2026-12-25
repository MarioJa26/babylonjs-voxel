import { Chunk } from "../Chunk";
import {
	type GenerateDistantTerrainRequest,
	type GenerateFarTileRequest,
	type GenerateFullMeshRequest,
	type GenerateTerrainRequest,
	type InitDistantTerrainSharedRequest,
	type InitLightSharedRequest,
	type LightAddEmissionRequest,
	type LightMutateRequest,
	type LightPropagateDeferredRequest,
	type LightRegisterChunkBatchRequest,
	type LightRegisterChunkRequest,
	type LightSetClosedFaceMaskRequest,
	type LightSkyReconcileRequest,
	type LightUpdateChunkBuffersRequest,
	type MeshWorkerResponse,
	type RelightMeshRequest,
	type SetWorldSeedRequest,
	type VoxelRecycleBuffersRequest,
	type VoxelRegisterChunkBatchRequest,
	type VoxelRegisterChunkRequest,
	type VoxelUpdateChunkBuffersRequest,
	type WorkerResponseData,
	WorkerTaskType,
} from "../DataStructures/WorkerMessageType";
import { getChunkFast } from "../Runtime/ChunkRegistry";

export const NEIGHBOR_OFFSETS_26: readonly {
	readonly dx: number;
	readonly dy: number;
	readonly dz: number;
}[] = (() => {
	const out: { dx: number; dy: number; dz: number }[] = [];
	for (let z = -1; z <= 1; z++) {
		for (let y = -1; y <= 1; y++) {
			for (let x = -1; x <= 1; x++) {
				if (x === 0 && y === 0 && z === 0) continue;
				out.push({ dx: x, dy: y, dz: z });
			}
		}
	}
	return out;
})();

export const neighborMaskCache = new WeakMap<Chunk, number>();

function lodStepOfLod(lod: number | null | undefined): number {
	return lod !== null && lod !== undefined && lod >= 4 ? 1 << (lod - 3) : 1;
}

export function computeBorderSkirtMasks(chunk: Chunk): number {
	const myStep = lodStepOfLod(chunk.lodLevel);

	if (myStep <= 1) {
		return 0;
	}

	const chunkX = chunk.chunkX;
	const chunkY = chunk.chunkY;
	const chunkZ = chunk.chunkZ;

	let sides = 0;

	const negativeX = getChunkFast(chunkX - 1, chunkY, chunkZ);

	if (
		negativeX === undefined ||
		!negativeX.isLoaded ||
		lodStepOfLod(negativeX.lodLevel) < myStep
	) {
		sides |= 0b0001;
	}

	const positiveX = getChunkFast(chunkX + 1, chunkY, chunkZ);

	if (
		positiveX === undefined ||
		!positiveX.isLoaded ||
		lodStepOfLod(positiveX.lodLevel) < myStep
	) {
		sides |= 0b0010;
	}

	const negativeZ = getChunkFast(chunkX, chunkY, chunkZ - 1);

	if (
		negativeZ === undefined ||
		!negativeZ.isLoaded ||
		lodStepOfLod(negativeZ.lodLevel) < myStep
	) {
		sides |= 0b0100;
	}

	const positiveZ = getChunkFast(chunkX, chunkY, chunkZ + 1);

	if (
		positiveZ === undefined ||
		!positiveZ.isLoaded ||
		lodStepOfLod(positiveZ.lodLevel) < myStep
	) {
		sides |= 0b1000;
	}

	return sides;
}

export class ChunkWorker {
	private _terrainWorker: Worker | null = null;
	private voxelWorker: Worker;

	private readonly workerIndex: number;
	private readonly onTerrainMessage: (
		event: MessageEvent<WorkerResponseData>,
	) => void;
	private onWorkerError: (ev: ErrorEvent | Event) => void = () => {};

	private distantTerrainSharedInitialized = false;
	private lightSharedInitialized = false;

	private readonly _lightMutateMsg: LightMutateRequest = {
		type: WorkerTaskType.LightMutate,
		chunkId: 0n,
		headerSlot: 0,
		x: 0,
		y: 0,
		z: 0,
		oldPacked: 0,
		newPacked: 0,
		seq: 0,
	};
	private readonly _lightEmissionMsg: LightAddEmissionRequest = {
		type: WorkerTaskType.LightAddEmission,
		chunkId: 0n,
		headerSlot: 0,
		x: 0,
		y: 0,
		z: 0,
		level: 0,
		seq: 0,
	};
	private readonly _lightSkyReconcileMsg: LightSkyReconcileRequest = {
		type: WorkerTaskType.LightSkyReconcile,
		chunkId: 0n,
		headerSlot: 0,
		seq: 0,
	};
	private readonly _lightPropagateMsg: LightPropagateDeferredRequest = {
		type: WorkerTaskType.LightPropagateDeferred,
		chunkId: 0n,
		headerSlot: 0,
		seedQueue: new Uint16Array(0),
		seedLength: 0,
		seq: 0,
	};

	private readonly _voxelMeshMsg: GenerateFullMeshRequest = {
		type: WorkerTaskType.GenerateFullMesh,
		chunkId: 0n,
		meshRevision: 0,
		lod: 0,
		chunk_size: Chunk.SIZE,
		generation: -1,
		blockRevision: -1,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		neighborMask: 0,
		borderSkirtSides: 0,
		borderSkirtNearInset: 0,
		uniformBlockId: undefined,
	};

	private readonly _relightMeshMsg: RelightMeshRequest = {
		type: WorkerTaskType.RelightMesh,
		chunkId: 0n,
		meshRevision: 0,
		lod: 0,
		chunk_size: Chunk.SIZE,
		generation: -1,
		blockRevision: -1,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		neighborMask: 0,
		borderSkirtSides: 0,
		borderSkirtNearInset: 0,
	};

	private readonly _lightRegisterMsg: Omit<
		LightRegisterChunkRequest,
		"lightSAB"
	> & {
		lightSAB: SharedArrayBuffer | null;
	} = {
		type: WorkerTaskType.LightRegisterChunk,
		seq: 0,
		chunkId: 0n,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		headerSlot: 0,
		blockSAB: null,
		lightSAB: null,
		paletteSAB: null,
		blockStorageBytesPerElement: 1,
	};

	private readonly _lightUpdateMsg: Omit<
		LightUpdateChunkBuffersRequest,
		"lightSAB"
	> & {
		lightSAB: SharedArrayBuffer | null;
	} = {
		type: WorkerTaskType.LightUpdateChunkBuffers,
		chunkId: 0n,
		headerSlot: 0,
		blockSAB: null,
		paletteSAB: null,
		lightSAB: null,
		blockStorageBytesPerElement: 1,
	};

	private readonly _voxelRegisterMsg: VoxelRegisterChunkRequest = {
		type: WorkerTaskType.VoxelRegisterChunk,
		chunkId: 0n,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		isUniform: false,
		uniformBlockId: 0,
		blockStorageBytesPerElement: 1,
		direct: false,
		blockSAB: null,
		paletteSAB: null,
		lightSAB: null,
	};

	private readonly _voxelRegisterBatchMsg: VoxelRegisterChunkBatchRequest = {
		type: WorkerTaskType.VoxelRegisterChunkBatch,
		chunkIds: new BigInt64Array(0),
		coords: new Int32Array(0),
		meta: new Uint32Array(0),
		blockSABs: [],
		paletteSABs: [],
		lightSABs: [],
	};

	private readonly _voxelUpdateMsg: VoxelUpdateChunkBuffersRequest = {
		type: WorkerTaskType.VoxelUpdateChunkBuffers,
		chunkId: 0n,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		isUniform: false,
		uniformBlockId: 0,
		blockStorageBytesPerElement: 1,
		blockSAB: null,
		paletteSAB: null,
		lightSAB: null,
	};

	constructor(
		workerIndex: number,
		onMessageTerrain: (event: MessageEvent<WorkerResponseData>) => void,
		onMessageMesh: (event: MessageEvent<MeshWorkerResponse>) => void,
	) {
		this.workerIndex = workerIndex;
		this.onTerrainMessage = onMessageTerrain;

		this.voxelWorker = new Worker(
			new URL("./voxel.worker.ts", import.meta.url),
			{ type: "module", name: `chunk-voxel-${this.workerIndex}` },
		);
		this.voxelWorker.onmessage = onMessageMesh as any;
	}

	private terrain(): Worker {
		let worker = this._terrainWorker;

		if (worker === null) {
			worker = new Worker(new URL("./chunk.worker.ts", import.meta.url), {
				type: "module",
				name: `chunk-terrain-${this.workerIndex}`,
			});
			worker.onmessage = this.onTerrainMessage;
			worker.onerror = this.onWorkerError;

			this._terrainWorker = worker;
		}

		return worker;
	}

	public get terrainWorkerActive(): boolean {
		return this._terrainWorker !== null;
	}

	public setOnError(handler: (ev: ErrorEvent | Event) => void): void {
		this.onWorkerError = handler;
		if (this._terrainWorker !== null) {
			this._terrainWorker.onerror = handler;
		}
		this.voxelWorker.onerror = handler;
	}

	public terminate(): void {
		this.distantTerrainSharedInitialized = false;

		if (this._terrainWorker !== null) {
			this._terrainWorker.terminate();
			this._terrainWorker = null;
		}

		this.voxelWorker.terminate();
	}

	private static readonly _REMESH_OFFSETS = NEIGHBOR_OFFSETS_26;

	private static _buildNeighborMask(chunk: Chunk): number {
		const cached = neighborMaskCache.get(chunk);
		if (cached !== undefined) return cached;

		const cx = chunk.chunkX;
		const cy = chunk.chunkY;
		const cz = chunk.chunkZ;
		let mask = 0;
		for (let i = 0; i < ChunkWorker._REMESH_OFFSETS.length; i++) {
			const { dx, dy, dz } = ChunkWorker._REMESH_OFFSETS[i];
			const neighbor = getChunkFast(cx + dx, cy + dy, cz + dz);
			if (neighbor?.isLoaded && neighbor.hasVoxelData) {
				mask |= 1 << i;
			}
		}
		neighborMaskCache.set(chunk, mask);
		return mask;
	}

	public postFullRemesh(chunk: Chunk, forcedLod?: number): void {
		const size = Chunk.SIZE;

		const msg = this._voxelMeshMsg;
		msg.chunkId = chunk.id;
		msg.meshRevision = chunk.meshRevision;
		msg.lod = forcedLod ?? chunk.lodLevel ?? 0;
		msg.chunk_size = size;
		msg.generation = chunk.generation;
		msg.blockRevision = chunk.blockRevision;
		msg.chunkX = chunk.chunkX;
		msg.chunkY = chunk.chunkY;
		msg.chunkZ = chunk.chunkZ;
		msg.neighborMask = ChunkWorker._buildNeighborMask(chunk);
		msg.uniformBlockId = chunk.isUniform ? chunk.uniformBlockId : undefined;

		const skirts = computeBorderSkirtMasks(chunk);
		msg.borderSkirtSides = skirts & 0xf;
		msg.borderSkirtNearInset = (skirts >>> 4) & 0xf;

		this.voxelWorker.postMessage(msg);
	}

	public postVoxelRecycleBuffers(buffers: ArrayBuffer[]): void {
		if (buffers.length === 0) return;
		const msg = this._recycleBuffersMsg;
		msg.buffers = buffers;
		this.voxelWorker.postMessage(msg, buffers);
	}

	public postRelightMesh(chunk: Chunk): void {
		const msg = this._relightMeshMsg;
		msg.chunkId = chunk.id;
		msg.meshRevision = chunk.meshRevision;
		msg.lod = chunk.lodLevel ?? 0;
		msg.chunk_size = Chunk.SIZE;
		msg.generation = chunk.generation;
		msg.blockRevision = chunk.blockRevision;
		msg.chunkX = chunk.chunkX;
		msg.chunkY = chunk.chunkY;
		msg.chunkZ = chunk.chunkZ;
		msg.neighborMask = ChunkWorker._buildNeighborMask(chunk);

		const skirts = computeBorderSkirtMasks(chunk);
		msg.borderSkirtSides = skirts & 0xf;
		msg.borderSkirtNearInset = (skirts >>> 4) & 0xf;

		this.voxelWorker.postMessage(msg);
	}

	private readonly _terrainGenMsg: GenerateTerrainRequest = {
		type: WorkerTaskType.GenerateTerrain,
		chunkId: 0n,
		chunkX: 0,
		chunkY: 0,
		chunkZ: 0,
		deferLighting: true,
	};

	private readonly _recycleBuffersMsg: VoxelRecycleBuffersRequest = {
		type: WorkerTaskType.VoxelRecycleBuffers,
		buffers: [],
	};

	public postTerrainGeneration(
		chunk: Chunk,
		deferLighting: boolean = true,
	): void {
		const msg = this._terrainGenMsg;
		msg.chunkId = chunk.id;
		msg.chunkX = chunk.chunkX;
		msg.chunkY = chunk.chunkY;
		msg.chunkZ = chunk.chunkZ;
		msg.deferLighting = deferLighting;
		this.terrain().postMessage(msg);
	}

	public initDistantTerrainShared(
		positionsBuffer: SharedArrayBuffer,
		normalsBuffer: SharedArrayBuffer,
		surfaceTilesBuffer: SharedArrayBuffer,
		radius: number,
		gridStep: number,
	): void {
		const message: InitDistantTerrainSharedRequest = {
			type: WorkerTaskType.InitDistantTerrainShared,
			positionsBuffer,
			normalsBuffer,
			surfaceTilesBuffer,
			radius,
			gridStep,
		};

		this.terrain().postMessage(message);
		this.distantTerrainSharedInitialized = true;
	}

	public postGenerateDistantTerrain(
		requestId: number,
		centerChunkX: number,
		centerChunkZ: number,
		radius: number,
		gridStep: number,
		renderDistance: number,
	): void {
		if (!this.distantTerrainSharedInitialized) {
			throw new Error(
				"ChunkWorker.postGenerateDistantTerrain called before initDistantTerrainShared().",
			);
		}
		const message: GenerateDistantTerrainRequest = {
			type: WorkerTaskType.GenerateDistantTerrain,
			requestId,
			centerChunkX,
			centerChunkZ,
			radius,
			gridStep,
			renderDistance,
		};

		this.terrain().postMessage(message);
	}

	public postGenerateFarTile(
		requestId: number,
		generation: number,
		levelIndex: number,
		tileX: number,
		tileZ: number,
	): void {
		const message: GenerateFarTileRequest = {
			type: WorkerTaskType.GenerateFarTile,
			requestId,
			generation,
			levelIndex,
			tileX,
			tileZ,
		};

		this.terrain().postMessage(message);
	}


	public initWorkerChannel(port: MessagePort): void {
		this.terrain().postMessage(
			{ type: WorkerTaskType.InitWorkerChannel, port },
			[port],
		);
	}

	public initVoxelWorkerChannel(port: MessagePort): void {
		this.voxelWorker.postMessage(
			{ type: WorkerTaskType.InitWorkerChannel, port },
			[port],
		);
	}

	public initLightShared(headerBuffer: SharedArrayBuffer): void {
		if (this.lightSharedInitialized) return;
		const message: InitLightSharedRequest = {
			type: WorkerTaskType.InitLightShared,
			headerBuffer,
		};
		this.terrain().postMessage(message);
		this.lightSharedInitialized = true;
	}

	public setWorldSeed(seed: string): void {
		this.terrain().postMessage({
			type: WorkerTaskType.SetWorldSeed,
			seed,
		} satisfies SetWorldSeedRequest);
	}

	public postLightSetClosedFaceMask(maskBuffer: SharedArrayBuffer): void {
		const message: LightSetClosedFaceMaskRequest = {
			type: WorkerTaskType.LightSetClosedFaceMask,
			maskBuffer,
		};
		this.terrain().postMessage(message);
	}

	public postLightRegisterChunk(req: {
		seq: number;
		chunkId: bigint;
		chunkX: number;
		chunkY: number;
		chunkZ: number;
		headerSlot: number;
		blockSAB: SharedArrayBuffer | null;
		lightSAB: SharedArrayBuffer | null;
		paletteSAB: SharedArrayBuffer | null;
		blockStorageBytesPerElement: 1 | 2;
	}): void {
		const msg = this._lightRegisterMsg;
		msg.seq = req.seq;
		msg.chunkId = req.chunkId;
		msg.chunkX = req.chunkX;
		msg.chunkY = req.chunkY;
		msg.chunkZ = req.chunkZ;
		msg.headerSlot = req.headerSlot;
		msg.blockSAB = req.blockSAB;
		msg.lightSAB = req.lightSAB;
		msg.paletteSAB = req.paletteSAB;
		msg.blockStorageBytesPerElement = req.blockStorageBytesPerElement;
		this.terrain().postMessage(msg);
	}

	public postLightRegisterChunkBatch(
		chunks: LightRegisterChunkBatchRequest["chunks"],
	): void {
		if (chunks.length === 0) return;
		this.terrain().postMessage({
			type: WorkerTaskType.LightRegisterChunkBatch,
			chunks,
		});
	}

	public postLightUnregisterChunk(chunkId: bigint): void {
		this.terrain().postMessage({
			type: WorkerTaskType.LightUnregisterChunk,
			chunkId,
		});
	}

	public postLightUnregisterChunkBatch(chunkIds: bigint[]): void {
		if (chunkIds.length === 0) return;
		this.terrain().postMessage({
			type: WorkerTaskType.LightUnregisterChunkBatch,
			chunkIds,
		});
	}

	public postLightUpdateBuffers(req: {
		chunkId: bigint;
		headerSlot: number;
		blockSAB: SharedArrayBuffer | null;
		paletteSAB: SharedArrayBuffer | null;
		lightSAB: SharedArrayBuffer | null;
		blockStorageBytesPerElement: 1 | 2;
	}): void {
		const msg = this._lightUpdateMsg;
		msg.chunkId = req.chunkId;
		msg.headerSlot = req.headerSlot;
		msg.blockSAB = req.blockSAB;
		msg.paletteSAB = req.paletteSAB;
		msg.lightSAB = req.lightSAB;
		msg.blockStorageBytesPerElement = req.blockStorageBytesPerElement;
		this.terrain().postMessage(msg);
	}

	public postLightMutate(req: {
		chunkId: bigint;
		headerSlot: number;
		x: number;
		y: number;
		z: number;
		oldPacked: number;
		newPacked: number;
		seq: number;
	}): void {
		const msg = this._lightMutateMsg;
		msg.chunkId = req.chunkId;
		msg.headerSlot = req.headerSlot;
		msg.x = req.x;
		msg.y = req.y;
		msg.z = req.z;
		msg.oldPacked = req.oldPacked;
		msg.newPacked = req.newPacked;
		msg.seq = req.seq;
		this.terrain().postMessage(msg);
	}

	public postLightMutateBatch(req: {
		chunkId: bigint;
		headerSlot: number;
		muts: Uint32Array;
		seq: number;
	}): void {
		this.terrain().postMessage(
			{
				type: WorkerTaskType.LightMutateBatch,
				chunkId: req.chunkId,
				headerSlot: req.headerSlot,
				muts: req.muts,
				seq: req.seq,
			},
			[req.muts.buffer],
		);
	}

	public postLightAddEmission(req: {
		chunkId: bigint;
		headerSlot: number;
		x: number;
		y: number;
		z: number;
		level: number;
		seq: number;
	}): void {
		const msg = this._lightEmissionMsg;
		msg.chunkId = req.chunkId;
		msg.headerSlot = req.headerSlot;
		msg.x = req.x;
		msg.y = req.y;
		msg.z = req.z;
		msg.level = req.level;
		msg.seq = req.seq;
		this.terrain().postMessage(msg);
	}

	public postLightSkyReconcile(req: {
		chunkId: bigint;
		headerSlot: number;
		seq: number;
	}): void {
		const msg = this._lightSkyReconcileMsg;
		msg.chunkId = req.chunkId;
		msg.headerSlot = req.headerSlot;
		msg.seq = req.seq;
		this.terrain().postMessage(msg);
	}

	public postLightPropagateDeferred(req: {
		chunkId: bigint;
		headerSlot: number;
		seedQueue: Uint16Array;
		seedLength: number;
		seq: number;
	}): void {
		const msg = this._lightPropagateMsg;
		msg.chunkId = req.chunkId;
		msg.headerSlot = req.headerSlot;
		msg.seedQueue = req.seedQueue;
		msg.seedLength = req.seedLength;
		msg.seq = req.seq;
		this.terrain().postMessage(msg, [req.seedQueue.buffer]);
	}


	public postVoxelRegisterChunk(req: {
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
	}): void {
		const msg = this._voxelRegisterMsg;
		msg.chunkId = req.chunkId;
		msg.chunkX = req.chunkX;
		msg.chunkY = req.chunkY;
		msg.chunkZ = req.chunkZ;
		msg.isUniform = req.isUniform;
		msg.uniformBlockId = req.uniformBlockId;
		msg.blockStorageBytesPerElement = req.blockStorageBytesPerElement;
		msg.direct = req.direct;
		msg.blockSAB = req.blockSAB;
		msg.paletteSAB = req.paletteSAB;
		msg.lightSAB = req.lightSAB;
		this.voxelWorker.postMessage(msg);
	}

	public postVoxelRegisterChunkBatch(
		req: Omit<VoxelRegisterChunkBatchRequest, "type">,
	): void {
		if (req.chunkIds.length === 0) return;
		const msg = this._voxelRegisterBatchMsg;
		msg.chunkIds = req.chunkIds;
		msg.coords = req.coords;
		msg.meta = req.meta;
		msg.blockSABs = req.blockSABs;
		msg.paletteSABs = req.paletteSABs;
		msg.lightSABs = req.lightSABs;
		this.voxelWorker.postMessage(msg);
	}

	public postVoxelUnregisterChunk(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
	): void {
		this.voxelWorker.postMessage({
			type: WorkerTaskType.VoxelUnregisterChunk,
			chunkX,
			chunkY,
			chunkZ,
		});
	}

	public postVoxelUnregisterChunkBatch(coords: Int32Array): void {
		if (coords.length === 0) return;
		this.voxelWorker.postMessage({
			type: WorkerTaskType.VoxelUnregisterChunkBatch,
			coords,
		});
	}

	public postVoxelUpdateBuffers(req: {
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
	}): void {
		const msg = this._voxelUpdateMsg;
		msg.chunkId = req.chunkId;
		msg.chunkX = req.chunkX;
		msg.chunkY = req.chunkY;
		msg.chunkZ = req.chunkZ;
		msg.isUniform = req.isUniform;
		msg.uniformBlockId = req.uniformBlockId;
		msg.blockStorageBytesPerElement = req.blockStorageBytesPerElement;
		msg.blockSAB = req.blockSAB;
		msg.paletteSAB = req.paletteSAB;
		msg.lightSAB = req.lightSAB;
		this.voxelWorker.postMessage(msg);
	}
}
