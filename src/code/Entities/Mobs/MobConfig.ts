
export const MobTypeId = {
	Chicken: 1,
	Sheep: 2,
	Cow: 3,
	Squid: 4,
	Fish: 5,
	Kraken: 6,
	Zombie: 7,
	Skeleton: 8,
	Bird: 9,
	Songbird: 10,
	Guardian: 11,
} as const;

export const DEFAULT_FLEE_RADIUS_SQ = 25;

export const FALL_DAMAGE_THRESHOLD = 3;

export const FALL_DAMAGE_PER_BLOCK = 1;

export interface MobStats {
	hp: number;
	speed: number;
	halfHeight: number;
	feetHeight: number;
	halfExtents: { x: number; y: number; z: number };
	fleeRadiusSq: number;
	aquatic: boolean;
	depthRange?: { min: number; max: number };
	aquaticBias?: number;
	aquaticIdleChance?: number;
}

export interface MobSpawnConfig {
	maxCount: number;
	spawnWeight: number;
	spawnBlockId: number;
	despawnable: boolean;
	spawnYOffset: number;
	caveSpawn?: boolean;
}

export const MOB_STATS: Record<number, MobStats> = {
	[MobTypeId.Chicken]: {
		hp: 4,
		speed: 1.8,
		halfHeight: 0.45,
		feetHeight: 0.45,
		halfExtents: { x: 0.31, y: 0.45, z: 0.3 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: false,
	},
	[MobTypeId.Sheep]: {
		hp: 8,
		speed: 1.5,
		halfHeight: 0.325,
		feetHeight: 0.555,
		halfExtents: { x: 0.36, y: 0.325, z: 0.52 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
	[MobTypeId.Cow]: {
		hp: 10,
		speed: 1.4,
		halfHeight: 0.7,
		feetHeight: 0.6,
		halfExtents: { x: 0.45, y: 0.7, z: 0.62 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
	[MobTypeId.Squid]: {
		hp: 10,
		speed: 1.6,
		halfHeight: 0.45,
		feetHeight: 0.45,
		halfExtents: { x: 0.35, y: 0.45, z: 0.35 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: true,
		depthRange: { min: 2, max: 6 },
		aquaticBias: 0.7,
		aquaticIdleChance: 0.3,
	},
	[MobTypeId.Fish]: {
		hp: 3,
		speed: 2.0,
		halfHeight: 0.15,
		feetHeight: 0.15,
		halfExtents: { x: 0.2, y: 0.15, z: 0.32 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: true,
		depthRange: { min: 1, max: 4 },
		aquaticBias: 0.3,
		aquaticIdleChance: 0.2,
	},
	[MobTypeId.Kraken]: {
		hp: 80,
		speed: 1.1,
		halfHeight: 1.0,
		feetHeight: 1.0,
		halfExtents: { x: 0.85, y: 1.0, z: 0.85 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: true,
		depthRange: { min: 5, max: 12 },
		aquaticBias: 0.8,
		aquaticIdleChance: 0.25,
	},
	[MobTypeId.Zombie]: {
		hp: 20,
		speed: 2.2,
		halfHeight: 0.9,
		feetHeight: 0.9,
		halfExtents: { x: 0.32, y: 0.9, z: 0.32 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
	[MobTypeId.Skeleton]: {
		hp: 20,
		speed: 2.4,
		halfHeight: 0.95,
		feetHeight: 0.95,
		halfExtents: { x: 0.3, y: 0.95, z: 0.3 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
	[MobTypeId.Bird]: {
		hp: 3,
		speed: 5.0,
		halfHeight: 0.2,
		feetHeight: 0.2,
		halfExtents: { x: 0.25, y: 0.2, z: 0.25 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: false,
	},
	[MobTypeId.Songbird]: {
		hp: 3,
		speed: 4.0,
		halfHeight: 0.15,
		feetHeight: 0.15,
		halfExtents: { x: 0.2, y: 0.15, z: 0.2 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: false,
	},
	[MobTypeId.Guardian]: {
		hp: 120,
		speed: 2.6,
		halfHeight: 1.6,
		feetHeight: 1.6,
		halfExtents: { x: 0.5, y: 1.6, z: 0.5 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
};

export const MOB_SPAWN_CONFIGS: Record<number, MobSpawnConfig> = {
	[MobTypeId.Chicken]: {
		maxCount: 15,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: false,
		spawnYOffset: 0.2,
	},
	[MobTypeId.Sheep]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: false,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Cow]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: false,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Squid]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 20,
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Fish]: {
		maxCount: 15,
		spawnWeight: 1.5,
		spawnBlockId: 20,
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Kraken]: {
		maxCount: 2,
		spawnWeight: 0.15,
		spawnBlockId: 20,
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Zombie]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: true,
		spawnYOffset: 0.3,
		caveSpawn: true,
	},
	[MobTypeId.Skeleton]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: true,
		spawnYOffset: 0.3,
		caveSpawn: true,
	},
	[MobTypeId.Bird]: {
		maxCount: 12,
		spawnWeight: 1,
		spawnBlockId: 0,
		despawnable: true,
		spawnYOffset: 0,
	},
	[MobTypeId.Songbird]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15,
		despawnable: true,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Guardian]: {
		maxCount: 1,
		spawnWeight: 0,
		spawnBlockId: 67,
		despawnable: false,
		spawnYOffset: 0,
	},
};

export function getMobStats(typeId: number): MobStats {
	const stats = MOB_STATS[typeId];
	if (!stats) {
		throw new Error(`Unknown mob typeId: ${typeId}`);
	}
	return stats;
}

export function getMobSpawnConfig(typeId: number): MobSpawnConfig {
	const config = MOB_SPAWN_CONFIGS[typeId];
	if (!config) {
		throw new Error(`Unknown mob typeId: ${typeId}`);
	}
	return config;
}

export function isHostileTypeId(typeId: number): boolean {
	return (
		typeId === MobTypeId.Zombie ||
		typeId === MobTypeId.Skeleton ||
		typeId === MobTypeId.Guardian
	);
}

export function isBirdTypeId(typeId: number): boolean {
	return typeId === MobTypeId.Bird || typeId === MobTypeId.Songbird;
}

export const LEAF_BLOCK_IDS: ReadonlySet<number> = new Set([
	43,
	44,
	74,
	86,
	88,
	89,
	93,
]);

export function isNightTimeFraction(fraction: number): boolean {
	const f = fraction - Math.floor(fraction);
	return f < 0.03 || f >= 0.53;
}
