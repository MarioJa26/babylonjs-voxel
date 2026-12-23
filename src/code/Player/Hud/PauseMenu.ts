import {
	getMasterVolume,
	isMuted,
	setMasterVolume,
	setMuted,
} from "@/code/Audio/AudioManager";
import { resizeEngine } from "@/code/Engine";
import { worldToChunkCoord } from "@/code/Lib/VoxelMath";
import { Map1 } from "@/code/Maps/Map1";
import {
	getHeldItemBobAmplitude,
	setHeldItemBobAmplitude,
} from "@/code/Player/Inventory/HeldItemBob";
import { refreshHeldItemLightingMaterials } from "@/code/Player/Inventory/HeldItemView";
import {
	type GameSettings,
	loadGameSettings,
	saveGameSettings,
} from "@/code/UI/GameSettings";
import { createSettingsTabs } from "@/code/UI/SettingsTabs";
import {
	type LodOffsetKey,
	SETTING_PARAMS,
} from "@/code/World/Settings/SETTINGS_PARAMS";
import {
	flushChunkBoundEntities,
	updateChunksAround,
} from "../../World/Chunk/ChunkLoadingSystem";
import { setDetailedLightingEnabled } from "../../World/Chunk/Meshing/ChunkMesher";
import { WorldStorage } from "../../World/Core/WorldStorage";
import type { Player } from "../Player";
import type { Crosshair } from "./Crosshair/Crosshair";
import {
	CROSSHAIR_MAX_SIZE,
	CROSSHAIR_MIN_SIZE,
	createCrosshairCollapsible,
	createCrosshairGrid,
	createCrosshairPreview,
	createCrosshairSwatches,
	ensureCrosshairOptionStyles,
	normalizeCrosshairColor,
	normalizeCrosshairId,
	normalizeCrosshairSize,
} from "./Crosshair/CrosshairOptions";

interface SliderOptions {
	readonly label: string;
	readonly min: number;
	readonly max: number;
	readonly initialValue: number;
	readonly format: (value: number) => string;
	readonly onInput: (value: number) => void;
	readonly step?: number;
	/**
	 * Apply onInput when the drag ends instead of on every input event.
	 * Used by settings that rebuild chunk rings / far-tile ladders.
	 */
	readonly commitOnly?: boolean;
}

interface ToggleOptions {
	readonly label: string;
	readonly initialValue: boolean;
	readonly onInput: (value: boolean) => void;
}

const LOD_SLIDERS: ReadonlyArray<{
	readonly key: LodOffsetKey;
	readonly label: string;
	readonly min: number;
	readonly max: number;
}> = [
	{ key: "LOD_0_OFFSET", label: "LOD 0 Offset", min: 0, max: 24 },
	{ key: "LOD_1_OFFSET", label: "LOD 1 Offset", min: 0, max: 24 },
	{ key: "LOD_2_OFFSET", label: "LOD 2 Offset", min: 0, max: 24 },
	{ key: "LOD_3_OFFSET", label: "LOD 3 Offset", min: 0, max: 24 },
	{ key: "LOD_4_OFFSET", label: "LOD 4 Offset", min: 0, max: 24 },
	{ key: "LOD_5_OFFSET", label: "LOD 5 Offset", min: 0, max: 24 },
	{
		key: "LOD_VERTICAL_0_OFFSET",
		label: "LOD V0 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_VERTICAL_1_OFFSET",
		label: "LOD V1 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_VERTICAL_2_OFFSET",
		label: "LOD V2 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_VERTICAL_3_OFFSET",
		label: "LOD V3 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_VERTICAL_4_OFFSET",
		label: "LOD V4 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_VERTICAL_5_OFFSET",
		label: "LOD V5 Offset",
		min: 0,
		max: 16,
	},
	{
		key: "LOD_PRECOMPUTE_HORIZONTAL_OFFSET",
		label: "Precompute H Offset",
		min: 0,
		max: 24,
	},
	{
		key: "LOD_PRECOMPUTE_VERTICAL_OFFSET",
		label: "Precompute V Offset",
		min: 0,
		max: 12,
	},
	{
		key: "CAVE_VERTICAL_RENDER_DISTANCE",
		label: "Cave Vertical Dist",
		min: 0,
		max: 10,
	},
];

export class PauseMenu {
	private static nextSliderId = 0;

