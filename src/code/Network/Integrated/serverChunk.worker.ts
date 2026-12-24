/**
 * serverChunk.worker — browser generation worker for the in-tab server.
 *
 * Same job as server/src/workers/chunkWorker.ts (Node): own one
 * WorldGenerator, generate + compress chunks, relight on request. The
 * differences are the seams: dedicated-worker postMessage instead of
 * parentPort, the browser wasm loader (fetch) instead of the file loader,
 * and init arrives as a message instead of riding on every task.
 */

import {
	GenerationParams,
	type GenerationParamsType,
} from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { setTerrainSeed } from "@/code/Generation/Surface/TerrainHeightMap";
import { WorldGenerator } from "@/code/Generation/WorldGenerator";
import { enableWasmNoise } from "@/code/Lib/WasmNoise";
import { compressBlocks } from "../../../../server/src/world/ChunkCompression";
import {
	IntegratedTaskKind,
	type ServerChunkRequest,
	type ServerChunkResponse,
} from "./serverChunkProtocol";

let generator: WorldGenerator | null = null;
let wasmEnabledDone = false;
/** Tasks chain behind init so nothing generates with a stale seed. */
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

function exactBuffer(data: Uint8Array | Uint16Array): Transferable | null {
	const buffer = data.buffer;
	if (buffer instanceof SharedArrayBuffer) {
		/*
		 * SABs are not transferables — listing one in the transfer list
		 * throws. They cross the worker boundary by reference anyway, so
		 * just don't list it. (The generator allocates light maps as SABs
		 * in isolated contexts; the worker keeps no reference afterwards.)
		 */
		return null;
	}
	return buffer.byteLength === data.byteLength && data.byteOffset === 0
		? (buffer as Transferable)
		: null;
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
		/*
		 * A failed init must be reported to the pool; otherwise the pool
		 * waits for init-done forever and every dispatched task hangs
		 * silently behind the dead init promise.
		 */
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
			const raw = generator.generateChunkData(
				request.chunkX,
				request.chunkY,
				request.chunkZ,
			);
			const compressed = compressBlocks(raw.blocks);
			const result = {
				blocks: compressed.data,
				light: raw.light,
				palette: compressed.palette,
				isUniform: compressed.isUniform,
				uniformBlockId: compressed.uniformBlockId,
			};
			const transfer: Transferable[] = [];
			const blocksBuffer = exactBuffer(result.blocks);
			const lightBuffer = exactBuffer(result.light);
			if (blocksBuffer) transfer.push(blocksBuffer);
			if (lightBuffer && lightBuffer !== blocksBuffer) {
				transfer.push(lightBuffer);
			}
			post(
				{ type: "result", id: request.id, kind: request.kind, result },
				transfer,
			);
			return;
		}
		if (request.kind === IntegratedTaskKind.Batch) {
			const items = request.items.map((coord) => {
				const raw = generator!.generateChunkData(
					coord.chunkX,
					coord.chunkY,
					coord.chunkZ,
				);
				const compressed = compressBlocks(raw.blocks);
				return {
					blocks: compressed.data,
					light: raw.light,
					palette: compressed.palette,
					isUniform: compressed.isUniform,
					uniformBlockId: compressed.uniformBlockId,
				};
			});
			post({ type: "result", id: request.id, kind: request.kind, items });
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
		const lightBuffer = exactBuffer(light);
		post(
			{ type: "result", id: request.id, kind: request.kind, light },
			lightBuffer ? [lightBuffer] : [],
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
