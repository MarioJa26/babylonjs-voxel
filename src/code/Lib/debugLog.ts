
function isDebugEnabled(): boolean {
	if (typeof process !== "undefined" && typeof process.env !== "undefined") {
		const v = process.env.DEBUG;
		if (v === "1" || v?.toLowerCase() === "true") return true;
	}
	if (typeof location !== "undefined") {
		return new URLSearchParams(location.search).has("debug");
	}
	return false;
}

const enabled = isDebugEnabled();

export const DEBUG_ENABLED = enabled;

export function debugLog(...args: unknown[]): void {
	if (enabled) console.log(...args);
}
