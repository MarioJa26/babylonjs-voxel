/**
 * Decorator-style logging helpers, built on debugLog.
 *
 * "Decorator" = a function that takes a function and returns a new function
 * with behaviour wrapped around it. Here the extra behaviour is logging:
 * duration + success/failure, using the same DEBUG_ENABLED gate as debugLog.
 *
 * Key property for a perf-sensitive codebase: when debug logging is OFF,
 * `logCall` returns the original function unchanged — no wrapper closure, no
 * extra call frame, zero cost in production. Enable with DEBUG=1 (server)
 * or ?debug (client URL).
 *
 * Usage:
 *   class Foo {
 *     // Class field arrow — keeps `this` bound, wraps at construction:
 *     doWork = logCall(async (x: number) => { ... }, "Foo.doWork");
 *
 *     // Constructor — decorate an existing prototype method in place:
 *     constructor() {
 *       this.open = logCall(this.open, "LevelDb.open");
 *     }
 *
 *   // Plain module function:
 *   export const save = logCall(async function save(data) { ... }, "save");
 */

import { DEBUG_ENABLED, debugLog } from "./debugLog";

type AnyFn = (...args: never[]) => unknown;

/** fn with its parameter types erased — used for the call-through. */
type ErasedFn = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Wrap fn so every call is timed and logged via debugLog:
 *   [label] 12.3ms
 *   [label] failed after 12.3ms: <error>
 *
 * label defaults to the original function's name. Sync and promise-returning
 * functions are both handled. No-op wrapper in production (DEBUG_ENABLED
 * false): the original function is returned as-is.
 */
export function logCall<T extends AnyFn>(fn: T, label?: string): T {
	if (!DEBUG_ENABLED) return fn;
	return logCallAlways(fn, label) as T;
}

/** Like logCall, but always wraps (for explicit opt-in). */
export function logCallAlways<T extends AnyFn>(fn: T, label?: string): T {
	const name = label ?? fn.name ?? "anonymous";

	// Regular (non-arrow) function so it receives a `this` and can forward
	// it to the original — essential when decorating class methods.
	const wrapped: AnyFn = function (this: unknown, ...args: unknown[]) {
		const start = performance.now();
		try {
			// Call through the erased signature: T's own param types are
			// unknown at the call site, so cast via unknown.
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

	// Keep a sensible .name for stack traces and devtools.
	Object.defineProperty(wrapped, "name", {
		value: `${fn.name ?? "anonymous"} [${name}]`,
	});
	return wrapped as T;
}
