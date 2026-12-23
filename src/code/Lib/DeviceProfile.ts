/**
 * Device capability probes used to pick sensible defaults (touch controls,
 * debug panel, graphics quality). Detection is cheap and side-effect free:
 * callers use it to choose defaults, never to gate gameplay.
 */

/**
 * True when the primary pointer is touch - phones and tablets. A touch
 * laptop with a mouse reports a fine pointer and stays in desktop mode on
 * purpose, so the touch overlay only appears where it is the only input.
 */
export function isTouchDevice(): boolean {
	if (typeof window === "undefined") return false;
	const coarse = window.matchMedia?.("(pointer: coarse)");
	if (coarse) return coarse.matches;
	return (navigator.maxTouchPoints ?? 0) > 0;
}
