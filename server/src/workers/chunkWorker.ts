
import { parentPort } from "node:worker_threads";
import { setTerrainSeed } from "@/code/Generation/Surface/TerrainHeightMap";
import { loadWasmNoiseFromFile } from "@/code/Lib/WasmNoiseNode";
import {
	collectChunkTransferables,
	finalizeBatch,
	finalizeGenerated,
} from "./chunkWorkerCore.ts";
import { PendingTaskKindType } from "./workerProtocol.ts";

type ChunkCoord = {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
};

type GenerationRuntime = {
	WorldGenerator: new (params: unknown) => Generator;
	GenerationParams: Record<string, unknown>;
};

type GenRequest = ChunkCoord & {
	id: number;
	seed: string;
	wasmEnabled: boolean;
	kind: PendingTaskKindType.SINGLE;
};

type GenBatchRequest = {
	id: number;
	seed: string;
	wasmEnabled: boolean;
	kind: PendingTaskKindType.BATCH;
	items: ChunkCoord[];
};

type RelightRequest = ChunkCoord & {
	id: number;
	blocks: Uint8Array | Uint16Array;
	topSunlightMask?: Uint8Array;
	neighborLight?: (Uint8Array | null)[];
	seed: string;
	wasmEnabled: boolean;
};

type WorkerRequest = GenRequest | GenBatchRequest | RelightRequest;

type ChunkResult = {
	blocks: Uint8Array;
	light: Uint8Array;
};

type FinalizedChunk = {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
};

type RelightResult = {
	id: number;
	light: Uint8Array;
};

type GenSuccess = {
	id: number;
	kind: PendingTaskKindType.SINGLE;
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
};

type GenBatchSuccess = {
	id: number;
	kind: PendingTaskKindType.BATCH;
	items: FinalizedChunk[];
};

type GenError = {
	id: number;
	error: string;
};

type Generator = {
	generateChunkData: (x: number, y: number, z: number) => ChunkResult;

	relightChunk: (
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array | Uint16Array,
		topSunlightMask?: Uint8Array,
		neighborLight?: ReadonlyArray<Uint8Array | null>,
	) => Uint8Array;
};

const port = parentPort;

if (port === null) {
	throw new Error("chunkWorker must run inside a worker thread");
}

const workerPort = port;

let generationRuntimePromise: Promise<GenerationRuntime> | null = null;
let generator: Generator | null = null;
let currentSeed = "";

let wasmRequested = false;
let wasmLoadPromise: Promise<void> | null = null;
let wasmLoadAttempted = false;
let jsBackendLogged = false;

let initPromise: Promise<void> | null = null;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function postError(id: number, error: unknown): void {
	const message: GenError = {
		id,
		error: errorMessage(error),
	};

	workerPort.postMessage(message);
}

function loadGenerationRuntime(): Promise<GenerationRuntime> {
	if (generationRuntimePromise !== null) {
		return generationRuntimePromise;
	}

	const loading = (async (): Promise<GenerationRuntime> => {
		const [
			worldGeneratorModule,
			generationParamsModule,
			faceMasksModule,
			lightGeneratorModule,
			blockShapesModule,
		] = await Promise.all([
			import("@/code/Generation/WorldGenerator"),
			import("@/code/Generation/NoiseAndParameters/GenerationParams"),
			import("@/code/World/Chunk/Meshing/ChunkFaceMasks"),
			import("@/code/Generation/LightGenerator"),
			import("@/code/World/Shape/BlockShapes"),
		]);

		await blockShapesModule.shapeInitPromise;

		lightGeneratorModule.LightGenerator.setClosedFaceMaskLUT(
			faceMasksModule.precomputeClosedFaceMasks(),
		);

		return {
			WorldGenerator: worldGeneratorModule.WorldGenerator as new (
				params: unknown,
			) => Generator,
			GenerationParams: generationParamsModule.GenerationParams as Record<
				string,
				unknown
			>,
		};
	})();

	generationRuntimePromise = loading;

	void loading.catch(() => {
		if (generationRuntimePromise === loading) {
			generationRuntimePromise = null;
		}
	});

	return loading;
}

async function loadWasmBackend(): Promise<void> {
	wasmLoadAttempted = true;

	const loaded = await loadWasmNoiseFromFile();

	console.log(
		loaded
			? "[chunk-worker] WASM noise backend active"
			: "[chunk-worker] JS noise backend (WASM unavailable)",
	);
}

