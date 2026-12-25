
export const RAIN_NOISE_SECONDS = 6;

export const RAIN_CROSSFADE_SECONDS = 0.25;

export const RAIN_RAMP_SECONDS = 0.12;

export const RAIN_BODY_GAIN = 0.3;

export const RAIN_HISS_GAIN = 0.34;

export const RAIN_PATTER_GAIN = 0.085;

export const RAIN_BODY_FREQ = 520;

export const RAIN_HISS_FREQ = 1600;

export const RAIN_PATTER_FREQ = 3000;

export const RAIN_OPEN_CUTOFF = 20000;

export const RAIN_MUFFLED_CUTOFF = 480;

export const RAIN_OPEN_BUS_GAIN = 1;

export const RAIN_MUFFLED_BUS_GAIN = 0.55;

export const UNDERWATER_EXPOSURE = 0.2;


const SKY_LIGHT_MAX = 15;
const INVERSE_SKY_LIGHT_MAX = 1 / SKY_LIGHT_MAX;

const BUS_GAIN_RANGE = RAIN_OPEN_BUS_GAIN - RAIN_MUFFLED_BUS_GAIN;

const CUTOFF_LOG_RANGE = Math.log(RAIN_OPEN_CUTOFF / RAIN_MUFFLED_CUTOFF);

function clamp01(value: number): number {
	if (!(value > 0)) return 0;
	if (value >= 1) return 1;
	return value;
}

export interface RainAudioMix {
	bodyGain: number;

	hissGain: number;

	patterGain: number;

	exposureGain: number;

	cutoff: number;
}

export function computeRainMix(
	intensity: number,
	exposure: number,
): RainAudioMix {
	const rain = clamp01(intensity);
	const open = clamp01(exposure);

	const rainSquared = rain * rain;

	const bodyGain = rainSquared * RAIN_BODY_GAIN;
	const hissGain = rain * RAIN_HISS_GAIN;

	const patterGain = rainSquared * RAIN_PATTER_GAIN;

	const cutoff = RAIN_MUFFLED_CUTOFF * Math.exp(CUTOFF_LOG_RANGE * open);

	const exposureGain = open * (RAIN_MUFFLED_BUS_GAIN + BUS_GAIN_RANGE * open);

	return {
		bodyGain,
		hissGain,
		patterGain,
		exposureGain,
		cutoff,
	};
}

export function rainExposureForSkyLight(
	skyLight: number,
	underwater: boolean,
): number {
	if (underwater) {
		return UNDERWATER_EXPOSURE;
	}

	if (!(skyLight > 0)) {
		return 0;
	}

	if (skyLight >= SKY_LIGHT_MAX) {
		return 1;
	}

	return skyLight * INVERSE_SKY_LIGHT_MAX;
}
