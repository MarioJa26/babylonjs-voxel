import {
	getArmorColumnPairs,
	getEquipmentSlotIds,
	groupForSlotId,
	labelForSlotId,
} from "../Inventory/EquipmentLayout";
import type { ItemSlot } from "../Inventory/ItemSlot";

export class ArmorPanel {
	readonly container: HTMLDivElement;

	constructor() {
		this.container = document.createElement("div");
		this.container.className = "armor-panel";

		const armorGrid = document.createElement("div");
		armorGrid.className = "armor-grid";

		const pairs = getArmorColumnPairs();
		for (let column = 0; column < pairs.length; column++) {
			const pair = pairs[column]!;

			const columnEl = document.createElement("div");
			columnEl.className = "armor-column";
			columnEl.dataset.column = String(column);

			columnEl.appendChild(ArmorPanel.#createEquipSlot(pair.armor));
			columnEl.appendChild(ArmorPanel.#createEquipSlot(pair.underarmor));

			armorGrid.appendChild(columnEl);
		}

		const ids = getEquipmentSlotIds();

		const necklaces = document.createElement("div");
		necklaces.className = "necklace-slots";
		for (const id of ids) {
			if (groupForSlotId(id) === "necklace") {
				necklaces.appendChild(ArmorPanel.#createEquipSlot(id));
			}
		}

		const rings = document.createElement("div");
		rings.className = "ring-slots";
		for (const id of ids) {
			if (groupForSlotId(id) === "ring") {
				rings.appendChild(ArmorPanel.#createEquipSlot(id));
			}
		}

		this.container.appendChild(armorGrid);
		this.container.appendChild(necklaces);
		this.container.appendChild(rings);
	}

	public adoptSlots(slots: readonly ItemSlot[]): void {
		for (const slot of slots) {
			const id = slot.equipmentSlotId;
			if (id === null) continue;

			const host = this.container.querySelector<HTMLDivElement>(
				`.equip-slot[data-slot="${CSS.escape(id)}"]`,
			);
			if (host === null) continue;

			slot.divItemSlot = host;
		}
	}

	static #createEquipSlot(id: string): HTMLDivElement {
		const label = labelForSlotId(id);
		const slot = document.createElement("div");
		slot.className = "equip-slot";
		slot.dataset.slot = id;
		slot.dataset.label = label[0] ?? "";
		slot.title = label;
		return slot;
	}

	dispose(): void {
		this.container.remove();
	}
}
