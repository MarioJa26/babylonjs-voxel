/**
 * Centralized mob configuration — single source of truth for mob stats.
 *
 * Both singleplayer (client mob classes) and multiplayer (server MobSimulation)
 * import from here so stats never diverge between SP and MP.
 */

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
	/** Maya temple dungeon boss. Spawned by MayaDungeonEncounter, never naturally. */
	Guardian: 11,
} as const;

/** Squared radius (meters) within which a nearby player triggers panic. */
export const DEFAULT_FLEE_RADIUS_SQ = 25;

/** Safe fall distance (blocks) — no damage for falls at or below this. */
export const FALL_DAMAGE_THRESHOLD = 3;

/** Damage dealt per block of fall distance beyond the threshold. */
export const FALL_DAMAGE_PER_BLOCK = 1;

/** Mob stats shared between client and server. */
export interface MobStats {
	/** Hit points a freshly spawned mob of this type gets. */
	hp: number;
	/** Wander speed in blocks per second. */
	speed: number;
	/** Half the mob's body height, used for voxel collision and rendering. */
	halfHeight: number;
	/** Distance from center to the bottom of the feet (visual bottom of the model). */
	feetHeight: number;
	/** Full hit box half-extents (x, y, z). */
	halfExtents: { x: number; y: number; z: number };
	/**
	 * Squared radius (meters) within which a nearby player triggers panic.
	 * Mobs whose proximity panic is disabled only flee when damaged.
	 */
	fleeRadiusSq: number;
	/** True for water-native mobs that swim instead of walking on land. */
	aquatic: boolean;
	/**
	 * Preferred depth range below water surface (blocks). Mobs will drift
	 * within this range. Shallow-water mobs stay near the surface,
	 * deep-water mobs dwell near the bottom. Land mobs ignore this.
	 */
	depthRange?: { min: number; max: number };
	/**
	 * Downward bias when picking random swim targets (0..1). Higher sinks
	 * deeper. Aquatic mobs only; defaults to 0.5 when unset.
	 */
	aquaticBias?: number;
	/**
	 * Chance per decision to idle instead of picking a swim target.
	 * Aquatic mobs only; defaults to 0.3 when unset.
	 */
	aquaticIdleChance?: number;
}

/** Natural spawn configuration. */
export interface MobSpawnConfig {
	/** Maximum number of naturally spawned mobs of this type. */
	maxCount: number;
	/** Relative spawn weight (higher = more common). */
	spawnWeight: number;
	/** Block ID this mob naturally spawns on (grass for land, water for aquatic). */
	spawnBlockId: number;
	/** Whether this mob can despawn when far from players. */
	despawnable: boolean;
	/** Y offset applied to spawn position. */
	spawnYOffset: number;
	/**
	 * Allows this mob to spawn underground in caves (on solid cave floors in
	 * the dark) whenever the player is in cave mode, regardless of the surface
	 * day/night cycle. The spawn search scans a vertical window around the
	 * player instead of the surface column. Client and server share this flag.
	 */
	caveSpawn?: boolean;
}

/** All mob stats, keyed by MobTypeId. */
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
		depthRange: { min: 2, max: 6 }, // Medium depth swimmer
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
		depthRange: { min: 1, max: 4 }, // Shallow to mid-depth
		aquaticBias: 0.3,
		aquaticIdleChance: 0.2, // More active
	},
	[MobTypeId.Kraken]: {
		hp: 80,
		speed: 1.1,
		halfHeight: 1.0,
		feetHeight: 1.0,
		halfExtents: { x: 0.85, y: 1.0, z: 0.85 },
		fleeRadiusSq: DEFAULT_FLEE_RADIUS_SQ,
		aquatic: true,
		depthRange: { min: 5, max: 12 }, // Deep water dweller
		aquaticBias: 0.8,
		aquaticIdleChance: 0.25, // Boss drifts more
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
		// Boss profile, scaled off the Kraken (the only other boss-ish mob in
		// the game). Tall enough to be visually distinct, but note that
		// HostileMob's pathfinder needs ceil(halfHeight * 2) blocks of headroom
		// to move at all — the boss arena is sized for that.
		hp: 120,
		speed: 2.6,
		halfHeight: 1.6,
		feetHeight: 1.6,
		halfExtents: { x: 0.5, y: 1.6, z: 0.5 },
		fleeRadiusSq: 0,
		aquatic: false,
	},
};

