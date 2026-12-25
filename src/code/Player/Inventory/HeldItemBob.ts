import {
	type GameSettings,
	loadGameSettings,
	saveGameSettings,
} from "@/code/UI/GameSettings";


const DEFAULT_AMPLITUDE = 0.5;

const BOB_FORWARD = 0.05;

const BOB_VERTICAL = 0.025;

const BOB_HORIZONTAL = 0.02;

const BOB_PITCH = 0.13;

const BOB_YAW = 0.05;

export const HELD_ITEM_BOB_SPEED_CAP = 5;

const TWO_PI = Math.PI * 2;

export function advanceHeldItemBobPhase(
	phase: number,
	speed: number,
	dt: number,
	strideFactor: number,
): number {
	const cappedSpeed = Math.min(Math.max(speed, 0), HELD_ITEM_BOB_SPEED_CAP);

	const next = phase + cappedSpeed * dt * strideFactor;

	const wrapped = next % TWO_PI;

	return wrapped < 0 ? wrapped + TWO_PI : wrapped;
}

export interface HeldItemBobOffset {
	x: number;
	y: number;
	forward: number;
	pitch: number;
	yaw: number;
}

let runtimeAmplitude = DEFAULT_AMPLITUDE;
let settingsLoaded = false;

function clamp01(value: number, fallback: number): number {
	if (!Number.isFinite(value)) {
		return fallback;
	}

	if (value <= 0) {
		return 0;
	}

	if (value >= 1) {
		return 1;
	}

	return value;
}

function loadPersistedAmplitude(): void {
	if (settingsLoaded) {
		return;
	}

	settingsLoaded = true;

	try {
		runtimeAmplitude = clamp01(
			loadGameSettings().heldItemBobAmplitude,
			DEFAULT_AMPLITUDE,
		);
	} catch {
	}
}

export function getHeldItemBobAmplitude(): number {
	loadPersistedAmplitude();

	return runtimeAmplitude;
}

export function applyHeldItemBobSettings(settings: GameSettings): void {
	settingsLoaded = true;

	runtimeAmplitude = clamp01(settings.heldItemBobAmplitude, DEFAULT_AMPLITUDE);
}

export function setHeldItemBobAmplitude(value: number): void {
	const amplitude = clamp01(value, DEFAULT_AMPLITUDE);

	settingsLoaded = true;
	runtimeAmplitude = amplitude;

	try {
		const settings = loadGameSettings();

		settings.heldItemBobAmplitude = amplitude;

		saveGameSettings(settings);
	} catch {
	}
}

export function computeHeldItemBob(
	phase: number,
	walkAmplitude: number,
	scale: number,
	out: HeldItemBobOffset,
): HeldItemBobOffset {
	const amplitude =
		Number.isFinite(walkAmplitude) && walkAmplitude > 0
			? walkAmplitude >= 1
				? 1
				: walkAmplitude
			: 0;

	const effectScale =
		Number.isFinite(scale) && scale > 0 ? (scale >= 1 ? 1 : scale) : 0;

	const amount = amplitude * effectScale;

	if (amount === 0) {
		out.x = 0;
		out.y = 0;
		out.forward = 0;
		out.pitch = 0;
		out.yaw = 0;
		return out;
	}

	const swing = Math.sin(phase);
	const drift = Math.cos(phase);
	const scaledSwing = swing * amount;
	const scaledDrift = drift * amount;

	out.x = scaledDrift * BOB_HORIZONTAL;
	out.y = swing * drift * amount * BOB_VERTICAL * 2;
	out.forward = scaledSwing * BOB_FORWARD;
	out.pitch = scaledSwing * BOB_PITCH;
	out.yaw = scaledDrift * BOB_YAW;

	return out;
}
