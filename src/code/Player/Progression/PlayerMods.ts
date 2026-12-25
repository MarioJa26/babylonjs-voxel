import {
	clampModRank,
	getModAttributeMultiplier,
	getModCost,
	getModDefinition,
	getModMagnitude,
	type ModEffect,
	type ModInstance,
} from "./Mods";
import type { PlayerAttributes } from "./PlayerAttributes";

export const MOD_GENERAL_SLOTS = 8;
export const MOD_QOL_SLOTS = 4;
export const MOD_SLOT_COUNT = MOD_GENERAL_SLOTS + MOD_QOL_SLOTS;

export const MOD_CAPACITY_BASE = 20;
export const MOD_CAPACITY_LEVELS_PER_POINT = 2;

export function modCapacityForLevel(level: number): number {
	const safeLevel = Number.isFinite(level) ? Math.max(0, Math.floor(level)) : 0;
	return (
		MOD_CAPACITY_BASE + Math.floor(safeLevel / MOD_CAPACITY_LEVELS_PER_POINT)
	);
}

export type SavedModsState = {
	inventory: ModInstance[];
	slots: (ModInstance | null)[];
};

function sanitizeMod(value: unknown): ModInstance | null {
	if (value === null || typeof value !== "object") return null;
	const defId = (value as { defId?: unknown }).defId;
	if (typeof defId !== "string") return null;
	const def = getModDefinition(defId);
	if (!def) return null;
	const rank = (value as { rank?: unknown }).rank;
	return {
		defId,
		rank: clampModRank(def, typeof rank === "number" ? rank : 0),
	};
}

export class PlayerMods {
	readonly inventory: ModInstance[] = [];
	readonly slots: (ModInstance | null)[] = new Array<ModInstance | null>(
		MOD_SLOT_COUNT,
	).fill(null);

	constructor(
		private readonly attributes: PlayerAttributes,
		private readonly levelProvider: () => number = () => 0,
	) {}

	public onChanged?: () => void;

	public get capacity(): number {
		return modCapacityForLevel(this.levelProvider());
	}

	public get usedCapacity(): number {
		let used = 0;
		for (const mod of this.slots) {
			if (mod) used += getModCost(mod);
		}
		return used;
	}

	public static isQolSlot(slotIndex: number): boolean {
		return slotIndex >= MOD_GENERAL_SLOTS;
	}

	public canEquipInSlot(mod: ModInstance, slotIndex: number): boolean {
		if (slotIndex < 0 || slotIndex >= MOD_SLOT_COUNT) return false;
		const def = getModDefinition(mod.defId);
		if (!def) return false;
		if (PlayerMods.isQolSlot(slotIndex) && !def.utility) return false;
		if (this.slots[slotIndex] !== null) return false;
		return this.usedCapacity + getModCost(mod) <= this.capacity;
	}

	public addMod(mod: ModInstance): void {
		this.inventory.push(mod);
	}

	public getFlatBonus(effect: ModEffect): number {
		const bestByDef = new Map<string, number>();
		for (const mod of this.slots) {
			if (!mod) continue;
			const def = getModDefinition(mod.defId);
			if (!def || def.effect !== effect) continue;
			const magnitude = getModMagnitude(mod);
			if (magnitude > (bestByDef.get(mod.defId) ?? 0)) {
				bestByDef.set(mod.defId, magnitude);
			}
		}
		let total = 0;
		for (const magnitude of bestByDef.values()) total += magnitude;
		return total;
	}

	public getEffectMultiplier(effect: ModEffect): number {
		return 1 + this.getFlatBonus(effect);
	}

	public canFuseInventoryMod(index: number): boolean {
		const target = this.inventory[index];
		if (!target) return false;
		const def = getModDefinition(target.defId);
		if (!def || target.rank >= def.maxRank) return false;
		return this.inventory.some(
			(mod, i) =>
				i !== index && mod.defId === target.defId && mod.rank === target.rank,
		);
	}

	public fuseInventoryMod(index: number): boolean {
		const target = this.inventory[index];
		if (!target || !this.canFuseInventoryMod(index)) return false;

		let duplicateIndex = -1;
		for (let i = 0; i < this.inventory.length; i++) {
			if (i === index) continue;
			const other = this.inventory[i];
			if (other.defId === target.defId && other.rank === target.rank) {
				duplicateIndex = i;
				break;
			}
		}
		if (duplicateIndex < 0) return false;

		this.inventory.splice(duplicateIndex, 1);
		const targetIndex = duplicateIndex < index ? index - 1 : index;
		this.inventory[targetIndex] = {
			defId: target.defId,
			rank: target.rank + 1,
		};
		this.onChanged?.();
		return true;
	}

	public findSlotFor(mod: ModInstance): number {
		const def = getModDefinition(mod.defId);
		if (!def) return -1;

		if (def.utility) {
			for (let i = MOD_GENERAL_SLOTS; i < MOD_SLOT_COUNT; i++) {
				if (this.canEquipInSlot(mod, i)) return i;
			}
		}
		for (let i = 0; i < MOD_GENERAL_SLOTS; i++) {
			if (this.canEquipInSlot(mod, i)) return i;
		}
		return -1;
	}

	public equipFromInventory(index: number, slotIndex: number): boolean {
		const mod = this.inventory[index];
		if (!mod || !this.canEquipInSlot(mod, slotIndex)) return false;
		this.inventory.splice(index, 1);
		this.slots[slotIndex] = mod;
		this.applyToAttributes();
		this.onChanged?.();
		return true;
	}

	public unequip(slotIndex: number): ModInstance | null {
		const mod = this.slots[slotIndex] ?? null;
		if (!mod) return null;
		this.slots[slotIndex] = null;
		this.inventory.push(mod);
		this.applyToAttributes();
		this.onChanged?.();
		return mod;
	}

	public applyToAttributes(): void {
		for (let i = 0; i < MOD_SLOT_COUNT; i++) {
			const source = `modSlot:${i}`;
			const mod = this.slots[i];
			const mapping = mod ? getModAttributeMultiplier(mod) : null;
			if (mapping) {
				this.attributes.set(source, mapping.key, mapping.multiplier);
			} else {
				this.attributes.remove(source);
			}
		}
	}

	public getSavedState(): SavedModsState {
		return {
			inventory: this.inventory.map((mod) => ({ ...mod })),
			slots: this.slots.map((mod) => (mod ? { ...mod } : null)),
		};
	}

	public restoreSavedState(saved: unknown): boolean {
		if (saved === null || typeof saved !== "object") return false;
		const inventoryRaw = (saved as { inventory?: unknown }).inventory;
		const slotsRaw = (saved as { slots?: unknown }).slots;
		if (!Array.isArray(inventoryRaw) || !Array.isArray(slotsRaw)) return false;

		const inventory = inventoryRaw
			.map(sanitizeMod)
			.filter((mod): mod is ModInstance => mod !== null);

		const slots: (ModInstance | null)[] = new Array<ModInstance | null>(
			MOD_SLOT_COUNT,
		).fill(null);
		for (let i = 0; i < Math.min(MOD_SLOT_COUNT, slotsRaw.length); i++) {
			slots[i] = sanitizeMod(slotsRaw[i]);
		}

		this.inventory.length = 0;
		this.inventory.push(...inventory);
		for (let i = 0; i < MOD_SLOT_COUNT; i++) {
			this.slots[i] = slots[i] ?? null;
		}
		this.applyToAttributes();
		this.onChanged?.();
		return true;
	}
}