/** Natural spawn configurations, keyed by MobTypeId. */
export const MOB_SPAWN_CONFIGS: Record<number, MobSpawnConfig> = {
	[MobTypeId.Chicken]: {
		maxCount: 15,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001
		despawnable: false,
		spawnYOffset: 0.2,
	},
	[MobTypeId.Sheep]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001
		despawnable: false,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Cow]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001
		despawnable: false,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Squid]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 20, // BlockType.Water
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Fish]: {
		maxCount: 15,
		spawnWeight: 1.5,
		spawnBlockId: 20, // BlockType.Water
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Kraken]: {
		maxCount: 2,
		spawnWeight: 0.15,
		spawnBlockId: 20, // BlockType.Water
		despawnable: false,
		spawnYOffset: 0.5,
	},
	[MobTypeId.Zombie]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001
		despawnable: true,
		spawnYOffset: 0.3,
		caveSpawn: true,
	},
	[MobTypeId.Skeleton]: {
		maxCount: 8,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001
		despawnable: true,
		spawnYOffset: 0.3,
		caveSpawn: true,
	},
	[MobTypeId.Bird]: {
		maxCount: 12,
		spawnWeight: 1,
		spawnBlockId: 0, // BlockType.Air — flocks spawn in the sky, see airSpawn
		despawnable: true,
		spawnYOffset: 0,
	},
	[MobTypeId.Songbird]: {
		maxCount: 10,
		spawnWeight: 1,
		spawnBlockId: 15, // BlockType.Grass001 (anchor column; perches on leaves)
		despawnable: true,
		spawnYOffset: 0.3,
	},
	[MobTypeId.Guardian]: {
		// Never rolled by SpawnCoordinator (spawnWeight is irrelevant to
		// MayaDungeonEncounter, which instantiates the boss directly), but the
		// config must exist because MobSetup throws for a type with no entry and
		// SpawnCoordinator reads `despawnable` off it.
		maxCount: 1,
		spawnWeight: 0,
		spawnBlockId: 67, // BlockType.Obsidian — the boss arena dais
		despawnable: false,
		spawnYOffset: 0,
	},
};

/** Get stats for a mob type, throwing if unknown. */
export function getMobStats(typeId: number): MobStats {
	const stats = MOB_STATS[typeId];
	if (!stats) {
		throw new Error(`Unknown mob typeId: ${typeId}`);
	}
	return stats;
}

/** Get spawn config for a mob type, throwing if unknown. */
export function getMobSpawnConfig(typeId: number): MobSpawnConfig {
	const config = MOB_SPAWN_CONFIGS[typeId];
	if (!config) {
		throw new Error(`Unknown mob typeId: ${typeId}`);
	}
	return config;
}

/**
 * True for hostile (player-hunting) mob types. Hostiles chase and melee the
 * player, spawn only at night, and burn in daylight — passives do none of
 * this. Keyed by MobTypeId so client and server agree.
 */
export function isHostileTypeId(typeId: number): boolean {
	return (
		typeId === MobTypeId.Zombie ||
		typeId === MobTypeId.Skeleton ||
		typeId === MobTypeId.Guardian
	);
}

/**
 * True for flying bird types (day-active, non-persistent). Both fly with
 * the FlyingMob base / server bird branch instead of walking or swimming.
 * Keyed by MobTypeId so client and server agree.
 */
export function isBirdTypeId(typeId: number): boolean {
	return typeId === MobTypeId.Bird || typeId === MobTypeId.Songbird;
}

/**
 * Canopy leaf block IDs songbirds can perch on (all collidable, so normal
 * ground collision works for landing). Shared by the client leaf scan and
 * the server simulation.
 */
export const LEAF_BLOCK_IDS: ReadonlySet<number> = new Set([
	43, // ForestLeaves02
	44, // LeavesForestGround
	74, // BirchLeaves
	86, // PalmLeaves
	88, // SierranConiferLeaves
	89, // PineLeaves
	93, // SequoiaLeaves
]);

/**
 * True when a day-cycle fraction (0..1, same basis as WorldEnvironment and
 * the server's WorldTime broadcast) is night. Mirrors the renderer's sun
 * curve (sunIntensity = max(0, sin(t * 2π))): dark from late evening
 * through sunrise.
 */
export function isNightTimeFraction(fraction: number): boolean {
	const f = fraction - Math.floor(fraction);
	return f < 0.03 || f >= 0.53;
}
