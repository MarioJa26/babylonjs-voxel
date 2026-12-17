import { Item } from "./Item";
import { ItemSlot } from "./ItemSlot";
import {
	SECURE_ROW_BASE,
	SECURE_SLOT_COUNT,
	secureSlotCountForLevel,
} from "./SecureContainerLayout";
import type { SavedInventoryItem } from "./Types/InventoryTypes";

/**
 * Slots that survive death.
 *
 * Mirrors `Equipment`: slots live outside the inventory grid (row 200+), are
 * registered as equipment slots so dropping an item clears the right slot,
 * and never become `PlayerInventory.currentlyHoveredSlot`. Slot count grows
 * with character level; locked slots stay visible but refuse items.
 */
export type SavedSecureState = {
	slots: ({ index: number } & SavedInventoryItem)[];
};

export class SecureContainer {
	readonly slots: ItemSlot[] = [];

	#unlockedCount = 2;
	#onUnlockedChanged?: () => void;

	constructor() {
		for (let i = 0; i < SECURE_SLOT_COUNT; i++) {
			const slot = new ItemSlot(SECURE_ROW_BASE + i, 0);
			slot.isEquipmentSlot = true;
			slot.acceptsItem = () => i < this.#unlockedCount;
			this.slots.push(slot);
		}
	}

	public get unlockedCount(): number {
		return this.#unlockedCount;
	}

	public isSlotUnlocked(index: number): boolean {
		return index < this.#unlockedCount;
	}

	public set onUnlockedChanged(handler: (() => void) | undefined) {
		this.#onUnlockedChanged = handler;
	}

	/** Unlock slots for a level. Locked slots never hold an item. */
	public setLevel(level: number): void {
		const next = secureSlotCountForLevel(level);
		if (next === this.#unlockedCount) return;
		this.#unlockedCount = next;
		this.#onUnlockedChanged?.();
	}

	// ─── Persistence ───

	/** Only occupied slots are stored - this saves on every inventory change. */
	public getSavedState(): SavedSecureState {
		const slots: ({ index: number } & SavedInventoryItem)[] = [];

		this.slots.forEach((slot, index) => {
			const item = slot.item;
			if (item === null) return;

			const entry: { index: number } & SavedInventoryItem = {
				index,
				itemId: item.itemId,
				stackSize: item.stackSize,
			};
			if (item.maxDurability > 0 && item.durability < item.maxDurability) {
				entry.durability = item.durability;
			}
			slots.push(entry);
		});

		return { slots };
	}

	/**
	 * Tolerant restore, like `Equipment`: unknown indexes or item ids are
	 * skipped rather than aborting the whole save.
	 */
	public restoreSavedState(saved: unknown): boolean {
		if (saved === null || typeof saved !== "object") return false;
		const candidate = (saved as Partial<SavedSecureState>).slots;
		if (!Array.isArray(candidate)) return false;

		for (const slot of this.slots) {
			slot.item = null;
		}

		for (const entry of candidate) {
			if (entry === null || typeof entry !== "object") continue;

			const index = entry.index;
			if (!Number.isInteger(index) || index < 0 || index >= this.slots.length) {
				continue;
			}

			if (!Number.isInteger(entry.itemId) || entry.itemId <= 0) continue;

			let item: Item;
			try {
				item = Item.createById(entry.itemId);
			} catch {
				continue;
			}

			if (Number.isFinite(entry.stackSize)) {
				item.stackSize = Math.max(1, Math.floor(entry.stackSize));
			}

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

			this.slots[index].item = item;
		}

		return true;
	}
}
