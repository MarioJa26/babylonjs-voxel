import { Map1 } from "@/code/Maps/Map1";
import { dropWorldItem } from "@/code/Player/Inventory/dropWorldItem";
import { Item } from "@/code/Player/Inventory/Item";
import type { Player } from "@/code/Player/Player";

export const FOOD_RAW_CHICKEN = 1104;
export const FOOD_RAW_MUTTON = 1105;
export const FOOD_RAW_BEEF = 1106;
export const FOOD_RAW_FISH = 1107;
export const FOOD_CALAMARI = 1108;
export const FOOD_KRAKEN_MEAT = 1109;

export const ITEM_ROTTEN_FLESH = 1110;
export const ITEM_BONE = 1115;

export const ITEM_FEATHER = 1114;

export const MOB_FOOD_DROPS: Readonly<
	Record<string, { itemId: number; min: number; max: number }>
> = {
	chicken: { itemId: FOOD_RAW_CHICKEN, min: 1, max: 2 },
	sheep: { itemId: FOOD_RAW_MUTTON, min: 1, max: 2 },
	cow: { itemId: FOOD_RAW_BEEF, min: 1, max: 3 },
	fish: { itemId: FOOD_RAW_FISH, min: 1, max: 2 },
	squid: { itemId: FOOD_CALAMARI, min: 1, max: 2 },
	kraken: { itemId: FOOD_KRAKEN_MEAT, min: 3, max: 5 },
};

export function rollDropCount(min: number, max: number): number {
	const lo = Math.floor(min);
	const hi = Math.floor(max);
	if (hi <= lo) return lo;
	return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export function dropMobFood(
	x: number,
	y: number,
	z: number,
	itemId: number,
	min: number,
	max: number,
	player?: Player,
): void {
	try {
		const item = Item.createById(itemId);
		item.stackSize = rollDropCount(min, max);
		dropWorldItem(
			item,
			x,
			y + 0.5,
			z,
			(Math.random() - 0.5) * 1.5,
			2,
			(Math.random() - 0.5) * 1.5,
			player ?? Map1.mainPlayer ?? undefined,
		);
	} catch (error) {
		console.warn(`MobDrops: failed to drop item ${itemId}:`, error);
	}
}

export function dropMobFoodForType(
	mobType: string,
	x: number,
	y: number,
	z: number,
	player?: Player,
): void {
	const entry = MOB_FOOD_DROPS[mobType];
	if (!entry) return;
	dropMobFood(x, y, z, entry.itemId, entry.min, entry.max, player);
}

export const MOB_ITEM_DROPS: Readonly<
	Record<string, { itemId: number; min: number; max: number }[]>
> = {
	zombie: [{ itemId: ITEM_ROTTEN_FLESH, min: 1, max: 2 }],
	skeleton: [
		{ itemId: ITEM_BONE, min: 1, max: 2 },
		{ itemId: 1023, min: 0, max: 2 },
	],
	bird: [{ itemId: ITEM_FEATHER, min: 1, max: 2 }],
	songbird: [{ itemId: ITEM_FEATHER, min: 1, max: 1 }],
	cow: [{ itemId: 1118, min: 1, max: 2 }],
	maya_guardian: [
		{ itemId: 1020, min: 1, max: 2 },
		{ itemId: 1051, min: 1, max: 3 },
		{ itemId: 1025, min: 3, max: 8 },
		{ itemId: 1021, min: 4, max: 10 },
		{ itemId: 1115, min: 4, max: 10 },
	],
};

export function dropMobItemsForType(
	mobType: string,
	x: number,
	y: number,
	z: number,
	player?: Player,
): void {
	const entries = MOB_ITEM_DROPS[mobType];
	if (!entries) return;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const count = rollDropCount(entry.min, entry.max);
		if (count <= 0) continue;
		try {
			const item = Item.createById(entry.itemId);
			item.stackSize = count;
			dropWorldItem(
				item,
				x,
				y + 0.5,
				z,
				(Math.random() - 0.5) * 1.5,
				2,
				(Math.random() - 0.5) * 1.5,
				player ?? Map1.mainPlayer ?? undefined,
			);
		} catch (error) {
			console.warn(`MobDrops: failed to drop item ${entry.itemId}:`, error);
		}
	}
}
