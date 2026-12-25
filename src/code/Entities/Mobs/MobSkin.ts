
export const MOB_CHICKEN_SKIN_PATH = "/texture/mobs/chicken.png";
export const MOB_SHEEP_SKIN_PATH = "/texture/mobs/sheep.png";
export const MOB_COW_SKIN_PATH = "/texture/mobs/cow.png";
export const MOB_SQUID_SKIN_PATH = "/texture/mobs/squid.png";
export const MOB_FISH_SKIN_PATH = "/texture/mobs/fish.png";
export const MOB_KRAKEN_SKIN_PATH = "/texture/mobs/kraken.png";
export const MOB_ZOMBIE_SKIN_PATH = "/texture/mobs/zombie.png";
export const MOB_SKELETON_SKIN_PATH = "/texture/mobs/skeleton.png";
export const MOB_BIRD_SKIN_PATH = "/texture/mobs/bird.png";
export const MOB_SONGBIRD_SKIN_PATH = "/texture/mobs/songbird.png";
export const MOB_SKIN_SIZE = 128;

export type UvRect = readonly [number, number, number, number];

export interface MobUvSet {
	readonly front: UvRect;
	readonly back: UvRect;
	readonly right: UvRect;
	readonly left: UvRect;
	readonly top: UvRect;
	readonly bottom: UvRect;
}

export function boxUvSet(
	ox: number,
	oy: number,
	width: number,
	height: number,
	depth: number,
): MobUvSet {
	const { W, H, D } = { W: width, H: height, D: depth };
	return {
		top: [ox + D, oy, ox + D + W, oy + D],
		bottom: [ox + D + W, oy, ox + D + 2 * W, oy + D],
		left: [ox, oy + D, ox + D, oy + D + H],
		front: [ox + D, oy + D, ox + D + W, oy + D + H],
		right: [ox + D + W, oy + D, ox + D + W + D, oy + D + H],
		back: [ox + D + W + D, oy + D, ox + 2 * (D + W), oy + D + H],
	};
}


export const SHEEP_BODY_UV = boxUvSet(0, 0, 16, 12, 24);
export const SHEEP_HEAD_UV = boxUvSet(0, 40, 12, 12, 12);
export const SHEEP_LEG_FL_UV = boxUvSet(56, 40, 6, 14, 6);
export const SHEEP_LEG_FR_UV = boxUvSet(88, 40, 6, 14, 6);
export const SHEEP_LEG_BL_UV = boxUvSet(64, 64, 6, 14, 6);
export const SHEEP_LEG_BR_UV = boxUvSet(96, 64, 6, 14, 6);


export const CHICKEN_BODY_UV = boxUvSet(0, 72, 10, 8, 6);
export const CHICKEN_HEAD_UV = boxUvSet(40, 72, 6, 8, 6);
export const CHICKEN_BEAK_UV = boxUvSet(40, 88, 4, 2, 3);
export const CHICKEN_WING_L_UV = boxUvSet(0, 96, 2, 8, 10);
export const CHICKEN_WING_R_UV = boxUvSet(32, 96, 2, 8, 10);
export const CHICKEN_LEG_L_UV = boxUvSet(64, 96, 3, 8, 3);
export const CHICKEN_LEG_R_UV = boxUvSet(84, 96, 3, 8, 3);


export const COW_BODY_UV = boxUvSet(0, 0, 16, 12, 24);
export const COW_HEAD_UV = boxUvSet(0, 40, 10, 10, 10);
export const COW_HORN_L_UV = boxUvSet(72, 40, 2, 2, 4);
export const COW_HORN_R_UV = boxUvSet(72, 48, 2, 2, 4);
export const COW_LEG_FL_UV = boxUvSet(56, 40, 6, 14, 6);
export const COW_LEG_FR_UV = boxUvSet(88, 40, 6, 14, 6);
export const COW_LEG_BL_UV = boxUvSet(64, 64, 6, 14, 6);
export const COW_LEG_BR_UV = boxUvSet(96, 64, 6, 14, 6);


export const SQUID_BODY_UV = boxUvSet(0, 0, 14, 10, 14);
export const SQUID_HEAD_UV = boxUvSet(0, 38, 10, 6, 10);
export const SQUID_TENTACLE_UVS = [
	boxUvSet(40, 0, 2, 10, 2),
	boxUvSet(48, 0, 2, 10, 2),
	boxUvSet(56, 0, 2, 10, 2),
	boxUvSet(64, 0, 2, 10, 2),
	boxUvSet(40, 16, 2, 10, 2),
	boxUvSet(48, 16, 2, 10, 2),
	boxUvSet(56, 16, 2, 10, 2),
	boxUvSet(64, 16, 2, 10, 2),
] as const;


