import { Map1 } from "@/code/Maps/Map1";
import { applyBlockIcon, applyIconValue } from "@/code/Player/Hud/BlockIcon";
import {
	ensureItemRegistryLoaded,
	getRegisteredItemById,
} from "@/code/Player/Inventory/ItemRegistry";
import type { PlayerInventory } from "@/code/Player/Inventory/PlayerInventory";
import { Gamemodes } from "@/code/Player/State/PlayerStats";
import { stationKindForBlock } from "@/code/World/BlockInventory/StationManager";
import type { StationKind } from "@/code/World/BlockInventory/StationTypes";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	type TextureDefinition,
	TextureDefinitions,
	TextureDefinitionsReady,
} from "@/code/World/Texture/TextureDefinitions";
import type { Player } from "../../Player";
import { XP_PER_CRAFT } from "../../Progression/XpAwards";
import { type Recipe, Recipes } from "../CraftingManager";

type CachedTextureInfo = {
	def: TextureDefinition;
};

const EMPTY_SEARCH_ITEM_IDS: (number | null)[] = [null, null, null];

let textureCacheVersion = -1;
let textureInfoById = new Map<number, CachedTextureInfo>();

function ensureTextureCache(): Map<number, CachedTextureInfo> {
	if (textureCacheVersion === TextureDefinitions.length) {
		return textureInfoById;
	}

	const next = new Map<number, CachedTextureInfo>();

	for (const def of TextureDefinitions) {
		next.set(def.id, { def });
	}

	textureInfoById = next;
	textureCacheVersion = TextureDefinitions.length;

	return textureInfoById;
}

// Resolves an icon source for a given item id. Blocks render from the baked
// atlas via applyBlockIcon (their `def.path` source PNGs are pruned from
// dist). Items without a block counterpart (tools, gear) fall back to the
// item registry's own icon path.
function resolveIconSource(itemId: number): string | null | true {
	const textureInfo = ensureTextureCache().get(itemId);
	if (textureInfo) return true; // `true` = use the atlas tile for this block

	const itemDef = getRegisteredItemById(itemId);
	return itemDef?.icon ?? null;
}

// Routes an item/block id to its icon: blocks pull their tile from the baked
// atlas; non-block items use the registry icon path.
function applyIconTo(img: HTMLImageElement, itemId: number): void {
	const source = resolveIconSource(itemId);
	if (source === true) {
		void applyBlockIcon(img, itemId);
	} else {
		void applyIconValue(img, source);
	}
}

function resolveDisplayName(itemId: number): string {
	const textureInfo = ensureTextureCache().get(itemId);
	if (textureInfo) return textureInfo.def.name;

	const itemDef = getRegisteredItemById(itemId);
	return itemDef?.name ?? "Unknown";
}

function isFiniteItemId(value: string): number | null {
	if (value === "") return null;

	const id = Number(value);
	return Number.isFinite(id) ? id : null;
}

// Tracks the item id currently being dragged from a recipe-search slot, so we
// can tell a swap, slot -> slot, apart from a new drop, e.g. inventory -> slot.
let draggedSearchItemId: number | null = null;
let draggedSearchSlotIndex: number | null = null;

type RecipeSearchIndexEntry = {
	recipe: Recipe;
	ingredientIds: number[];
	ingredientCount: number;
	order: number;
};

type ScoredRecipe = {
	entry: RecipeSearchIndexEntry;
	matched: number;
	score: number;
};

let recipeSearchIndexVersion = -1;
let recipeSearchIndex: RecipeSearchIndexEntry[] = [];

function ensureRecipeSearchIndex(): RecipeSearchIndexEntry[] {
	if (recipeSearchIndexVersion === Recipes.length) {
		return recipeSearchIndex;
	}

	recipeSearchIndex = Recipes.map((recipe, order) => ({
		recipe,
		ingredientIds: recipe.ingredients.map((ing) => ing.itemId),
		ingredientCount: recipe.ingredients.length,
		order,
	}));

	recipeSearchIndexVersion = Recipes.length;
	return recipeSearchIndex;
}

