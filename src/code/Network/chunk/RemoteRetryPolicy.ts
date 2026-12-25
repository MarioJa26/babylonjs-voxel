
export const REMOTE_MAX_ATTEMPTS = 3;
export const REMOTE_PARK_SWEEP_MS = 2000;
export const REMOTE_PARK_BASE_MS = 2000;
export const REMOTE_PARK_MAX_MS = 30000;

export function remoteParkDelayMs(tier: number): number {
	return Math.min(REMOTE_PARK_MAX_MS, REMOTE_PARK_BASE_MS << Math.min(tier, 4));
}
