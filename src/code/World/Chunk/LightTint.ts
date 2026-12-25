
import { GLOBAL_VALUES } from "@/code/World/Settings/GLOBAL_VALUES";

const LIGHT_NORMALIZE_MUL = 1 / 15;
const SKY_LIGHT_COLOR = [0.8, 0.8, 0.8] as const;
const BLOCK_LIGHT_COLOR = [0.9, 0.6, 0.2] as const;
const MIN_TINT = 0.3;
const WET_DIFFUSE_DARKENING = 0.35;

export function packedLightToTint(
	packedLight: number,
	out: [number, number, number],
	wetness = 0,
): [number, number, number] {
	const skyLight = ((packedLight >> 4) & 0xf) * LIGHT_NORMALIZE_MUL;
	const blockLight = (packedLight & 0xf) * LIGHT_NORMALIZE_MUL;

	const sunElevation = -GLOBAL_VALUES.skyLightDirection.y + 0.1;
	const sunLightIntensity = Math.min(1, Math.max(0, sunElevation * 4));
	const skyScale = sunLightIntensity + 0.3;

	const skyR = skyLight * SKY_LIGHT_COLOR[0] * skyScale;
	const skyG = skyLight * SKY_LIGHT_COLOR[1] * skyScale;
	const skyB = skyLight * SKY_LIGHT_COLOR[2] * skyScale;

	const blockR = blockLight * BLOCK_LIGHT_COLOR[0];
	const blockG = blockLight * BLOCK_LIGHT_COLOR[1];
	const blockB = blockLight * BLOCK_LIGHT_COLOR[2];

	const wetScale = 1 - wetness * WET_DIFFUSE_DARKENING;

	out[0] = Math.min(1, Math.max(MIN_TINT, skyR + blockR)) * wetScale;
	out[1] = Math.min(1, Math.max(MIN_TINT, skyG + blockG)) * wetScale;
	out[2] = Math.min(1, Math.max(MIN_TINT, skyB + blockB)) * wetScale;
	return out;
}