/**
 * The nearest station of a given kind within reach, or null.
 *
 * Scanned on demand rather than cached: the crafting menu is opened and closed
 * constantly, and a 5-radius walk is a few hundred cheap block reads.
 */
export function findNearbyStation(
	player: Player,
	kind: string,
	radius = 5,
): StationKind | null {
	const px = Math.floor(player.position.x);
	const py = Math.floor(player.position.y);
	const pz = Math.floor(player.position.z);

	for (let dy = -radius; dy <= radius; dy++) {
		for (let dz = -radius; dz <= radius; dz++) {
			for (let dx = -radius; dx <= radius; dx++) {
				const blockId = getBlockByWorldCoords(px + dx, py + dy, pz + dz);
				if (blockId === 0 || blockId === undefined) continue;
				const found = stationKindForBlock(blockId);
				if (found === kind) return found;
			}
		}
	}
	return null;
}

export class CraftMenu {
	#inventory: PlayerInventory;

	#craftingRecipeDivs: { recipe: Recipe; div: HTMLDivElement }[] = [];
	#craftingListDiv!: HTMLDivElement;
	#recipeSearchSlots: (number | null)[] = [...EMPTY_SEARCH_ITEM_IDS];
	#recipeSearchSlotDivs: HTMLDivElement[] = [];
	#recipeSearchResultsDiv!: HTMLDivElement;
	#recipeSearchDragJustDropped = false;
	#recipePickerOverlay: HTMLDivElement | null = null;

	constructor(inventory: PlayerInventory) {
		this.#inventory = inventory;
	}

	/** Builds the full crafting menu (view switcher + search panel + recipe
	 *  list) into the given container. */
	async build(container: HTMLDivElement): Promise<void> {
		await TextureDefinitionsReady;
		// Tool definitions live in items.json, not the block textures. Building
		// before the registry finishes resolves every tool name/icon to
		// "Unknown" and misses the procedurally registered tool recipes.
		await ensureItemRegistryLoaded();
		ensureTextureCache();
		this.createCraftingUI(container);
	}

	private createCraftingUI(container: HTMLDivElement): void {
		container.innerHTML = "";
		this.#craftingRecipeDivs = [];

		const viewSwitcher = document.createElement("div");
		viewSwitcher.classList.add("crafting-view-switcher");

		const detailedButton = document.createElement("button");
		detailedButton.innerText = "List";
		detailedButton.title = "Show name and icon";
		detailedButton.classList.add("active");

		const compactButton = document.createElement("button");
		compactButton.innerText = "Grid";
		compactButton.title = "Show only icon";

		detailedButton.onclick = () => {
			container.classList.remove("compact-view");
			detailedButton.classList.add("active");
			compactButton.classList.remove("active");
		};

		compactButton.onclick = () => {
			container.classList.add("compact-view");
			compactButton.classList.add("active");
			detailedButton.classList.remove("active");
		};

		viewSwitcher.appendChild(detailedButton);
		viewSwitcher.appendChild(compactButton);

		const header = document.createElement("div");
		header.classList.add("crafting-header");
		header.appendChild(viewSwitcher);
		header.appendChild(this.createRecipeSearchPanel());
		container.appendChild(header);

		const list = document.createElement("div");
		list.classList.add("crafting-list");
		this.#craftingListDiv = list;

		for (const recipe of Recipes) {
			const recipeDiv = this.createRecipeCard(recipe);
			if (!recipeDiv) continue;

			recipeDiv.onclick = () => this.craftRecipe(recipeDiv, recipe);
			this.#craftingRecipeDivs.push({ recipe, div: recipeDiv });
			list.appendChild(recipeDiv);
		}

		container.appendChild(list);
		this.updateCraftingAvailability();
	}

	/**
	 * Whether the player may perform this recipe right now: has the ingredients,
	 * and is standing near the station it needs.
	 *
	 * Checked twice — once to grey the card out, once inside `craftRecipe` —
	 * because the player can walk away from a furnace between the two.
	 */
	#canPerform(recipe: Recipe, player: Player | null): boolean {
		for (const ing of recipe.ingredients) {
			if (!this.#inventory.hasItem(ing.itemId, ing.count)) return false;
		}

		if (recipe.station === undefined) return true;
		if (player === null) return false;

		const nearby = findNearbyStation(player, recipe.station);
		if (nearby === null) return false;

		// A station at the right tier, or the recipe is out of reach for now.
		if (
			recipe.minTier !== undefined &&
			!this.#stationCapIsEnough(nearby, recipe.minTier)
		) {
			return false;
		}
		return true;
	}

