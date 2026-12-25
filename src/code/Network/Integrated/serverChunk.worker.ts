
import {
	GenerationParams,
	type GenerationParamsType,
} from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { setTerrainSeed } from "@/code/Generation/Surface/TerrainHeightMap";
import { WorldGenerator } from "@/code/Generation/WorldGenerator";
import { enableWasmNoise } from "@/code/Lib/WasmNoise";
import {
	collectChunkTransferables,
	finalizeBatch,
	finalizeGenerated,
} from "../../../../server/src/workers/chunkWorkerCore";
import {
	IntegratedTaskKind,
	type ServerChunkRequest,
	type ServerChunkResponse,
} from "./serverChunkProtocol";

let generator: WorldGenerator | null = null;
let wasmEnabledDone = false;
let initPromise: Promise<void> = Promise.resolve();

function post(
	message: ServerChunkResponse,
	transfer: Transferable[] = [],
): void {
	if (transfer.length > 0) {
		self.postMessage(message, transfer);
	} else {
		self.postMessage(message);
	}
}

function singleTransferables(
	blocks: Uint8Array | Uint16Array,
	light: Uint8Array,
): Transferable[] {
	const transfer: Transferable[] = [];
	const blocksBuffer = blocks.buffer;
	if (
		blocksBuffer instanceof ArrayBuffer &&
		blocksBuffer.byteLength === blocks.byteLength &&
		blocks.byteOffset === 0
	) {
		transfer.push(blocksBuffer);
	}
	const lightBuffer = light.buffer;
	if (
		lightBuffer instanceof ArrayBuffer &&
		lightBuffer.byteLength === light.byteLength &&
		light.byteOffset === 0 &&
		lightBuffer !== blocksBuffer
	) {
		transfer.push(lightBuffer);
	}
	return transfer;
}

async function handleInit(seed: string, wasmEnabled: boolean): Promise<void> {
	try {
		if (wasmEnabled && !wasmEnabledDone) {
			wasmEnabledDone = true;
			await enableWasmNoise();
		}
		setTerrainSeed(seed);
		generator = new WorldGenerator({
			...GenerationParams,
			SEED: seed,
		} as GenerationParamsType);
		post({ type: "init-done" });
	} catch (error) {
		post({
			type: "error",
			id: -1,
			error: `serverChunk worker init failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		});
		throw error;
	}
}

function handleTask(
	request: Extract<ServerChunkRequest, { type: "task" }>,
): void {
	try {
		if (generator === null) {
			throw new Error("serverChunk worker received a task before init");
		}
		if (request.kind === IntegratedTaskKind.Single) {
			const result = finalizeGenerated(
				generator.generateChunkData(
					request.chunkX,
					request.chunkY,
					request.chunkZ,
				),
			);
			post(
				{ type: "result", id: request.id, kind: request.kind, result },
				singleTransferables(result.blocks, result.light),
			);
			return;
		}
		if (request.kind === IntegratedTaskKind.Batch) {
			const items = finalizeBatch(generator, request.items);
			post(
				{ type: "result", id: request.id, kind: request.kind, items },
				collectChunkTransferables(items),
			);
			return;
		}
		const light = generator.relightChunk(
			request.chunkX,
			request.chunkY,
			request.chunkZ,
			request.blocks,
			request.topSunlightMask,
			request.neighborLight,
		);
		post(
			{ type: "result", id: request.id, kind: request.kind, light },
			collectChunkTransferables([{ blocks: light, light }]),
		);
	} catch (error) {
		post({
			type: "error",
			id: request.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

self.onmessage = (event: MessageEvent<ServerChunkRequest>) => {
	const message = event.data;
	if (message.type === "init") {
		initPromise = handleInit(message.seed, message.wasmEnabled);
		return;
	}
	void initPromise.then(() => handleTask(message));
};
