
export const enum VisibilityTier {
	Near,
	Medium,
	Far,
	Invisible,
}

export interface VisibilityRecord {
	distanceSq: number;
	tier: VisibilityTier;
	visible: boolean;
	updateDivisor: number;
	allowFullEffects: boolean;
	allowDebrisCollision: boolean;
}

const NEAR_DIST_SQ = 48 * 48;
const MEDIUM_DIST_SQ = 96 * 96;
const FAR_DIST_SQ = 192 * 192;

const HYSTERESIS_SQ = 4 * 4;

const DIVISORS = [1, 2, 4, 0] as const;

export function classifyVisibility(
	distanceSq: number,
	previous: VisibilityTier = VisibilityTier.Invisible,
): VisibilityRecord {
	const tier = resolveTier(distanceSq, previous);

	return {
		distanceSq,
		tier,
		visible: tier !== VisibilityTier.Invisible,
		updateDivisor: DIVISORS[tier],
		allowFullEffects: distanceSq < NEAR_DIST_SQ,
		allowDebrisCollision: distanceSq < MEDIUM_DIST_SQ,
	};
}

function resolveTier(
	distanceSq: number,
	previous: VisibilityTier,
): VisibilityTier {
	if (distanceSq < NEAR_DIST_SQ) return VisibilityTier.Near;
	if (distanceSq < MEDIUM_DIST_SQ) return VisibilityTier.Medium;

	if (previous === VisibilityTier.Far) {
		if (distanceSq < FAR_DIST_SQ + HYSTERESIS_SQ) return VisibilityTier.Far;
	} else if (distanceSq < FAR_DIST_SQ) {
		return VisibilityTier.Far;
	}

	return VisibilityTier.Invisible;
}

export function tierIntervalMs(
	baseIntervalMs: number,
	record: VisibilityRecord,
): number {
	return record.updateDivisor === 0
		? Number.POSITIVE_INFINITY
		: baseIntervalMs * record.updateDivisor;
}

export function tierElapsedMs(
	baseIntervalMs: number,
	record: VisibilityRecord,
	lastMs: number,
	nowMs: number,
): number {
	const interval = tierIntervalMs(baseIntervalMs, record);
	return interval === Number.POSITIVE_INFINITY
		? Number.POSITIVE_INFINITY
		: nowMs - lastMs;
}
