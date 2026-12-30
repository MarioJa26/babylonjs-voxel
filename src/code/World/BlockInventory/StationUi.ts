import { onSceneDispose, type SceneContext } from "@/code/Engine";
import {
	closeUi,
	isUiOpen,
	openUi,
	UiFocus,
} from "@/code/Lib/GameRuntimeState";
import { Map1 } from "@/code/Maps/Map1";
import type {
	RemoteStationManager,
	RemoteStationSlotUpdate,
	RemoteStationState,
} from "@/code/Network/Remote/RemoteStationManager";
import { InventoryScrollState } from "@/code/Player/Inventory/InventoryScrollState";
import { Item } from "@/code/Player/Inventory/Item";
import { getItemMaxStack } from "@/code/Player/Inventory/ItemRegistry";
import { ItemSlot } from "@/code/Player/Inventory/ItemSlot";
import type { Player } from "@/code/Player/Player";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	getStationState,
	saveStationState,
	stationKindForBlock,
} from "./StationManager";
import {
	setStationChangeHandler,
	setWhetstoneRepairHandler,
} from "./StationRuntime";
import {
	canAcceptStationOutput,
	canProcess,
	findStationRecipe,
	type ItemStack,
	isFuel,
	STATION_KINDS,
	STATION_RECIPES,
	type StationKind,
	type StationState,
	stationProgress,
} from "./StationTypes";

const STATION_TITLES: Readonly<Record<StationKind, string>> = {
	kiln: "Kiln",
	furnace: "Furnace",
	whetstone: "Whetstone",
	crucible: "Crucible",
	anvil: "Anvil",
	smeltery: "Smeltery",
};

const CELL_LABELS = ["Input", "Fuel", "Result"] as const;

const CLOSE_RANGE = 64;
const CLOSE_RANGE_SQ = CLOSE_RANGE * CLOSE_RANGE;

const FLAME_FULL_TICKS = 240;

export function isRepairStation(kind: StationKind): boolean {
	let found = false;
	for (const recipe of STATION_RECIPES) {
		if (recipe.kind !== kind) continue;
		found = true;
		if (recipe.resultId !== 0) return false;
	}
	return found;
}

export function makeStationItem(stack: ItemStack | null): Item | null {
	if (stack === null) return null;
	try {
		const item = Item.createById(stack.itemId, -1, -1);
		item.stackSize = stack.stackSize;
		return item;
	} catch {
		return null;
	}
}

export function describeStation(state: StationState): string {
	const recipe = findStationRecipe(state.kind, state.input?.itemId ?? 0);

	if (
		state.output !== null &&
		(recipe === undefined ||
			!canAcceptStationOutput(
				state.output,
				recipe.resultId,
				recipe.resultCount,
				getItemMaxStack(recipe.resultId),
			))
	) {
		return "Ready — take the result";
	}

	if (recipe === undefined) {
		if (state.input !== null) return "This station cannot use that";
		if (state.kind === "kiln") return "Put wood or coal in the fuel slot";
		if (state.kind === "whetstone") return "Put a worn tool on the stone";
		return "Nothing to work on";
	}

	if (
		recipe.usesFuel &&
		recipe.fuelIsMaterial !== true &&
		state.burnRemaining <= 0
	) {
		return state.fuel === null ? "Needs fuel" : "Not lit";
	}

	return isRepairStation(state.kind) ? "Repairing…" : "Smelting…";
}

function stackOrNull(stack: {
	itemId: number;
	stackSize: number;
}): ItemStack | null {
	if (stack.itemId === 0 || stack.stackSize === 0) return null;
	return { itemId: stack.itemId, stackSize: stack.stackSize };
}

function stationKindFromId(id: number): StationKind | undefined {
	return STATION_KINDS[id];
}

function progressFraction(
	smeltProgress: number,
	kind: StationKind | undefined,
	inputId: number,
): number {
	if (kind === undefined) return 0;
	const recipe = findStationRecipe(kind, inputId);
	if (recipe === undefined || recipe.smeltTicks <= 0) return 0;
	const frac = smeltProgress / recipe.smeltTicks;
	return frac > 1 ? 1 : frac < 0 ? 0 : frac;
}

