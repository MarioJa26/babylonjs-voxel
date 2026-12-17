/**
 * Player-owned mods and the 12-slot loadout (8 general + 4 QoL).
 *
 * This is the player-level loadout: mods equipped here modify the player
 * directly. Per-item sockets (gear, airship, machines) come later and reuse
 * the same instance rules.
 *
 * Capacity grows with character level; the level is read through a provider so
 * this class never has to be told when XP changes.
 */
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

/** Capacity at level 0, before level bonuses. */
export const MOD_CAPACITY_BASE = 20;
/** One extra capacity point per this many character levels. */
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

/** Keep a valid mod entry, or null (unknown def ids and bad ranks dropped). */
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
	/** Owned mods that are not equipped. */
	readonly inventory: ModInstance[] = [];
	/** 0-7 general, 8-11 QoL. */
	readonly slots: (ModInstance | null)[] = new Array<ModInstance | null>(
		MOD_SLOT_COUNT,
	).fill(null);

	constructor(
		private readonly attributes: PlayerAttributes,
		private readonly levelProvider: () => number = () => 0,
	) {}

	/** Called after any loadout change (equip, unequip, restore). */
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

	/** QoL slots only accept utility mods. */
	public static isQolSlot(slotIndex: number): boolean {
		return slotIndex >= MOD_GENERAL_SLOTS;
	}

	/** Whether a mod may be equipped into a specific slot right now. */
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

	/**
	 * Sum of magnitudes for an effect across equipped mods.
	 *
	 * Duplicate mods do not stack: the same definition applies once, at its
	 * best equipped rank.
	 */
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

	/** 1 + flat bonus, for effects read as multipliers. */
	public getEffectMultiplier(effect: ModEffect): number {
		return 1 + this.getFlatBonus(effect);
	}

	/**
	 * Whether the inventory mod at `index` can be fused: it needs another copy
	 * of the same definition at the same rank, and room to rank up.
	 */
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

	/**
	 * Fuse one duplicate into the inventory mod at `index`, raising it one rank
	 * (the duplicate is consumed; cost rises with rank via getModCost).
	 */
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

	/**
	 * First slot that would accept the mod. Utility mods try the QoL slots
	 * first so the general slots stay free for combat mods.
	 */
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

	/** Equip the inventory entry at index into a slot. */
	public equipFromInventory(index: number, slotIndex: number): boolean {
		const mod = this.inventory[index];
		if (!mod || !this.canEquipInSlot(mod, slotIndex)) return false;
		this.inventory.splice(index, 1);
		this.slots[slotIndex] = mod;
		this.applyToAttributes();
		this.onChanged?.();
		return true;
	}

	/** Return a slot's mod to the inventory. */
	public unequip(slotIndex: number): ModInstance | null {
		const mod = this.slots[slotIndex] ?? null;
		if (!mod) return null;
		this.slots[slotIndex] = null;
		this.inventory.push(mod);
		this.applyToAttributes();
		this.onChanged?.();
		return mod;
	}

	/**
	 * Push every equipped mod's contribution into PlayerAttributes and clear
	 * contributions from now-empty slots. Source is the slot, so moving a mod
	 * between slots replaces rather than stacks.
	 */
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

	/**
	 * Restore a persisted snapshot.
	 *
	 * Tolerant per entry: malformed mods are skipped rather than wiping the
	 * whole loadout, which is the failure mode the inventory restore
	 * deliberately avoids. Returns false only when the payload shape itself
	 * is wrong (then nothing is changed).
	 */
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
