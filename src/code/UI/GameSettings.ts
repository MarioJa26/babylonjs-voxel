import {
	DEFAULT_CROSSHAIR_OPTIONS,
	normalizeCrosshairColor,
	normalizeCrosshairId,
	normalizeCrosshairSize,
} from "@/code/Player/Hud/Crosshair/CrosshairOptions";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";

/**
 * Locally persisted game options (localStorage). The main-menu Options screen
 * writes them; the engine applies them once at boot.
 */

export interface GameSettings {
	renderDistance: number;
	verticalRenderDistance: number;
	fov: number;
	mouseSensitivity: number;
	/** Multiplier on window.devicePixelRatio for the render canvas. */
	renderScale: number;
	/** 4x MSAA on the main surface (costly; see SETTING_PARAMS.ENABLE_MSAA). */
	msaaEnabled: boolean;
	/** Master audio volume 0..1 (see AudioManager). */
	masterVolume: number;
	/** Mute all game audio. */
	muted: boolean;
	/** Crosshair texture id, "001".."200" (see CrosshairOptions). */
	crosshairId: string;
	/** Crosshair rendered size in px. */
	crosshairSize: number;
	/** Crosshair tint color as #rrggbb. */
	crosshairColor: string;
	/** Whether the crosshair image is shown at all. */
	crosshairVisible: boolean;
	/** Whether hits flash the hit marker. */
	hitmarkerEnabled: boolean;
	/** First-person held-item walk bob amplitude, 0 (off) .. 1 (full). */
	heldItemBobAmplitude: number;
	/** Overall brightness multiplier, 0.25 (very dark) .. 2.0 (very bright). */
	brightness: number;
}

const STORAGE_KEY = "b102.settings.v1";

const DEFAULTS: GameSettings = {
	renderDistance: SETTING_PARAMS.RENDER_DISTANCE,
	verticalRenderDistance: SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
	fov: SETTING_PARAMS.CAMERA_FOV,
	mouseSensitivity: 0.003,
	renderScale: SETTING_PARAMS.RENDER_SCALE,
	msaaEnabled: SETTING_PARAMS.ENABLE_MSAA,
	masterVolume: 0.8,
	muted: false,
	crosshairId: DEFAULT_CROSSHAIR_OPTIONS.crosshairId,
	crosshairSize: DEFAULT_CROSSHAIR_OPTIONS.crosshairSize,
	crosshairColor: DEFAULT_CROSSHAIR_OPTIONS.crosshairColor,
	crosshairVisible: DEFAULT_CROSSHAIR_OPTIONS.crosshairVisible,
	hitmarkerEnabled: DEFAULT_CROSSHAIR_OPTIONS.hitmarkerEnabled,
	heldItemBobAmplitude: 1,
	brightness: SETTING_PARAMS.BRIGHTNESS,
};

function clamp(v: number, min: number, fallback: number, max: number): number {
	if (!Number.isFinite(v)) return fallback;
	return Math.min(max, Math.max(min, v));
}

export function loadGameSettings(): GameSettings {
	const defaults = { ...DEFAULTS };
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as Partial<GameSettings>;
		return {
			renderDistance: clamp(
				parsed.renderDistance ?? defaults.renderDistance,
				1,
				defaults.renderDistance,
				32,
			),
			verticalRenderDistance: clamp(
				parsed.verticalRenderDistance ?? defaults.verticalRenderDistance,
				1,
				defaults.verticalRenderDistance,
				20,
			),
			fov: clamp(parsed.fov ?? defaults.fov, 50, defaults.fov, 140),
			mouseSensitivity: clamp(
				parsed.mouseSensitivity ?? defaults.mouseSensitivity,
				0.001,
				defaults.mouseSensitivity,
				0.02,
			),
			renderScale: clamp(
				parsed.renderScale ?? defaults.renderScale,
				defaults.renderScale * 0.5,
				defaults.renderScale,
				2,
			),
			msaaEnabled:
				typeof parsed.msaaEnabled === "boolean"
					? parsed.msaaEnabled
					: defaults.msaaEnabled,
			masterVolume: clamp(
				parsed.masterVolume ?? defaults.masterVolume,
				0,
				defaults.masterVolume,
				1,
			),
			muted: typeof parsed.muted === "boolean" ? parsed.muted : defaults.muted,
			crosshairId: normalizeCrosshairId(
				parsed.crosshairId ?? defaults.crosshairId,
			),
			crosshairSize: normalizeCrosshairSize(
				parsed.crosshairSize ?? defaults.crosshairSize,
			),
			crosshairColor: normalizeCrosshairColor(
				parsed.crosshairColor ?? defaults.crosshairColor,
			),
			crosshairVisible:
				typeof parsed.crosshairVisible === "boolean"
					? parsed.crosshairVisible
					: defaults.crosshairVisible,
			hitmarkerEnabled:
				typeof parsed.hitmarkerEnabled === "boolean"
					? parsed.hitmarkerEnabled
					: defaults.hitmarkerEnabled,
			heldItemBobAmplitude: clamp(
				parsed.heldItemBobAmplitude ?? defaults.heldItemBobAmplitude,
				0,
				defaults.heldItemBobAmplitude,
				1,
			),
			brightness: clamp(
				parsed.brightness ?? defaults.brightness,
				0.25,
				defaults.brightness,
				2,
			),
		};
	} catch {
		return defaults;
	}
}

export function saveGameSettings(settings: GameSettings): void {
	localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

/** Push persisted settings into the shared runtime params (pre-boot). */
export function applyGameSettingsToEngine(
	settings: GameSettings,
): GameSettings {
	SETTING_PARAMS.RENDER_DISTANCE = Math.round(settings.renderDistance);
	SETTING_PARAMS.VERTICAL_RENDER_DISTANCE = Math.round(
		settings.verticalRenderDistance,
	);
	SETTING_PARAMS.CAMERA_FOV = Math.round(settings.fov);
	SETTING_PARAMS.RENDER_SCALE = settings.renderScale;
	SETTING_PARAMS.ENABLE_MSAA = settings.msaaEnabled;
	SETTING_PARAMS.BRIGHTNESS = settings.brightness;
	return settings;
}