	private readonly menuContainer: HTMLDivElement;
	private readonly mainButtonsContainer: HTMLDivElement;
	private readonly settingsContainer: HTMLDivElement;
	private readonly onResume: () => void;
	private readonly player: Player;

	private resumeButton!: HTMLButtonElement;
	private saveButton!: HTMLButtonElement;
	private titleElement!: HTMLHeadingElement;
	private mainMenuButton!: HTMLButtonElement;

	private onLeaveServer: (() => void) | null = null;
	private savePromise: Promise<void> | null = null;
	private saveResetTimer: ReturnType<typeof setTimeout> | null = null;
	private chunkUpdateFrame: number | null = null;
	private disposed = false;

	constructor(onResume: () => void, player: Player) {
		this.onResume = onResume;
		this.player = player;

		this.menuContainer = document.createElement("div");
		this.menuContainer.id = "pauseMenuContainer";

		this.titleElement = document.createElement("h1");
		this.titleElement.textContent = "Paused";
		this.menuContainer.appendChild(this.titleElement);

		this.mainButtonsContainer = this.createMainButtons();
		this.settingsContainer = this.createSettingsPanel();

		this.menuContainer.append(
			this.mainButtonsContainer,
			this.settingsContainer,
		);

		document.body.appendChild(this.menuContainer);
		this.hide();
	}

	public setLeaveServerCallback(callback: () => void): void {
		this.onLeaveServer = callback;
	}

	public show(isMultiplayer = false): void {
		this.titleElement.textContent = isMultiplayer ? "Game Menu" : "Paused";

		this.resumeButton.textContent = isMultiplayer ? "Resume" : "Resume Game";

		this.saveButton.style.display = isMultiplayer ? "none" : "";

		this.mainMenuButton.textContent = isMultiplayer
			? "Leave Server"
			: "Main Menu";

		this.showSettings(false);
		this.menuContainer.style.display = "flex";
	}

	public hide(): void {
		this.menuContainer.style.display = "none";
		this.showSettings(false);
	}

	public dispose(): void {
		if (this.disposed) {
			return;
		}

		this.disposed = true;

		if (this.saveResetTimer !== null) {
			clearTimeout(this.saveResetTimer);
			this.saveResetTimer = null;
		}

		if (this.chunkUpdateFrame !== null) {
			cancelAnimationFrame(this.chunkUpdateFrame);
			this.chunkUpdateFrame = null;
		}

		this.menuContainer.remove();
	}

	private createMainButtons(): HTMLDivElement {
		const container = document.createElement("div");
		container.id = "mainButtonsContainer";
		container.style.display = "flex";
		container.style.flexDirection = "column";
		container.style.alignItems = "center";
		container.style.gap = "15px";

		this.resumeButton = document.createElement("button");
		this.resumeButton.textContent = "Resume";
		this.resumeButton.addEventListener("click", this.handleResume);

		this.saveButton = document.createElement("button");
		this.saveButton.textContent = "Save Game";
		this.saveButton.addEventListener("click", this.handleSave);

		const settingsButton = document.createElement("button");
		settingsButton.textContent = "Settings";
		settingsButton.addEventListener("click", this.handleShowSettings);

		this.mainMenuButton = document.createElement("button");
		this.mainMenuButton.textContent = "Main Menu";
		this.mainMenuButton.addEventListener("click", this.handleMainMenu);

		container.append(
			this.resumeButton,
			this.saveButton,
			settingsButton,
			this.mainMenuButton,
		);

		return container;
	}

	private readonly handleResume = (): void => {
		this.onResume();
	};

	private readonly handleShowSettings = (): void => {
		this.showSettings(true);
	};

	private readonly handleSave = (): void => {
		void this.saveWithFeedback();
	};

	private readonly handleMainMenu = (): void => {
		if (this.mainMenuButton.disabled) {
			return;
		}

		this.mainMenuButton.disabled = true;

		if (this.onLeaveServer !== null) {
			try {
				this.onLeaveServer();
			} finally {
				this.mainMenuButton.disabled = false;
			}

			return;
		}

		void this.saveAll()
			.catch((error: unknown) => {
				console.error("Save before leaving failed", error);
			})
			.finally(() => {
				window.location.assign("/");
			});
	};

