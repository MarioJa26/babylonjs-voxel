
export function isTouchDevice(): boolean {
	if (typeof window === "undefined") return false;
	const coarse = window.matchMedia?.("(pointer: coarse)");
	if (coarse) return coarse.matches;
	return (navigator.maxTouchPoints ?? 0) > 0;
}
