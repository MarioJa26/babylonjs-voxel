import type { ExplosionData } from "@/code/Network/protocol/messages";

let lastSeenId = 0;

const U32_HALF_RANGE = 0x80000000;

const DISTANT_RANGE = 96;
const OFFSCREEN_RANGE = 256;

const DISTANT_RANGE_SQUARED = DISTANT_RANGE * DISTANT_RANGE;

const OFFSCREEN_RANGE_SQUARED = OFFSCREEN_RANGE * OFFSCREEN_RANGE;

const VISUAL_SEED_SCALE = 16;
const HASH_X = 73856093;
const HASH_Y = 19349663;
const HASH_Z = 83492791;

export function claimExplosionEvent(id: number): boolean {
	const normalizedId = id >>> 0;

	if (normalizedId === 0) {
		return true;
	}

	const previousId = lastSeenId;

	if (previousId === 0) {
		lastSeenId = normalizedId;
		return true;
	}

	if (!isNewer(normalizedId, previousId)) {
		return false;
	}

	lastSeenId = normalizedId;
	return true;
}

function isNewer(a: number, b: number): boolean {
	const delta = (a - b) >>> 0;

	return delta !== 0 && delta < U32_HALF_RANGE;
}

export function resetExplosionDedup(): void {
	lastSeenId = 0;
}

export function explosionVisualSeed(data: ExplosionData): number {
	const providedSeed = data.seed;

	if (providedSeed !== undefined && providedSeed !== 0) {
		return providedSeed >>> 0;
	}

	const x = Math.round(data.x * VISUAL_SEED_SCALE);
	const y = Math.round(data.y * VISUAL_SEED_SCALE);
	const z = Math.round(data.z * VISUAL_SEED_SCALE);

	return (
		(Math.imul(x, HASH_X) ^ Math.imul(y, HASH_Y) ^ Math.imul(z, HASH_Z)) >>> 0
	);
}

export const enum ExplosionVisualTier {
	Near,

	Distant,

	Offscreen,
}

export function explosionVisualTier(distanceSq: number): ExplosionVisualTier {
	if (distanceSq > OFFSCREEN_RANGE_SQUARED) {
		return ExplosionVisualTier.Offscreen;
	}

	if (distanceSq > DISTANT_RANGE_SQUARED) {
		return ExplosionVisualTier.Distant;
	}

	return ExplosionVisualTier.Near;
}
