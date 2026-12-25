
import { setNoiseBackend } from "../Generation/NoiseAndParameters/FastNoise/FastNoiseFactory";
import { createWasmNoiseBackend } from "./WasmKernels";

export const KERNELS_WASM_URL = "/wasm/kernels.wasm";

let wasmNoisePromise: Promise<boolean> | null = null;

function isWasmNoiseDisabled(): boolean {
	return (
		typeof location !== "undefined" &&
		typeof location.search === "string" &&
		new URLSearchParams(location.search).has("noWasm")
	);
}

export function installWasmNoise(bytes: Uint8Array): void {
	setNoiseBackend(createWasmNoiseBackend(bytes));
}

export function enableWasmNoise(
	url: string = KERNELS_WASM_URL,
): Promise<boolean> {
	if (wasmNoisePromise === null) {
		wasmNoisePromise = loadWasmNoise(url);
	}
	return wasmNoisePromise;
}

async function loadWasmNoise(url: string): Promise<boolean> {
	if (isWasmNoiseDisabled()) {
		console.warn(
			"[wasm-noise] disabled (?noWasm=1) - keeping JS noise backend",
		);
		return false;
	}

	try {
		const response = await fetch(url);

		if (!response.ok) {
			throw new Error(`HTTP ${response.status} for ${url}`);
		}

		const bytes = new Uint8Array(await response.arrayBuffer());
		installWasmNoise(bytes);
		return true;
	} catch (error) {
		console.warn("[wasm-noise] load failed - keeping JS noise backend:", error);
		return false;
	}
}

