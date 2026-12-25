import { isTouchDevice } from "@/code/Lib/DeviceProfile";
import {
	DEFAULT_CROSSHAIR_OPTIONS,
	normalizeCrosshairColor,
	normalizeCrosshairId,
	normalizeCrosshairSize,
} from "@/code/Player/Hud/Crosshair/CrosshairOptions";
import {
	LOD_OFFSET_KEYS,
	type LodOffsetKey,
	SETTING_PARAMS,
} from "@/code/World/Settings/SETTINGS_PARAMS";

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
	/** Normal-map sampling and reflections for terrain, held blocks and icons. */
	detailedLightingEnabled: boolean;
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
	/** LOD-band offsets (chunks) keyed by SETTING_PARAMS name. */
	lodOffsets: Partial<Record<LodOffsetKey, number>>;
	/** Distant-terrain impostor radius in chunks (applies on next load). */
	distantRenderDistance: number;
	/** Far-tile horizon in chunks; 0 disables the far-tile system. */
	farTileDistance: number;
	/** Radius (blocks) in which factory machines tick and belt items render. */
	machineScanRadius: number;
	/** Radius (blocks) for the 2D item markers above belts; 0 hides them. */
	beltMarkerRadius: number;
}

const STORAGE_KEY = "b102.settings.v1";

/**
 * Lower-cost defaults for phones/tablets, applied only when the player has
 * not saved settings yet (a saved choice always wins). Phones are
 * fragment-bound: halve the render scale, stream fewer chunks, shorten the
 * far horizon and drop the normal-map/reflection pass.
 */
const TOUCH_DEFAULTS: Partial<GameSettings> = {
	renderScale: 0.5,
	renderDistance: 2,
	verticalRenderDistance: 3,
	detailedLightingEnabled: false,
	distantRenderDistance: 64,
	// Far tiles are the dominant view-distance cost; 0 disables them.
	farTileDistance: 0,
	// Only LOD0/LOD1: bands 2..5 get a zero offset. Rules match
	// innermost-first, so the LOD1 ring always wins before them and the
	// outer bands never match - chunk creation stops at the LOD1 edge.
	lodOffsets: {
		LOD_2_OFFSET: 0,
		LOD_3_OFFSET: 0,
		LOD_4_OFFSET: 0,
		LOD_5_OFFSET: 0,
		LOD_VERTICAL_2_OFFSET: 0,
		LOD_VERTICAL_3_OFFSET: 0,
		LOD_VERTICAL_4_OFFSET: 0,
		LOD_VERTICAL_5_OFFSET: 0,
	},
};

const DEFAULTS: GameSettings = {
	renderDistance: SETTING_PARAMS.RENDER_DISTANCE,
	verticalRenderDistance: SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
	fov: SETTING_PARAMS.CAMERA_FOV,
	mouseSensitivity: 0.003,
	renderScale: SETTING_PARAMS.RENDER_SCALE,
	msaaEnabled: SETTING_PARAMS.ENABLE_MSAA,
	detailedLightingEnabled: SETTING_PARAMS.ENABLE_DETAILED_LIGHTING,
	masterVolume: 0.8,
	muted: false,
	crosshairId: DEFAULT_CROSSHAIR_OPTIONS.crosshairId,
	crosshairSize: DEFAULT_CROSSHAIR_OPTIONS.crosshairSize,
	crosshairColor: DEFAULT_CROSSHAIR_OPTIONS.crosshairColor,
	crosshairVisible: DEFAULT_CROSSHAIR_OPTIONS.crosshairVisible,
	hitmarkerEnabled: DEFAULT_CROSSHAIR_OPTIONS.hitmarkerEnabled,
	heldItemBobAmplitude: 0.5,
	brightness: SETTING_PARAMS.BRIGHTNESS,
	lodOffsets: {},
	distantRenderDistance: SETTING_PARAMS.DISTANT_RENDER_DISTANCE,
	farTileDistance: SETTING_PARAMS.FAR_TILE_DISTANCE,
	machineScanRadius: SETTING_PARAMS.MACHINE_SCAN_RADIUS,
	beltMarkerRadius: SETTING_PARAMS.BELT_MARKER_RADIUS,
};

function clamp(v: number, min: number, fallback: number, max: number): number {
	if (!Number.isFinite(v)) return fallback;
	return Math.min(max, Math.max(min, v));
}

/** Validate persisted LOD offsets against the known keys and a sane range. */
function loadLodOffsets(
	raw: Partial<Record<LodOffsetKey, number>> | undefined,
): Partial<Record<LodOffsetKey, number>> {
	const offsets: Partial<Record<LodOffsetKey, number>> = {};
	if (!raw || typeof raw !== "object") return offsets;
	for (const key of LOD_OFFSET_KEYS) {
		const value = raw[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			offsets[key] = clamp(value, 0, SETTING_PARAMS[key], 64);
		}
	}
	return offsets;
}

export function loadGameSettings(): GameSettings {
	const defaults: GameSettings = {
		...DEFAULTS,
		...(isTouchDevice() ? TOUCH_DEFAULTS : {}),
	};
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
			detailedLightingEnabled:
				typeof parsed.detailedLightingEnabled === "boolean"
					? parsed.detailedLightingEnabled
					: defaults.detailedLightingEnabled,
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
			lodOffsets: {
				...defaults.lodOffsets,
				...loadLodOffsets(parsed.lodOffsets),
			},
			distantRenderDistance: clamp(
				parsed.distantRenderDistance ?? defaults.distantRenderDistance,
				32,
				defaults.distantRenderDistance,
				256,
			),
			farTileDistance: clamp(
				parsed.farTileDistance ?? defaults.farTileDistance,
				0,
				defaults.farTileDistance,
				512,
			),
			machineScanRadius: clamp(
				parsed.machineScanRadius ?? defaults.machineScanRadius,
				8,
				defaults.machineScanRadius,
				128,
			),
			beltMarkerRadius: clamp(
				parsed.beltMarkerRadius ?? defaults.beltMarkerRadius,
				0,
				defaults.beltMarkerRadius,
				128,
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
	SETTING_PARAMS.ENABLE_DETAILED_LIGHTING = settings.detailedLightingEnabled;
	SETTING_PARAMS.BRIGHTNESS = settings.brightness;
	SETTING_PARAMS.DISTANT_RENDER_DISTANCE = Math.round(
		settings.distantRenderDistance,
	);
	SETTING_PARAMS.FAR_TILE_DISTANCE = Math.round(settings.farTileDistance);
	SETTING_PARAMS.MACHINE_SCAN_RADIUS = Math.round(settings.machineScanRadius);
	SETTING_PARAMS.BELT_MARKER_RADIUS = Math.round(settings.beltMarkerRadius);
	for (const key of LOD_OFFSET_KEYS) {
		const value = settings.lodOffsets[key];
		if (value !== undefined) SETTING_PARAMS[key] = value;
	}
	return settings;
}
