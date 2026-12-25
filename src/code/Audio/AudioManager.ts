import { loadGameSettings, saveGameSettings } from "@/code/UI/GameSettings";


const DEFAULT_MASTER_VOLUME = 0.8;
const GAIN_TRANSITION_SECONDS = 0.02;

let sharedCtx: AudioContext | null = null;
let masterGain: GainNode | null = null;

let masterVolume = DEFAULT_MASTER_VOLUME;
let muted = false;
let settingsLoaded = false;

function clamp01(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_MASTER_VOLUME;
	}

	if (value <= 0) return 0;
	if (value >= 1) return 1;

	return value;
}

function loadPersistedAudio(): void {
	if (settingsLoaded) {
		return;
	}

	settingsLoaded = true;

	try {
		const settings = loadGameSettings();

		masterVolume = clamp01(settings.masterVolume);
		muted = Boolean(settings.muted);
	} catch {
	}
}

function persistAudio(): void {
	try {
		if (typeof localStorage === "undefined") {
			return;
		}

		const settings = loadGameSettings();

		settings.masterVolume = masterVolume;
		settings.muted = muted;

		saveGameSettings(settings);
	} catch {
	}
}

function getEffectiveVolume(): number {
	return muted ? 0 : masterVolume;
}

function applyGain(): void {
	const ctx = sharedCtx;
	const gain = masterGain;

	if (!ctx || !gain) {
		return;
	}

	const targetVolume = getEffectiveVolume();
	const gainParam = gain.gain;

	gainParam.cancelScheduledValues(ctx.currentTime);
	gainParam.setTargetAtTime(
		targetVolume,
		ctx.currentTime,
		GAIN_TRANSITION_SECONDS,
	);
}

function ensureContext(): AudioContext | null {
	loadPersistedAudio();

	try {
		if (typeof AudioContext === "undefined") {
			return null;
		}

		if (!sharedCtx) {
			const ctx = new AudioContext();
			const gain = ctx.createGain();

			gain.gain.value = getEffectiveVolume();
			gain.connect(ctx.destination);

			sharedCtx = ctx;
			masterGain = gain;
		}

		const ctx = sharedCtx;

		if (ctx.state === "suspended") {
			void ctx.resume().catch(() => {
			});
		}

		return ctx;
	} catch {
		return null;
	}
}

export function getMasterVolume(): number {
	loadPersistedAudio();
	return masterVolume;
}

export function isMuted(): boolean {
	loadPersistedAudio();
	return muted;
}

export function setMasterVolume(value: number): void {
	loadPersistedAudio();

	const nextVolume = clamp01(value);

	if (nextVolume === masterVolume) {
		return;
	}

	masterVolume = nextVolume;

	applyGain();
	persistAudio();
}

export function setMuted(value: boolean): void {
	loadPersistedAudio();

	const nextMuted = Boolean(value);

	if (nextMuted === muted) {
		return;
	}

	muted = nextMuted;

	applyGain();
	persistAudio();
}

export function applyAudioSettings(settings: {
	masterVolume: number;
	muted: boolean;
}): void {
	settingsLoaded = true;

	const nextVolume = clamp01(settings.masterVolume);
	const nextMuted = Boolean(settings.muted);

	if (nextVolume === masterVolume && nextMuted === muted) {
		return;
	}

	masterVolume = nextVolume;
	muted = nextMuted;

	applyGain();
}

export function getAudioOutput(): GainNode | null {
	loadPersistedAudio();

	if (muted) {
		return null;
	}

	if (!ensureContext()) {
		return null;
	}

	return masterGain;
}

export function makeNoiseBuffer(seconds: number): AudioBuffer | null {
	const ctx = ensureContext();

	if (!ctx) {
		return null;
	}

	try {
		const requestedLength = Math.floor(ctx.sampleRate * seconds);
		const length = Math.max(1, requestedLength);

		const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
		const data = buffer.getChannelData(0);

		for (let i = 0; i < length; i++) {
			data[i] = Math.random() * 2 - 1;
		}

		return buffer;
	} catch {
		return null;
	}
}
