
import { clamp01 } from "../Generation/Caves/CaveCarver";
import { getPRNGBySeed } from "../Generation/NoiseAndParameters/Squirrel13";

export const enum WeatherPhase {
	Clear,

	Raining,
}

const CLEAR_MIN_SEC = 240;
const CLEAR_MAX_SEC = 600;

const RAIN_MIN_SEC = 120;
const RAIN_MAX_SEC = 360;

export const WEATHER_RAMP_SEC = 14;


const DEFAULT_SEED = 0x02f6e2b1;

const PRNG_UNIT_SCALE = 1 / 2147483648;

const INVERSE_WEATHER_RAMP_SEC = 1 / WEATHER_RAMP_SEC;

const CLEAR_DURATION_RANGE_SEC = CLEAR_MAX_SEC - CLEAR_MIN_SEC;
const RAIN_DURATION_RANGE_SEC = RAIN_MAX_SEC - RAIN_MIN_SEC;

export class WeatherCycle {
	public phase: WeatherPhase = WeatherPhase.Clear;

	public intensity = 0;

	public target = 0;

	#phaseTimerSec: number;

	#seed: number;

	#rngCounter = 0;

	public constructor(seed = DEFAULT_SEED) {
		this.#seed = seed >>> 0 || DEFAULT_SEED;
		this.#phaseTimerSec = this.#nextClearDuration();
	}

	public update(dtSec: number): void {
		if (!(dtSec > 0)) {
			return;
		}

		const remaining = this.#phaseTimerSec - dtSec;

		if (remaining <= 0) {
			this.#advancePhase();
		} else {
			this.#phaseTimerSec = remaining;
		}

		const intensity = this.intensity;
		const target = this.target;
		const step = dtSec * INVERSE_WEATHER_RAMP_SEC;

		if (intensity < target) {
			this.intensity = clamp01(intensity + step);
		} else if (intensity > target) {
			this.intensity = clamp01(intensity - step);
		}
	}

	public force(phase: WeatherPhase): void {
		const raining = phase === WeatherPhase.Raining;

		this.phase = phase;
		this.target = raining ? 1 : 0;
		this.#phaseTimerSec = raining
			? this.#nextRainDuration()
			: this.#nextClearDuration();
	}

	#advancePhase(): void {
		if (this.phase === WeatherPhase.Raining) {
			this.phase = WeatherPhase.Clear;
			this.target = 0;
			this.#phaseTimerSec = this.#nextClearDuration();
		} else {
			this.phase = WeatherPhase.Raining;
			this.target = 1;
			this.#phaseTimerSec = this.#nextRainDuration();
		}
	}

	#nextRandom(): number {
		return getPRNGBySeed(this.#rngCounter++, this.#seed) * PRNG_UNIT_SCALE;
	}

	#nextClearDuration(): number {
		return CLEAR_MIN_SEC + this.#nextRandom() * CLEAR_DURATION_RANGE_SEC;
	}

	#nextRainDuration(): number {
		return RAIN_MIN_SEC + this.#nextRandom() * RAIN_DURATION_RANGE_SEC;
	}
}
