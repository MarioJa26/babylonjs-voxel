
import { installWasmNoise } from "./WasmNoise";

export const KERNELS_WASM_PATH = "src/code/wasm/kernels.wasm";

let fileLoadPromise: Promise<boolean> | null = null;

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