	/**
	 * Deduplicates concurrent saves. A Save Game click and a Main Menu click
	 * cannot start two full world flushes at the same time.
	 */
	private saveAll(): Promise<void> {
		if (this.savePromise !== null) {
			return this.savePromise;
		}

		this.savePromise = (async () => {
			await WorldStorage.saveAllModifiedChunks();
			await flushChunkBoundEntities();
		})().finally(() => {
			this.savePromise = null;
		});

		return this.savePromise;
	}

	private async saveWithFeedback(): Promise<void> {
		if (this.saveResetTimer !== null) {
			clearTimeout(this.saveResetTimer);
			this.saveResetTimer = null;
		}

		this.saveButton.textContent = "Saving...";
		this.saveButton.disabled = true;

		try {
			await this.saveAll();

			if (!this.disposed) {
				this.saveButton.textContent = "Saved!";
			}
		} catch (error: unknown) {
			console.error("Save failed", error);

			if (!this.disposed) {
				this.saveButton.textContent = "Error!";
			}
		}

		if (this.disposed) {
			return;
		}

		this.saveResetTimer = setTimeout(() => {
			this.saveResetTimer = null;

			if (this.disposed) {
				return;
			}

			this.saveButton.textContent = "Save Game";
			this.saveButton.disabled = false;
		}, 1000);
	}

	private persistSetting<K extends keyof GameSettings>(
		key: K,
		value: GameSettings[K],
	): void {
		const settings = loadGameSettings();
		settings[key] = value;
		saveGameSettings(settings);
	}

	/** Persist one LOD-band offset so it survives a reload. */
	private persistLodOffset(key: LodOffsetKey, value: number): void {
		const settings = loadGameSettings();
		settings.lodOffsets = { ...settings.lodOffsets, [key]: value };
		saveGameSettings(settings);
	}

