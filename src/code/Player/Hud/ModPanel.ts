/**
 * The mod loadout panel: 8 general + 4 QoL slots, a capacity bar, and the
 * owned-mods list.
 *
 * Click an owned mod to equip it into the first accepting slot (utility mods
 * prefer the QoL row); click an equipped slot to unequip. Non-blocking
 * overlay like the inventory: the world keeps running, only the mouse is
 * freed. Escape closes it.
 */
import {
	closeUi,
	isUiOpen,
	openUi,
	UiFocus,
} from "@/code/Lib/GameRuntimeState";
import {
	getModCost,
	getModDefinition,
	MOD_RARITY_NAMES,
	type ModInstance,
} from "@/code/Player/Progression/Mods";
import {
	MOD_GENERAL_SLOTS,
	MOD_SLOT_COUNT,
	type PlayerMods,
} from "@/code/Player/Progression/PlayerMods";
import type { Player } from "../Player";

export class ModPanel {
	readonly container: HTMLDivElement;

	#open = false;
	readonly #body: HTMLDivElement;
	readonly #capacityLabel: HTMLDivElement;
	readonly #capacityFill: HTMLDivElement;

	readonly #keyHandler = (event: KeyboardEvent): void => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		this.hide();
	};

	constructor(private readonly player: Player) {
		this.container = document.createElement("div");
		this.container.className = "mod-panel";
		this.container.style.display = "none";

		const windowEl = document.createElement("div");
		windowEl.className = "mod-window";

		const header = document.createElement("div");
		header.className = "mod-header";
		const title = document.createElement("span");
		title.textContent = "MODS";
		const close = document.createElement("button");
		close.className = "mod-close";
		close.textContent = "\u00d7";
		close.title = "Close (Esc)";
		close.onclick = () => this.hide();
		header.append(title, close);

		const capacity = document.createElement("div");
		capacity.className = "mod-capacity";
		this.#capacityLabel = document.createElement("div");
		this.#capacityLabel.className = "mod-capacity-label";
		const track = document.createElement("div");
		track.className = "mod-capacity-track";
		this.#capacityFill = document.createElement("div");
		this.#capacityFill.className = "mod-capacity-fill";
		track.appendChild(this.#capacityFill);
		capacity.append(this.#capacityLabel, track);

		this.#body = document.createElement("div");
		this.#body.className = "mod-body";

		windowEl.append(header, capacity, this.#body);
		this.container.appendChild(windowEl);
		document.body.appendChild(this.container);
	}

	public get isOpen(): boolean {
		return this.#open;
	}

	public toggle(): void {
		if (this.#open) {
			this.hide();
		} else {
			this.show();
		}
	}

	public show(): void {
		if (this.#open) return;
		this.#open = true;
		openUi(UiFocus.modLoadout);
		window.addEventListener("keydown", this.#keyHandler, true);
		document.exitPointerLock();
		this.#render();
		this.container.style.display = "flex";
	}

	public hide(): void {
		if (!this.#open) return;
		this.#open = false;
		closeUi(UiFocus.modLoadout);
		window.removeEventListener("keydown", this.#keyHandler, true);
		this.container.style.display = "none";
		if (!isUiOpen()) {
			document.querySelector("canvas")?.requestPointerLock();
		}
	}

	public dispose(): void {
		this.hide();
		this.container.remove();
	}

	#render(): void {
		const mods = this.player.mods;

		this.#capacityLabel.textContent = `Capacity ${mods.usedCapacity} / ${mods.capacity} (level ${this.player.stats.xpLevel})`;
		const pct =
			mods.capacity > 0 ? Math.min(1, mods.usedCapacity / mods.capacity) : 0;
		this.#capacityFill.style.width = `${Math.round(pct * 100)}%`;

		this.#body.replaceChildren(
			this.#renderSlots(mods),
			this.#renderInventory(mods),
		);
	}

	#renderSlots(mods: PlayerMods): HTMLDivElement {
		const wrap = document.createElement("div");
		wrap.className = "mod-slots";

		const addRow = (
			label: string,
			from: number,
			to: number,
			qol: boolean,
		): void => {
			const rowLabel = document.createElement("div");
			rowLabel.className = "mod-slots-label";
			rowLabel.textContent = label;
			wrap.appendChild(rowLabel);

			const row = document.createElement("div");
			row.className = "mod-slot-row";
			for (let i = from; i < to; i++) {
				const mod = mods.slots[i];
				const slot = document.createElement("div");
				slot.className = qol ? "mod-slot mod-slot--qol" : "mod-slot";

				if (mod) {
					const def = getModDefinition(mod.defId);
					slot.classList.add("mod-slot--filled");
					slot.textContent = def?.name ?? mod.defId;
					slot.title = `${def?.name ?? mod.defId} (rank ${mod.rank}) - click to unequip`;
					slot.onclick = () => {
						mods.unequip(i);
						this.#render();
					};
				} else {
					slot.textContent = qol ? "QoL" : "\u2014";
					slot.title = qol ? "Utility mods only" : "Any mod";
				}

				row.appendChild(slot);
			}
			wrap.appendChild(row);
		};

		addRow(`General (${MOD_GENERAL_SLOTS})`, 0, MOD_GENERAL_SLOTS, false);
		addRow("QoL (4)", MOD_GENERAL_SLOTS, MOD_SLOT_COUNT, true);
		return wrap;
	}

	#renderInventory(mods: PlayerMods): HTMLDivElement {
		const wrap = document.createElement("div");
		wrap.className = "mod-list";

		const label = document.createElement("div");
		label.className = "mod-slots-label";
		label.textContent = `Owned (${mods.inventory.length})`;
		wrap.appendChild(label);

		if (mods.inventory.length === 0) {
			const empty = document.createElement("div");
			empty.className = "mod-empty";
			empty.textContent = "No mods owned";
			wrap.appendChild(empty);
			return wrap;
		}

		mods.inventory.forEach((mod, index) => {
			wrap.appendChild(this.#renderModEntry(mods, mod, index));
		});
		return wrap;
	}

	#renderModEntry(
		mods: PlayerMods,
		mod: ModInstance,
		index: number,
	): HTMLDivElement {
		const def = getModDefinition(mod.defId);
		const entry = document.createElement("div");
		entry.className = "mod-entry";
		if (def) {
			entry.classList.add(
				`mod-rarity-${MOD_RARITY_NAMES[def.rarity].toLowerCase()}`,
			);
		}

		const name = document.createElement("span");
		name.className = "mod-entry-name";
		name.textContent = `${def?.name ?? mod.defId}${mod.rank > 0 ? ` +${mod.rank}` : ""}`;

		const meta = document.createElement("span");
		meta.className = "mod-entry-meta";
		meta.textContent = `${def ? MOD_RARITY_NAMES[def.rarity] : "?"} \u00b7 cost ${getModCost(mod)}`;

		entry.append(name, meta);

		if (mods.canFuseInventoryMod(index)) {
			const fuse = document.createElement("button");
			fuse.className = "mod-entry-fuse";
			fuse.textContent = "Fuse";
			fuse.title = "Consume a duplicate to raise this mod one rank";
			fuse.onclick = (event) => {
				event.stopPropagation();
				mods.fuseInventoryMod(index);
				this.#render();
			};
			entry.appendChild(fuse);
		}

		entry.onclick = () => {
			const slot = mods.findSlotFor(mod);
			if (slot < 0) return;
			mods.equipFromInventory(index, slot);
			this.#render();
		};
		return entry;
	}
}