function ensureWasm(wasmEnabled: boolean): Promise<void> | null {
	if (wasmEnabled) {
		wasmRequested = true;
	}

	if (!wasmRequested) {
		if (!jsBackendLogged) {
			jsBackendLogged = true;
			console.log("[chunk-worker] JS noise backend (wasm-enabled=false)");
		}

		return null;
	}

	if (wasmLoadAttempted) {
		return null;
	}

	if (wasmLoadPromise === null) {
		wasmLoadPromise = loadWasmBackend();
	}

	return wasmLoadPromise;
}

async function initializeGenerator(
	seed: string,
	wasmEnabled: boolean,
): Promise<void> {
	const runtimePromise = loadGenerationRuntime();
	const wasmPromise = ensureWasm(wasmEnabled);

	const runtime =
		wasmPromise === null
			? await runtimePromise
			: (await Promise.all([runtimePromise, wasmPromise]))[0];

	setTerrainSeed(seed);

	generator = new runtime.WorldGenerator({
		...runtime.GenerationParams,
		SEED: seed,
	});

	currentSeed = seed;
}

async function ensureInit(
	seed: string,
	wasmEnabled: boolean,
): Promise<Generator> {
	for (;;) {
		const wasmPromise = ensureWasm(wasmEnabled);

		if (wasmPromise !== null) {
			await wasmPromise;
		}

		const activeGenerator = generator;

		if (activeGenerator !== null && currentSeed === seed) {
			return activeGenerator;
		}

		const pending = initPromise;

		if (pending !== null) {
			await pending;
			continue;
		}

		const initialization = initializeGenerator(seed, wasmEnabled);
		initPromise = initialization;

		try {
			await initialization;
		} finally {
			if (initPromise === initialization) {
				initPromise = null;
			}
		}

		const initializedGenerator = generator;

		if (initializedGenerator !== null && currentSeed === seed) {
			return initializedGenerator;
		}
	}
}

function postResult(message: object, transfer: ArrayBuffer[]): void {
	if (transfer.length === 0) {
		workerPort.postMessage(message);
	} else {
		workerPort.postMessage(message, transfer);
	}
}

async function handleRequest(request: GenRequest): Promise<void> {
	try {
		const activeGenerator = await ensureInit(request.seed, request.wasmEnabled);

		const finalized = finalizeGenerated(
			activeGenerator.generateChunkData(
				request.chunkX,
				request.chunkY,
				request.chunkZ,
			),
		);

		const message: GenSuccess = {
			id: request.id,
			kind: PendingTaskKindType.SINGLE,
			blocks: finalized.blocks,
			light: finalized.light,
			palette: finalized.palette,
			isUniform: finalized.isUniform,
			uniformBlockId: finalized.uniformBlockId,
		};

		postResult(
			message,
			collectChunkTransferables([
				{
					blocks: finalized.blocks,
					light: finalized.light,
				},
			]),
		);
	} catch (error: unknown) {
		postError(request.id, error);
	}
}

async function handleBatchRequest(request: GenBatchRequest): Promise<void> {
	try {
		const activeGenerator = await ensureInit(request.seed, request.wasmEnabled);

		const items = finalizeBatch(activeGenerator, request.items);

		const message: GenBatchSuccess = {
			id: request.id,
			kind: PendingTaskKindType.BATCH,
			items,
		};

		postResult(message, collectChunkTransferables(items));
	} catch (error: unknown) {
		postError(request.id, error);
	}
}

async function handleRelightRequest(request: RelightRequest): Promise<void> {
	try {
		const activeGenerator = await ensureInit(request.seed, request.wasmEnabled);

		const light = activeGenerator.relightChunk(
			request.chunkX,
			request.chunkY,
			request.chunkZ,
			request.blocks,
			request.topSunlightMask,
			request.neighborLight,
		);

		const message: RelightResult = {
			id: request.id,
			light,
		};

		postResult(message, collectChunkTransferables([{ blocks: light, light }]));
	} catch (error: unknown) {
		postError(request.id, error);
	}
}

function isRelightRequest(message: WorkerRequest): message is RelightRequest {
	return !("kind" in message) && "blocks" in message;
}

workerPort.on("message", (message: WorkerRequest) => {
	if (isRelightRequest(message)) {
		void handleRelightRequest(message);
		return;
	}

	if (message.kind === PendingTaskKindType.BATCH) {
		void handleBatchRequest(message);
		return;
	}

	void handleRequest(message);
});