export const FISH_BODY_UV = boxUvSet(0, 0, 10, 6, 8);
export const FISH_TAIL_UV = boxUvSet(36, 0, 6, 6, 2);
export const FISH_FIN_TOP_UV = boxUvSet(36, 10, 4, 4, 1);
export const FISH_FIN_L_UV = boxUvSet(48, 10, 3, 3, 1);
export const FISH_FIN_R_UV = boxUvSet(56, 10, 3, 3, 1);


export const KRAKEN_BODY_UV = boxUvSet(0, 0, 24, 16, 24);
export const KRAKEN_HEAD_UV = boxUvSet(0, 48, 18, 12, 18);
export const KRAKEN_BEAK_UV = boxUvSet(72, 48, 4, 4, 4);
export const KRAKEN_TENTACLE_UVS = [
	boxUvSet(72, 0, 4, 18, 4),
	boxUvSet(84, 0, 4, 18, 4),
	boxUvSet(96, 0, 4, 18, 4),
	boxUvSet(108, 0, 4, 18, 4),
	boxUvSet(72, 24, 4, 18, 4),
	boxUvSet(84, 24, 4, 18, 4),
	boxUvSet(96, 24, 4, 18, 4),
	boxUvSet(108, 24, 4, 18, 4),
] as const;


export const ZOMBIE_BODY_UV = boxUvSet(0, 0, 8, 12, 4);
export const ZOMBIE_HEAD_UV = boxUvSet(0, 32, 8, 8, 8);
export const ZOMBIE_ARM_L_UV = boxUvSet(48, 32, 4, 12, 4);
export const ZOMBIE_ARM_R_UV = boxUvSet(68, 32, 4, 12, 4);
export const ZOMBIE_LEG_L_UV = boxUvSet(48, 56, 4, 12, 4);
export const ZOMBIE_LEG_R_UV = boxUvSet(80, 56, 4, 12, 4);


export const SKELETON_BODY_UV = boxUvSet(0, 0, 16, 12, 8);
export const SKELETON_HEAD_UV = boxUvSet(0, 32, 10, 10, 10);
export const SKELETON_ARM_L_UV = boxUvSet(48, 32, 5, 12, 5);
export const SKELETON_ARM_R_UV = boxUvSet(68, 32, 5, 12, 5);
export const SKELETON_LEG_L_UV = boxUvSet(48, 56, 6, 14, 6);
export const SKELETON_LEG_R_UV = boxUvSet(80, 56, 6, 14, 6);


export const BIRD_BODY_UV = boxUvSet(0, 0, 8, 6, 10);
export const BIRD_HEAD_UV = boxUvSet(0, 20, 6, 6, 6);
export const BIRD_BEAK_UV = boxUvSet(0, 36, 3, 2, 2);
export const BIRD_TAIL_UV = boxUvSet(0, 44, 6, 2, 4);
export const BIRD_WING_L_UV = boxUvSet(40, 0, 8, 2, 6);
export const BIRD_WING_R_UV = boxUvSet(40, 12, 8, 2, 6);
export const BIRD_LEG_L_UV = boxUvSet(72, 0, 2, 3, 2);
export const BIRD_LEG_R_UV = boxUvSet(72, 8, 2, 3, 2);


export const SONGBIRD_BODY_UV = boxUvSet(0, 0, 7, 5, 9);
export const SONGBIRD_HEAD_UV = boxUvSet(0, 20, 5, 5, 5);
export const SONGBIRD_BEAK_UV = boxUvSet(0, 36, 2, 2, 2);
export const SONGBIRD_TAIL_UV = boxUvSet(0, 44, 5, 2, 4);
export const SONGBIRD_WING_L_UV = boxUvSet(40, 0, 7, 2, 5);
export const SONGBIRD_WING_R_UV = boxUvSet(40, 12, 7, 2, 5);
export const SONGBIRD_LEG_L_UV = boxUvSet(72, 0, 2, 3, 2);
export const SONGBIRD_LEG_R_UV = boxUvSet(72, 8, 2, 3, 2);
