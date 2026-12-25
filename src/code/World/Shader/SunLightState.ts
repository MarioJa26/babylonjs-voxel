
import { GLOBAL_VALUES } from "../Settings/GLOBAL_VALUES";

export type SunLightState = {
	x: number;
	y: number;
	z: number;

	intensity: number;
};

const LIGHT_QUANTIZATION_SCALE = 256;
const LIGHT_QUANTIZATION_INVERSE = 1 / LIGHT_QUANTIZATION_SCALE;

function clampUnit(value: number): number {
	return value <= 0 ? 0 : Math.min(value, 1);
}

function quantizeLightingValue(value: number): number {
	return (
		Math.round(value * LIGHT_QUANTIZATION_SCALE) * LIGHT_QUANTIZATION_INVERSE
	);
}

export function computeSunLightState(out: SunLightState): SunLightState {
	const sourceDirection = GLOBAL_VALUES.skyLightDirection;

	const lightY = sourceDirection.y;
	const shaderDirectionY = -lightY;

	const normalizedHorizon = clampUnit((shaderDirectionY + 0.2) * 2.5);

	const inverseHorizon = 1 - normalizedHorizon;
	const verticalBlend =
		inverseHorizon * inverseHorizon * (3 - 2 * inverseHorizon);

	const directionalBlend = 1 - verticalBlend;

	out.x = quantizeLightingValue(-sourceDirection.x * directionalBlend);

	out.y = quantizeLightingValue(-lightY * directionalBlend + verticalBlend);

	out.z = quantizeLightingValue(-sourceDirection.z * directionalBlend);

	out.intensity = quantizeLightingValue(clampUnit((-lightY + 0.1) * 4));

	return out;
}
