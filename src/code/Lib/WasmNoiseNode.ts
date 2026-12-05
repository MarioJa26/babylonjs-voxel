// ---------------------------------------------------------------------------
// Node.js-only WASM noise loader. This file must never be imported from the
// browser graph: it pulls in node:fs/promises and node:path, which Vite would
// externalize (or worse, bundle) into the web build. The server (tsx/Node)
// imports this module instead of the browser loaders in WasmNoise.ts.
//
// Loaded by server/src/workers/chunkWorker.ts before the terrain worker
// accepts SetWorldSeed.
// ---------------------------------------------------------------------------

import { installWasmNoise } from "./WasmNoise";

/**
 * Default filesystem path for the server (Node.js). Relative to cwd.
 */
export const KERNELS_WASM_PATH = "src/code/wasm/kernels.wasm";

let fileLoadPromise: Promise<boolean> | null = null;

/**
 * Node.js filesystem loader for the server.
 *
 * Loads kernels.wasm from disk and installs it as the active noise backend.
 * Resolves true on success and false on failure. Never rejects.
 *
 * Memoized: concurrent callers share the same load attempt.
 *
 * Searches these locations:
 *   1. The explicit path, when absolute
 *   2. Resolved against process.cwd()
 *   3. Resolved against process.cwd()/..
 *   4. Resolved against process.cwd()/../..
 */
export function loadWasmNoiseFromFile(
	filePath: string = KERNELS_WASM_PATH,
): Promise<boolean> {
	if (fileLoadPromise === null) {
		fileLoadPromise = loadWasmNoiseFile(filePath);
	}
	return fileLoadPromise;
}

async function loadWasmNoiseFile(filePath: string): Promise<boolean> {
	try {
		const [{ readFile }, { resolve, isAbsolute }] = await Promise.all([
			import("node:fs/promises"),
			import("node:path"),
		]);

		const cwd = process.cwd();
		const candidates = isAbsolute(filePath)
			? [filePath]
			: [
					resolve(cwd, filePath),
					resolve(cwd, "..", filePath),
					resolve(cwd, "..", "..", filePath),
				];

		for (const absolutePath of candidates) {
			try {
				// Buffer extends Uint8Array, so no additional byte copy is
				// needed before passing it to the WASM backend factory.
				const bytes = await readFile(absolutePath);

				installWasmNoise(bytes);

				console.log(
					`[wasm-noise] loaded from ${absolutePath} (${bytes.byteLength} bytes)`,
				);
				return true;
			} catch (error) {
				if (!isFileNotFoundError(error)) {
					console.warn(`[wasm-noise] read failed for ${absolutePath}:`, error);
				}
			}
		}

		console.warn(
			"[wasm-noise] file not found in any candidate path - keeping JS noise backend",
		);
		console.warn("  tried:", candidates.join(", "));
		return false;
	} catch (error) {
		// Covers failures from dynamic imports, process.cwd(), path
		// resolution, and other Node environment initialization.
		console.warn(
			"[wasm-noise] filesystem loader failed - keeping JS noise backend:",
			error,
		);
		return false;
	}
}

function isFileNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as NodeJS.ErrnoException).code === "ENOENT"
	);
}