	/** Station tier check. Tools do not exist yet, so any placed station qualifies. */
	#stationCapIsEnough(_kind: StationKind, _minTier: number): boolean {
		return true;
	}

	/**
	 * The local player, or null before the scene is ready.
	 *
	 * `CraftMenu` is constructed with only an inventory, so this reaches through
	 * `Map1.mainPlayer` rather than a constructor argument — which also keeps the
	 * menu usable from tests without standing up a whole scene.
	 */
	#player(): Player | null {
		return Map1.mainPlayer ?? null;
	}

	private craftRecipe(recipeDiv: HTMLDivElement, recipe: Recipe): void {
		const player = this.#player();

		if (!this.#canPerform(recipe, player)) {
			recipeDiv.classList.add("shake");
			setTimeout(() => recipeDiv.classList.remove("shake"), 300);
			return;
		}

		for (const ing of recipe.ingredients) {
			this.#inventory.removeItems(ing.itemId, ing.count);
		}

		this.#inventory.createAndAddItem(recipe.resultId, recipe.resultCount);

		// Craft XP is survival-only, like harvest XP. player is non-null here
		// for hand recipes; station recipes already required it in #canPerform.
		if (player !== null && player.stats.gamemode === Gamemodes.Survival) {
			player.stats.addXp(XP_PER_CRAFT);
		}

		this.updateCraftingAvailability();
		this.updateRecipeSearchResults();
	}

	private createRecipeCard(recipe: Recipe): HTMLDivElement | null {
		const resultName = resolveDisplayName(recipe.resultId);
		const recipeDiv = document.createElement("div");
		recipeDiv.classList.add("crafting-recipe");

		let ingredientsInfo = "";

		const inputWrap = document.createElement("div");
		inputWrap.classList.add("crafting-recipe-inputs");

		for (let i = 0; i < recipe.ingredients.length; i++) {
			const ing = recipe.ingredients[i];
			const ingName = resolveDisplayName(ing.itemId);

			if (i > 0) ingredientsInfo += "\n";
			ingredientsInfo += `${ing.count} ${ingName}`;

			const slot = document.createElement("div");
			slot.classList.add("crafting-slot");

			const ingIcon = document.createElement("img");
			applyIconTo(ingIcon, ing.itemId);
			ingIcon.classList.add("crafting-icon");
			ingIcon.alt = ingName;

			const count = document.createElement("span");
			count.classList.add("crafting-slot-count");
			count.innerText = `x${ing.count}`;

			slot.appendChild(ingIcon);
			slot.appendChild(count);
			inputWrap.appendChild(slot);
		}

		recipeDiv.title = `Craft ${recipe.resultCount}x ${resultName}\nRequires:\n${ingredientsInfo}`;

		const arrow = document.createElement("div");
		arrow.classList.add("crafting-arrow");
		arrow.innerText = "→";

		const outputSlot = document.createElement("div");
		outputSlot.classList.add("crafting-slot", "crafting-slot-output");

		const icon = document.createElement("img");
		applyIconTo(icon, recipe.resultId);
		icon.classList.add("crafting-icon");
		icon.alt = resultName;

		const outCount = document.createElement("span");
		outCount.classList.add("crafting-slot-count");
		outCount.innerText = `x${recipe.resultCount}`;

		outputSlot.appendChild(icon);
		outputSlot.appendChild(outCount);

		const outWrap = document.createElement("div");
		outWrap.classList.add("crafting-recipe-output");
		outWrap.appendChild(outputSlot);

		recipeDiv.appendChild(inputWrap);
		recipeDiv.appendChild(arrow);
		recipeDiv.appendChild(outWrap);

		return recipeDiv;
	}

	/** Builds the "what can I make?" semantic search panel. */
	private createRecipeSearchPanel(): HTMLDivElement {
		const panel = document.createElement("div");
		panel.classList.add("recipe-search-panel");

		const title = document.createElement("div");
		title.classList.add("recipe-search-title");
		title.innerText = "Recipe Search";
		panel.appendChild(title);

		const hint = document.createElement("div");
		hint.classList.add("recipe-search-hint");
		hint.innerText = "Add items to find matching recipes";
		panel.appendChild(hint);

		const slotsRow = document.createElement("div");
		slotsRow.classList.add("recipe-search-slots");

		this.#recipeSearchSlotDivs = [];

		for (let i = 0; i < this.#recipeSearchSlots.length; i++) {
			const slot = document.createElement("div");
			slot.classList.add("recipe-search-slot");
			slot.dataset.index = String(i);
			slot.draggable = true;

			slot.onclick = () => {
				// Don't open picker if a drag just finished on this slot.
				if (this.#recipeSearchDragJustDropped) {
					this.#recipeSearchDragJustDropped = false;
					return;
				}

				this.openRecipeSearchPicker(i);
			};

			slot.addEventListener("dragstart", (e) => {
				const id = this.#recipeSearchSlots[i];

				if (id === null) {
					e.preventDefault();
					return;
				}

				draggedSearchItemId = id;
				draggedSearchSlotIndex = i;

				e.dataTransfer?.setData("text/plain", String(id));
				slot.classList.add("dragging");
			});

			slot.addEventListener("dragend", () => {
				slot.classList.remove("dragging");
				draggedSearchItemId = null;
				draggedSearchSlotIndex = null;
			});

			slot.addEventListener("dragover", (e) => {
				e.preventDefault();
				slot.classList.add("drag-over");
			});

			slot.addEventListener("dragleave", () => {
				slot.classList.remove("drag-over");
			});

			slot.addEventListener("drop", (e) => {
				e.preventDefault();
				slot.classList.remove("drag-over");

				const droppedId = this.readDroppedItemId(e);
				if (droppedId === null) return;

				const existingId = this.#recipeSearchSlots[i];

				if (
					draggedSearchItemId !== null &&
					draggedSearchSlotIndex !== null &&
					existingId !== null &&
					draggedSearchSlotIndex !== i
				) {
					this.#recipeSearchSlots[i] = draggedSearchItemId;
					this.#recipeSearchSlots[draggedSearchSlotIndex] = existingId;

					this.renderRecipeSearchSlot(i);
					this.renderRecipeSearchSlot(draggedSearchSlotIndex);
					this.updateRecipeSearchResults();

					this.#recipeSearchDragJustDropped = true;
					return;
				}

				this.#recipeSearchSlots[i] = droppedId;
				this.renderRecipeSearchSlot(i);
				this.updateRecipeSearchResults();
				this.#recipeSearchDragJustDropped = true;
			});

			this.#recipeSearchSlotDivs.push(slot);
			slotsRow.appendChild(slot);
			this.renderRecipeSearchSlot(i);
		}

		panel.appendChild(slotsRow);

		const controls = document.createElement("div");
		controls.classList.add("recipe-search-controls");

		const clearBtn = document.createElement("button");
		clearBtn.innerText = "Clear";
		clearBtn.onclick = () => {
			for (let i = 0; i < this.#recipeSearchSlots.length; i++) {
				this.#recipeSearchSlots[i] = null;
				this.renderRecipeSearchSlot(i);
			}

			this.updateRecipeSearchResults();
		};

		controls.appendChild(clearBtn);
		panel.appendChild(controls);

		this.#recipeSearchResultsDiv = document.createElement("div");
		this.#recipeSearchResultsDiv.classList.add("recipe-search-results");
		panel.appendChild(this.#recipeSearchResultsDiv);

		return panel;
	}

	private renderRecipeSearchSlot(index: number): void {
		const slotDiv = this.#recipeSearchSlotDivs[index];
		if (!slotDiv) return;

		slotDiv.innerHTML = "";

		const itemId = this.#recipeSearchSlots[index];

		if (itemId === null) {
			slotDiv.classList.add("empty");

			const plus = document.createElement("span");
			plus.classList.add("recipe-search-slot-plus");
			plus.innerText = "+";

			slotDiv.appendChild(plus);
			return;
		}

		slotDiv.classList.remove("empty");

		const name = resolveDisplayName(itemId);
		const img = document.createElement("img");
		applyIconTo(img, itemId);
		img.classList.add("crafting-icon");
		img.alt = name;
		slotDiv.appendChild(img);

		const remove = document.createElement("span");
		remove.classList.add("recipe-search-slot-remove");
		remove.innerText = "×";
		remove.onclick = (e) => {
			e.stopPropagation();

			this.#recipeSearchSlots[index] = null;
			this.renderRecipeSearchSlot(index);
			this.updateRecipeSearchResults();
		};

		slotDiv.appendChild(remove);
	}

	/** Drops an item id into the first empty search slot, or replaces the
	 *  first slot if all are full. Used by double-click on an inventory slot. */
	addItemToFirstFreeSearchSlot(itemId: number): void {
		let target = this.#recipeSearchSlots.indexOf(null);
		if (target === -1) target = 0;

		this.#recipeSearchSlots[target] = itemId;
		this.renderRecipeSearchSlot(target);
		this.updateRecipeSearchResults();
	}

	private openRecipeSearchPicker(slotIndex: number): void {
		this.closeRecipeSearchPicker();

		const overlay = document.createElement("div");
		overlay.classList.add("recipe-picker-overlay");
		overlay.onclick = (e) => {
			if (e.target === overlay) this.closeRecipeSearchPicker();
		};

		const picker = document.createElement("div");
		picker.classList.add("recipe-picker");

		const searchInput = document.createElement("input");
		searchInput.type = "text";
		searchInput.placeholder = "Search items...";
		searchInput.classList.add("recipe-picker-search");
		picker.appendChild(searchInput);

		const grid = document.createElement("div");
		grid.classList.add("recipe-picker-grid");

		const renderItems = (filter: string) => {
			grid.innerHTML = "";

			const f = filter.trim().toLowerCase();
			const cache = ensureTextureCache();

			for (const textureInfo of cache.values()) {
				const def = textureInfo.def;

				if (f && !def.name.toLowerCase().includes(f)) {
					continue;
				}

				const item = document.createElement("div");
				item.classList.add("recipe-picker-item");
				item.draggable = false;

				const img = document.createElement("img");
				applyIconTo(img, def.id);
				img.classList.add("crafting-icon");
				img.alt = def.name;
				img.draggable = false;
				img.style.pointerEvents = "none";

				const label = document.createElement("span");
				label.innerText = def.name;
				label.style.pointerEvents = "none";

				item.appendChild(img);
				item.appendChild(label);

				item.onclick = () => {
					this.#recipeSearchSlots[slotIndex] = def.id;
					this.renderRecipeSearchSlot(slotIndex);
					this.updateRecipeSearchResults();
					this.closeRecipeSearchPicker();
				};

				grid.appendChild(item);
			}
		};

		renderItems("");

		searchInput.oninput = () => renderItems(searchInput.value);

		picker.appendChild(grid);

		const doneBtn = document.createElement("button");
		doneBtn.innerText = "Done";
		doneBtn.classList.add("recipe-picker-done");
		doneBtn.onclick = () => this.closeRecipeSearchPicker();
		picker.appendChild(doneBtn);

		overlay.appendChild(picker);
		document.body.appendChild(overlay);

		this.#recipePickerOverlay = overlay;

		setTimeout(() => searchInput.focus(), 0);
	}

	private closeRecipeSearchPicker(): void {
		if (!this.#recipePickerOverlay) return;

		this.#recipePickerOverlay.remove();
		this.#recipePickerOverlay = null;
	}

	/** Reads an item id dropped onto a search slot. Supports drops from the
	 *  inventory, dataTransfer carries "inv:<id>", and from other search slots,
	 *  dataTransfer carries the raw id, mirrored by `draggedSearchItemId`. */
	private readDroppedItemId(e: DragEvent): number | null {
		const raw = e.dataTransfer?.getData("text/plain") ?? "";

		if (raw.startsWith("inv:")) {
			return isFiniteItemId(raw.slice(4));
		}

		return isFiniteItemId(raw) ?? draggedSearchItemId;
	}

	/** Scores every recipe against the selected search items and renders
	 * the best matches, highest ingredient overlap, at the top. */
	private updateRecipeSearchResults(): void {
		const resultsDiv = this.#recipeSearchResultsDiv;
		if (!resultsDiv) return;

		const selectedIds = new Set<number>();

		for (let i = 0; i < this.#recipeSearchSlots.length; i++) {
			const id = this.#recipeSearchSlots[i];
			if (id !== null) selectedIds.add(id);
		}

		resultsDiv.innerHTML = "";

		if (selectedIds.size === 0) {
			const empty = document.createElement("div");
			empty.classList.add("recipe-search-empty");
			resultsDiv.appendChild(empty);
			return;
		}

		const index = ensureRecipeSearchIndex();
		const scored: ScoredRecipe[] = [];

		for (let i = 0; i < index.length; i++) {
			const entry = index[i];
			let matched = 0;

			for (let j = 0; j < entry.ingredientIds.length; j++) {
				if (selectedIds.has(entry.ingredientIds[j])) {
					matched++;
				}
			}

			if (matched === 0) continue;

			const extra = entry.ingredientCount - matched;

			scored.push({
				entry,
				matched,
				score: matched * 10 - extra,
			});
		}

		if (scored.length === 0) {
			const none = document.createElement("div");
			none.classList.add("recipe-search-empty");
			none.innerText = "No recipes use those items";
			resultsDiv.appendChild(none);
			return;
		}

		scored.sort((a, b) => {
			const scoreDiff = b.score - a.score;
			return scoreDiff !== 0 ? scoreDiff : a.entry.order - b.entry.order;
		});

		const fragment = document.createDocumentFragment();
		const player = this.#player();

		for (let i = 0; i < scored.length; i++) {
			const { entry, matched } = scored[i];
			const recipe = entry.recipe;
			const card = this.createRecipeCard(recipe);
			if (!card) continue;

			card.classList.add("recipe-search-result");

			if (matched === entry.ingredientCount) {
				card.classList.add("recipe-search-exact");
			}

			// Mirror the main list: results that cannot be crafted right now
			// are greyed out instead of looking available.
			if (!this.#canPerform(recipe, player)) {
				card.classList.add("not-craftable");
			}

			card.onclick = () => this.craftRecipe(card, recipe);
			fragment.appendChild(card);
		}

		resultsDiv.appendChild(fragment);
	}

	/**
	 * Updates the "craftable" styling of the static recipe list.
	 *
	 * Uses the same `#canPerform` the click handler uses, so a card is never lit
	 * up for a recipe the click would refuse — which is what happens if the player
	 * has the ingredients but is standing nowhere near a crucible.
	 */
	updateCraftingAvailability(): void {
		if (!this.#craftingListDiv) return;

		const player = this.#player();
		const craftable: HTMLDivElement[] = [];
		const uncraftable: HTMLDivElement[] = [];

		for (const item of this.#craftingRecipeDivs) {
			const canCraft = this.#canPerform(item.recipe, player);

			if (canCraft) {
				item.div.classList.remove("not-craftable");
				item.div.style.borderColor = "";
				craftable.push(item.div);
			} else {
				item.div.classList.add("not-craftable");
				uncraftable.push(item.div);
			}
		}

		// Craftable recipes always come before uncraftable ones, preserving the
		// original recipe order inside each group. Only re-append when the
		// order actually changed so the list does not churn on every update.
		const ordered = [...craftable, ...uncraftable];
		let needsReorder = false;

		for (let i = 0; i < ordered.length; i++) {
			if (this.#craftingListDiv.children[i] !== ordered[i]) {
				needsReorder = true;
				break;
			}
		}

		if (needsReorder) {
			for (const div of ordered) {
				this.#craftingListDiv.appendChild(div);
			}
		}
	}

	/** Re-renders search results after the inventory changed. */
	refreshAvailability(): void {
		this.updateCraftingAvailability();
		this.updateRecipeSearchResults();
	}

	/** Closes any open picker, e.g. when the inventory overlay is hidden. */
	closePicker(): void {
		this.closeRecipeSearchPicker();
	}
}
