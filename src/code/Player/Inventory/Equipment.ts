import {
	ARMOR_MITIGATION_CAP,
	effectiveArmorValue,
	mitigationForArmorValue,
} from "./Armor";
import { DEPLETED_ARMOR_MULTIPLIER } from "./Durability";
import {
	ARMOR_SLOT_IDS,
	EQUIPMENT_SLOT_COUNT,
	type EquipmentGroup,
	getEquipmentSlotIds,
	groupForSlotId,
} from "./EquipmentLayout";
import { Item } from "./Item";
import { getRegisteredItemById } from "./ItemRegistry";
import { ItemSlot } from "./ItemSlot";
import type { SavedEquipmentState } from "./Types/InventoryTypes";


const EQUIPMENT_ROW_BASE = 100;

export type { EquipmentGroup };
export { EQUIPMENT_SLOT_COUNT, getEquipmentSlotIds, groupForSlotId };

export class Equipment {
	readonly slots: ItemSlot[] = [];
	#byId = new Map<string, ItemSlot>();

	readonly groupById = new Map<string, EquipmentGroup>();

	#onChanged?: (slot: ItemSlot) => void;

	constructor() {
		const ids = getEquipmentSlotIds();

		for (let i = 0; i < ids.length; i++) {
			const id = ids[i]!;
			const slot = new ItemSlot(EQUIPMENT_ROW_BASE + i, 0);
			slot.equipmentSlotId = id;
			slot.isEquipmentSlot = true;
			slot.acceptsItem = (item) => canEquipIn(id, item);

			this.slots.push(slot);
			this.#byId.set(id, slot);
			this.groupById.set(id, groupForSlotId(id));

			slot.onChanged = (changed) => this.#onChanged?.(changed);
		}
	}

	public set onChanged(handler: (slot: ItemSlot) => void) {
		this.#onChanged = handler;
	}

	public getSlot(id: string): ItemSlot | undefined {
		return this.#byId.get(id);
	}

	public getItem(id: string): Item | null {
		return this.#byId.get(id)?.item ?? null;
	}

	public setItem(id: string, item: Item | null): boolean {
		const slot = this.#byId.get(id);
		if (slot === undefined) return false;
		if (!slot.canAccept(item)) return false;
		slot.item = item;
		return true;
	}


	public get armorValue(): number {
		let total = 0;

		for (const id of ARMOR_SLOT_IDS) {
			const item = this.#byId.get(id)?.item;
			if (item === null || item === undefined) continue;

			const value = getRegisteredItemById(item.itemId)?.armorValue ?? 0;
			total += effectiveArmorValue(
				value,
				item.isSpent,
				DEPLETED_ARMOR_MULTIPLIER,
			);
		}

		return total;
	}

	public get mitigation(): number {
		return mitigationForArmorValue(this.armorValue);
	}


	public getSavedState(): SavedEquipmentState {
		const slots: { id: string; itemId: number; durability?: number }[] = [];

		for (const id of getEquipmentSlotIds()) {
			const item = this.#byId.get(id)?.item;
			if (item === null || item === undefined) continue;

			const entry: { id: string; itemId: number; durability?: number } = {
				id,
				itemId: item.itemId,
			};

			if (item.maxDurability > 0 && item.durability < item.maxDurability) {
				entry.durability = item.durability;
			}

			slots.push(entry);
		}

		return { slots };
	}

	public restoreSavedState(saved: unknown): boolean {
		if (saved === null || typeof saved !== "object") return false;
		const candidate = saved as Partial<SavedEquipmentState>;
		if (!Array.isArray(candidate.slots)) return false;

		for (const slot of this.slots) {
			slot.item = null;
		}

		for (const entry of candidate.slots) {
			if (entry === null || typeof entry !== "object") continue;

			const slot =
				typeof entry.id === "string" ? this.#byId.get(entry.id) : undefined;
			if (slot === undefined) continue;

			if (!Number.isInteger(entry.itemId) || entry.itemId <= 0) continue;

			let item: Item;
			try {
				item = Item.createById(entry.itemId);
			} catch {
				continue;
			}

			if (!slot.canAccept(item)) continue;

			if (
				entry.durability !== undefined &&
				Number.isFinite(entry.durability) &&
				item.maxDurability > 0
			) {
				item.durability = Math.min(
					Math.max(0, Math.floor(entry.durability)),
					item.maxDurability,
				);
			}

			slot.item = item;
		}

		return true;
	}
}

export { ARMOR_MITIGATION_CAP, mitigationForArmorValue };

export function canEquipIn(slotId: string, item: Item): boolean {
	const group = groupForSlotId(slotId);
	const def = getRegisteredItemById(item.itemId);
	const slot = def?.armorSlot;

	if (slot === undefined) return false;

	if (group === "armor") {
		return slot === slotId;
	}

	if (group === "underarmor") {
		return slot === slotId || slot === "chain";
	}

	return slot === group;
}

export function isEquipment(item: Item): boolean {
	return getRegisteredItemById(item.itemId)?.armorSlot !== undefined;
}