function isRemote(): boolean {
	return Map1.mainPlayer?.networkManager?.isConnected === true;
}

export class StationUi {
	#scene: SceneContext;
	#player: Player;

	#open = false;
	#disposed = false;
	#div: HTMLDivElement | null = null;
	#panel: HTMLDivElement | null = null;
	#pos: { x: number; y: number; z: number } | null = null;
	#kind: StationKind = "furnace";

	#inputItem: Item | null = null;
	#fuelItem: Item | null = null;
	#outputItem: Item | null = null;

	#slots: ItemSlot[] = [];
	#syncing = false;
	#keyHandler: ((e: KeyboardEvent) => void) | null = null;
	#statusLabel: HTMLSpanElement | null = null;
	#title: HTMLDivElement | null = null;

	#inputCell: HTMLDivElement | null = null;
	#fuelCell: HTMLDivElement | null = null;
	#outputCell: HTMLDivElement | null = null;
	#flame: HTMLDivElement | null = null;
	#flameFill: HTMLDivElement | null = null;
	#arrow: HTMLDivElement | null = null;
	#arrowFill: HTMLDivElement | null = null;
	#repairProgress: HTMLDivElement | null = null;
	#repairFill: HTMLDivElement | null = null;

	#inventoryGrid: HTMLDivElement | null = null;
	#disposeInventoryScroll: (() => void) | null = null;
	#hotbarGrid: HTMLDivElement | null = null;
	#inventoryBorrowed = false;
	#borrowedSlots: {
		div: HTMLDivElement;
		parent: HTMLElement;
		index: number;
	}[] = [];
	#hotbarWrapper: HTMLElement | null = null;
	#hotbarDisplay = "";

	constructor(scene: SceneContext, player: Player) {
		this.#scene = scene;
		this.#player = player;
	}

	public get isOpen(): boolean {
		return this.#open;
	}

	public show(x: number, y: number, z: number): void {
		if (this.#open) {
			this.hide();
			return;
		}

		const kind = stationKindForBlock(getBlockByWorldCoords(x, y, z) ?? 0);
		if (kind === undefined) return;

		this.#open = true;
		this.#pos = { x, y, z };
		this.#kind = kind;

		if (isRemote()) {
			this.#subscribeRemote(x, y, z);
			this.#inputItem = null;
			this.#fuelItem = null;
			this.#outputItem = null;
		} else {
			this.#reload();
		}

		if (this.#div === null) this.#div = this.#build();

		this.#div.style.display = "flex";
		this.#div.dataset.stationKind = kind;
		if (this.#title !== null) this.#title.textContent = STATION_TITLES[kind];

		this.#applyLayout(kind);
		this.#borrowInventory();
		this.#applySlotConstraints(kind);
		this.#syncSlots();

		openUi(UiFocus.station);
		this.#activateInventoryControls();
		document.exitPointerLock();

		this.#keyHandler = (e: KeyboardEvent): void => {
			if (!this.#open) return;
			if (e.key !== "Escape" && e.key !== "Tab") return;
			e.preventDefault();
			e.stopPropagation();
			if (e.type === "keydown") this.hide();
		};
		window.addEventListener("keydown", this.#keyHandler, true);
		window.addEventListener("keyup", this.#keyHandler, true);

		setStationChangeHandler(this.#onRuntimeChanged);
		setWhetstoneRepairHandler(this.#onRepairCompleted);
		this.#refresh();
	}

	#onRuntimeChanged = (): void => {
		if (this.#open) this.#refresh();
	};

	#remoteManager(): RemoteStationManager | null {
		return Map1.mainPlayer?.networkManager?.stations ?? null;
	}

	#subscribeRemote(x: number, y: number, z: number): void {
		const remote = this.#remoteManager();
		if (remote === null) return;

		remote.setCallbacks({
			onState: (state) => {
				if (!this.#open || this.#pos === null) return;
				if (
					state.x !== this.#pos.x ||
					state.y !== this.#pos.y ||
					state.z !== this.#pos.z
				) {
					return;
				}
				this.#applyRemoteState(state);
			},
			onSlotUpdate: (update) => {
				if (!this.#open || this.#pos === null) return;
				if (
					update.x !== this.#pos.x ||
					update.y !== this.#pos.y ||
					update.z !== this.#pos.z
				) {
					return;
				}
				this.#applyRemoteUpdate(update);
			},
			onRejected: () => {
				this.hide();
			},
			onResultClaimed: (claimed) => {
				if (!this.#open || this.#pos === null) return;
				if (
					claimed.x !== this.#pos.x ||
					claimed.y !== this.#pos.y ||
					claimed.z !== this.#pos.z
				) {
					return;
				}
				const item = makeStationItem({
					itemId: claimed.itemId,
					stackSize: claimed.stackSize,
				});
				if (item !== null) this.#player.playerInventory.addItem(item);
			},
		});

		remote.open(x, y, z).catch(() => this.hide());
	}

	#applyRemoteState(state: RemoteStationState): void {
		const kind = stationKindFromId(state.kind);
		if (kind !== undefined && kind !== this.#kind) {
			this.#kind = kind;
			this.#applyLayout(kind);
			this.#applySlotConstraints(kind);
			if (this.#title !== null) this.#title.textContent = STATION_TITLES[kind];
			if (this.#div !== null) this.#div.dataset.stationKind = kind;
		}
		this.#inputItem = makeStationItem(stackOrNull(state.input));
		this.#fuelItem = makeStationItem(stackOrNull(state.fuel));
		this.#outputItem = makeStationItem(stackOrNull(state.output));
		this.#syncSlots();
		this.#refreshBar(
			state.smeltProgress,
			state.lit,
			state.burnRemaining,
			state.kind,
		);
	}

	#applyRemoteUpdate(update: RemoteStationSlotUpdate): void {
		if (update.slot === 0) {
			this.#inputItem = makeStationItem(
				update.itemId === 0
					? null
					: { itemId: update.itemId, stackSize: update.stackSize },
			);
		} else if (update.slot === 1) {
			this.#fuelItem = makeStationItem(
				update.itemId === 0
					? null
					: { itemId: update.itemId, stackSize: update.stackSize },
			);
		} else if (update.slot === 2) {
			this.#outputItem = makeStationItem(
				update.itemId === 0
					? null
					: { itemId: update.itemId, stackSize: update.stackSize },
			);
		}

		this.#syncSlots();
		this.#refreshBar(
			update.smeltProgress,
			update.lit,
			update.burnRemaining,
			this.#remoteKindId(),
		);
	}

	#remoteKindId(): number {
		return Math.max(0, STATION_KINDS.indexOf(this.#kind));
	}

	#refreshBar(
		progress: number,
		lit: boolean,
		burnRemaining: number,
		kindId: number,
	): void {
		const kind = STATION_KINDS[kindId];

		this.#updateIndicators(
			progressFraction(progress, kind, this.#inputItem?.itemId ?? 0),
			lit,
			burnRemaining,
			kind ?? this.#kind,
		);
		if (kind === undefined) return;

		const status = this.#statusLabel;
		if (status !== null) {
			status.textContent = describeStation({
				kind,
				capTier: 0,
				input: this.#stackOf(this.#inputItem),
				fuel: this.#stackOf(this.#fuelItem),
				output: this.#stackOf(this.#outputItem),
				smeltProgress: progress,
				burnRemaining,
			});
		}
	}

	#onRepairCompleted = (): void => {
		if (this.#open) this.applyPendingRepair();
	};

	public hide(): void {
		this.#close(true);
	}

	public dispose(): void {
		this.#disposed = true;
		this.#close(false);
		this.#disposeInventoryScroll?.();
		this.#disposeInventoryScroll = null;
		this.#div?.remove();
		this.#div = null;
		this.#panel = null;
		this.#inputCell = null;
		this.#fuelCell = null;
		this.#outputCell = null;
		this.#flame = null;
		this.#flameFill = null;
		this.#arrow = null;
		this.#arrowFill = null;
		this.#repairProgress = null;
		this.#repairFill = null;
		this.#inventoryGrid = null;
		this.#hotbarGrid = null;
		this.#statusLabel = null;
		this.#title = null;
		this.#slots.length = 0;
	}

	#close(restorePointerLock: boolean): void {
		if (!this.#open) return;
		this.#open = false;
		this.#pos = null;
		setStationChangeHandler(null);
		setWhetstoneRepairHandler(null);

		this.#remoteManager()?.setCallbacks({});

		if (this.#div !== null) this.#div.style.display = "none";

		const handler = this.#keyHandler;
		if (handler !== null) {
			window.removeEventListener("keydown", handler, true);
			window.removeEventListener("keyup", handler, true);
			this.#keyHandler = null;
		}

		this.#restoreInventory();
		this.#restoreWalkingControls();
		closeUi(UiFocus.station);

		if (restorePointerLock && !this.#disposed && !isUiOpen()) {
			this.#requestPointerLock();
		}
	}

	#activateInventoryControls(): void {
		const walking = this.#player.defaultKeyboardControls;
		walking.stopBlockBreaking();
		const inventory = this.#player.playerInventory.inventoryControls;
		inventory.underlyingControls = walking;
		this.#player.keyboardControls = inventory;
	}

	#restoreWalkingControls(): void {
		this.#player.keyboardControls = this.#player.defaultKeyboardControls;
	}

	#requestPointerLock(): void {
		document.querySelector("canvas")?.requestPointerLock();
	}

	#applyLayout(kind: StationKind): void {
		let fuelIsMaterial = false;
		let usesFuel = false;
		let hasResult = false;
		for (const recipe of STATION_RECIPES) {
			if (recipe.kind !== kind) continue;
			if (recipe.fuelIsMaterial === true) fuelIsMaterial = true;
			if (recipe.usesFuel) usesFuel = true;
			if (recipe.resultId !== 0) hasResult = true;
		}

		this.#inputCell?.classList.toggle("is-hidden", fuelIsMaterial);
		this.#fuelCell?.classList.toggle("is-hidden", !usesFuel);
		this.#flame?.classList.toggle("is-hidden", !usesFuel);
		this.#outputCell?.classList.toggle("is-hidden", !hasResult);
		this.#arrow?.classList.toggle("is-hidden", !hasResult);
		this.#repairProgress?.classList.toggle("is-hidden", hasResult);
	}

	#borrowInventory(): void {
		if (this.#inventoryBorrowed) return;

		const main = this.#inventoryGrid;
		const hotbar = this.#hotbarGrid;
		if (main === null || hotbar === null) return;

		const inventory = this.#player.playerInventory.inventory;
		if (inventory.length === 0) return;

		const mainFragment = document.createDocumentFragment();
		for (let row = inventory.length - 1; row >= 1; row--) {
			const rowDiv = document.createElement("div");
			rowDiv.className = "station-inventory-row";

			const invRow = inventory[row];
			for (let col = 0; col < invRow.length; col++) {
				this.#borrowSlot(invRow[col].divItemSlot, rowDiv);
			}

			mainFragment.appendChild(rowDiv);
		}
		main.replaceChildren(mainFragment);

		const hotbarFragment = document.createDocumentFragment();
		const hotbarRow = inventory[0];
		if (hotbarRow !== undefined) {
			for (let col = 0; col < hotbarRow.length; col++) {
				this.#borrowSlot(hotbarRow[col].divItemSlot, hotbarFragment);
			}
		}
		hotbar.replaceChildren(hotbarFragment);

		const wrapper = document.getElementById("hotbar-wrapper");
		if (wrapper !== null) {
			this.#hotbarWrapper = wrapper;
			this.#hotbarDisplay = wrapper.style.display;
			wrapper.style.display = "none";
		}

		this.#inventoryBorrowed = true;
	}

	#borrowSlot(div: HTMLDivElement, target: Node): void {
		const parent = div.parentElement;
		if (parent !== null) {
			this.#borrowedSlots.push({
				div,
				parent,
				index: Array.from(parent.children).indexOf(div),
			});
		}
		target.appendChild(div);
	}

	#restoreInventory(): void {
		if (!this.#inventoryBorrowed) return;

		this.#borrowedSlots.sort((a, b) => a.index - b.index);
		for (const { div, parent } of this.#borrowedSlots) {
			parent.appendChild(div);
		}
		this.#borrowedSlots.length = 0;

		this.#inventoryGrid?.replaceChildren();
		this.#hotbarGrid?.replaceChildren();
		this.#inventoryBorrowed = false;

		if (this.#hotbarWrapper !== null) {
			this.#hotbarWrapper.style.display = this.#hotbarDisplay;
			this.#hotbarWrapper = null;
			this.#hotbarDisplay = "";
		}
	}

	public update(): void {
		if (!this.#open || this.#pos === null) return;

		const p = this.#player.position;
		const dx = p.x - (this.#pos.x + 0.5);
		const dy = p.y - (this.#pos.y + 0.5);
		const dz = p.z - (this.#pos.z + 0.5);
		if (dx * dx + dy * dy + dz * dz <= CLOSE_RANGE_SQ) return;

		this.hide();
	}

	public applyPendingRepair(): void {
		if (this.#kind !== "whetstone") return;
		if (isRemote()) return;

		const item = this.#inputItem;
		if (item === null || !item.isDurable) return;

		const amount =
			findStationRecipe("whetstone", item.itemId)?.repairAmount ?? 0;
		if (amount <= 0) return;

		item.repairDurability(amount);
		this.#commit();
		this.#refresh();
	}

	#reload(): void {
		const pos = this.#pos;
		if (pos === null) return;

		const state = getStationState(pos.x, pos.y, pos.z, this.#kind);
		this.#inputItem = makeStationItem(state.input);
		this.#fuelItem = makeStationItem(state.fuel);
		this.#outputItem = makeStationItem(state.output);
	}

	#commit(): void {
		const pos = this.#pos;
		if (pos === null) return;

		if (isRemote()) return;

		const state = getStationState(pos.x, pos.y, pos.z, this.#kind);
		state.input = this.#stackOf(this.#inputItem);
		state.fuel = this.#stackOf(this.#fuelItem);
		state.output = this.#stackOf(this.#outputItem);
		saveStationState(pos.x, pos.y, pos.z, state);
	}

	#stackOf(item: Item | null): ItemStack | null {
		if (item === null) return null;
		return { itemId: item.itemId, stackSize: item.stackSize };
	}

	#refresh(): void {
		const pos = this.#pos;
		if (pos === null) return;

		const state = getStationState(pos.x, pos.y, pos.z, this.#kind);

		const inputId = state.input?.itemId ?? 0;
		const inputSize = state.input?.stackSize ?? 0;
		const fuelId = state.fuel?.itemId ?? 0;
		const fuelSize = state.fuel?.stackSize ?? 0;
		const outputId = state.output?.itemId ?? 0;
		const outputSize = state.output?.stackSize ?? 0;

		if (
			(this.#inputItem?.itemId ?? 0) !== inputId ||
			(this.#inputItem?.stackSize ?? 0) !== inputSize ||
			(this.#fuelItem?.itemId ?? 0) !== fuelId ||
			(this.#fuelItem?.stackSize ?? 0) !== fuelSize ||
			(this.#outputItem?.itemId ?? 0) !== outputId ||
			(this.#outputItem?.stackSize ?? 0) !== outputSize
		) {
			this.#reload();
			this.#syncSlots();
		}

		this.#updateIndicators(
			stationProgress(state),
			state.burnRemaining > 0,
			state.burnRemaining,
			state.kind,
		);

		const status = this.#statusLabel;
		if (status !== null) status.textContent = describeStation(state);
	}

	#updateIndicators(
		progress: number,
		lit: boolean,
		burnRemaining: number,
		kind: StationKind,
	): void {
		const clamped = progress > 1 ? 1 : progress < 0 ? 0 : progress;
		const arrowFill = this.#arrowFill;
		if (arrowFill !== null) {
			arrowFill.style.transform = `scaleX(${clamped})`;
		}
		const repairFill = this.#repairFill;
		if (repairFill !== null) {
			repairFill.style.transform = `scaleX(${clamped})`;
		}

		const flame = this.#flame;
		const flameFill = this.#flameFill;
		if (flame === null || flameFill === null) return;

		const fuelIsMaterial = findStationRecipe(kind, 0)?.fuelIsMaterial === true;
		const flameLit = fuelIsMaterial
			? this.#fuelItem !== null && isFuel(this.#fuelItem.itemId)
			: lit;
		const fraction = flameLit
			? fuelIsMaterial
				? 1
				: Math.min(1, Math.max(0.08, burnRemaining / FLAME_FULL_TICKS))
			: 0;

		flameFill.style.transform = `scaleY(${fraction})`;
		flame.classList.toggle("is-lit", flameLit);
	}

	#syncSlots(): void {
		if (this.#slots.length < 3) return;
		this.#syncing = true;
		try {
			this.#slots[0]!.item = this.#inputItem;
			this.#slots[1]!.item = this.#fuelItem;
			this.#slots[2]!.item = this.#outputItem;
		} finally {
			this.#syncing = false;
		}
	}

	#adoptSlot(index: number): void {
		if (this.#syncing) return;

		const slot = this.#slots[index];
		if (slot === undefined) return;

		const item = slot.item;
		if (index === 0) this.#inputItem = item;
		else if (index === 1) this.#fuelItem = item;
		else if (index === 2) this.#outputItem = item;

		this.#commit();
		this.#pushRemoteSlots();
	}

	#pushRemoteSlots(): void {
		if (!isRemote()) return;

		const pos = this.#pos;
		const remote = this.#remoteManager();
		if (pos === null || remote === null) return;

		remote.sendSetSlot(
			pos.x,
			pos.y,
			pos.z,
			0,
			this.#inputItem?.itemId ?? 0,
			this.#inputItem?.stackSize ?? 0,
		);
		remote.sendSetSlot(
			pos.x,
			pos.y,
			pos.z,
			1,
			this.#fuelItem?.itemId ?? 0,
			this.#fuelItem?.stackSize ?? 0,
		);
	}

	#withdrawSlot(index: number): boolean {
		const slot = this.#slots[index];
		const item = slot?.item ?? null;
		if (item === null) return false;

		const pos = this.#pos;
		const remote = this.#remoteManager();
		if (index === 2 && remote !== null && pos !== null) {
			remote.sendClaimResult(pos.x, pos.y, pos.z);
			return true;
		}

		const inventory = this.#player.playerInventory;
		const wanted = item.stackSize;
		const leftover = inventory.addItem(item);

		if (leftover >= wanted) {
			return false;
		}

		if (leftover > 0) {
			item.stackSize = leftover;
			slot!.item = item;
		} else {
			slot!.item = null;
		}

		if (index === 0) this.#inputItem = slot!.item;
		else if (index === 1) this.#fuelItem = slot!.item;
		else if (index === 2) this.#outputItem = slot!.item;

		this.#commit();
		this.#pushRemoteSlots();
		return true;
	}

	#applySlotConstraints(kind: StationKind): void {
		const input = this.#slots[0];
		const fuel = this.#slots[1];
		const output = this.#slots[2];
		if (input === undefined || fuel === undefined || output === undefined)
			return;

		const repair = isRepairStation(kind);
		const fuelIsMaterial = findStationRecipe(kind, 0)?.fuelIsMaterial === true;

		input.acceptsItem = (item: Item | null): boolean => {
			if (item === null) return true;
			if (repair) return item.isDurable && item.durability < item.maxDurability;
			return canProcess(kind, item.itemId);
		};

		fuel.acceptsItem = (item: Item | null): boolean => {
			if (item === null) return true;
			return fuelIsMaterial || isFuel(item.itemId);
		};

		output.acceptsItem = (): boolean => false;
	}

	#build(): HTMLDivElement {
		const overlay = document.createElement("div");
		overlay.className = "station-overlay";
		overlay.style.display = "none";

		const panel = document.createElement("div");
		panel.className = "station-panel";
		this.#panel = panel;

		const title = document.createElement("div");
		title.className = "station-title";
		this.#title = title;

		const content = document.createElement("div");
		content.className = "station-content";
		content.appendChild(this.#createInventorySection());
		content.appendChild(this.#createSmeltPanel());

		const close = document.createElement("button");
		close.className = "hud-close-button";
		close.innerHTML = "&times;";
		close.onclick = (): void => this.hide();

		panel.appendChild(title);
		panel.appendChild(content);
		panel.appendChild(close);
		overlay.appendChild(panel);
		document.body.appendChild(overlay);

		onSceneDispose(this.#scene, () => {
			this.dispose();
		});

		return overlay;
	}

	#createSlotCell(
		index: number,
		label: string,
		className: string,
	): HTMLDivElement {
		const cell = document.createElement("div");
		cell.className = `station-cell ${className}`;
		if (index === 0) this.#inputCell = cell;
		else if (index === 1) this.#fuelCell = cell;
		else this.#outputCell = cell;

		const host = document.createElement("div");
		host.className = "station-slot-host";
		host.setAttribute("aria-label", label);

		const slot = new ItemSlot(-1 - index, -1);
		slot.isEquipmentSlot = true;
		slot.divItemSlot = host;

		slot.onChanged = () => this.#adoptSlot(index);

		host.addEventListener("click", () => this.#withdrawSlot(index));

		this.#slots.push(slot);
		cell.appendChild(host);
		return cell;
	}

	#createFlame(): HTMLDivElement {
		const flame = document.createElement("div");
		flame.className = "station-flame";
		flame.setAttribute("aria-hidden", "true");

		const fill = document.createElement("div");
		fill.className = "station-flame-fill";
		flame.appendChild(fill);

		this.#flame = flame;
		this.#flameFill = fill;
		return flame;
	}

	#createArrow(): HTMLDivElement {
		const arrow = document.createElement("div");
		arrow.className = "station-arrow";
		arrow.setAttribute("aria-hidden", "true");

		const fill = document.createElement("div");
		fill.className = "station-arrow-fill";
		arrow.appendChild(fill);

		this.#arrow = arrow;
		this.#arrowFill = fill;
		return arrow;
	}

	#createRepairProgress(): HTMLDivElement {
		const bar = document.createElement("div");
		bar.className = "station-repair-progress";
		bar.setAttribute("aria-hidden", "true");

		const fill = document.createElement("div");
		fill.className = "station-repair-progress-fill";
		bar.appendChild(fill);

		this.#repairProgress = bar;
		this.#repairFill = fill;
		return bar;
	}

	#createSmeltPanel(): HTMLDivElement {
		const panel = document.createElement("div");
		panel.className = "station-smelt-panel";

		const crafting = document.createElement("div");
		crafting.className = "station-crafting";

		const ingredients = document.createElement("div");
		ingredients.className = "station-ingredients";

		ingredients.appendChild(
			this.#createSlotCell(0, CELL_LABELS[0], "station-input-cell"),
		);
		ingredients.appendChild(this.#createFlame());
		ingredients.appendChild(
			this.#createSlotCell(1, CELL_LABELS[1], "station-fuel-cell"),
		);
		ingredients.appendChild(this.#createRepairProgress());

		crafting.appendChild(ingredients);
		crafting.appendChild(this.#createArrow());
		crafting.appendChild(
			this.#createSlotCell(2, CELL_LABELS[2], "station-output-cell"),
		);

		const status = document.createElement("span");
		status.className = "station-status";
		this.#statusLabel = status;

		panel.appendChild(crafting);
		panel.appendChild(status);
		return panel;
	}

	#createInventorySection(): HTMLDivElement {
		const section = document.createElement("div");
		section.className = "station-inventory";

		const main = document.createElement("div");
		main.className = "station-inventory-main";
		this.#inventoryGrid = main;
		this.#disposeInventoryScroll = InventoryScrollState.observe(main);

		const hotbar = document.createElement("div");
		hotbar.className = "station-hotbar-row";
		this.#hotbarGrid = hotbar;

		section.appendChild(main);
		section.appendChild(hotbar);
		return section;
	}
}

export { STATION_TITLES };
