
import { MobTypeId } from "@/code/Entities/Mobs/MobConfig";

export interface MobFoodDrop {
	itemId: number;
	min: number;
	max: number;
}

export const MOB_FOOD_DROPS: Readonly<Record<number, MobFoodDrop>> = {
	[MobTypeId.Chicken]: { itemId: 1104, min: 1, max: 2 },
	[MobTypeId.Sheep]: { itemId: 1105, min: 1, max: 2 },
	[MobTypeId.Cow]: { itemId: 1106, min: 1, max: 3 },
	[MobTypeId.Fish]: { itemId: 1107, min: 1, max: 2 },
	[MobTypeId.Squid]: { itemId: 1108, min: 1, max: 2 },
	[MobTypeId.Kraken]: { itemId: 1109, min: 3, max: 5 },
};

export const MOB_ITEM_DROPS: Readonly<Record<number, MobFoodDrop[]>> = {
	[MobTypeId.Zombie]: [{ itemId: 1110, min: 1, max: 2 }],
	[MobTypeId.Skeleton]: [
		{ itemId: 1115, min: 1, max: 2 },
		{ itemId: 1023, min: 0, max: 2 },
	],
	[MobTypeId.Bird]: [{ itemId: 1114, min: 1, max: 2 }],
	[MobTypeId.Songbird]: [{ itemId: 1114, min: 1, max: 1 }],
	[MobTypeId.Cow]: [{ itemId: 1118, min: 1, max: 2 }],
	[MobTypeId.Guardian]: [
		{ itemId: 1020, min: 1, max: 2 },
		{ itemId: 1051, min: 1, max: 3 },
		{ itemId: 1025, min: 3, max: 8 },
		{ itemId: 1021, min: 4, max: 10 },
		{ itemId: 1115, min: 4, max: 10 },
	],
};

export interface RolledFoodDrop {
	itemId: number;
	stackSize: number;
}

export function rollMobFoodDrop(typeId: number): RolledFoodDrop | null {
	const entry = MOB_FOOD_DROPS[typeId];
	if (!entry) return null;

	const lo = Math.floor(entry.min);
	const hi = Math.floor(entry.max);
	const stackSize =
		hi <= lo ? lo : lo + Math.floor(Math.random() * (hi - lo + 1));

	return { itemId: entry.itemId, stackSize };
}

export function rollMobItemDrops(typeId: number): RolledFoodDrop[] {
	const entries = MOB_ITEM_DROPS[typeId];
	if (!entries) return [];

	const drops: RolledFoodDrop[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const lo = Math.floor(entry.min);
		const hi = Math.floor(entry.max);
		const stackSize =
			hi <= lo ? lo : lo + Math.floor(Math.random() * (hi - lo + 1));
		if (stackSize > 0) drops.push({ itemId: entry.itemId, stackSize });
	}
	return drops;
}
