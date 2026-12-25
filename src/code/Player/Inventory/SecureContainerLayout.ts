
export const SECURE_SLOT_COUNT = 4;

export const SECURE_ROW_BASE = 200;

export const SECURE_SLOT_LEVELS = [15, 30] as const;

export function secureSlotCountForLevel(level: number): number {
	const safe = Number.isFinite(level) ? Math.max(0, Math.floor(level)) : 0;
	let count = 2;
	for (const threshold of SECURE_SLOT_LEVELS) {
		if (safe >= threshold) count++;
	}
	return count;
}
