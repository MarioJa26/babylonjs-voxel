/**
 * Secure-container layout: pure data so it can be tested without the DOM.
 *
 * The secure container holds items that survive death. Its slots use
 * addresses disjoint from both the inventory grid (rows 0..9) and the
 * equipment slots (rows 100..130), so `#deleteItemNoNotify` can never clear
 * the wrong slot.
 */

/** Total slots built; slots above the level allowance stay locked. */
export const SECURE_SLOT_COUNT = 4;

/** First grid row for secure addresses (grid 0..99, equipment 100..130). */
export const SECURE_ROW_BASE = 200;

/** Level at which the 3rd and 4th slots unlock. */
export const SECURE_SLOT_LEVELS = [15, 30] as const;

/** 2 slots, a 3rd at level 15, a 4th at 30. */
export function secureSlotCountForLevel(level: number): number {
	const safe = Number.isFinite(level) ? Math.max(0, Math.floor(level)) : 0;
	let count = 2;
	for (const threshold of SECURE_SLOT_LEVELS) {
		if (safe >= threshold) count++;
	}
	return count;
}
