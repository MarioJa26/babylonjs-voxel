// ---------------------------------------------------------------------------
// WASM noise bootstrap: loads kernels.wasm and installs the SIMD noise
// backend via setNoiseBackend(). Called from the terrain worker
// (chunk.worker.ts) before it accepts SetWorldSeed, and from main.ts.
//
// Safe to call from any context. Concurrent callers of the same loader share
// one load attempt. Failures retain the JavaScript noise backend.
// ---------------------------------------------------------------------------

import { setNoiseBackend } from "../Generation/NoiseAndParameters/FastNoise/FastNoiseFactory";
import { createWasmNoiseBackend } from "./WasmKernels";

/**
 * kernels.wasm served from public/wasm/ (copied there by
 * scripts/build-wasm.mjs; Vite mirrors public/ to the dist root verbatim).
 */
export const KERNELS_WASM_URL = "/wasm/kernels.wasm";

let wasmNoisePromise: Promise<boolean> | null = null;

/** ?noWasm=1 in the URL forces the JS backend for parity debugging. */
function isWasmNoiseDisabled(): boolean {
	return (
		typeof location !== "undefined" &&
		typeof location.search === "string" &&
		new URLSearchParams(location.search).has("noWasm")
	);
}

/**
 * Installs the WASM noise backend from already-loaded bytes.
 *
 * Keeping installation in one helper ensures browser and Node.js loaders use
 * identical backend initialization behavior. Exported so the Node-only
 * filesystem loader (WasmNoiseNode.ts) can reuse it.
 */
export function installWasmNoise(bytes: Uint8Array): void {
	setNoiseBackend(createWasmNoiseBackend(bytes));
}

/**
 * Loads kernels.wasm over HTTP and installs it as the active noise backend.
 * Resolves true on success and false on failure. Never rejects.
 *
 * Memoized: concurrent callers share the same load attempt.
 */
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

/**
 * Node.js filesystem loader for the server.
 *
 * Lives in WasmNoiseNode.ts so the browser bundle never references
 * node:fs/promises or node:path. The server (tsx/Node) imports that module
 * directly; the browser never does.
 */
