
import { DEBUG_ENABLED, debugLog } from "./debugLog";

type AnyFn = (...args: never[]) => unknown;

type ErasedFn = (this: unknown, ...args: unknown[]) => unknown;

export function logCall<T extends AnyFn>(fn: T, label?: string): T {
	if (!DEBUG_ENABLED) return fn;
	return logCallAlways(fn, label) as T;
}

export function logCallAlways<T extends AnyFn>(fn: T, label?: string): T {
	const name = label ?? fn.name ?? "anonymous";

	const wrapped: AnyFn = function (this: unknown, ...args: unknown[]) {
		const start = performance.now();
		try {
			const result = (fn as unknown as ErasedFn).call(this, ...args);
			if (result instanceof Promise) {
				return result.then(
					(value: unknown) => {
						debugLog(`[${name}] ${(performance.now() - start).toFixed(1)}ms`);
						return value;
					},
					(error: unknown) => {
						debugLog(
							`[${name}] failed after ${(performance.now() - start).toFixed(1)}ms:`,
							error,
						);
						throw error;
					},
				);
			}
			debugLog(`[${name}] ${(performance.now() - start).toFixed(1)}ms`);
			return result;
		} catch (error) {
			debugLog(
				`[${name}] threw after ${(performance.now() - start).toFixed(1)}ms:`,
				error,
			);
			throw error;
		}
	};

	Object.defineProperty(wrapped, "name", {
		value: `${fn.name ?? "anonymous"} [${name}]`,
	});
	return wrapped as T;
}
