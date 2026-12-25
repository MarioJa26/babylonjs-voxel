
import { MobTypeId } from "./Mobs/MobConfig";

export const FISTS_RANGE = 2.6;
export const FISTS_DAMAGE = 1;

export const MOB_WEAPON_ZOMBIE_CLAWS = -1001;
export const MOB_WEAPON_SKELETON_CLUB = -1002;
export const MOB_WEAPON_GUARDIAN_MAUL = -1003;

export const MOB_WEAPONS: Readonly<Record<string, number>> = {
	zombie: MOB_WEAPON_ZOMBIE_CLAWS,
	skeleton: MOB_WEAPON_SKELETON_CLUB,
	maya_guardian: MOB_WEAPON_GUARDIAN_MAUL,
};

const SWORD_DAMAGE: Readonly<Record<number, number>> = {
	1001: 4,
	1006: 5,
	1011: 6,
	1028: 4,
	1033: 5,
};

const TOOL_DAMAGE: Readonly<Record<number, number>> = {
	1000: 2,
	1002: 2,
	1003: 2,
	1004: 2,
	1005: 2,
	1007: 3,
	1008: 2,
	1009: 2,
	1010: 3,
	1012: 4,
	1013: 3,
	1014: 3,
};

const SWORD_RANGE: Readonly<Record<number, number>> = {
	1001: 2.9,
	1006: 2.9,
	1011: 3.0,
	1028: 3.0,
	1033: 3.0,
};

export function getMeleeDamage(itemId?: number | null): number {
	if (itemId === undefined || itemId === null) return FISTS_DAMAGE;
	if (itemId === MOB_WEAPON_ZOMBIE_CLAWS) return 3;
	if (itemId === MOB_WEAPON_SKELETON_CLUB) return 2;
	if (itemId === MOB_WEAPON_GUARDIAN_MAUL) return 5;
	const sword = SWORD_DAMAGE[itemId];
	if (sword !== undefined) return sword;
	const tool = TOOL_DAMAGE[itemId];
	if (tool !== undefined) return tool;
	if (itemId >= 1027 && itemId <= 1036) {
		return itemId === 1028 || itemId === 1033 ? (SWORD_DAMAGE[itemId] ?? 3) : 3;
	}
	return FISTS_DAMAGE;
}

export function getMeleeRange(itemId?: number | null): number {
	if (itemId === undefined || itemId === null) return FISTS_RANGE;
	if (itemId === MOB_WEAPON_ZOMBIE_CLAWS) return 2.6;
	if (itemId === MOB_WEAPON_SKELETON_CLUB) return 3.4;
	if (itemId === MOB_WEAPON_GUARDIAN_MAUL) return 3.9;
	const sword = SWORD_RANGE[itemId];
	if (sword !== undefined) return sword;
	if (TOOL_DAMAGE[itemId] !== undefined) return 2.7;
	if (itemId >= 1027 && itemId <= 1036) return 2.8;
	return FISTS_RANGE;
}

export function getMobWeaponId(mobType: string): number | undefined {
	return MOB_WEAPONS[mobType];
}

export function getMobWeaponIdByTypeId(typeId: number): number | undefined {
	if (typeId === MobTypeId.Zombie) return MOB_WEAPON_ZOMBIE_CLAWS;
	if (typeId === MobTypeId.Skeleton) return MOB_WEAPON_SKELETON_CLUB;
	if (typeId === MobTypeId.Guardian) return MOB_WEAPON_GUARDIAN_MAUL;
	return undefined;
}