	private createSettingsPanel(): HTMLDivElement {
		const container = document.createElement("div");
		container.id = "settingsContainer";
		container.style.display = "none";

		const tabs = createSettingsTabs([
			{ id: "player", label: "Player" },
			{ id: "graphics", label: "Graphics" },
			{ id: "audio", label: "Audio" },
			{ id: "crosshair", label: "Crosshair" },
			{ id: "world", label: "World" },
		]);
		container.appendChild(tabs.element);

		const worldPanel = tabs.panel("world");
		this.createSlider(worldPanel, {
			label: "Time Scale",
			min: 0,
			max: 200,
			initialValue: Map1.timeScale * 10,
			format: (value) => `x${(value / 10).toFixed(1)}`,
			onInput: (value) => {
				Map1.timeScale = value / 10;
			},
		});

		const playerPanel = tabs.panel("player");
		this.createSlider(playerPanel, {
			label: "Mouse Sensitivity",
			min: 1,
			max: 15,
			initialValue: this.player.playerCamera.mouseSensitivity * 1000,
			format: (value) => (value / 1000).toFixed(3),
			onInput: (value) => {
				const sensitivity = value / 1000;
				this.player.playerCamera.mouseSensitivity = sensitivity;
				this.persistSetting("mouseSensitivity", sensitivity);
			},
		});

		this.createSlider(playerPanel, {
			label: "Field of View (FOV)",
			min: 50,
			max: 140,
			initialValue: this.player.playerCamera.playerCamera.fov * (180 / Math.PI),
			format: (value) => `${value}°`,
			onInput: (value) => {
				this.player.playerCamera.fov = value;
				this.persistSetting("fov", value);
			},
		});

		this.createSlider(playerPanel, {
			label: "Held Item Bob",
			min: 0,
			max: 100,
			initialValue: Math.round(getHeldItemBobAmplitude() * 100),
			format: (value) => `${value}%`,
			onInput: (value) => {
				setHeldItemBobAmplitude(value / 100);
			},
		});

		tabs.panel("crosshair").appendChild(this.createCrosshairSection());

		const audioPanel = tabs.panel("audio");
		this.createSlider(audioPanel, {
			label: "Master Volume",
			min: 0,
			max: 100,
			initialValue: Math.round(getMasterVolume() * 100),
			format: (value) => `${value}%`,
			onInput: (value) => {
				setMasterVolume(value / 100);
			},
		});

		this.createToggle(audioPanel, {
			label: "Mute Audio",
			initialValue: isMuted(),
			onInput: (value) => {
				setMuted(value);
			},
		});

		const graphicsPanel = tabs.panel("graphics");
		this.createSlider(graphicsPanel, {
			label: "Brightness",
			min: 25,
			max: 200,
			step: 5,
			initialValue: Math.round(SETTING_PARAMS.BRIGHTNESS * 100),
			format: (value) => `${value}%`,
			onInput: (value) => {
				const brightness = value / 100;
				SETTING_PARAMS.BRIGHTNESS = brightness;
				this.persistSetting("brightness", brightness);
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Render Distance",
			min: 1,
			max: 32,
			initialValue: SETTING_PARAMS.RENDER_DISTANCE,
			format: (value) => `${value} chunks`,
			onInput: (value) => {
				SETTING_PARAMS.RENDER_DISTANCE = value;
				this.persistSetting("renderDistance", value);
				this.scheduleChunkUpdate();
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Vertical Render Distance",
			min: 1,
			max: 20,
			initialValue: SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
			format: (value) => `${value} chunks`,
			onInput: (value) => {
				SETTING_PARAMS.VERTICAL_RENDER_DISTANCE = value;
				this.persistSetting("verticalRenderDistance", value);
				this.scheduleChunkUpdate();
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Render Scale",
			min: 50,
			max: 200,
			step: 5,
			initialValue: Math.round(SETTING_PARAMS.RENDER_SCALE * 100),
			format: (value) => `${value}%`,
			onInput: (value) => {
				const scale = value / 100;
				SETTING_PARAMS.RENDER_SCALE = scale;
				const engine = Map1.engine;
				if (engine) {
					const dpr =
						typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
					// maxDevicePixelRatio is mutable at runtime; the surface
					// (and every surface-sized target) follows the resize.
					engine.maxDevicePixelRatio = dpr * scale;
					resizeEngine(engine);
				}
				this.persistSetting("renderScale", scale);
			},
		});

		this.createToggle(graphicsPanel, {
			label: "MSAA 4x (applies next load)",
			initialValue: SETTING_PARAMS.ENABLE_MSAA,
			onInput: (value) => {
				/*
				 * The sample count is baked into the WebGPU surface and every
				 * pipeline, so this cannot apply live. Persist it and leave
				 * SETTING_PARAMS alone so the HUD keeps reporting the MSAA
				 * actually in use this session.
				 */
				this.persistSetting("msaaEnabled", value);
			},
		});

		this.createToggle(graphicsPanel, {
			label: "Reflections & Normal Maps",
			initialValue: SETTING_PARAMS.ENABLE_DETAILED_LIGHTING,
			onInput: (value) => {
				// Swaps prebuilt shader variants on live meshes; no reload.
				setDetailedLightingEnabled(value);
				refreshHeldItemLightingMaterials();
				this.persistSetting("detailedLightingEnabled", value);
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Distant Render Distance (next load)",
			min: 32,
			max: 256,
			step: 16,
			initialValue: SETTING_PARAMS.DISTANT_RENDER_DISTANCE,
			format: (value) => `${value} chunks`,
			onInput: (value) => {
				SETTING_PARAMS.DISTANT_RENDER_DISTANCE = value;
				this.persistSetting("distantRenderDistance", value);
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Far Tiles Distance",
			min: 0,
			max: 256,
			step: 16,
			initialValue: SETTING_PARAMS.FAR_TILE_DISTANCE,
			format: (value) => (value === 0 ? "off" : `${value} chunks`),
			commitOnly: true,
			onInput: (value) => {
				SETTING_PARAMS.FAR_TILE_DISTANCE = value;
				this.persistSetting("farTileDistance", value);
				this.scheduleChunkUpdate();
			},
		});

		this.createSlider(graphicsPanel, {
			label: "Belt Item Display",
			min: 0,
			max: 128,
			step: 4,
			initialValue: SETTING_PARAMS.BELT_MARKER_RADIUS,
			format: (value) => (value === 0 ? "off" : `${value} blocks`),
			onInput: (value) => {
				SETTING_PARAMS.BELT_MARKER_RADIUS = value;
				this.persistSetting("beltMarkerRadius", value);
			},
		});

		const lodHeader = document.createElement("button");
		lodHeader.type = "button";
		lodHeader.className = "collapsible-header";
		lodHeader.setAttribute("aria-expanded", "false");

		const lodHeaderText = document.createElement("span");
		lodHeaderText.textContent = "Advanced (LOD)";

		const lodArrow = document.createElement("span");
		lodArrow.className = "collapsible-arrow";
		lodArrow.textContent = "▸";
		lodArrow.setAttribute("aria-hidden", "true");

		lodHeader.append(lodHeaderText, lodArrow);

		const lodSection = document.createElement("div");
		lodSection.style.display = "none";

		lodHeader.addEventListener("click", () => {
			const open = lodSection.style.display === "none";
			lodSection.style.display = open ? "block" : "none";
			lodArrow.textContent = open ? "▾" : "▸";
			lodHeader.setAttribute("aria-expanded", String(open));
		});

		for (const definition of LOD_SLIDERS) {
			this.createSlider(lodSection, {
				label: definition.label,
				min: definition.min,
				max: definition.max,
				initialValue: SETTING_PARAMS[definition.key],
				format: String,
				commitOnly: true,
				onInput: (value) => {
					SETTING_PARAMS[definition.key] = value;
					this.persistLodOffset(definition.key, value);
					this.scheduleChunkUpdate();
				},
			});
		}

		graphicsPanel.append(lodHeader, lodSection);

		const footer = document.createElement("div");
		footer.className = "settings-footer";

		const backButton = document.createElement("button");
		backButton.textContent = "Back";
		backButton.addEventListener("click", () => {
			this.showSettings(false);
		});
		footer.appendChild(backButton);

		container.appendChild(footer);

		return container;
	}

	/**
	 * Collapsible crosshair subsection (one layer deeper) so the 200-style
	 * grid, swatches and sliders don't dominate the Settings panel.
	 * Every change applies live to the HUD and persists to GameSettings.
	 */
	private createCrosshairSection(): HTMLElement {
		ensureCrosshairOptionStyles();

		const settings = loadGameSettings();
		let id = normalizeCrosshairId(settings.crosshairId);
		let color = normalizeCrosshairColor(settings.crosshairColor);
		let size = normalizeCrosshairSize(settings.crosshairSize);
		let visible = settings.crosshairVisible;

		const crosshair = (): Crosshair => this.player.playerHud.crossHair;

		const { section, body } = createCrosshairCollapsible({ header: false });

		const preview = createCrosshairPreview({ id, size, color, visible });
		const refreshPreview = (): void => {
			preview.update({ id, size, color, visible });
		};
		body.appendChild(preview.element);

		this.createSlider(body, {
			label: "Crosshair Size",
			min: CROSSHAIR_MIN_SIZE,
			max: CROSSHAIR_MAX_SIZE,
			initialValue: size,
			format: (value) => `${value}px`,
			onInput: (value) => {
				size = normalizeCrosshairSize(value);
				crosshair().setCrosshairSize(size);
				this.persistSetting("crosshairSize", size);
				refreshPreview();
			},
		});

		const swatches = createCrosshairSwatches(color, (hex) => {
			color = normalizeCrosshairColor(hex);
			swatches.setSelected(color);
			crosshair().setCrosshairColor(color);
			this.persistSetting("crosshairColor", color);
			refreshPreview();
		});
		body.appendChild(swatches.element);

		this.createToggle(body, {
			label: "Show Crosshair",
			initialValue: visible,
			onInput: (value) => {
				visible = value;
				crosshair().setCrosshairVisible(value);
				this.persistSetting("crosshairVisible", value);
				refreshPreview();
			},
		});

		this.createToggle(body, {
			label: "Hit Marker",
			initialValue: settings.hitmarkerEnabled,
			onInput: (value) => {
				crosshair().setHitmarkerEnabled(value);
				this.persistSetting("hitmarkerEnabled", value);
			},
		});

		const grid = createCrosshairGrid(id, (picked) => {
			id = normalizeCrosshairId(picked);
			grid.setSelected(id);
			crosshair().setCrosshair(id);
			this.persistSetting("crosshairId", id);
			refreshPreview();
		});
		body.appendChild(grid.element);

		return section;
	}

	/**
	 * Coalesces multiple range-input events into one chunk scan per animation
	 * frame and always uses the latest horizontal and vertical distances.
	 */
	private scheduleChunkUpdate(): void {
		if (this.chunkUpdateFrame !== null) {
			return;
		}

		this.chunkUpdateFrame = requestAnimationFrame(() => {
			this.chunkUpdateFrame = null;

			if (this.disposed) {
				return;
			}

			const position = this.player.position;

			try {
				updateChunksAround(
					worldToChunkCoord(position.x),
					worldToChunkCoord(position.y),
					worldToChunkCoord(position.z),
					SETTING_PARAMS.RENDER_DISTANCE,
					SETTING_PARAMS.VERTICAL_RENDER_DISTANCE,
				);
			} catch (error) {
				console.error("Chunk render-distance update failed", error);
			}
		});
	}

	private createSlider(
		container: HTMLElement,
		options: SliderOptions,
	): HTMLInputElement {
		const sliderContainer = document.createElement("div");
		sliderContainer.className = "slider-container";
		sliderContainer.style.display = "flex";
		sliderContainer.style.flexDirection = "column";
		sliderContainer.style.gap = "6px";
		sliderContainer.style.width = "100%";

		// Separate row for the setting name and current value.
		const header = document.createElement("div");
		header.className = "slider-header";
		header.style.display = "flex";
		header.style.alignItems = "center";
		header.style.justifyContent = "space-between";
		header.style.gap = "24px";
		header.style.width = "100%";

		const label = document.createElement("label");
		label.className = "slider-label";
		label.textContent = options.label;
		label.style.flex = "1";
		label.style.minWidth = "0";

		const valueDisplay = document.createElement("span");
		valueDisplay.className = "slider-value";
		valueDisplay.style.flexShrink = "0";
		valueDisplay.style.minWidth = "80px";
		valueDisplay.style.textAlign = "right";
		valueDisplay.style.whiteSpace = "nowrap";

		const slider = document.createElement("input");
		slider.type = "range";
		slider.min = String(options.min);
		slider.max = String(options.max);
		slider.step = String(options.step ?? 1);
		slider.style.width = "100%";

		// Connect the visible label to the range input.
		const sliderId = `pause-slider-${PauseMenu.nextSliderId++}`;
		slider.id = sliderId;
		label.htmlFor = sliderId;

		const initialValue = Math.min(
			options.max,
			Math.max(options.min, options.initialValue),
		);

		slider.value = String(initialValue);
		valueDisplay.textContent = options.format(initialValue);

		header.append(label, valueDisplay);
		sliderContainer.append(header, slider);
		container.appendChild(sliderContainer);

		const apply = (): void => {
			const value = slider.valueAsNumber;

			if (!Number.isFinite(value)) {
				return;
			}

			options.onInput(value);
		};

		slider.addEventListener("input", () => {
			const value = slider.valueAsNumber;

			if (Number.isFinite(value)) {
				valueDisplay.textContent = options.format(value);
			}

			/*
			 * Commit-only sliders wait for the drag to end: every applied
			 * value rebuilds chunk rings and far-tile ladders, which is far
			 * too heavy to do once per frame while dragging.
			 */
			if (!options.commitOnly) {
				apply();
			}
		});

		if (options.commitOnly) {
			slider.addEventListener("change", apply);
		}

		return slider;
	}

	private createToggle(
		container: HTMLElement,
		options: ToggleOptions,
	): HTMLInputElement {
		const toggleContainer = document.createElement("div");
		toggleContainer.className = "slider-container";
		toggleContainer.style.display = "flex";
		toggleContainer.style.flexDirection = "column";
		toggleContainer.style.gap = "6px";
		toggleContainer.style.width = "100%";

		const header = document.createElement("div");
		header.className = "slider-header";
		header.style.display = "flex";
		header.style.alignItems = "center";
		header.style.justifyContent = "space-between";
		header.style.gap = "24px";
		header.style.width = "100%";

		const label = document.createElement("label");
		label.className = "slider-label";
		label.textContent = options.label;
		label.style.flex = "1";
		label.style.minWidth = "0";

		const toggle = document.createElement("input");
		toggle.type = "checkbox";
		toggle.checked = options.initialValue;

		// Connect the visible label to the checkbox input.
		const toggleId = `pause-toggle-${PauseMenu.nextSliderId++}`;
		toggle.id = toggleId;
		label.htmlFor = toggleId;

		header.append(label, toggle);
		toggleContainer.append(header);
		container.appendChild(toggleContainer);

		toggle.addEventListener("change", () => {
			options.onInput(toggle.checked);
		});

		return toggle;
	}

	private showSettings(show: boolean): void {
		this.mainButtonsContainer.style.display = show ? "none" : "flex";
		this.settingsContainer.style.display = show ? "flex" : "none";
	}
}
