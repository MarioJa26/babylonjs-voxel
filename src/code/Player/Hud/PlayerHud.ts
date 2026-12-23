import type { SceneContext } from "@/code/Engine";
import { onSceneDispose } from "@/code/Engine";
import { getArrowTooltipStats } from "@/code/Entities/Arrow/ArrowTypes";
import { getMayaDungeonEncounter } from "@/code/Entities/Maya/MayaDungeonEncounter";
import { activeWorldSeedAsInt } from "@/code/Entities/Maya/TempleLootTable";
import { isTouchDevice } from "@/code/Lib/DeviceProfile";
import { frameProfiler } from "@/code/Lib/FrameProfiler";
import {
	closeUi,
	isUiOpen,
	openUi,
	UiFocus,
} from "@/code/Lib/GameRuntimeState";
import { Map1 } from "@/code/Maps/Map1";
import { ContainerRejectReason } from "@/code/Network/protocol/messages";
import type {
	RemoteContainerRejection,
	RemoteContainerSlotUpdate,
	RemoteContainerState,
} from "@/code/Network/Remote/RemoteContainerManager";
import {
	getDurabilityTooltip,
	getToolTooltipStats,
} from "@/code/Player/Inventory/ProceduralTools";
import { loadGameSettings } from "@/code/UI/GameSettings";
import {
	buildBlockInventorySlots,
	createEmptyInventory,
	ensureSeededLoot,
	type SavedBlockInventory,
	saveBlockInventory,
	serializeBlockSlots,
} from "@/code/World/BlockInventory/BlockInventoryManager";
import { StationUi } from "@/code/World/BlockInventory/StationUi";
import { getLightByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import type { MachineHost } from "@/code/World/Machines/MachineHost";
import { TextureDefinitions } from "@/code/World/Texture/TextureDefinitions";
import MapFog from "../../Maps/MapFog";
import { WorldEnvironment } from "../../Maps/WorldEnvironment";
import { MasonRecipes } from "../Crafting/CraftingManager";
import { CraftMenu } from "../Crafting/CraftMenu/CraftMenu";
import { CreativePalette } from "../Inventory/CreativePalette";
import { Equipment } from "../Inventory/Equipment";
import { Item } from "../Inventory/Item";
import type { ItemSlot } from "../Inventory/ItemSlot";
import { PlayerInventory } from "../Inventory/PlayerInventory";
import { SecureContainer } from "../Inventory/SecureContainer";
import { PLAYER_LIGHT_SAMPLE_Y_OFFSET } from "../Model/PlayerModel";
import type { Player } from "../Player";
import { Gamemodes } from "../State/PlayerStats";
import { ArmorPanel } from "./ArmorPanel";
import { BeltUi } from "./BeltUi";
import { applyBlockIcon } from "./BlockIcon";
import { Chat } from "./Chat";
import { Crosshair } from "./Crosshair/Crosshair";
import { ModPanel } from "./ModPanel";
import { PlayerPreview } from "./PlayerPreview";
import { SecurePanel } from "./SecurePanel";

// Engine perf: tiny monomorphic helpers for per-frame HUD bars. V8 inlines
// these (numbers in, no allocation); DOM write still guarded by pct change.
function statPct(value: number, max: number): number {
	if (!(max > 0)) return 0;
	const pct = Math.round((value / max) * 100);
	return pct < 0 ? 0 : pct > 100 ? 100 : pct;
}

function setBar(fill: HTMLDivElement, prev: number, pct: number): number {
	if (pct === prev) return prev;
	fill.style.transform = `scaleX(${pct / 100})`;
	return pct;
}

/** Squared distance at which the Maya Guardian's health bar is shown. */
const BOSS_BAR_RANGE = 40;
const BOSS_BAR_RANGE_SQ = BOSS_BAR_RANGE * BOSS_BAR_RANGE;

function bossDistanceSq(
	pos: { x: number; y: number; z: number },
	player: { x: number; y: number; z: number },
): number {
	const dx = pos.x - player.x;
	const dy = pos.y - player.y;
	const dz = pos.z - player.z;
	return dx * dx + dy * dy + dz * dz;
}

type CrateCellSnapshot = {
	itemId: number;
	stackSize: number;
};

export class PlayerHud {
	#scene: SceneContext;
	readonly #player: Player;

	public readonly crossHair: Crosshair;

	public get player(): Player {
		return this.#player;
	}

	public get chat(): Chat {
		return this.#chat;
	}

	/**
	 * Short transient narration for world interactions that have no UI of their
	 * own � currently the Maya temple glyph puzzle. Routed through the chat log
	 * because there is no generic HUD widget API to hang a toast on.
	 */
	public showTempleMessage(text: string): void {
		this.#chat.addSystemMessage(text);
	}

	static #inventory: PlayerInventory;
	#inventoryOpen = false;
	#craftMenu: CraftMenu;

	#masonTableOpen = false;
	#masonTableDiv: HTMLDivElement | null = null;
	#selectedSourceBlockId: number | null = null;
	#selectedShape: string | null = null;

	#woodCrateOpen = false;
	#woodCrateDiv: HTMLDivElement | null = null;
	#woodCrateBlockGrid: HTMLElement | null = null;
	#woodCratePlayerGrid: HTMLElement | null = null;
	#woodCrateBlockPos: { x: number; y: number; z: number } | null = null;
	#woodCrateSlots: ItemSlot[][] | null = null;
	#woodCrateSavedState: SavedBlockInventory | null = null;
	// Multiplayer (server-authoritative crate): when true the grid mirrors
	// the server snapshot and every local edit is pushed as a slot delta.
	#woodCrateRemote = false;
	#woodCrateLoading = false;
	#woodCrateVersion = 0;
	#woodCrateApplyingRemote = false;
	#woodCrateLastSent: CrateCellSnapshot[][] | null = null;
	#woodCrateInventoryObserverId: number | null = null;

	#selectedHotbarSlot = 0;
	#hotbarSlots: HTMLDivElement[] = [];
	static #heldItemNameDiv: HTMLDivElement = document.createElement("div");
	#heldItemNameTimeout?: number;
	// PERF: Cache held item name div width to avoid redundant getBoundingClientRect().
	#heldItemNameDivCachedWidth = 0;
	// PERF: Cache raw stat inputs so per-frame percentage math and DOM
	// writes are skipped entirely when nothing changed.
	// Order matches the [health, hunger, stamina, mana] bars.
	#statBarStates = [
		{ value: Number.NaN, max: Number.NaN, pct: -1 },
		{ value: Number.NaN, max: Number.NaN, pct: -1 },
		{ value: Number.NaN, max: Number.NaN, pct: -1 },
		{ value: Number.NaN, max: Number.NaN, pct: -1 },
	];
	#xpState = { value: Number.NaN, need: Number.NaN, pct: -1 };
	#prevXpLevel = -1;

	#overlayDiv: HTMLDivElement;
	#craftingContainer!: HTMLDivElement;
	#mainInventoryContainer!: HTMLDivElement;
	#creativePalette: CreativePalette | null = null;
	#playerPreview = new PlayerPreview(() => {
		// Sample the voxel light at chest height (below the head) so the
		// preview is lit like the spot the player is standing in � and never
		// goes dark when the head clips a ceiling mid-jump.
		const p = this.#player.position;
		return getLightByWorldCoords(p.x, p.y + PLAYER_LIGHT_SAMPLE_Y_OFFSET, p.z);
	});
	#armorPanel = new ArmorPanel();
	#equipment: Equipment;
	#secureContainer: SecureContainer;
	#securePanel: SecurePanel;

	static debugPanelDiv: HTMLDivElement;
	// Phones have no F3 key and the panel eats the whole top-left of a small
	// screen, so it starts hidden there; F3 (or a keyboard) still toggles it.
	static debugPanelVisible = !isTouchDevice();
	static #hudHidden = false;
	private static infoRows: {
		[key: string]: {
			container: HTMLDivElement;
			valueSpan?: HTMLSpanElement;
		};
	} = {};
	private static groupContainers: {
		[key: string]: {
			container: HTMLDivElement;
			toggle: HTMLSpanElement;
			body: HTMLDivElement;
		};
	} = {};
	private static groupOrder: string[] = [];

	private static readonly CATEGORY_LABELS: Record<string, string> = {
		performance: "Performance",
		position: "Position",
		world: "World",
		chunks: "Chunks",
		workers: "Workers",
		stats: "Stats",
		biome: "Biome",
		mobs: "Mobs",
		far: "Far Tiles",
		profiler: "Profiler",
	};

	private static readonly DEFAULT_COLLAPSED = new Set([
		"world",
		"chunks",
		"workers",
		"stats",
		"biome",
		"mobs",
		"far",
		"profiler",
	]);
	private static itemTooltipDiv: HTMLDivElement;

	// Tooltip positioning: one persistent mousemove listener buffers cursor
	// coords, and a single rAF callback applies them via transform. Transform
	// writes never invalidate layout, so hovering items can no longer force
	// the engine's per-frame resize read into a synchronous layout flush.
	// (Previously every mousemove wrote left/top and listeners were swapped
	// per hover � 128 forced layouts in a 4.85s capture.)
	static #tooltipPendingX = 0;
	static #tooltipPendingY = 0;
	static #tooltipRafId: number | null = null;
	static #tooltipVisible = false;

	#healthBarFill!: HTMLDivElement;
	#hungerBarFill!: HTMLDivElement;
	#staminaBarFill!: HTMLDivElement;
	#manaBarFill!: HTMLDivElement;
	#xpBarFill!: HTMLDivElement;
	#xpLevelLabel!: HTMLDivElement;

	// Maya Guardian boss health bar
	#bossBarContainer: HTMLDivElement | null = null;
	#bossBarFill: HTMLDivElement | null = null;
	#prevBossPct = -1;

	// Bow draw progress indicator
	#drawIndicator: HTMLDivElement | null = null;
	#drawFill: HTMLDivElement | null = null;

	readonly #chat: Chat;

	constructor(scene: SceneContext, player: Player) {
		this.#scene = scene;
		this.#player = player;
		PlayerHud.#inventory = player.playerInventory;
		this.#craftMenu = new CraftMenu(player.playerInventory);

		// Equipment is created before the HUD so the panel can adopt live slots
		// during initializeHUD(), and registered with the inventory so dropping an
		// equipped item clears its slot instead of leaving a ghost.
		this.#equipment = new Equipment();
		PlayerHud.#inventory.registerEquipmentSlots(this.#equipment.slots);

		// Secure container: death-proof slots, also registered so dropping an
		// item clears its secure slot instead of leaving a ghost.
		this.#secureContainer = new SecureContainer();
		PlayerHud.#inventory.registerEquipmentSlots(this.#secureContainer.slots);
		this.#securePanel = new SecurePanel(this.#secureContainer);

		// Apply persisted crosshair visuals (style/size/color/visibility).
		this.crossHair = new Crosshair(loadGameSettings());
		this.#overlayDiv = this.initializeHUD();
		this.#armorPanel.adoptSlots(this.#equipment.slots);
		this.#securePanel.adoptSlots(this.#secureContainer.slots);
		this.createHotbarUI();
		this.createStatsUI();
		this.initializeBossBar();
		this.initializeDebugPanel();
		this.initializeTooltip();
		this.initializeDrawIndicator();

		PlayerHud.#inventory.onInventoryChangedObservable.add(() => {
			if (this.#inventoryOpen) {
				this.#craftMenu.refreshAvailability();
			}

			// Crafting (and drops, stack depletes) can move or replace the item
			// in the selected hotbar slot � refresh the held-item name so the
			// HUD matches the inventory right after the change.
			this.updateHotbarSelection();
		});

		// Armour feeds PlayerStats through a scalar, so every change has to push
		// the new value. Wired to both observables because a slot can change from
		// either side: dragging gear in, or wearing it away.
		const pushMitigation = (): void => {
			player.stats.damageReduction = this.#equipment.mitigation;
		};
		this.#equipment.onChanged = pushMitigation;
		PlayerHud.#inventory.onInventoryChangedObservable.add(pushMitigation);
		pushMitigation();

		void this.#craftMenu.build(this.#craftingContainer);

		this.#chat = new Chat(player);
	}

	/** Live equipment. Exposed so persistence and tests can reach the slots. */
	public get equipment(): Equipment {
		return this.#equipment;
	}

	/** Death-proof slots. Exposed for persistence. */
	public get secureContainer(): SecureContainer {
		return this.#secureContainer;
	}

	private initializeHUD(): HTMLDivElement {
		const existingOverlay = document.getElementById("hud-overlay");
		if (existingOverlay) {
			existingOverlay.remove();
		}
		const overlayDiv = document.createElement("div");
		overlayDiv.id = "hud-overlay";
		overlayDiv.style.display = "none";
		overlayDiv.classList.add("hud-overlay");

		const closeButton = document.createElement("button");
		closeButton.innerHTML = "&times;";
		closeButton.classList.add("hud-close-button");
		closeButton.onclick = () => {
			this.toggleInventory();
		};

		const contentWrapper = document.createElement("div");
		contentWrapper.classList.add("hud-content-wrapper");

		const inventoryUI = this.createInventoryUI();

		this.#craftingContainer = document.createElement("div");
		this.#craftingContainer.classList.add("crafting-container");

		const previewColumn = document.createElement("div");
		previewColumn.classList.add("preview-column");
		this.#previewColumn = previewColumn;
		previewColumn.appendChild(this.#playerPreview.container);
		previewColumn.appendChild(this.#armorPanel.container);
		previewColumn.appendChild(this.#securePanel.container);
		contentWrapper.appendChild(previewColumn);
		contentWrapper.appendChild(inventoryUI);
		contentWrapper.appendChild(this.#craftingContainer);

		overlayDiv.appendChild(contentWrapper);
		overlayDiv.appendChild(closeButton);
		document.body.appendChild(overlayDiv);

		onSceneDispose(this.#scene, () => {
			this.#playerPreview.dispose();
			this.#armorPanel.dispose();
			this.#creativePalette?.dispose();
			this.#creativePalette = null;
			overlayDiv.remove();
			document.exitPointerLock();
		});

		return overlayDiv;
	}

	/** Build the reversed main-inventory rows (all rows except hotbar row 0). */
	private appendInventoryRows(target: HTMLElement | DocumentFragment): void {
		const inventory = PlayerHud.#inventory.inventory;

		for (let row = inventory.length - 1; row >= 1; row--) {
			const rowDiv = document.createElement("div");
			rowDiv.classList.add("inventory-row");

			const invRow = inventory[row];
			for (let col = 0, len = invRow.length; col < len; col++) {
				rowDiv.appendChild(invRow[col].divItemSlot);
			}

			target.appendChild(rowDiv);
		}
	}

	private createInventoryUI(): HTMLDivElement {
		const inventoryContainer = document.createElement("div");
		inventoryContainer.classList.add("inventory-container");
		this.#mainInventoryContainer = inventoryContainer;

		const inventory = PlayerHud.#inventory.inventory;

		this.appendInventoryRows(inventoryContainer);

		// Dblclick pushes items into the crafting search slots. Attached once
		// here; the same slot DOM elements are reused across panel rebuilds,
		// so the listener survives moving them into the wood-crate grid.
		for (let row = inventory.length - 1; row >= 1; row--) {
			const invRow = inventory[row];

			for (let col = 0, len = invRow.length; col < len; col++) {
				const slot = invRow[col].divItemSlot;
				if (!slot) continue;

				slot.addEventListener("dblclick", () => {
					const item = invRow[col].item;
					if (item) {
						this.#craftMenu.addItemToFirstFreeSearchSlot(item.itemId);
					}
				});
			}
		}

		// Minecraft-style creative palette below the storage rows: scrollable,
		// lists every registered item, copies on take / destroys on drop.
		const palette = new CreativePalette(PlayerHud.#inventory);
		this.#creativePalette = palette;
		inventoryContainer.appendChild(palette.container);
		void palette.build();
		this.updateCreativePaletteVisibility();

		return inventoryContainer;
	}
	private createHotbarUI(): HTMLDivElement {
		const existingWrapper = document.getElementById("hotbar-wrapper");
		if (existingWrapper) {
			existingWrapper.remove();
		}

		const hotbarWrapper = document.createElement("div");
		hotbarWrapper.id = "hotbar-wrapper";
		hotbarWrapper.classList.add("hotbar-wrapper");

		const nameDiv = PlayerHud.#heldItemNameDiv;
		nameDiv.classList.add("held-item-name");

		const hotbarContainer = document.createElement("div");
		hotbarContainer.classList.add("hotbar-container");

		const hotbarRow = PlayerHud.#inventory.inventory[0];
		const fragment = document.createDocumentFragment();

		this.#hotbarSlots.length = 0;

		for (let col = 0, len = hotbarRow.length; col < len; col++) {
			const slot = hotbarRow[col].divItemSlot;
			if (!slot) continue;

			fragment.appendChild(slot);
			this.#hotbarSlots.push(slot);
		}

		hotbarContainer.appendChild(fragment);

		hotbarWrapper.appendChild(nameDiv);
		hotbarWrapper.appendChild(hotbarContainer);

		this.updateHotbarSelection();

		document.body.appendChild(hotbarWrapper);

		onSceneDispose(this.#scene, () => {
			hotbarWrapper.remove();
		});

		return hotbarContainer;
	}

	private createStatsUI(): void {
		const container = document.createElement("div");
		container.id = "stats-container";

		const createBar = (className: string) => {
			const wrapper = document.createElement("div");
			wrapper.classList.add("stat-bar-wrapper");

			const fill = document.createElement("div");
			fill.classList.add("stat-bar-fill", className);

			wrapper.appendChild(fill);
			container.appendChild(wrapper);
			return fill;
		};

		this.#healthBarFill = createBar("health"); // Red
		this.#hungerBarFill = createBar("hunger"); // Orange
		this.#staminaBarFill = createBar("stamina"); // Green
		this.#manaBarFill = createBar("mana"); // Blue
		this.#xpBarFill = createBar("xp"); // Bright green

		const xpLabel = document.createElement("div");
		xpLabel.classList.add("xp-level-label");
		xpLabel.textContent = "Lv 0";
		container.appendChild(xpLabel);
		this.#xpLevelLabel = xpLabel;

		document.body.appendChild(container);

		onSceneDispose(this.#scene, () => {
			container.remove();
		});
	}

	/**
	 * Boss health bar, centred above the hotbar. Hidden until a Maya Guardian is
	 * instantiated and nearby.
	 *
	 * There is no generic HUD widget API in this codebase � every panel is a
	 * hand-rolled `document.createElement` tree appended to `document.body` � so
	 * this follows the same shape as `createStatsUI` and reuses the
	 * `statPct` / `setBar` change-guarded helpers.
	 */
	private initializeBossBar(): void {
		const container = document.createElement("div");
		container.classList.add("boss-bar-container");
		container.style.display = "none";

		const label = document.createElement("div");
		label.classList.add("boss-bar-label");
		label.textContent = "Maya Guardian";

		const wrapper = document.createElement("div");
		wrapper.classList.add("stat-bar-wrapper", "boss-bar-wrapper");

		const fill = document.createElement("div");
		fill.classList.add("stat-bar-fill", "boss");

		wrapper.appendChild(fill);
		container.appendChild(label);
		container.appendChild(wrapper);
		document.body.appendChild(container);

		this.#bossBarContainer = container;
		this.#bossBarFill = fill;

		onSceneDispose(this.#scene, () => {
			container.remove();
		});
	}

	/**
	 * Drive the boss bar from the encounter system. Only shown while the boss is
	 * close enough to matter, so walking away from a half-finished fight does
	 * not leave it pinned on screen.
	 */
	private updateBossBar(): void {
		const container = this.#bossBarContainer;
		const fill = this.#bossBarFill;
		if (!container || !fill) return;

		// Gate on gamemode first: creative mode never shows the bar, and the
		// check is cheaper than asking the encounter system for its boss.
		if (this.#player.stats?.gamemode === Gamemodes.Creative) {
			if (this.#prevBossPct >= 0) {
				container.style.display = "none";
				this.#prevBossPct = -1;
			}
			return;
		}

		const boss = getMayaDungeonEncounter()?.getLiveBoss() ?? null;
		const visible =
			boss !== null &&
			bossDistanceSq(boss.position, this.#player.position) <= BOSS_BAR_RANGE_SQ;

		if (!visible) {
			if (this.#prevBossPct >= 0) {
				container.style.display = "none";
				this.#prevBossPct = -1;
			}
			return;
		}

		// Guarded: updateStats runs every frame, and re-parsing "flex" into the
		// inline style each time is pure CSSOM churn while the bar is already up.
		if (container.style.display !== "flex") {
			container.style.display = "flex";
		}
		this.#prevBossPct = setBar(
			fill,
			this.#prevBossPct,
			statPct(boss.hp, boss.maxHp),
		);
	}

	/**
	 * Create the bow draw progress indicator � a small bar centered just below
	 * the crosshair. Hidden by default; shown while drawing.
	 */
	private initializeDrawIndicator(): void {
		const indicator = document.createElement("div");
		indicator.classList.add("bow-draw-indicator");
		indicator.id = "bow-draw-indicator";

		const fill = document.createElement("div");
		fill.classList.add("bow-draw-fill");

		indicator.appendChild(fill);
		document.body.appendChild(indicator);

		this.#drawIndicator = indicator;
		this.#drawFill = fill;

		onSceneDispose(this.#scene, () => {
			indicator.remove();
		});
	}

	readonly #drawStartColor = { r: 244, g: 67, b: 54 }; // #4caf50
	readonly #drawEndColor = { r: 76, g: 175, b: 80 }; // #f44336

	#lastDrawProgress = -1;
	#drawIndicatorVisible = false;
	/**
	 * Update the bow draw progress indicator.
	 * @param progress 0 = hidden, 0-1 = fill percentage.
	 */
	public updateDrawProgress(progress: number): void {
		if (!this.#drawIndicator || !this.#drawFill) return;

		if (progress <= 0) {
			if (this.#drawIndicatorVisible) {
				this.#drawIndicator.classList.remove("visible");
				this.#drawIndicatorVisible = false;
			}

			if (this.#lastDrawProgress !== 0) {
				this.#drawFill.style.transform = "scaleX(0)";
				this.#lastDrawProgress = 0;
			}

			return;
		}

		const pct = Math.min(1, progress);

		// Avoid redundant DOM/style updates.
		if (pct === this.#lastDrawProgress) return;

		if (!this.#drawIndicatorVisible) {
			this.#drawIndicator.classList.add("visible");
			this.#drawIndicatorVisible = true;
		}

		this.#lastDrawProgress = pct;

		this.#drawFill.style.transform = `scaleX(${pct})`;

		const { r: r1, g: g1, b: b1 } = this.#drawStartColor;
		const { r: r2, g: g2, b: b2 } = this.#drawEndColor;

		const r = Math.round(r1 + (r2 - r1) * pct);
		const g = Math.round(g1 + (g2 - g1) * pct);
		const b = Math.round(b1 + (b2 - b1) * pct);

		this.#drawFill.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
	}

	private getSlot(column: number, row: number): HTMLDivElement | null {
		return PlayerHud.#inventory.inventory[row][column].divItemSlot;
	}

	public updateCreativePaletteVisibility(): void {
		if (!this.#creativePalette) return;
		const show = this.#player.stats.gamemode === Gamemodes.Creative;
		this.#creativePalette.container.style.display = show ? "" : "none";
	}

	public toggleInventory(): void {
		if (this.#masonTableOpen) {
			this.hideMasonTableUI();
		}
		if (this.#woodCrateOpen) {
			this.hideWoodCrateUI();
		}
		this.#inventoryOpen = !this.#inventoryOpen;
		if (this.#inventoryOpen) {
			// Non-blocking overlay: mark UI focus so the pointer-lock loss below is
			// not mistaken for a pause request. The world keeps ticking.
			openUi(UiFocus.inventory);
			// Authoritatively switch to inventory controls so the state is correct
			// no matter how the inventory was opened (Tab key or UI button). Also
			// cancel any in-progress block breaking from a held mouse button.
			this.#activateInventoryControls();
			this.#craftMenu.updateCraftingAvailability();
			// Secure slots unlock by level; refresh on every open.
			this.#secureContainer.setLevel(this.#player.stats.xpLevel);
			PlayerHud.#heldItemNameDiv.classList.remove("visible");
			this.#overlayDiv.style.display = "flex";
			this.#playerPreview.show();
			this.updateCreativePaletteVisibility();
			this.updateDrawProgress(0);
			this.#player.playerCamera.clearBowZoom();
			this.#exitPointerLock();
		} else {
			closeUi(UiFocus.inventory);
			// The belt section only exists inside the inventory screen.
			if (this.#beltUi?.isOpen === true) {
				this.#beltUi.hide();
				this.#setBeltSectionVisible(false);
			}
			// Restore walking controls regardless of how the inventory was closed
			// (Tab, Escape, or the close button) so world interactions work again.
			this.#activateWalkingControls();
			this.#overlayDiv.style.display = "none";
			this.#playerPreview.hide();
			this.#craftMenu.closePicker();
			// Only re-grab the mouse if no other overlay is still open.
			if (!isUiOpen()) this.#enterPointerLock();
		}
	}

	/** Switch the active keyboard/mouse scheme to the inventory controls. */
	#activateInventoryControls(): void {
		const walking = this.#player.defaultKeyboardControls;
		// Cancel any in-progress block breaking from a held mouse button.
		walking.stopBlockBreaking();
		const inv = this.#player.playerInventory.inventoryControls;
		inv.underlyingControls = walking;
		this.#player.keyboardControls = inv;
	}

	/** Restore the default walking controls. */
	#activateWalkingControls(): void {
		this.#player.keyboardControls = this.#player.defaultKeyboardControls;
	}

	public showMasonTableUI(): void {
		if (this.#masonTableOpen) return;
		this.#masonTableOpen = true;
		openUi(UiFocus.masonTable);
		this.#selectedSourceBlockId = null;
		this.#selectedShape = null;

		if (!this.#masonTableDiv) {
			this.#masonTableDiv = this.createMasonTableUI();
		}

		this.updateMasonTableAvailability();
		this.#masonTableDiv.style.display = "flex";
		this.#exitPointerLock();
	}

	public hideMasonTableUI(): void {
		if (!this.#masonTableOpen) return;
		this.#masonTableOpen = false;
		closeUi(UiFocus.masonTable);
		if (this.#masonTableDiv) {
			this.#masonTableDiv.style.display = "none";
		}
		// Only re-grab the mouse if no other overlay is still open.
		if (!isUiOpen()) this.#enterPointerLock();
	}

	#enterPointerLock(): void {
		document.querySelector("canvas")?.requestPointerLock();
	}

	#exitPointerLock(): void {
		document.exitPointerLock();
	}

	public get isMasonTableOpen(): boolean {
		return this.#masonTableOpen;
	}

	// ─── Wood Crate ─────────────────────────────────────────────────────────

	#woodCrateKeyHandler?: (e: KeyboardEvent) => void;
	#woodCrateClickHandler?: (e: MouseEvent) => void;

	public showWoodCrateUI(x: number, y: number, z: number): void {
		if (this.#woodCrateOpen) return;
		this.#woodCrateOpen = true;
		this.#woodCrateBlockPos = { x, y, z };
		openUi(UiFocus.woodCrate);

		const net = this.#player.networkManager;
		const remote = net?.isConnected === true ? net : null;
		if (remote) {
			// Server-authoritative: open with an empty grid, then fill it
			// from the ContainerState snapshot. Edits made before the
			// snapshot arrives are not sent (loading gate in pushCrateDiff).
			this.#woodCrateRemote = true;
			this.#woodCrateLoading = true;
			this.#woodCrateVersion = 0;
			const empty = createEmptyInventory(3, 6);
			this.#woodCrateSavedState = empty;
			this.#woodCrateSlots = buildBlockInventorySlots(empty);
			this.#attachCrateSlotListeners();
			this.#woodCrateLastSent = PlayerHud.createCrateSnapshot(
				empty.width,
				empty.height,
			);
		} else {
			// Load saved state and build live slots. ensureSeededLoot fills the
			// crate first if it turns out to be a worldgen loot cache.
			const saved = ensureSeededLoot(x, y, z, activeWorldSeedAsInt());
			this.#woodCrateSavedState = saved;
			this.#woodCrateSlots = buildBlockInventorySlots(saved);
			this.#attachCrateSlotListeners();
		}

		if (!this.#woodCrateDiv) {
			this.#woodCrateDiv = this.createWoodCrateUI();
		} else {
			// Rebuild the block inventory content
			this.#refreshWoodCrateContent();
		}

		if (remote) {
			remote.containers.setCallbacks({
				onState: (state) => this.#onRemoteCrateState(state),
				onSlotUpdate: (update) => this.#applyRemoteCrateCell(update),
				onRejected: (rejection) => this.#onRemoteCrateRejected(rejection),
			});
			void remote.containers.open(x, y, z).then(
				(state) => {
					if (this.#woodCrateOpen && this.#woodCrateLoading) {
						this.#onRemoteCrateState(state);
					}
				},
				() => {
					// Rejection details arrive via onRejected; a timeout or
					// disconnect just closes the loading UI quietly.
					if (this.#woodCrateOpen && this.#woodCrateLoading) {
						this.hideWoodCrateUI();
					}
				},
			);
		}

		// Switch to inventory controls for Q-drop and cross-inventory drag
		this.#activateInventoryControls();
		this.#woodCrateDiv.style.display = "flex";
		this.#exitPointerLock();

		// Capture-phase handler: close woodcrate on Tab/Escape and block the
		// event from reaching the InventoryControls instance that was active
		// while the crate was open. Without this, the old InventoryControls'
		// keyup handler overwrites keyboardControls after toggleInventory
		// opens the player inventory, leaving the player stuck.
		this.#woodCrateKeyHandler = (e: KeyboardEvent) => {
			if (!this.#woodCrateOpen) return;
			if (e.key === "Escape" || e.key === "Tab") {
				e.preventDefault();
				e.stopPropagation();
				if (e.type === "keydown") {
					this.hideWoodCrateUI();
				}
			}
		};
		window.addEventListener("keydown", this.#woodCrateKeyHandler, true);
		window.addEventListener("keyup", this.#woodCrateKeyHandler, true);

		// Shift-click handler for fast transfer between crate and inventory
		this.#woodCrateClickHandler = (e: MouseEvent) => {
			if (!this.#woodCrateOpen) return;
			if (!e.shiftKey) return;
			const slot = PlayerInventory.currentlyHoveredSlot;
			if (!slot?.item) return;
			if (this.#moveItemBetweenCrateAndInventory(slot)) {
				e.preventDefault();
				e.stopPropagation();
			}
		};
		this.#woodCrateDiv.addEventListener(
			"click",
			this.#woodCrateClickHandler,
			true,
		);

		// Catch-all for inventory-system mutations that bypass slot setters:
		// Q-drop (and similar consume paths) edit hovered crate items in
		// place, so no onChanged fires. Every such path ends with
		// onInventoryChangedObservable, where we repair + push the diff.
		this.#woodCrateInventoryObserverId =
			PlayerHud.#inventory.onInventoryChangedObservable.add(() =>
				this.#onInventorySystemChanged(),
			);
	}

	public hideWoodCrateUI(): void {
		if (!this.#woodCrateOpen) return;

		this.#woodCrateOpen = false;

		if (this.#woodCrateRemote) {
			// Server already has every accepted delta; just unsubscribe.
			const net = this.#player.networkManager;
			if (this.#woodCrateBlockPos) {
				const { x, y, z } = this.#woodCrateBlockPos;
				try {
					net?.containers.sendClose(x, y, z);
				} catch {
					// Close is best-effort; the server also cleans up on leave.
				}
			}
			try {
				net?.containers.setCallbacks({});
			} catch {
				// ignore
			}
			this.#woodCrateRemote = false;
			this.#woodCrateLoading = false;
			this.#woodCrateLastSent = null;
		} else if (this.#woodCrateBlockPos && this.#woodCrateSlots) {
			const saved = serializeBlockSlots(this.#woodCrateSlots);
			const { x, y, z } = this.#woodCrateBlockPos;
			saveBlockInventory(x, y, z, saved);
		}

		this.#woodCrateSlots = null;
		this.#woodCrateSavedState = null;
		this.#woodCrateBlockPos = null;

		closeUi(UiFocus.woodCrate);

		if (this.#woodCrateDiv) {
			this.#woodCrateDiv.style.display = "none";
		}

		const main = this.#mainInventoryContainer;
		if (main) {
			const inventory = PlayerHud.#inventory.inventory;
			const rows = main.children;

			for (let row = inventory.length - 1; row >= 1; row--) {
				const rowDiv = rows[inventory.length - 1 - row] as
					| HTMLElement
					| undefined;
				if (!rowDiv) continue;

				const invRow = inventory[row];
				for (let col = 0, len = invRow.length; col < len; col++) {
					rowDiv.appendChild(invRow[col].divItemSlot);
				}
			}
		}

		this.#activateWalkingControls();

		const keyHandler = this.#woodCrateKeyHandler;
		if (keyHandler) {
			window.removeEventListener("keydown", keyHandler, true);
			window.removeEventListener("keyup", keyHandler, true);
			this.#woodCrateKeyHandler = undefined;
		}

		const clickHandler = this.#woodCrateClickHandler;
		const div = this.#woodCrateDiv;
		if (clickHandler && div) {
			div.removeEventListener("click", clickHandler, true);
			this.#woodCrateClickHandler = undefined;
		}

		if (this.#woodCrateInventoryObserverId !== null) {
			PlayerHud.#inventory.onInventoryChangedObservable.remove(
				this.#woodCrateInventoryObserverId,
			);
			this.#woodCrateInventoryObserverId = null;
		}

		if (!isUiOpen()) {
			this.#enterPointerLock();
		}
	}

	public get isWoodCrateOpen(): boolean {
		return this.#woodCrateOpen;
	}

	/**
	 * Catch-all for inventory-system mutations (Q-drop, stack consumes) that
	 * edit crate items in place without touching slot setters. Repairs
	 * depleted/detached crate items, then pushes the diff (remote only �
	 * pushCrateDiff gates on remote/loading itself).
	 */
	#onInventorySystemChanged(): void {
		if (!this.#woodCrateOpen || !this.#woodCrateSlots) return;
		this.#repairCrateSlots();
		this.#pushCrateDiff();
	}

	/**
	 * Q-drop depletes the hovered item in place and its delete path only
	 * knows the player grid, so a fully-dropped crate item is left behind as
	 * a detached 0-stack ghost. Clear those (and re-attach renders that lost
	 * their DOM parent) so the grid � and the next diff � reflect reality.
	 */
	#repairCrateSlots(): void {
		const grid = this.#woodCrateSlots;
		if (!grid) return;
		for (const row of grid) {
			for (const slot of row) {
				const item = slot.item;
				if (!item) continue;
				if (item.stackSize <= 0) {
					slot.clearItemSlots();
				} else if (item.div.parentElement !== slot.divItemSlot) {
					// Content unchanged � re-render only, no server write
					// (the diff against last-sent stays clean).
					slot.item = item;
				}
			}
		}
	}

	// ─── Server-authoritative crate sync ────────────────────────────────

	/**
	 * Creates a snapshot matching the container's actual dimensions.
	 * Rows correspond to `height`; cells within each row correspond to `width`.
	 */
	private static createCrateSnapshot(
		width: number,
		height: number,
	): CrateCellSnapshot[][] {
		const snapshot = new Array<CrateCellSnapshot[]>(height);

		for (let row = 0; row < height; row++) {
			const snapshotRow = new Array<CrateCellSnapshot>(width);

			for (let col = 0; col < width; col++) {
				snapshotRow[col] = { itemId: 0, stackSize: 0 };
			}

			snapshot[row] = snapshotRow;
		}

		return snapshot;
	}

	/**
	 * Captures the current crate grid without creating intermediate arrays.
	 */
	private static snapshotCrateSlots(grid: ItemSlot[][]): CrateCellSnapshot[][] {
		const snapshot = new Array<CrateCellSnapshot[]>(grid.length);

		for (let row = 0; row < grid.length; row++) {
			const gridRow = grid[row];
			const snapshotRow = new Array<CrateCellSnapshot>(gridRow.length);

			for (let col = 0; col < gridRow.length; col++) {
				const item = gridRow[col].item;

				snapshotRow[col] = {
					itemId: item?.itemId ?? 0,
					stackSize: item?.stackSize ?? 0,
				};
			}

			snapshot[row] = snapshotRow;
		}

		return snapshot;
	}

	/** Attach live-delta listeners to the current crate grid. */
	#attachCrateSlotListeners(): void {
		const grid = this.#woodCrateSlots;
		if (!grid) return;

		for (let row = 0; row < grid.length; row++) {
			const slots = grid[row];

			for (let col = 0; col < slots.length; col++) {
				slots[col].onChanged = this.#onCrateSlotChanged;
			}
		}
	}

	/**
	 * One shared callback avoids allocating a new closure for every crate slot
	 * each time an authoritative snapshot rebuilds the grid.
	 */
	readonly #onCrateSlotChanged = (): void => {
		this.#pushCrateDiff();
	};

	/**
	 * Diff the live crate grid against the last-sent snapshot and push every
	 * changed cell to the server. No-op in singleplayer, while loading, or
	 * while applying a remote update (the snapshot is updated alongside).
	 */
	#pushCrateDiff(): void {
		if (
			!this.#woodCrateOpen ||
			!this.#woodCrateRemote ||
			this.#woodCrateLoading ||
			this.#woodCrateApplyingRemote
		) {
			return;
		}

		const network = this.#player.networkManager;
		if (network?.isConnected !== true) return;

		const position = this.#woodCrateBlockPos;
		const grid = this.#woodCrateSlots;
		const lastSent = this.#woodCrateLastSent;

		if (!position || !grid || !lastSent) return;

		const { x, y, z } = position;

		for (let row = 0; row < grid.length; row++) {
			const gridRow = grid[row];
			const lastRow = lastSent[row];

			/*
			 * A dimension mismatch means the snapshot is stale or corrupt.
			 * Rebuilding it is safer than silently ignoring cells.
			 */
			if (!lastRow || lastRow.length !== gridRow.length) {
				this.#woodCrateLastSent = PlayerHud.snapshotCrateSlots(grid);
				return;
			}

			for (let col = 0; col < gridRow.length; col++) {
				const item = gridRow[col].item;
				const itemId = item?.itemId ?? 0;
				const stackSize = item?.stackSize ?? 0;
				const previous = lastRow[col];

				if (previous.itemId === itemId && previous.stackSize === stackSize) {
					continue;
				}

				/*
				 * Update the existing object instead of allocating a replacement
				 * object for every slot mutation.
				 */
				previous.itemId = itemId;
				previous.stackSize = stackSize;

				network.containers.sendSetSlot(x, y, z, row, col, itemId, stackSize);
			}
		}
	}

	/** Apply a full authoritative snapshot from an open response or re-sync. */
	#onRemoteCrateState(state: RemoteContainerState): void {
		if (!this.#woodCrateOpen || !this.#woodCrateRemote) return;

		const position = this.#woodCrateBlockPos;

		if (
			!position ||
			state.x !== position.x ||
			state.y !== position.y ||
			state.z !== position.z
		) {
			return;
		}

		if (
			!this.#woodCrateLoading &&
			this.#woodCrateSlots &&
			state.version <= this.#woodCrateVersion
		) {
			return;
		}

		const { width, height, slots } = state;

		if (
			width < 1 ||
			width > 8 ||
			height < 1 ||
			height > 8 ||
			slots.length !== width * height
		) {
			return;
		}

		const savedSlots = new Array<SavedBlockInventory["slots"][number]>(height);
		const lastSent = PlayerHud.createCrateSnapshot(width, height);

		for (let row = 0; row < height; row++) {
			const savedRow = new Array<SavedBlockInventory["slots"][number][number]>(
				width,
			);
			const snapshotRow = lastSent[row];
			const rowOffset = row * width;

			for (let col = 0; col < width; col++) {
				const remoteSlot = slots[rowOffset + col];
				const { itemId, stackSize } = remoteSlot;

				snapshotRow[col].itemId = itemId;
				snapshotRow[col].stackSize = stackSize;

				savedRow[col] = itemId === 0 ? null : { itemId, stackSize };
			}

			savedSlots[row] = savedRow;
		}

		const saved: SavedBlockInventory = {
			width,
			height,
			slots: savedSlots,
		};

		this.#woodCrateVersion = state.version;
		this.#woodCrateSavedState = saved;
		this.#woodCrateSlots = buildBlockInventorySlots(saved);
		this.#woodCrateLastSent = lastSent;
		this.#woodCrateLoading = false;

		this.#attachCrateSlotListeners();
		this.#refreshWoodCrateContent();
	}

	/** Apply one authoritative slot delta from another viewer (or our echo). */
	#applyRemoteCrateCell(update: RemoteContainerSlotUpdate): void {
		if (!this.#woodCrateOpen || !this.#woodCrateRemote) return;

		const position = this.#woodCrateBlockPos;

		if (
			!position ||
			update.x !== position.x ||
			update.y !== position.y ||
			update.z !== position.z ||
			update.version < this.#woodCrateVersion
		) {
			return;
		}

		const slot = this.#woodCrateSlots?.[update.row]?.[update.col];
		const previous = this.#woodCrateLastSent?.[update.row]?.[update.col];

		if (!slot || !previous) return;

		this.#woodCrateVersion = update.version;
		previous.itemId = update.itemId;
		previous.stackSize = update.stackSize;

		this.#woodCrateApplyingRemote = true;

		try {
			if (update.itemId === 0 || update.stackSize <= 0) {
				slot.clearItemSlots();
				return;
			}

			try {
				const item = Item.createById(update.itemId, update.row, update.col);

				item.stackSize = update.stackSize;
				slot.item = item;
			} catch {
				/*
				 * Unknown item IDs are represented as empty slots rather than
				 * leaving an older, incorrect item visible.
				 */
				previous.itemId = 0;
				previous.stackSize = 0;
				slot.clearItemSlots();
			}
		} finally {
			this.#woodCrateApplyingRemote = false;
		}
	}

	/** The server refused the open/write (or the crate is gone): close up. */
	#onRemoteCrateRejected(rejection: RemoteContainerRejection): void {
		if (!this.#woodCrateOpen || !this.#woodCrateRemote) return;
		const pos = this.#woodCrateBlockPos;
		if (
			!pos ||
			rejection.x !== pos.x ||
			rejection.y !== pos.y ||
			rejection.z !== pos.z
		) {
			return;
		}
		const net = this.#player.networkManager;
		let detail = "is no longer available";
		if (rejection.reason === ContainerRejectReason.TooFar) {
			detail = "is too far away";
		} else if (rejection.reason === ContainerRejectReason.NotCrate) {
			detail = "is not a crate";
		}
		this.hideWoodCrateUI();
		net?.notifySystemMessage(`Crate ${detail} � closed`);
	}

	#moveItemBetweenCrateAndInventory(slot: ItemSlot): boolean {
		const item = slot.item;
		if (!item) return false;

		const inventory = PlayerHud.#inventory.inventory;
		const crateSlots = this.#woodCrateSlots;

		const isInCrate = crateSlots
			? this.slotExistsInRows(slot, crateSlots)
			: false;

		const isInInventory = !isInCrate && this.slotExistsInRows(slot, inventory);

		if (!isInInventory && !isInCrate) return false;

		const targetRows = isInCrate ? inventory : crateSlots;
		if (!targetRows) return false;

		// First try to stack into existing stacks.
		if (this.tryStackItemIntoRows(slot, item, targetRows)) {
			// In-place stack merges bypass slot setters � push explicitly.
			this.#pushCrateDiff();
			return true;
		}

		// Then try to move into the first empty slot.
		const moved = this.tryMoveItemToEmptySlot(slot, item, targetRows);
		if (moved) this.#pushCrateDiff();
		return moved;
	}
	private slotExistsInRows(slot: ItemSlot, rows: ItemSlot[][]): boolean {
		for (let row = 0, rowCount = rows.length; row < rowCount; row++) {
			const slots = rows[row];

			for (let col = 0, colCount = slots.length; col < colCount; col++) {
				if (slots[col] === slot) {
					return true;
				}
			}
		}

		return false;
	}

	private tryStackItemIntoRows(
		sourceSlot: ItemSlot,
		item: Item,
		targetRows: ItemSlot[][],
	): boolean {
		for (let row = targetRows.length - 1; row >= 0; row--) {
			const slots = targetRows[row];

			for (let col = 0, colCount = slots.length; col < colCount; col++) {
				const targetItem = slots[col].item;

				if (!targetItem || targetItem.itemId !== item.itemId) {
					continue;
				}

				const remainder = Item.stackItemAtoB(item, targetItem);

				if (remainder === 0) {
					sourceSlot.clearItemSlots();
					return true;
				}
			}
		}

		return false;
	}

	private tryMoveItemToEmptySlot(
		sourceSlot: ItemSlot,
		item: Item,
		targetRows: ItemSlot[][],
	): boolean {
		for (let row = targetRows.length - 1; row >= 0; row--) {
			const slots = targetRows[row];

			for (let col = 0, colCount = slots.length; col < colCount; col++) {
				const targetSlot = slots[col];

				if (targetSlot.item) {
					continue;
				}

				sourceSlot.clearItemSlots();

				item.row = targetSlot.row;
				item.col = targetSlot.col;

				targetSlot.divItemSlot.appendChild(item.div);
				targetSlot.item = item;

				return true;
			}
		}

		return false;
	}
	private createWoodCrateUI(): HTMLDivElement {
		const overlay = document.createElement("div");
		overlay.id = "woodcrate-overlay";
		overlay.classList.add("woodcrate-overlay");

		const closeButton = document.createElement("button");
		closeButton.innerHTML = "&times;";
		closeButton.classList.add("hud-close-button");
		closeButton.onclick = () => this.hideWoodCrateUI();

		const title = document.createElement("div");
		title.classList.add("woodcrate-title");
		title.textContent = "Wood Crate";

		const content = document.createElement("div");
		content.classList.add("woodcrate-content");

		// Player inventory panel (left, takes most space)
		const playerPanel = document.createElement("div");
		playerPanel.classList.add("woodcrate-panel", "woodcrate-panel--player");
		const playerTitle = document.createElement("div");
		playerTitle.classList.add("woodcrate-panel-title");
		playerTitle.textContent = "Inventory";
		playerPanel.appendChild(playerTitle);

		const playerGrid = document.createElement("div");
		playerGrid.classList.add("woodcrate-grid");
		playerGrid.id = "woodcrate-player-grid";
		this.#woodCratePlayerGrid = playerGrid;
		this.appendInventoryRows(playerGrid);
		playerPanel.appendChild(playerGrid);
		content.appendChild(playerPanel);

		// Block inventory panel (right, compact)
		const blockPanel = document.createElement("div");
		blockPanel.classList.add("woodcrate-panel", "woodcrate-panel--crate");
		const blockTitle = document.createElement("div");
		blockTitle.classList.add("woodcrate-panel-title");
		blockTitle.textContent = "Crate";
		blockPanel.appendChild(blockTitle);

		const blockGrid = document.createElement("div");
		blockGrid.classList.add("woodcrate-grid", "woodcrate-grid--vertical");
		blockGrid.id = "woodcrate-block-grid";
		this.#woodCrateBlockGrid = blockGrid;
		if (this.#woodCrateSlots) {
			for (const row of this.#woodCrateSlots) {
				const rowDiv = document.createElement("div");
				rowDiv.classList.add("woodcrate-row--vertical");
				for (const slot of row) {
					rowDiv.appendChild(slot.divItemSlot);
				}
				blockGrid.appendChild(rowDiv);
			}
		}
		blockPanel.appendChild(blockGrid);
		content.appendChild(blockPanel);

		overlay.appendChild(title);
		overlay.appendChild(content);
		overlay.appendChild(closeButton);
		document.body.appendChild(overlay);

		onSceneDispose(this.#scene, () => {
			overlay.remove();
		});

		return overlay;
	}

	#refreshWoodCrateContent(): void {
		const blockGrid = this.#woodCrateBlockGrid;
		const crateSlots = this.#woodCrateSlots;

		if (!blockGrid || !crateSlots) return;

		const blockFragment = document.createDocumentFragment();

		for (let r = 0, rowCount = crateSlots.length; r < rowCount; r++) {
			const row = crateSlots[r];
			const rowDiv = document.createElement("div");
			rowDiv.classList.add("woodcrate-row--vertical");

			for (let c = 0, colCount = row.length; c < colCount; c++) {
				rowDiv.appendChild(row[c].divItemSlot);
			}

			blockFragment.appendChild(rowDiv);
		}

		blockGrid.replaceChildren(blockFragment);

		const playerGrid = this.#woodCratePlayerGrid;
		if (!playerGrid) return;

		const playerFragment = document.createDocumentFragment();
		this.appendInventoryRows(playerFragment);
		playerGrid.replaceChildren(playerFragment);
	}

	private createMasonTableUI(): HTMLDivElement {
		const overlay = document.createElement("div");
		overlay.id = "mason-overlay";
		overlay.classList.add("mason-overlay");

		const closeButton = document.createElement("button");
		closeButton.innerHTML = "&times;";
		closeButton.classList.add("hud-close-button");
		closeButton.onclick = () => this.hideMasonTableUI();

		const title = document.createElement("div");
		title.classList.add("mason-title");
		title.textContent = "Mason Table";

		const content = document.createElement("div");
		content.classList.add("mason-content");

		const sourcePanel = document.createElement("div");
		sourcePanel.classList.add("mason-panel", "mason-source-panel");

		const sourceTitle = document.createElement("div");
		sourceTitle.classList.add("mason-panel-title");
		sourceTitle.textContent = "Source Block";
		sourcePanel.appendChild(sourceTitle);

		const sourceGrid = document.createElement("div");
		sourceGrid.classList.add("mason-source-grid");

		const sourceBlocks = this.getMasonSourceBlocks();
		for (const def of sourceBlocks) {
			const btn = document.createElement("div");
			btn.classList.add("mason-source-btn");

			const icon = document.createElement("img");
			void applyBlockIcon(icon, def.id);
			icon.classList.add("mason-icon");

			const label = document.createElement("div");
			label.classList.add("mason-source-label");
			label.textContent = def.name
				.split("_")
				.map((p) => p.charAt(0).toUpperCase() + p.slice(1))
				.join(" ");

			btn.appendChild(icon);
			btn.appendChild(label);

			btn.onclick = () => {
				sourceGrid.querySelectorAll(".mason-source-btn").forEach((b) => {
					b.classList.remove("selected");
				});
				btn.classList.add("selected");
				this.#selectedSourceBlockId = def.id;
				this.updateMasonTableAvailability();
			};

			sourceGrid.appendChild(btn);
		}
		sourcePanel.appendChild(sourceGrid);

		const shapePanel = document.createElement("div");
		shapePanel.classList.add("mason-panel", "mason-shape-panel");

		const shapeTitle = document.createElement("div");
		shapeTitle.classList.add("mason-panel-title");
		shapeTitle.textContent = "Shape";
		shapePanel.appendChild(shapeTitle);

		const shapeGrid = document.createElement("div");
		shapeGrid.classList.add("mason-shape-grid");

		const shapes = ["slab", "stairs", "half_wall", "pane", "fence"];
		for (const shape of shapes) {
			const btn = document.createElement("div");
			btn.classList.add("mason-shape-btn");
			btn.dataset.shape = shape;

			const label = document.createElement("div");
			label.classList.add("mason-shape-label");
			label.textContent = shape
				.split("_")
				.map((p) => p.charAt(0).toUpperCase() + p.slice(1))
				.join(" ");

			btn.appendChild(label);

			btn.onclick = () => {
				shapeGrid.querySelectorAll(".mason-shape-btn").forEach((b) => {
					b.classList.remove("selected");
				});
				btn.classList.add("selected");
				this.#selectedShape = shape;
				this.updateMasonTableAvailability();
			};

			shapeGrid.appendChild(btn);
		}
		shapePanel.appendChild(shapeGrid);

		const resultPanel = document.createElement("div");
		resultPanel.classList.add("mason-panel", "mason-result-panel");

		const resultTitle = document.createElement("div");
		resultTitle.classList.add("mason-panel-title");
		resultTitle.textContent = "Result";
		resultPanel.appendChild(resultTitle);

		const resultPreview = document.createElement("div");
		resultPreview.classList.add("mason-result-preview");
		resultPreview.id = "mason-result-preview";
		resultPanel.appendChild(resultPreview);

		const craftButton = document.createElement("button");
		craftButton.classList.add("mason-craft-btn");
		craftButton.textContent = "Craft";
		craftButton.id = "mason-craft-btn";
		craftButton.onclick = () => this.craftMasonRecipe();
		resultPanel.appendChild(craftButton);

		content.appendChild(sourcePanel);
		content.appendChild(shapePanel);
		content.appendChild(resultPanel);

		overlay.appendChild(title);
		overlay.appendChild(content);
		overlay.appendChild(closeButton);
		document.body.appendChild(overlay);

		onSceneDispose(this.#scene, () => {
			overlay.remove();
		});

		return overlay;
	}

	private getMasonSourceBlocks() {
		const sourceBlocks: {
			id: number;
			name: string;
			path: string;
		}[] = [];

		const seen = new Set<number>();
		for (const recipe of MasonRecipes) {
			if (seen.has(recipe.sourceBlockId)) continue;
			seen.add(recipe.sourceBlockId);

			const def = TextureDefinitions.find((t) => t.id === recipe.sourceBlockId);
			if (def) {
				sourceBlocks.push({
					id: def.id,
					name: def.name,
					path: def.path,
				});
			}
		}

		return sourceBlocks.sort((a, b) => a.name.localeCompare(b.name));
	}

	// Engine perf: cold crafting-UI path only. Single recipe lookup shared by
	// availability preview and craft action.
	private findMasonRecipe() {
		if (this.#selectedSourceBlockId === null || this.#selectedShape === null)
			return undefined;
		return MasonRecipes.find(
			(r) =>
				r.sourceBlockId === this.#selectedSourceBlockId &&
				r.targetShape === this.#selectedShape,
		);
	}

	public updateMasonTableAvailability(): void {
		const resultPreview = document.getElementById("mason-result-preview");
		const craftButton = document.getElementById("mason-craft-btn");
		if (!resultPreview || !craftButton) return;

		if (this.#selectedSourceBlockId === null || this.#selectedShape === null) {
			resultPreview.textContent = "Select a source block and shape";
			craftButton.classList.remove("available");
			return;
		}

		const recipe = this.findMasonRecipe();

		if (!recipe) {
			resultPreview.textContent = "No recipe found";
			craftButton.classList.remove("available");
			return;
		}

		const resultDef = TextureDefinitions.find(
			(t) => t.id === recipe.resultBlockId,
		);
		const resultName = resultDef
			? resultDef.name
					.split("_")
					.map((p) => p.charAt(0).toUpperCase() + p.slice(1))
					.join(" ")
			: "Unknown";

		const hasItem = PlayerHud.#inventory.hasItem(recipe.sourceBlockId, 1);

		resultPreview.textContent = hasItem
			? `Result: ${resultName}`
			: `Need: ${resultName.split(" ").slice(0, -1).join(" ") || "source block"}`;

		if (hasItem) {
			craftButton.classList.add("available");
		} else {
			craftButton.classList.remove("available");
		}
	}

	private craftMasonRecipe(): void {
		const recipe = this.findMasonRecipe();

		if (!recipe) return;

		if (!PlayerHud.#inventory.hasItem(recipe.sourceBlockId, 1)) {
			const craftButton = document.getElementById("mason-craft-btn");
			if (craftButton) {
				craftButton.classList.add("shake");
				setTimeout(() => craftButton.classList.remove("shake"), 300);
			}
			return;
		}

		PlayerHud.#inventory.removeItems(recipe.sourceBlockId, 1);
		PlayerHud.#inventory.createAndAddItem(recipe.resultBlockId, 1);
		this.updateMasonTableAvailability();
	}

	public get selectedHotbarSlot(): number {
		return this.#selectedHotbarSlot;
	}

	public set selectedHotbarSlot(slot: number) {
		this.#selectedHotbarSlot = slot;
		this.updateHotbarSelection();
	}
	private updateHotbarSelection(): void {
		const selected = this.#selectedHotbarSlot;
		const hotbarSlots = this.#hotbarSlots;

		for (let i = 0, len = hotbarSlots.length; i < len; i++) {
			const slot = hotbarSlots[i];
			const shouldBeSelected = i === selected;

			if (slot.classList.contains("selected") !== shouldBeSelected) {
				slot.classList.toggle("selected", shouldBeSelected);
			}
		}

		if (this.#heldItemNameTimeout) {
			clearTimeout(this.#heldItemNameTimeout);
			this.#heldItemNameTimeout = undefined;
		}

		const itemSlot = PlayerHud.#inventory.inventory[0][selected];
		const item = itemSlot?.item;
		const itemName = item ? item.name : "";
		const nameDiv = PlayerHud.#heldItemNameDiv;

		if ((nameDiv.dataset.itemName ?? "") !== itemName) {
			nameDiv.dataset.itemName = itemName;
			nameDiv.textContent = itemName;
			this.#heldItemNameDivCachedWidth = 0;
		}

		if (!itemName) {
			nameDiv.classList.remove("visible");
			return;
		}

		nameDiv.classList.add("visible");

		this.#heldItemNameTimeout = window.setTimeout(() => {
			nameDiv.classList.remove("visible");
		}, 2000);

		if (this.#heldItemNameDivCachedWidth === 0) {
			this.#heldItemNameDivCachedWidth = nameDiv.getBoundingClientRect().width;
		}

		const slotRect = itemSlot.divItemSlot.getBoundingClientRect();
		const widthOffset =
			slotRect.left +
			slotRect.width * 0.5 -
			this.#heldItemNameDivCachedWidth * 0.5;

		const left = `${widthOffset}px`;
		if (nameDiv.style.left !== left) {
			nameDiv.style.left = left;
		}
	}

	private initializeDebugPanel(): void {
		if (PlayerHud.debugPanelDiv) return;

		const div = document.createElement("div");
		div.id = "debug-panel";
		if (!PlayerHud.debugPanelVisible) {
			div.style.display = "none";
		}
		document.body.appendChild(div);
		PlayerHud.debugPanelDiv = div;

		const sliders: Array<{
			label: string;
			id?: string;
			min: number;
			max: number;
			value?: string;
			divider?: number;
			onValue: (value: number) => void;
		}> = [
			{
				label: "Time of Day",
				id: "timeSlider",
				min: 0,
				max: 1000,
				divider: 1000,
				onValue: (value) => Map1.setTime(value),
			},
			{
				label: "Time Scale",
				min: 0,
				max: 300, // 0.0 to 20.0
				value: "10", // Default to 1.0 (10 / 10)
				divider: 10,
				onValue: (value) => (Map1.timeScale = value),
			},
			{
				label: "Fog Start",
				min: 0,
				max: 3000,
				value: MapFog.getFogStart(false).toString(),
				onValue: (value) => MapFog.setFogStartOverride(value),
			},
			{
				label: "Fog End",
				min: 0,
				// The above-water fog end tracks the far-tile horizon (~8600 blocks
				// with FAR_TILE_DISTANCE 256), so the slider range must cover it or
				// the initial value clamps down the moment the slider is built.
				max: Math.ceil(Math.max(3000, MapFog.getFogEnd(false))),
				value: MapFog.getFogEnd(false).toString(),
				onValue: (value) => MapFog.setFogEndOverride(value),
			},
			{
				label: "Wetness",
				min: 0,
				max: 100,
				value: ((WorldEnvironment.instance?.wetness || 0) * 100).toString(),
				divider: 100,
				onValue: (value) => {
					if (WorldEnvironment.instance) {
						WorldEnvironment.instance.wetness = value;
					}
				},
			},
			{
				/*
				 * Caps the rain rather than replacing it, so the weather
				 * schedule keeps running and the rain comes back on its own
				 * once the ceiling is raised again. 100 = untouched, 0 = off.
				 */
				label: "Rain Ceiling",
				min: 0,
				max: 100,
				value: "100",
				divider: 100,
				onValue: (value) => Map1.setRainCeiling(value),
			},
			// Playtest hook for the attribute-modifier layer: these push
			// multipliers exactly like a mod would ("debug:" sources).
			{
				label: "Move Speed x",
				min: 25,
				max: 300,
				value: "100",
				divider: 100,
				onValue: (value) =>
					Map1.mainPlayer?.stats.attributes.set(
						"debug:moveSpeed",
						"moveSpeed",
						value,
					),
			},
			{
				label: "Jump Height x",
				min: 25,
				max: 300,
				value: "100",
				divider: 100,
				onValue: (value) =>
					Map1.mainPlayer?.stats.attributes.set(
						"debug:jumpHeight",
						"jumpHeight",
						value,
					),
			},
		];

		for (let i = 0; i < sliders.length; i++) {
			const spec = sliders[i];

			const label = document.createElement("div");
			label.innerText = spec.label;
			label.className = "debug-slider-label";
			if (i > 0) label.style.marginTop = "10px";
			div.appendChild(label);

			const slider = document.createElement("input");
			slider.type = "range";
			slider.min = String(spec.min);
			slider.max = String(spec.max);
			if (spec.id) slider.id = spec.id;
			if (spec.value !== undefined) slider.value = spec.value;
			slider.style.width = "100%";
			slider.oninput = () => {
				spec.onValue(parseFloat(slider.value) / (spec.divider ?? 1));
			};
			div.appendChild(slider);
		}
	}

	/** Toggle visibility of all persistent HUD elements via the `hud-hidden` body class. */
	public static toggleHud(): void {
		PlayerHud.#hudHidden = !PlayerHud.#hudHidden;
		document.body.classList.toggle("hud-hidden", PlayerHud.#hudHidden);
	}

	public static toggleDebugInfo(): void {
		if (PlayerHud.debugPanelDiv) {
			if (PlayerHud.debugPanelVisible) {
				PlayerHud.hideDebugPanel();
			} else {
				PlayerHud.showDebugPanel();
			}
		}
	}

	public static showDebugPanel(): void {
		if (PlayerHud.debugPanelDiv) {
			PlayerHud.removeDebugInfo("Faces");
			PlayerHud.debugPanelDiv.style.display = "block";
			PlayerHud.debugPanelVisible = true;
			// The profiler is off by default to avoid its per-frame overhead;
			// the debug panel is the one place its readings are surfaced, so
			// start recording here. F5 can also enable it independently.
			if (!frameProfiler.isEnabled()) frameProfiler.setEnabled(true);
		}
	}

	public static hideDebugPanel(): void {
		if (PlayerHud.debugPanelDiv) {
			PlayerHud.debugPanelDiv.style.display = "none";
			PlayerHud.debugPanelVisible = false;
			if (frameProfiler.isEnabled()) frameProfiler.setEnabled(false);
		}
	}

	private static getOrCreateGroup(
		panel: HTMLDivElement,
		category: string,
	): {
		container: HTMLDivElement;
		toggle: HTMLSpanElement;
		body: HTMLDivElement;
	} {
		const existing = PlayerHud.groupContainers[category];
		if (existing) return existing;

		let textContainer = panel.firstElementChild as HTMLDivElement | null;
		if (textContainer?.className !== "debug-info-container") {
			textContainer = document.createElement("div");
			textContainer.className = "debug-info-container";
			panel.prepend(textContainer);
		}

		const groupContainer = document.createElement("div");
		groupContainer.className = "debug-group";

		const toggle = document.createElement("span");
		toggle.className = "debug-group-toggle";
		toggle.textContent = "? ";

		const label = document.createElement("span");
		label.className = "debug-group-label";
		label.textContent = PlayerHud.CATEGORY_LABELS[category] ?? category;

		const header = document.createElement("div");
		header.className = "debug-group-header";
		header.appendChild(toggle);
		header.appendChild(label);

		const body = document.createElement("div");
		body.className = "debug-group-body";

		groupContainer.appendChild(header);
		groupContainer.appendChild(body);

		textContainer.appendChild(groupContainer);

		const collapsed = PlayerHud.DEFAULT_COLLAPSED.has(category);
		body.style.display = collapsed ? "none" : "block";
		toggle.textContent = collapsed ? "? " : "? ";

		header.addEventListener("click", () => {
			const isHidden = body.style.display === "none";
			body.style.display = isHidden ? "block" : "none";
			toggle.textContent = isHidden ? "? " : "? ";
		});

		const entry = { container: groupContainer, toggle, body };
		PlayerHud.groupContainers[category] = entry;
		PlayerHud.groupOrder.push(category);
		return entry;
	}

	public static updateDebugInfo(
		key: string,
		value: string | number,
		category?: string,
	): void {
		const panel = PlayerHud.debugPanelDiv;
		if (!panel) return;

		const stringValue = String(value);
		const row = PlayerHud.infoRows[key];

		if (row) {
			if (row.valueSpan && row.valueSpan.textContent !== stringValue) {
				row.valueSpan.textContent = stringValue;
			}
			return;
		}

		const group = category ?? "general";
		const groupEntry = PlayerHud.getOrCreateGroup(panel, group);

		const container = document.createElement("div");
		container.className = "debug-row";

		const keySpan = document.createElement("span");
		keySpan.className = "debug-key";
		if (category) keySpan.dataset.cat = category;
		keySpan.textContent = `${key}: `;

		const valueSpan = document.createElement("span");
		valueSpan.className = "debug-value";
		valueSpan.textContent = stringValue;

		container.appendChild(keySpan);
		container.appendChild(valueSpan);

		groupEntry.body.appendChild(container);

		PlayerHud.infoRows[key] = {
			container,
			valueSpan,
		};
	}

	public static removeDebugInfo(key: string): void {
		const row = PlayerHud.infoRows[key];
		if (!row) return;

		row.container.remove();
		delete PlayerHud.infoRows[key];
	}

	private initializeTooltip(): void {
		if (PlayerHud.itemTooltipDiv) return;

		const tooltip = document.createElement("div");
		tooltip.id = "item-tooltip";
		document.body.appendChild(tooltip);
		PlayerHud.itemTooltipDiv = tooltip;

		// Bound once for the tooltip's lifetime. While the tooltip is hidden
		// this only writes two numbers per event.
		document.addEventListener("mousemove", PlayerHud.#onTooltipMouseMove);
	}

	public static showItemTooltip(text: string, event: MouseEvent): void {
		const tooltip = PlayerHud.itemTooltipDiv;
		if (!tooltip) return;

		const item = PlayerInventory.currentlyHoveredSlot?.item;

		if (item) {
			if (tooltip.dataset.itemName !== item.name) {
				tooltip.dataset.itemName = item.name;
				tooltip.dataset.itemDesc = item.description ?? "";

				let nameDiv = tooltip.firstElementChild as HTMLDivElement | null;
				if (nameDiv?.className !== "item-tooltip-name") {
					tooltip.textContent = "";

					nameDiv = document.createElement("div");
					nameDiv.className = "item-tooltip-name";
					tooltip.appendChild(nameDiv);
				}

				nameDiv.textContent = item.name;

				const arrowStats = getArrowTooltipStats(item.itemId);
				const toolStats = getToolTooltipStats(item.itemId);
				const durabilityStats = getDurabilityTooltip(item);
				const stats = [arrowStats, toolStats, durabilityStats]
					.filter(Boolean)
					.join("\n");
				const desc = stats ? `${item.description}\n${stats}` : item.description;
				let descDiv = nameDiv.nextElementSibling as HTMLDivElement | null;

				if (desc) {
					if (descDiv?.className !== "item-tooltip-desc") {
						descDiv = document.createElement("div");
						descDiv.className = "item-tooltip-desc";
						tooltip.appendChild(descDiv);
					}

					descDiv.textContent = desc;
				} else if (descDiv) {
					descDiv.remove();
				}
			}
		} else if (tooltip.dataset.fallbackText !== text) {
			tooltip.dataset.itemName = "";
			tooltip.dataset.itemDesc = "";
			tooltip.dataset.fallbackText = text;
			tooltip.textContent = text;
		}

		PlayerHud.#tooltipVisible = true;
		tooltip.classList.add("visible");

		// Place immediately from this event so the tooltip never appears at a
		// stale position; a transform write does not invalidate layout.
		PlayerHud.#tooltipPendingX = event.clientX + 12;
		PlayerHud.#tooltipPendingY = event.clientY - 32;
		PlayerHud.#applyTooltipPosition();
	}

	static #onTooltipMouseMove = (event: MouseEvent): void => {
		PlayerHud.#tooltipPendingX = event.clientX + 12;
		PlayerHud.#tooltipPendingY = event.clientY - 32;

		if (!PlayerHud.#tooltipVisible) {
			// Drop any pending write for a tooltip that is no longer shown.
			if (PlayerHud.#tooltipRafId !== null) {
				cancelAnimationFrame(PlayerHud.#tooltipRafId);
				PlayerHud.#tooltipRafId = null;
			}
			return;
		}

		if (PlayerHud.#tooltipRafId === null) {
			PlayerHud.#tooltipRafId = requestAnimationFrame(
				PlayerHud.#applyTooltipPosition,
			);
		}
	};

	static #applyTooltipPosition = (): void => {
		PlayerHud.#tooltipRafId = null;

		const tooltip = PlayerHud.itemTooltipDiv;
		if (!tooltip || !PlayerHud.#tooltipVisible) return;

		tooltip.style.transform = `translate3d(${PlayerHud.#tooltipPendingX}px, ${PlayerHud.#tooltipPendingY}px, 0)`;
	};

	public static hideItemTooltip(): void {
		const tooltip = PlayerHud.itemTooltipDiv;
		if (!tooltip) return;

		PlayerHud.#tooltipVisible = false;
		tooltip.classList.remove("visible");

		if (PlayerHud.#tooltipRafId !== null) {
			cancelAnimationFrame(PlayerHud.#tooltipRafId);
			PlayerHud.#tooltipRafId = null;
		}
	}

	public updateStats(): void {
		// player.stats is a non-nullable getter (Player.ts).
		const stats = this.#player.stats;

		const states = this.#statBarStates;

		let state = states[0];
		let value = stats.health;
		let max = stats.maxHealth;

		if (value !== state.value || max !== state.max) {
			state.value = value;
			state.max = max;
			state.pct = setBar(this.#healthBarFill, state.pct, statPct(value, max));
		}

		state = states[1];
		value = stats.hunger;
		max = stats.maxHunger;

		if (value !== state.value || max !== state.max) {
			state.value = value;
			state.max = max;
			state.pct = setBar(this.#hungerBarFill, state.pct, statPct(value, max));
		}

		state = states[2];
		value = stats.stamina;
		max = stats.maxStamina;

		if (value !== state.value || max !== state.max) {
			state.value = value;
			state.max = max;
			state.pct = setBar(this.#staminaBarFill, state.pct, statPct(value, max));
		}

		state = states[3];
		value = stats.mana;
		max = stats.maxMana;

		if (value !== state.value || max !== state.max) {
			state.value = value;
			state.max = max;
			state.pct = setBar(this.#manaBarFill, state.pct, statPct(value, max));
		}

		const xp = stats.xp;
		const xpLevel = stats.xpLevel;
		const xpState = this.#xpState;
		const levelChanged = xpLevel !== this.#prevXpLevel;

		if (xp !== xpState.value || levelChanged) {
			const requiredXp = stats.xpForNextLevel();

			xpState.value = xp;
			xpState.need = requiredXp;
			xpState.pct = setBar(
				this.#xpBarFill,
				xpState.pct,
				Number.isFinite(requiredXp) ? statPct(xp, requiredXp) : 1,
			);
		}

		if (levelChanged) {
			this.#prevXpLevel = xpLevel;
			this.#xpLevelLabel.textContent = `Lv ${xpLevel}`;
		}

		this.updateBossBar();
	}

	// --- Station UI (kiln / furnace / whetstone) ---
	//
	// A thin delegate. The panel itself lives in StationUi because it needs a
	// non-trivial teardown � an Escape handler, a per-frame reach check and a
	// runtime change hook � and PlayerHud is already ~2000 lines of hand-rolled
	// DOM with no room for another 200.

	#stationUi: StationUi | null = null;

	private get stationUi(): StationUi {
		if (this.#stationUi === null) {
			this.#stationUi = new StationUi(this.#scene, this.#player);
		}
		return this.#stationUi;
	}

	public get isStationOpen(): boolean {
		return this.#stationUi !== null && this.#stationUi.isOpen;
	}

	// ─── Belt panel ─────────────────────────────────────────────────────────

	#beltUi: BeltUi | null = null;
	#previewColumn!: HTMLDivElement;

	public showBeltUI(
		x: number,
		y: number,
		z: number,
		blockId: number,
		host: MachineHost | null = null,
		localY = y,
	): void {
		if (this.#beltUi === null) {
			this.#beltUi = new BeltUi(this.#player);
		}
		// The belt section lives inside the inventory screen, swapping out the
		// necklace row and the secure panel.
		if (!this.#inventoryOpen) {
			this.toggleInventory();
		}
		this.#beltUi.show(x, y, z, blockId, host, localY);
		this.#setBeltSectionVisible(true);
	}

	#setBeltSectionVisible(visible: boolean): void {
		// The belt section replaces the whole armour panel (armour,
		// accessories) and the secure panel.
		this.#armorPanel.container.style.display = visible ? "none" : "";
		this.#securePanel.container.style.display = visible ? "none" : "";

		const belt = this.#beltUi;
		if (belt === null) return;
		if (visible) {
			if (belt.container.parentElement !== this.#previewColumn) {
				this.#previewColumn.appendChild(belt.container);
			}
		} else {
			belt.container.remove();
		}
	}

	// ─── Mod loadout ────────────────────────────────────────────────────────

	#modPanel: ModPanel | null = null;

	public toggleModPanel(): void {
		if (this.#modPanel === null) {
			this.#modPanel = new ModPanel(this.#player);
		}
		this.#modPanel.toggle();
	}

	public showStationUI(x: number, y: number, z: number): void {
		this.stationUi.show(x, y, z);
	}

	public hideStationUI(): void {
		this.#stationUi?.hide();
	}

	/** Drives the station panel's reach check and progress redraw. */
	public updateStationUI(): void {
		this.#stationUi?.update();
	}

	/** Apply a completed whetstone repair, which mutates an item rather than
	 *  producing a new one. */
	public onStationRepairCompleted(): void {
		this.#stationUi?.applyPendingRepair();
	}
}
