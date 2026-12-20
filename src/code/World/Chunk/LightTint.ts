/**
 * Render tint for a packed voxel light value (sky light in the high nibble,
 * block light in the low nibble, as returned by `getLightByWorldCoords`).
 *
 * Shared by dropped items and belt item markers so every world-space sprite
 * darkens with its block instead of glowing at full brightness in caves.
 */

import { GLOBAL_VALUES } from "@/code/World/Settings/GLOBAL_VALUES";

/** 4-bit light levels normalize to 0..1. */
const LIGHT_NORMALIZE_MUL = 1 / 15;
const SKY_LIGHT_COLOR = [0.8, 0.8, 0.8] as const;
const BLOCK_LIGHT_COLOR = [0.9, 0.6, 0.2] as const;
/** Darkest a sprite can get: keeps items readable in unlit caves. */
const MIN_TINT = 0.3;

/**
 * Convert a packed light value into an RGB tint, written into `out`.
 *
 * Sky light is scaled by the sun elevation (dimmer at night, warm block light
 * unaffected); `out` is reused by callers to avoid per-frame allocations.
 */
export function packedLightToTint(
	packedLight: number,
	out: [number, number, number],
): [number, number, number] {
	const skyLight = ((packedLight >> 4) & 0xf) * LIGHT_NORMALIZE_MUL;
	const blockLight = (packedLight & 0xf) * LIGHT_NORMALIZE_MUL;

	// The sun only scales sky light; block light is constant.
	const sunElevation = -GLOBAL_VALUES.skyLightDirection.y + 0.1;
	const sunLightIntensity = Math.min(1, Math.max(0, sunElevation * 4));
	const skyScale = sunLightIntensity + 0.3;

	const skyR = skyLight * SKY_LIGHT_COLOR[0] * skyScale;
	const skyG = skyLight * SKY_LIGHT_COLOR[1] * skyScale;
	const skyB = skyLight * SKY_LIGHT_COLOR[2] * skyScale;

	const blockR = blockLight * BLOCK_LIGHT_COLOR[0];
	const blockG = blockLight * BLOCK_LIGHT_COLOR[1];
	const blockB = blockLight * BLOCK_LIGHT_COLOR[2];

	out[0] = Math.min(1, Math.max(MIN_TINT, skyR + blockR));
	out[1] = Math.min(1, Math.max(MIN_TINT, skyG + blockG));
	out[2] = Math.min(1, Math.max(MIN_TINT, skyB + blockB));
	return out;
}
