
import {
	FALL_DAMAGE_PER_BLOCK,
	FALL_DAMAGE_THRESHOLD,
	isBirdTypeId,
	isHostileTypeId,
	LEAF_BLOCK_IDS,
	MOB_SPAWN_CONFIGS,
	MOB_STATS,
	MobTypeId,
} from "@/code/Entities/Mobs/MobConfig";
import {
	getMeleeRange,
	getMobWeaponIdByTypeId,
} from "@/code/Entities/WeaponStats";
import { CHUNK_SHIFT, CHUNK_SIZE } from "@/code/Lib/VoxelMath";
import { unpackBlockId } from "@/code/World/Chunk/DataStructures/BlockEncoding";
import {
	packChunkKeyFast,
	unpackChunkKeyFast,
} from "@/code/World/Storage/ChunkKey.ts";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import { MinHeap } from "./MinHeap.ts";
import type { PersistedMob, ServerWorldStorage } from "./ServerWorldStorage.ts";

export interface ServerMob {
	readonly id: number;
	readonly typeId: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
	hp: number;
	fallStartY: number;
	headingTimer: number;
	stuckTimer: number;
	fleeing: boolean;
	fleeTimer: number;
	path: ServerWaypoint[];
	pathIndex: number;
	pathTimer: number;
	egg: boolean;
	tx: number;
	ty: number;
	tz: number;
	hasTarget: boolean;
	perchTarget: boolean;
	perchTimer: number;
}
type PlayerPosition = Readonly<{
	x: number;
	y: number;
	z: number;
}>;

type PlayerColumnPosition = Readonly<{
	x: number;
	z: number;
}>;

interface ServerWaypoint {
	x: number;
	z: number;
	groundY: number;
}

export enum ServerMobEventKind {
	Spawn,
	Despawn,
	Impact,
}

export interface ServerMobEvent {
	kind: ServerMobEventKind;
	mob: ServerMob;
	fallDistance?: number;
	damage?: number;
}

export interface ServerMobDeath {
	typeId: number;
	x: number;
	y: number;
	z: number;
}

const FLEE_SPEED = 5;
const FLEE_DURATION_MS = 3000;

const HOSTILE_AGGRO_RADIUS_SQ = 16 * 16;
const HOSTILE_DEAGGRO_RADIUS_SQ = 32 * 32;
const DAYLIGHT_BURN_DPS = 2;
const SKY_EXPOSE_SCAN_HEIGHT = 10;

const MOB_TYPE_IDS = Object.keys(MOB_STATS).map(Number);
const TOTAL_MOB_CAP = MOB_TYPE_IDS.reduce(
	(sum, typeId) => sum + MOB_SPAWN_CONFIGS[typeId].maxCount,
	0,
);

const PER_PLAYER_MOB_CAP = TOTAL_MOB_CAP;
const HARD_MOB_CAP = TOTAL_MOB_CAP * 4;

export const SPAWNABLE_BLOCK_IDS: readonly number[] = [
	BlockType.RockyTerrain02,
	BlockType.Grass001,
	BlockType.ConcreteMoss,
];
const SPAWNABLE_BLOCK_ID_SET = new Set<number>(SPAWNABLE_BLOCK_IDS);
const SPAWN_INTERVAL_MS = 1000;
const SPAWN_RING_MIN = 32;
const SPAWN_RING_MAX = 128;
const SPAWN_ATTEMPTS = 6;
const MOB_ACTIVE_RADIUS_CHUNKS = 8;
const WANDER_MIN_MS = 1000;
const WANDER_MAX_MS = 4000;
const STUCK_MS = 1500;
const FALL_LIMIT = 24;
const MAX_SAFE_LEDGE_DROP = 3;
const MAX_SPAWN_SCAN_Y = 1024;

const CAVE_SPAWN_ABOVE = 32;
const CAVE_SPAWN_BELOW = 64;
const CAVE_SPAWN_PLAYER_MAX_Y = -16;

const COLUMN_SCAN_WATER = Number.POSITIVE_INFINITY;
const COLUMN_SCAN_UNKNOWN = Number.NEGATIVE_INFINITY;
const COLUMN_SCAN_AIR = Number.MAX_VALUE;

const FULL_YAW = 256;
const HALF_YAW = 128;
const QUARTER_YAW = 64;
const YAW_MASK = 255;
const TWO_PI = Math.PI * 2;
const MS_TO_SECONDS = 0.001;

const PATH_DX = new Int8Array([1, -1, 0, 0]);
const PATH_DZ = new Int8Array([0, 0, 1, -1]);

const INV_CHUNK_SIZE = 1 / CHUNK_SIZE;

class TickBlockSampler {
	private readonly chunkCache = new Map<
		number,
		Uint8Array | Uint16Array | null
	>();

	private readonly pendingBlocksByChunk = new Map<
		number,
		Map<number, number>
	>();

	private pendingBlockCount = 0;

	private lastChunkKey: number | undefined;
	private lastChunkBlocks: Uint8Array | Uint16Array | null = null;
	private lastPendingEdits: Map<number, number> | undefined;

	constructor(private readonly storage: ServerWorldStorage) {}

	begin(): void {
		this.chunkCache.clear();

		this.lastChunkKey = undefined;
		this.lastChunkBlocks = null;
		this.lastPendingEdits = undefined;
	}

	setPendingBlock(
		worldX: number,
		worldY: number,
		worldZ: number,
		blockId: number,
	): void {
		const x = Math.floor(worldX);
		const y = Math.floor(worldY);
		const z = Math.floor(worldZ);

		const chunkX = Math.floor(x * INV_CHUNK_SIZE);
		const chunkY = Math.floor(y * INV_CHUNK_SIZE);
		const chunkZ = Math.floor(z * INV_CHUNK_SIZE);

		const chunkKey = packChunkKeyFast(chunkX, chunkY, chunkZ);

		let edits = this.pendingBlocksByChunk.get(chunkKey);

		if (edits === undefined) {
			edits = new Map<number, number>();
			this.pendingBlocksByChunk.set(chunkKey, edits);
		}

		const localX = x - chunkX * CHUNK_SIZE;
		const localY = y - chunkY * CHUNK_SIZE;
		const localZ = z - chunkZ * CHUNK_SIZE;

		const localIndex =
			localX | (localY << CHUNK_SHIFT) | (localZ << (CHUNK_SHIFT * 2));

		if (edits.get(localIndex) === undefined) {
			this.pendingBlockCount++;
		}

		edits.set(localIndex, blockId);

		if (this.lastChunkKey === chunkKey) {
			this.lastPendingEdits = edits;
		}
	}

	clearPending(): void {
		this.pendingBlocksByChunk.clear();
		this.pendingBlockCount = 0;
		this.lastPendingEdits = undefined;
	}

	sample(worldX: number, worldY: number, worldZ: number): number | null {
		const x = Math.floor(worldX);
		const y = Math.floor(worldY);
		const z = Math.floor(worldZ);

		const chunkX = Math.floor(x * INV_CHUNK_SIZE);
		const chunkY = Math.floor(y * INV_CHUNK_SIZE);
		const chunkZ = Math.floor(z * INV_CHUNK_SIZE);

		const localX = x - chunkX * CHUNK_SIZE;
		const localY = y - chunkY * CHUNK_SIZE;
		const localZ = z - chunkZ * CHUNK_SIZE;

		const localIndex =
			localX | (localY << CHUNK_SHIFT) | (localZ << (CHUNK_SHIFT * 2));

		const chunkKey = packChunkKeyFast(chunkX, chunkY, chunkZ);

		let blocks: Uint8Array | Uint16Array | null;
		let edits: Map<number, number> | undefined;

		if (chunkKey === this.lastChunkKey) {
			blocks = this.lastChunkBlocks;
			edits = this.lastPendingEdits;
		} else {
			edits =
				this.pendingBlockCount === 0
					? undefined
					: this.pendingBlocksByChunk.get(chunkKey);

			const cached = this.chunkCache.get(chunkKey);

			if (cached !== undefined) {
				blocks = cached;
			} else {
				blocks = this.storage.getCachedChunkBlocks(chunkX, chunkY, chunkZ);

				this.chunkCache.set(chunkKey, blocks);
			}

			this.lastChunkKey = chunkKey;
			this.lastChunkBlocks = blocks;
			this.lastPendingEdits = edits;
		}

		if (edits !== undefined) {
			const pendingBlockId = edits.get(localIndex);

			if (pendingBlockId !== undefined) {
				return pendingBlockId;
			}
		}

		if (blocks === null) {
			return null;
		}

		return unpackBlockId(blocks[localIndex]);
	}
}

function makeMob(
	id: number,
	typeId: number,
	x: number,
	y: number,
	z: number,
	yaw: number,
	hp: number,
	egg: boolean,
): ServerMob {
	return {
		id,
		typeId,
		x,
		y,
		z,
		yaw,
		hp,
		fallStartY: Number.NaN,
		headingTimer:
			WANDER_MIN_MS + Math.random() * (WANDER_MAX_MS - WANDER_MIN_MS),
		stuckTimer: 0,
		fleeing: false,
		fleeTimer: 0,
		path: [],
		pathIndex: 0,
		pathTimer: 0,
		egg,
		tx: 0,
		ty: 0,
		tz: 0,
		hasTarget: false,
		perchTarget: false,
		perchTimer: 0,
	};
}

function nearestPlayerInRadius(
	mob: ServerMob,
	players: ReadonlyArray<PlayerPosition>,
	radiusSq: number,
): PlayerPosition | null {
	let nearest: PlayerPosition | null = null;
	let nearestDistanceSq = radiusSq;

	const mobX = mob.x;
	const mobY = mob.y;
	const mobZ = mob.z;

	for (let index = 0; index < players.length; index++) {
		const player = players[index];

		const dx = mobX - player.x;
		const dy = mobY - player.y;
		const dz = mobZ - player.z;

		const distanceSq = dx * dx + dy * dy + dz * dz;

		if (distanceSq < nearestDistanceSq) {
			nearestDistanceSq = distanceSq;
			nearest = player;
		}
	}

	return nearest;
}

export class ServerMobSimulation {
	private readonly mobs = new Map<number, ServerMob>();
	private nextId = 1;
	private spawnAccum = 0;
	private readonly sampler: TickBlockSampler;
	private readonly eventScratch: ServerMobEvent[] = [];
	private readonly asyncEvents: ServerMobEvent[] = [];
	private loadedColumnsA = new Set<number>();
	private loadedColumnsB = new Set<number>();
	private lastLoadedColumns = this.loadedColumnsA;

	private readonly pendingColumnLoads = new Set<number>();

	private readonly typeCounts = new Map<number, number>();
	private readonly naturalTypeCounts = new Map<number, number>();
	private naturalTotal = 0;
	private readonly depthTargets = new Map<number, number>();
	private readonly aquaticTargets = new Map<
		number,
		{ x: number; y: number; z: number }
	>();
	private readonly aquaticIdleTime = new Map<number, number>();

	private lastTickErrorLog = 0;
	private lastSpawnCount = 0;

	private readonly recentDeaths: ServerMobDeath[] = [];

	constructor(private readonly storage: ServerWorldStorage) {
		this.sampler = new TickBlockSampler(storage);
		this.spawnAccum = SPAWN_INTERVAL_MS;
	}

	notifyBlockEdit(x: number, y: number, z: number, blockId: number): void {
		this.sampler.setPendingBlock(x, y, z, blockId);
	}

	clearPendingEdits(): void {
		this.sampler.clearPending();
	}

	get size(): number {
		return this.mobs.size;
	}

	snapshotInto(target: ServerMob[]): ServerMob[] {
		target.length = 0;
		for (const mob of this.mobs.values()) target.push(mob);
		return target;
	}

	findMob(mobId: number): ServerMob | undefined {
		return this.mobs.get(mobId);
	}

	clear(): void {
		this.mobs.clear();
		this.typeCounts.clear();
		this.naturalTypeCounts.clear();
		this.naturalTotal = 0;
		this.recentDeaths.length = 0;
	}
	private addActiveMob(mob: ServerMob): void {
		this.mobs.set(mob.id, mob);
		this.typeCounts.set(mob.typeId, (this.typeCounts.get(mob.typeId) ?? 0) + 1);

		if (!mob.egg) {
			this.naturalTotal++;
			this.naturalTypeCounts.set(
				mob.typeId,
				(this.naturalTypeCounts.get(mob.typeId) ?? 0) + 1,
			);
		}
	}
	private removeActiveMob(mob: ServerMob): boolean {
		this.aquaticTargets.delete(mob.id);
		this.aquaticIdleTime.delete(mob.id);
		this.depthTargets.delete(mob.id);
		if (!this.mobs.delete(mob.id)) return false;

		const next = (this.typeCounts.get(mob.typeId) ?? 1) - 1;
		if (next > 0) {
			this.typeCounts.set(mob.typeId, next);
		} else {
			this.typeCounts.delete(mob.typeId);
		}

		if (!mob.egg) {
			this.naturalTotal = Math.max(0, this.naturalTotal - 1);

			const naturalNext = (this.naturalTypeCounts.get(mob.typeId) ?? 1) - 1;
			if (naturalNext > 0) {
				this.naturalTypeCounts.set(mob.typeId, naturalNext);
			} else {
				this.naturalTypeCounts.delete(mob.typeId);
			}
		}

		return true;
	}
	tick(
		deltaMs: number,
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		isNight = true,
	): ServerMobEvent[] {
		const events = this.eventScratch;
		events.length = 0;

		if (this.asyncEvents.length > 0) {
			for (const event of this.asyncEvents) events.push(event);
			this.asyncEvents.length = 0;
		}

		this.sampler.begin();

		for (const mob of this.mobs.values()) {
			try {
				const died = this.updateMob(mob, deltaMs, players, events, isNight);
				if (died) {
					events.push({ kind: ServerMobEventKind.Despawn, mob });
				}
			} catch (err) {
				this.logTickError("updateMob", mob, err);
			}
		}

		if (players.length > 0) {
			try {
				this.updateChunkMobLifecycle(players, events);
			} catch (err) {
				this.logTickError("updateChunkMobLifecycle", null, err);
			}

			this.spawnAccum += deltaMs;
			if (this.spawnAccum >= SPAWN_INTERVAL_MS) {
				this.spawnAccum = 0;
				const before = events.length;
				try {
					this.trySpawn(players, events, isNight);
				} catch (err) {
					this.logTickError("trySpawn", null, err);
				}
				this.lastSpawnCount = events.length - before;
			}
		}

		return events;
	}

	getDebugStats(): {
		total: number;
		byType: Record<number, number>;
		lastSpawnCount: number;
	} {
		const byType: Record<number, number> = Object.create(null) as Record<
			number,
			number
		>;

		for (const [typeId, count] of this.typeCounts) {
			byType[typeId] = count;
		}

		return {
			total: this.mobs.size,
			byType,
			lastSpawnCount: this.lastSpawnCount,
		};
	}

	getActiveMobs(): ReadonlyArray<ServerMob> {
		return Array.from(this.mobs.values());
	}

	private logTickError(
		phase: string,
		mob: ServerMob | null,
		err: unknown,
	): void {
		const now = Date.now();
		if (now - this.lastTickErrorLog < 5000) return;
		this.lastTickErrorLog = now;
		const tag = mob ? ` (id=${mob.id}, type=${mob.typeId})` : "";
		console.error(`[MobSim] ${phase} failed${tag}:`, err);
	}

	private updateMob(
		mob: ServerMob,
		deltaMs: number,
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		events: ServerMobEvent[],
		isNight: boolean,
	): boolean {
		const stats = MOB_STATS[mob.typeId];

		if (this.updateFireAndLavaHazard(mob, deltaMs, stats.feetHeight, stats.halfHeight)) {
			return true;
		}

		if (stats.aquatic) {
			return this.updateAquaticMob(mob, deltaMs, players, events);
		}

		if (isHostileTypeId(mob.typeId)) {
			return this.updateHostileMob(mob, deltaMs, players, events, isNight);
		}

		if (isBirdTypeId(mob.typeId)) {
			return this.updateBirdMob(mob, deltaMs, players, events, isNight);
		}

		if (mob.fleeTimer > 0) {
			mob.fleeTimer = Math.max(0, mob.fleeTimer - deltaMs);
		}

		const threat = this.findNearestThreat(mob, players);
		const damageFleeing = mob.fleeTimer > 0 && players.length > 0;
		const fleeing = threat !== null || damageFleeing;
		if (fleeing) {
			mob.path.length = 0;
			mob.pathIndex = 0;
		}

		mob.headingTimer -= deltaMs;
		if (fleeing) {
			if (!mob.fleeing || mob.headingTimer <= 0) {
				const target = threat ?? this.findNearestPlayer(mob, players);
				if (target) {
					const awayX = mob.x - target.x;
					const awayZ = mob.z - target.z;
					if (awayX * awayX + awayZ * awayZ > 0.0001) {
						mob.yaw = this.vectorToYaw(awayX, awayZ);
					} else {
						mob.yaw = (mob.yaw + 64) & 255;
					}
				}
				mob.headingTimer = 250;
			}
			mob.fleeing = true;
		} else if (mob.headingTimer <= 0) {
			mob.fleeing = false;
			mob.headingTimer =
				WANDER_MIN_MS + Math.random() * (WANDER_MAX_MS - WANDER_MIN_MS);
			mob.yaw = Math.floor(Math.random() * 256);
			mob.stuckTimer = 0;
		}
		if (!fleeing) {
			this.followWanderPath(mob, stats.feetHeight, deltaMs);
		}

		const step = (fleeing ? FLEE_SPEED : stats.speed) * (deltaMs / 1000);
		if (step > 0) {
			const radians = (mob.yaw / 255) * Math.PI * 2;
			const nx = mob.x + Math.sin(radians) * step;
			const nz = mob.z + Math.cos(radians) * step;

			if (!this.canMoveTo(mob, nx, nz, stats.halfHeight, stats.feetHeight)) {
				mob.yaw = (mob.yaw + (fleeing ? 64 : 128)) & 255;
				mob.headingTimer = fleeing ? 800 : Math.min(mob.headingTimer, 800);
				mob.stuckTimer += deltaMs;
				if (mob.stuckTimer > STUCK_MS) {
					mob.stuckTimer = 0;
					mob.headingTimer = 0;
				}
			} else {
				mob.x = nx;
				mob.z = nz;
				mob.stuckTimer = 0;

				if (
					this.sampler.sample(nx, Math.floor(mob.y - stats.feetHeight), nz) ===
					BlockType.Water
				) {
					mob.yaw = (mob.yaw + 128) & 255;
					mob.headingTimer = Math.min(mob.headingTimer, 800);
				}
			}
		}

		return this.settleHeight(mob, stats.feetHeight, deltaMs, events);
	}

	private updateFireAndLavaHazard(
		mob: ServerMob,
		deltaMs: number,
		feetHeight: number,
		halfHeight: number,
	): boolean {
		const x = Math.floor(mob.x);
		const z = Math.floor(mob.z);
		const feetY = Math.floor(mob.y - feetHeight + 0.05);
		const centerY = Math.floor(mob.y);
		const headY = Math.floor(mob.y + halfHeight - 0.05);
		const feet = this.sampler.sample(x, feetY, z);
		const center = this.sampler.sample(x, centerY, z);
		const head = this.sampler.sample(x, headY, z);

		if (feet === null || center === null || head === null) return false;
		if (feet === BlockType.Water || center === BlockType.Water || head === BlockType.Water) {
			return false;
		}

		const inLava =
			feet === BlockType.Lava || center === BlockType.Lava || head === BlockType.Lava;
		const inFire =
			feet === BlockType.Fire || center === BlockType.Fire || head === BlockType.Fire;
		if (!inLava && !inFire) return false;

		return this.damageMob(mob.id, (inLava ? 4 : 2) * deltaMs * MS_TO_SECONDS);
	}

	private updateHostileMob(
		mob: ServerMob,
		deltaMs: number,
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		events: ServerMobEvent[],
		isNight: boolean,
	): boolean {
		const stats = MOB_STATS[mob.typeId];

		if (!isNight && this.isSkyExposed(mob, stats.halfHeight)) {
			const burned = this.damageMob(
				mob.id,
				DAYLIGHT_BURN_DPS * deltaMs * MS_TO_SECONDS,
				false,
			);
			if (burned) return true;
		}

		const chaseRadiusSq = mob.fleeing
			? HOSTILE_DEAGGRO_RADIUS_SQ
			: HOSTILE_AGGRO_RADIUS_SQ;
		const target = this.findNearestPlayerWithin(mob, players, chaseRadiusSq);

		if (!target) {
			mob.fleeing = false;
			mob.headingTimer -= deltaMs;
			if (mob.headingTimer <= 0) {
				mob.headingTimer =
					WANDER_MIN_MS + Math.random() * (WANDER_MAX_MS - WANDER_MIN_MS);
				mob.yaw = Math.floor(Math.random() * 256);
				mob.stuckTimer = 0;
			}
			this.followWanderPath(mob, stats.feetHeight, deltaMs);
		} else {
			mob.fleeing = true;
			mob.path.length = 0;
			mob.pathIndex = 0;

			const dx = target.x - mob.x;
			const dz = target.z - mob.z;
			mob.yaw = this.vectorToYaw(dx, dz);

			const weaponRange =
				getMeleeRange(getMobWeaponIdByTypeId(mob.typeId)) + 0.25;
			const horizontalSq = dx * dx + dz * dz;
			const verticalGap = Math.abs(target.y - mob.y);

			if (horizontalSq <= weaponRange * weaponRange && verticalGap <= 2.5) {
				mob.headingTimer = Math.max(mob.headingTimer, 250);
			} else {
				const step = stats.speed * 1.15 * (deltaMs / 1000);
				if (step > 0) {
					const dist = Math.sqrt(horizontalSq);
					const nx = mob.x + (dx / (dist || 1)) * step;
					const nz = mob.z + (dz / (dist || 1)) * step;

					if (
						!this.canMoveTo(mob, nx, nz, stats.halfHeight, stats.feetHeight)
					) {
						mob.yaw = (mob.yaw + 64) & 255;
						mob.headingTimer = Math.min(mob.headingTimer, 800);
						mob.stuckTimer += deltaMs;
						if (mob.stuckTimer > STUCK_MS) {
							mob.stuckTimer = 0;
							mob.headingTimer = 0;
						}
					} else {
						mob.x = nx;
						mob.z = nz;
						mob.stuckTimer = 0;

						if (
							this.sampler.sample(
								nx,
								Math.floor(mob.y - stats.feetHeight),
								nz,
							) === BlockType.Water
						) {
							mob.yaw = (mob.yaw + 128) & 255;
							mob.headingTimer = Math.min(mob.headingTimer, 800);
						}
					}
				}
			}
		}

		return this.settleHeight(mob, stats.feetHeight, deltaMs, events);
	}

	private findNearestPlayerWithin(
		mob: ServerMob,
		players: ReadonlyArray<PlayerPosition>,
		radiusSq: number,
	): PlayerPosition | null {
		return nearestPlayerInRadius(mob, players, radiusSq);
	}

	private isSkyExposed(mob: ServerMob, halfHeight: number): boolean {
		const headY = Math.floor(mob.y + halfHeight);
		for (let y = headY + 1; y <= headY + SKY_EXPOSE_SCAN_HEIGHT; y++) {
			const blockId = this.sampler.sample(mob.x, y, mob.z);
			if (blockId === null) return false;
			if (blockId === BlockType.Water) return false;
			if (isCollidableBlock(blockId)) return false;
		}
		return true;
	}

	private updateBirdMob(
		mob: ServerMob,
		deltaMs: number,
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		_events: ServerMobEvent[],
		isNight: boolean,
	): boolean {
		const stats = MOB_STATS[mob.typeId];
		const dt = deltaMs * MS_TO_SECONDS;

		if (isNight) {
			this.removeActiveMob(mob);
			return true;
		}

		if (mob.fleeTimer > 0) {
			mob.fleeTimer = Math.max(0, mob.fleeTimer - deltaMs);
		}
		const threat =
			mob.fleeTimer > 0
				? this.findNearestPlayer(mob, players)
				: this.findNearestThreat(mob, players);
		if (threat !== null || mob.fleeTimer > 0) {
			const target = threat ?? this.findNearestPlayer(mob, players);
			if (target) {
				const awayX = mob.x - target.x;
				const awayY = mob.y - target.y + 4;
				const awayZ = mob.z - target.z;
				const dist =
					Math.sqrt(awayX * awayX + awayY * awayY + awayZ * awayZ) || 1;
				const panicSpeed = stats.speed * 1.8;
				mob.yaw = this.vectorToYaw(awayX, awayZ);
				this.moveBird(
					mob,
					mob.x + (awayX / dist) * panicSpeed * dt,
					mob.y + (awayY / dist) * panicSpeed * dt,
					mob.z + (awayZ / dist) * panicSpeed * dt,
					deltaMs,
				);
			}
			mob.hasTarget = false;
			mob.perchTimer = 0;
			return false;
		}

		if (mob.perchTimer > 0) {
			mob.perchTimer = Math.max(0, mob.perchTimer - deltaMs);
			return false;
		}

		if (!mob.hasTarget) {
			this.pickBirdTarget(mob);
		}

		if (mob.hasTarget) {
			const dx = mob.tx - mob.x;
			const dy = mob.ty - mob.y;
			const dz = mob.tz - mob.z;
			const distSq = dx * dx + dy * dy + dz * dz;
			if (distSq < 1) {
				mob.hasTarget = false;
				if (mob.perchTarget) {
					mob.perchTimer = 4000 + Math.random() * 6000;
				}
				return false;
			}

			const dist = Math.sqrt(distSq);
			mob.yaw = this.vectorToYaw(dx, dz);
			this.moveBird(
				mob,
				mob.x + (dx / dist) * stats.speed * dt,
				mob.y + (dy / dist) * stats.speed * dt,
				mob.z + (dz / dist) * stats.speed * dt,
				deltaMs,
			);
		}

		return false;
	}

	private moveBird(
		mob: ServerMob,
		nx: number,
		ny: number,
		nz: number,
		deltaMs: number,
	): void {
		const body = this.sampler.sample(nx, Math.floor(ny), nz);
		if (body === null) return;
		if (this.isSolidId(body)) {
			mob.y += 2.5 * deltaMs * MS_TO_SECONDS;
			mob.stuckTimer += deltaMs;
			if (mob.stuckTimer > STUCK_MS) {
				mob.stuckTimer = 0;
				mob.hasTarget = false;
			}
			return;
		}

		mob.x = nx;
		mob.y = Math.max(1, ny);
		mob.z = nz;
		mob.stuckTimer = 0;

		if (this.sampler.sample(nx, Math.floor(ny), nz) === BlockType.Water) {
			mob.y += 2.5 * deltaMs * MS_TO_SECONDS;
			mob.hasTarget = false;
		}
	}

	private pickBirdTarget(mob: ServerMob): void {
		mob.hasTarget = false;
		mob.perchTarget = false;

		if (mob.typeId === MobTypeId.Songbird) {
			if (Math.random() < 0.3) {
				const ground = this.findGroundSpot(mob, 2, 8);
				if (ground) {
					mob.tx = ground.x;
					mob.ty = ground.y;
					mob.tz = ground.z;
					mob.hasTarget = true;
					mob.perchTarget = true;
					return;
				}
			}

			const perch = this.findLeafPerch(mob);
			if (perch) {
				mob.tx = perch.x;
				mob.ty = perch.y;
				mob.tz = perch.z;
				mob.hasTarget = true;
				mob.perchTarget = true;
				return;
			}
		}

		const holdHeading = mob.typeId === MobTypeId.Bird && Math.random() < 0.7;
		const angle = holdHeading
			? (mob.yaw / 255) * Math.PI * 2
			: Math.random() * Math.PI * 2;
		const dist = 10 + Math.random() * 10;
		mob.tx = mob.x + Math.sin(angle) * dist;
		mob.ty = Math.max(3, mob.y + (Math.random() * 4 - 2));
		mob.tz = mob.z + Math.cos(angle) * dist;
		mob.hasTarget = true;
	}

	private findLeafPerch(mob: ServerMob): { x: number; y: number; z: number } | null {
		return this.findSpot(mob, 6, 20, 12, 10, true);
	}

	private findGroundSpot(
		mob: ServerMob,
		minDist: number,
		maxDist: number,
	): { x: number; y: number; z: number } | null {
		return this.findSpot(mob, minDist, maxDist, 2, 8, false);
	}

	private findSpot(
		mob: ServerMob,
		minDist: number,
		maxDist: number,
		upScan: number,
		downScan: number,
		leaf: boolean,
	): { x: number; y: number; z: number } | null {
		const stats = MOB_STATS[mob.typeId];
		const baseY = Math.floor(mob.y);

		for (let attempt = 0; attempt < 8; attempt++) {
			const angle = Math.random() * Math.PI * 2;
			const dist = minDist + Math.random() * (maxDist - minDist);
			const cx = Math.floor(mob.x + Math.sin(angle) * dist);
			const cz = Math.floor(mob.z + Math.cos(angle) * dist);

			for (let y = baseY + upScan; y >= baseY - downScan; y--) {
				const below = this.sampler.sample(cx, y, cz);
				if (below === null) break;
				const head = this.sampler.sample(cx, y + 1, cz);
				if (head === null) break;
				const head2 = this.sampler.sample(cx, y + 2, cz);
				if (head2 === null) break;

				const footing = leaf
					? LEAF_BLOCK_IDS.has(below)
					: this.isSolidId(below);
				if (
					footing &&
					head === BlockType.Air &&
					head2 === BlockType.Air
				) {
					return {
						x: cx + 0.5,
						y: y + 1 + stats.feetHeight,
						z: cz + 0.5,
					};
				}
			}
		}

		return null;
	}

	private updateAquaticMob(
		mob: ServerMob,
		deltaMs: number,
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		events: ServerMobEvent[],
	): boolean {
		const stats = MOB_STATS[mob.typeId];
		const dt = deltaMs / 1000;

		const feetY = Math.floor(mob.y - stats.halfHeight);
		const centerY = Math.floor(mob.y);
		const headY = Math.floor(mob.y + stats.halfHeight - 0.01);
		const feetBlock = this.sampler.sample(mob.x, feetY, mob.z);
		const centerBlock = this.sampler.sample(mob.x, centerY, mob.z);
		const headBlock = this.sampler.sample(mob.x, headY, mob.z);
		if (feetBlock === null || centerBlock === null || headBlock === null) {
			return false;
		}
		const inWater =
			feetBlock === BlockType.Water ||
			centerBlock === BlockType.Water ||
			headBlock === BlockType.Water;

		let waterSurfaceY = centerY;
		let waterFloorY = centerY;
		if (inWater) {
			let surfaceFound = false;
			for (let y = centerY; y < centerY + 16; y++) {
				const b = this.sampler.sample(mob.x, y, mob.z);
				if (b === null) continue;
				if (b !== BlockType.Water) {
					waterSurfaceY = y;
					surfaceFound = true;
					break;
				}
			}
			if (!surfaceFound && waterSurfaceY === centerY) {
				return false;
			}
			let floorFound = false;
			for (let y = centerY; y > centerY - 32; y--) {
				const block = this.sampler.sample(mob.x, y, mob.z);
				if (block === null) continue;
				if (block !== BlockType.Water) {
					waterFloorY = y + 1;
					floorFound = true;
					break;
				}
			}
			if (!floorFound) {
				return false;
			}
		}

		if (mob.fleeTimer > 0) {
			mob.fleeTimer = Math.max(0, mob.fleeTimer - deltaMs);
		}

		const threat = this.findNearestThreat(mob, players);
		const damageFleeing = mob.fleeTimer > 0 && players.length > 0;
		const fleeing = threat !== null || damageFleeing;

		const idleRemain = this.aquaticIdleTime.get(mob.id) ?? 0;
		if (idleRemain > 0) {
			this.aquaticIdleTime.set(mob.id, Math.max(0, idleRemain - dt));
			if ((this.aquaticIdleTime.get(mob.id) ?? 0) <= 0) {
				mob.headingTimer = 0;
			}
			if (!fleeing) return false;
		}

		mob.headingTimer -= deltaMs;
		const existingTarget = this.aquaticTargets.get(mob.id);
		if (
			existingTarget &&
			(existingTarget.x - mob.x) * (existingTarget.x - mob.x) +
				(existingTarget.z - mob.z) * (existingTarget.z - mob.z) <
				0.25 &&
			Math.abs(existingTarget.y - mob.y) < 0.5
		) {
			mob.headingTimer = 0;
		}
		if (fleeing) {
			if (!mob.fleeing || mob.headingTimer <= 0) {
				const target = threat ?? this.findNearestPlayer(mob, players);
				if (target) {
					const awayX = mob.x - target.x;
					const awayZ = mob.z - target.z;
					if (awayX * awayX + awayZ * awayZ > 0.0001) {
						mob.yaw = this.vectorToYaw(awayX, awayZ);
					} else {
						mob.yaw = (mob.yaw + 64) & 255;
					}
				}
				mob.headingTimer = 250;
			}
			mob.fleeing = true;
		} else if (mob.headingTimer <= 0) {
			mob.fleeing = false;
			if (Math.random() < this.getAquaticIdleChance(mob.typeId)) {
				const dur = 1.2 + Math.random() * 1.8;
				this.aquaticIdleTime.set(mob.id, dur);
				this.aquaticTargets.delete(mob.id);
				mob.headingTimer = dur * 1000 + Math.random() * 500;
				return false;
			}
			mob.headingTimer =
				WANDER_MIN_MS + Math.random() * (WANDER_MAX_MS - WANDER_MIN_MS);
			const waterTarget = this.findRandomAquaticTarget(mob);
			if (waterTarget) {
				this.aquaticTargets.set(mob.id, waterTarget);
				const dx = waterTarget.x - mob.x;
				const dz = waterTarget.z - mob.z;
				if (dx * dx + dz * dz > 0.0001) {
					mob.yaw = this.vectorToYaw(dx, dz);
				}
			} else {
				mob.yaw = (mob.yaw + Math.floor((Math.random() - 0.5) * 128)) & 255;
				this.aquaticTargets.delete(mob.id);
			}
		}

		const speed = fleeing ? FLEE_SPEED : stats.speed;
		const step = speed * dt;

		if (step > 0) {
			const radians = (mob.yaw / 255) * Math.PI * 2;
			const nx = mob.x + Math.sin(radians) * step;
			const nz = mob.z + Math.cos(radians) * step;

			const nextCenterBlock = this.sampler.sample(nx, centerY, nz);
			const nextFeetBlock = this.sampler.sample(nx, feetY, nz);
			if (nextCenterBlock === null || nextFeetBlock === null) {
			} else if (
				nextCenterBlock === BlockType.Water ||
				nextFeetBlock === BlockType.Water
			) {
				mob.x = nx;
				mob.z = nz;
			} else {
				mob.yaw = (mob.yaw + 128) & 255;
				mob.headingTimer = Math.min(mob.headingTimer, 800);
			}
		}

		if (inWater) {
			const wanderTarget = this.aquaticTargets.get(mob.id);
			let targetY: number;

			if (wanderTarget) {
				targetY = wanderTarget.y;
			} else {
				const depthRange = stats.depthRange;
				const minimumDepth = depthRange?.min ?? 1;
				const maximumDepth = depthRange?.max ?? 4;

				const maxAvailableDepth = waterSurfaceY - waterFloorY;

				const depthLimit = Math.max(0, maxAvailableDepth - 1);

				const clampedMin = Math.min(minimumDepth, depthLimit);

				const clampedMax = Math.min(maximumDepth, depthLimit);

				let targetDepth = this.depthTargets.get(mob.id);

				if (targetDepth === undefined || mob.headingTimer <= 0) {
					targetDepth =
						clampedMin + Math.random() * Math.max(0, clampedMax - clampedMin);

					this.depthTargets.set(mob.id, targetDepth);
				}

				targetY = waterSurfaceY - targetDepth - stats.halfHeight;
			}

			const depthError = targetY - mob.y;
			const depthSpeed = fleeing ? 0.075 : 0.0375;

			mob.y += depthError * Math.min(1, dt * depthSpeed);

			const minY = waterFloorY + stats.halfHeight;

			const maxY = waterSurfaceY - stats.halfHeight - 0.1;

			if (waterFloorY !== centerY || waterSurfaceY !== centerY) {
				mob.y = Math.max(minY, Math.min(maxY, mob.y));
			}
		} else {
			if (Number.isNaN(mob.fallStartY)) {
				mob.fallStartY = mob.y;
			}

			mob.y = Math.max(mob.y - 2 * dt, 0);

			if (this.settleBeachedAquatic(mob, stats.feetHeight, events)) {
				return true;
			}

			this.aquaticTargets.delete(mob.id);
		}

		return false;
	}
	private settleBeachedAquatic(
		mob: ServerMob,
		feetHeight: number,
		events: ServerMobEvent[],
	): boolean {
		const groundY = this.scanDown(mob.x, mob.z, Math.floor(mob.y - feetHeight));

		if (
			groundY === COLUMN_SCAN_UNKNOWN ||
			groundY === COLUMN_SCAN_WATER ||
			groundY === COLUMN_SCAN_AIR
		) {
			return false;
		}

		const fallDistance = mob.fallStartY - mob.y;

		const damage =
			fallDistance > FALL_DAMAGE_THRESHOLD
				? (fallDistance - FALL_DAMAGE_THRESHOLD) * FALL_DAMAGE_PER_BLOCK
				: 0;

		if (fallDistance > 0.5) {
			events.push({
				kind: ServerMobEventKind.Impact,
				mob,
				fallDistance,
				damage,
			});
		}

		mob.fallStartY = Number.NaN;

		return damage > 0 && this.damageMob(mob.id, damage);
	}
	private followWanderPath(
		mob: ServerMob,
		feetHeight: number,
		deltaMs: number,
	): void {
		mob.pathTimer -= deltaMs / 1000;
		if (mob.pathIndex >= mob.path.length) {
			mob.path.length = 0;
			mob.pathIndex = 0;
		}

		if (mob.path.length === 0 && mob.pathTimer <= 0) {
			this.buildWanderPath(mob, feetHeight);
		}

		const waypoint = mob.path[mob.pathIndex];
		if (!waypoint) return;

		const dx = waypoint.x + 0.5 - mob.x;
		const dz = waypoint.z + 0.5 - mob.z;
		if (dx * dx + dz * dz < 0.16) {
			mob.pathIndex++;
			return;
		}

		mob.yaw = this.vectorToYaw(dx, dz);
		mob.headingTimer = Math.max(mob.headingTimer, 250);
	}

	private buildWanderPath(mob: ServerMob, feetHeight: number): void {
		mob.path.length = 0;
		mob.pathIndex = 0;
		mob.pathTimer = 1.0;

		const halfHeight = MOB_STATS[mob.typeId].halfHeight;
		const sx = Math.floor(mob.x);
		const sz = Math.floor(mob.z);
		const startGround = Math.floor(mob.y - feetHeight - 0.01);
		const start = this.findLandSurface(sx, sz, startGround, halfHeight);
		if (!start) return;

		for (let attempt = 0; attempt < 3; attempt++) {
			const angle = Math.random() * Math.PI * 2;
			const distance = 6 + Math.random() * 14;
			const tx = Math.floor(mob.x + Math.sin(angle) * distance);
			const tz = Math.floor(mob.z + Math.cos(angle) * distance);
			const target = this.findLandSurface(tx, tz, start.groundY, halfHeight);
			if (!target) continue;

			const path = this.findLandPath(
				sx,
				sz,
				start.groundY,
				tx,
				tz,
				target.groundY,
				halfHeight,
			);
			if (path.length > 0) {
				mob.path = path;
				mob.pathTimer = path.length * 0.7 + 1;
				return;
			}
		}
	}

	private findLandSurface(
		x: number,
		z: number,
		startY: number,
		halfHeight: number,
	): { groundY: number } | null {
		const groundY = this.findLandSurfaceY(x, z, startY, halfHeight);
		return groundY === null ? null : { groundY };
	}

	private findLandPath(
		startX: number,
		startZ: number,
		startY: number,
		targetX: number,
		targetZ: number,
		targetY: number,
		halfHeight: number,
	): ServerWaypoint[] {
		interface PathNode {
			x: number;
			z: number;
			groundY: number;
			g: number;
			f: number;
			parent: PathNode | null;
		}

		const bestByX = new Map<number, Map<number, Map<number, number>>>();

		const getBest = (x: number, z: number, y: number): number | undefined => {
			return bestByX.get(x)?.get(z)?.get(y);
		};

		const setBest = (x: number, z: number, y: number, cost: number): void => {
			let byZ = bestByX.get(x);

			if (byZ === undefined) {
				byZ = new Map<number, Map<number, number>>();
				bestByX.set(x, byZ);
			}

			let byY = byZ.get(z);

			if (byY === undefined) {
				byY = new Map<number, number>();
				byZ.set(z, byY);
			}

			byY.set(y, cost);
		};

		const open = new MinHeap<PathNode>((left, right) => left.f < right.f);

		const startHeuristic =
			Math.abs(startX - targetX) + Math.abs(startZ - targetZ);

		open.push({
			x: startX,
			z: startZ,
			groundY: startY,
			g: 0,
			f: startHeuristic,
			parent: null,
		});

		setBest(startX, startZ, startY, 0);

		for (let expanded = 0; open.length > 0 && expanded < 300; expanded++) {
			const current = open.pop()!;

			const recordedCost = getBest(current.x, current.z, current.groundY);

			if (recordedCost !== undefined && recordedCost < current.g) {
				continue;
			}

			if (
				current.x === targetX &&
				current.z === targetZ &&
				current.groundY === targetY
			) {
				let routeLength = 0;
				let cursor: PathNode | null = current;

				while (cursor !== null && cursor.parent !== null) {
					routeLength++;
					cursor = cursor.parent;
				}

				const result = new Array<ServerWaypoint>(routeLength);

				cursor = current;

				for (let index = routeLength - 1; index >= 0; index--) {
					result[index] = {
						x: cursor!.x,
						z: cursor!.z,
						groundY: cursor!.groundY,
					};

					cursor = cursor!.parent;
				}

				return result;
			}

			for (let direction = 0; direction < 4; direction++) {
				const x = current.x + PATH_DX[direction];
				const z = current.z + PATH_DZ[direction];

				const surfaceY = this.findLandSurfaceY(
					x,
					z,
					current.groundY,
					halfHeight,
				);

				if (surfaceY === null || Math.abs(surfaceY - current.groundY) > 1) {
					continue;
				}

				const heightDifference = Math.abs(surfaceY - current.groundY);

				const cost = current.g + 1 + heightDifference * 4;

				const previousBest = getBest(x, z, surfaceY);

				if (previousBest !== undefined && previousBest <= cost) {
					continue;
				}

				setBest(x, z, surfaceY, cost);

				open.push({
					x,
					z,
					groundY: surfaceY,
					g: cost,
					f: cost + Math.abs(x - targetX) + Math.abs(z - targetZ),
					parent: current,
				});
			}
		}

		return [];
	}
	private findLandSurfaceY(
		x: number,
		z: number,
		startY: number,
		halfHeight: number,
	): number | null {
		const headroom = Math.max(1, Math.ceil(halfHeight * 2));

		for (let offset = 1; offset >= -2; offset--) {
			const groundY = startY + offset;

			if (!this.isSolid(x, groundY, z)) {
				continue;
			}

			let clear = true;

			for (let height = 1; height <= headroom; height++) {
				if (this.isSolid(x, groundY + height, z)) {
					clear = false;
					break;
				}
			}

			if (clear) {
				return groundY;
			}
		}

		return null;
	}
	private findNearestThreat(
		mob: ServerMob,
		players: ReadonlyArray<PlayerPosition>,
	): PlayerPosition | null {
		const fleeRadiusSq = MOB_STATS[mob.typeId].fleeRadiusSq;

		if (fleeRadiusSq <= 0) {
			return null;
		}

		return nearestPlayerInRadius(mob, players, fleeRadiusSq);
	}

	private findNearestPlayer(
		mob: ServerMob,
		players: ReadonlyArray<PlayerPosition>,
	): PlayerPosition | null {
		return nearestPlayerInRadius(
			mob,
			players,
			Number.POSITIVE_INFINITY,
		);
	}
	private vectorToYaw(x: number, z: number): number {
		return Math.round((Math.atan2(x, z) / TWO_PI) * YAW_MASK) & YAW_MASK;
	}

	private getAquaticBias(typeId: number): number {
		return MOB_STATS[typeId]?.aquaticBias ?? 0.5;
	}

	private getAquaticIdleChance(typeId: number): number {
		return MOB_STATS[typeId]?.aquaticIdleChance ?? 0.3;
	}

	private findRandomAquaticTarget(
		mob: ServerMob,
	): { x: number; y: number; z: number } | null {
		const bias = this.getAquaticBias(mob.typeId);
		const baseX = Math.floor(mob.x);
		const baseY = Math.floor(mob.y);
		const baseZ = Math.floor(mob.z);
		for (let i = 0; i < 8; i++) {
			const dx = (Math.random() * 5) | 0;
			const dz = (Math.random() * 5) | 0;
			const rx = baseX + dx - 2;
			const rz = baseZ + dz - 2;
			let dy: number;
			if (Math.random() < bias) {
				dy = -((Math.random() * 4) | 0) - 1;
			} else {
				dy = ((Math.random() * 8) | 0) - 4;
			}
			const ry = baseY + dy;
			const b = this.sampler.sample(rx, ry, rz);
			if (b === null) continue;
			if (b !== BlockType.Water) continue;
			const above = this.sampler.sample(rx, ry + 1, rz);
			if (
				above !== null &&
				above !== BlockType.Water &&
				above !== BlockType.Air
			) {
				if (isCollidableBlock(above)) continue;
			}
			return { x: rx + 0.5, y: ry + 0.5, z: rz + 0.5 };
		}
		return null;
	}

	private canMoveTo(
		mob: ServerMob,
		nextX: number,
		nextZ: number,
		halfHeight: number,
		feetHeight: number,
	): boolean {
		const groundY = this.scanDown(nextX, nextZ, Math.floor(mob.y + 1));

		if (
			groundY === COLUMN_SCAN_UNKNOWN ||
			groundY === COLUMN_SCAN_WATER ||
			groundY === COLUMN_SCAN_AIR
		) {
			return false;
		}

		const targetY = groundY + 1 + feetHeight;

		if (targetY > mob.y + 1.01) {
			return false;
		}

		const feetNow = Math.floor(mob.y - feetHeight);
		const supportNow = this.scanDown(mob.x, mob.z, feetNow);
		const airborne =
			supportNow === COLUMN_SCAN_AIR ||
			supportNow === COLUMN_SCAN_WATER ||
			(supportNow !== COLUMN_SCAN_UNKNOWN && feetNow - supportNow > 1);
		if (!airborne && groundY < feetNow - MAX_SAFE_LEDGE_DROP) {
			return false;
		}

		const feetY = Math.floor(mob.y - feetHeight);
		const bodyY = Math.floor(mob.y);
		const headY = Math.floor(mob.y + halfHeight - 0.01);

		const bodyBlock = this.sampler.sample(nextX, bodyY, nextZ);

		const headBlock =
			headY === bodyY ? bodyBlock : this.sampler.sample(nextX, headY, nextZ);

		if (this.isSolidId(bodyBlock) || this.isSolidId(headBlock)) {
			const feetBlock = this.sampler.sample(nextX, feetY, nextZ);

			const aboveFeet = this.sampler.sample(nextX, feetY + 1, nextZ);

			const twoAbove = this.sampler.sample(nextX, feetY + 2, nextZ);

			if (
				this.isSolidId(feetBlock) &&
				!this.isSolidId(aboveFeet) &&
				!this.isSolidId(twoAbove)
			) {
				mob.y = targetY;
				return true;
			}

			return false;
		}

		return true;
	}

	private settleHeight(
		mob: ServerMob,
		feetHeight: number,
		deltaMs: number,
		events: ServerMobEvent[],
	): boolean {
		const groundY = this.scanDown(mob.x, mob.z, Math.floor(mob.y - feetHeight));

		if (groundY === COLUMN_SCAN_UNKNOWN) {
			return false;
		}

		if (groundY === COLUMN_SCAN_WATER) {
			mob.yaw = (mob.yaw + HALF_YAW) & YAW_MASK;
			mob.headingTimer = Math.min(mob.headingTimer, 800);
			mob.fallStartY = Number.NaN;
			return false;
		}

		if (groundY === COLUMN_SCAN_AIR) {
			if (Number.isNaN(mob.fallStartY)) {
				mob.fallStartY = mob.y;
			}

			mob.y = Math.max(mob.y - 16 * deltaMs * MS_TO_SECONDS, 0);

			return false;
		}

		const targetY = groundY + 1 + feetHeight;

		if (targetY < mob.y - 1) {
			if (Number.isNaN(mob.fallStartY)) {
				mob.fallStartY = mob.y;
			}

			mob.y = Math.max(mob.y - 16 * deltaMs * MS_TO_SECONDS, 0);

			return false;
		}

		mob.y = targetY;

		if (Number.isNaN(mob.fallStartY)) {
			return false;
		}

		const fallDistance = mob.fallStartY - mob.y;

		const damage =
			fallDistance > FALL_DAMAGE_THRESHOLD
				? (fallDistance - FALL_DAMAGE_THRESHOLD) * FALL_DAMAGE_PER_BLOCK
				: 0;

		if (fallDistance > 0.5) {
			events.push({
				kind: ServerMobEventKind.Impact,
				mob,
				fallDistance,
				damage,
			});
		}

		mob.fallStartY = Number.NaN;

		return damage > 0 && this.damageMob(mob.id, damage);
	}

	private scanDown(worldX: number, worldZ: number, startY: number): number {
		const endY = startY - FALL_LIMIT;

		for (let y = startY; y > endY; y--) {
			const blockId = this.sampler.sample(worldX, y, worldZ);

			if (blockId === null) {
				return COLUMN_SCAN_UNKNOWN;
			}

			if (blockId === BlockType.Water) {
				return COLUMN_SCAN_WATER;
			}

			if (isCollidableBlock(blockId)) {
				return y;
			}
		}

		return COLUMN_SCAN_AIR;
	}
	private isSolid(worldX: number, worldY: number, worldZ: number): boolean {
		return this.isSolidId(this.sampler.sample(worldX, worldY, worldZ));
	}

	private isSolidId(id: number | null): boolean {
		return id !== null && isCollidableBlock(id);
	}

	private trySpawn(
		players: ReadonlyArray<{ x: number; y: number; z: number }>,
		events: ServerMobEvent[],
		isNight: boolean,
	): void {
		const player = players[Math.floor(Math.random() * players.length)];
		if (!player) return;

		if (this.countMobsNear(player, SPAWN_RING_MAX) >= PER_PLAYER_MOB_CAP) {
			return;
		}

		const playerInCave = player.y <= CAVE_SPAWN_PLAYER_MAX_Y;

		for (let i = 0; i < SPAWN_ATTEMPTS; i++) {
			if (this.naturalTotal >= HARD_MOB_CAP) return;

			let typeId = playerInCave ? this.pickSpawnType(isNight, true) : null;

			if (typeId === null) {
				typeId = this.pickSpawnType(isNight);
			}

			if (typeId === null) return;

			if (typeId === MobTypeId.Bird) {
				this.trySpawnFlock(player, events);
				continue;
			}

			const stats = MOB_STATS[typeId];
			const pos = this.findSpawnPosition(player, typeId);
			if (!pos) continue;

			const mob = makeMob(
				this.nextId++,
				typeId,
				pos.x,
				pos.y,
				pos.z,
				Math.floor(Math.random() * 256),
				stats.hp,
				false,
			);

			this.addActiveMob(mob);
			events.push({ kind: ServerMobEventKind.Spawn, mob });
		}
	}

	private trySpawnFlock(
		player: { x: number; y: number; z: number },
		events: ServerMobEvent[],
	): void {
		const typeId = MobTypeId.Bird;
		const stats = MOB_STATS[typeId];
		const spawnConfig = MOB_SPAWN_CONFIGS[typeId];
		const pos = this.findSpawnPosition(player, typeId);
		if (!pos) return;

		const count = 3 + Math.floor(Math.random() * 5);
		const yaw = Math.floor(Math.random() * 256);
		for (let i = 0; i < count; i++) {
			if ((this.naturalTypeCounts.get(typeId) ?? 0) >= spawnConfig.maxCount) {
				return;
			}
			if (this.naturalTotal >= HARD_MOB_CAP) return;

			const mob = makeMob(
				this.nextId++,
				typeId,
				pos.x + (Math.random() * 4 - 2),
				pos.y + (Math.random() * 2 - 1),
				pos.z + (Math.random() * 4 - 2),
				yaw,
				stats.hp,
				false,
			);

			this.addActiveMob(mob);
			events.push({ kind: ServerMobEventKind.Spawn, mob });
		}
	}

	spawnEggMob(
		typeId: number,
		x: number,
		y: number,
		z: number,
	): ServerMob | null {
		const stats = MOB_STATS[typeId];
		if (!stats) return null;
		if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
			return null;
		}

		if (this.sampler.sample(x, y, z) === null) return null;

		if (stats.aquatic) {
			const bodyBlock = this.sampler.sample(x, y, z);
			const headBlock = this.sampler.sample(x, y + 1, z);
			if (bodyBlock !== BlockType.Water) return null;
			if (headBlock !== BlockType.Water && headBlock !== BlockType.Air)
				return null;
		} else {
			if (this.isSolid(x, y, z) || this.isSolid(x, y + 1, z)) return null;
		}

		const mob = makeMob(
			this.nextId++,
			typeId,
			x,
			y,
			z,
			Math.floor(Math.random() * 256),
			stats.hp,
			true,
		);

		this.addActiveMob(mob);
		return mob;
	}

	damageMob(mobId: number, amount: number, recordDeath = true): boolean {
		const mob = this.mobs.get(mobId);
		if (!mob) return false;

		mob.hp -= amount;
		if (mob.hp > 0) {
			if (!isHostileTypeId(mob.typeId)) {
				mob.fleeTimer = Math.max(mob.fleeTimer, FLEE_DURATION_MS);
			}
			return false;
		}

		this.removeActiveMob(mob);
		if (recordDeath) {
			this.recentDeaths.push({
				typeId: mob.typeId,
				x: mob.x,
				y: mob.y,
				z: mob.z,
			});
		}
		return true;
	}

	drainDeaths(target: ServerMobDeath[]): ServerMobDeath[] {
		target.length = 0;
		for (const death of this.recentDeaths) target.push(death);
		this.recentDeaths.length = 0;
		return target;
	}

	private pickSpawnType(isNight: boolean, caveOnly = false): number | null {
		let selectedType: number | null = null;
		let availableCount = 0;

		for (let index = 0; index < MOB_TYPE_IDS.length; index++) {
			const typeId = MOB_TYPE_IDS[index];
			const spawnConfig = MOB_SPAWN_CONFIGS[typeId];

			if (caveOnly) {
				if (spawnConfig.caveSpawn !== true) continue;
			} else {
				if (!isNight && isHostileTypeId(typeId)) continue;
				if (isNight && isBirdTypeId(typeId)) continue;
			}

			if ((this.naturalTypeCounts.get(typeId) ?? 0) >= spawnConfig.maxCount) {
				continue;
			}

			availableCount++;

			if (Math.random() * availableCount < 1) {
				selectedType = typeId;
			}
		}

		return selectedType;
	}

	private updateChunkMobLifecycle(
		players: ReadonlyArray<{ x: number; z: number }>,
		events: ServerMobEvent[],
	): void {
		const radius = MOB_ACTIVE_RADIUS_CHUNKS;

		const loaded =
			this.lastLoadedColumns === this.loadedColumnsA
				? this.loadedColumnsB
				: this.loadedColumnsA;

		loaded.clear();

		for (let i = 0; i < players.length; i++) {
			const p = players[i];
			const pcx = Math.floor(p.x / CHUNK_SIZE);
			const pcz = Math.floor(p.z / CHUNK_SIZE);

			for (let dx = -radius; dx <= radius; dx++) {
				const cx = pcx + dx;

				for (let dz = -radius; dz <= radius; dz++) {
					loaded.add(packChunkKeyFast(cx, 0, pcz + dz));
				}
			}
		}

		if (this.mobs.size > 0) {
			const byColumn = new Map<number, PersistedMob[]>();

			for (const mob of this.mobs.values()) {
				const cx = Math.floor(mob.x / CHUNK_SIZE);
				const cz = Math.floor(mob.z / CHUNK_SIZE);
				const col = packChunkKeyFast(cx, 0, cz);

				if (loaded.has(col)) continue;

				this.removeActiveMob(mob);
				events.push({ kind: ServerMobEventKind.Despawn, mob });

				if (isBirdTypeId(mob.typeId)) continue;

				let list = byColumn.get(col);
				if (list === undefined) {
					list = [];
					byColumn.set(col, list);
				}

				list.push(this.persistMob(mob));
			}

			for (const [col, list] of byColumn) {
				const coords = unpackChunkKeyFast(col);
				void this.storage.saveChunkMobs(coords[0], coords[2], list);
			}
		}

		for (const col of loaded) {
			if (this.lastLoadedColumns.has(col)) continue;
			if (this.pendingColumnLoads.has(col)) continue;

			this.pendingColumnLoads.add(col);

			const coords = unpackChunkKeyFast(col);
			void this.loadColumnMobs(coords[0], coords[2], col);
		}

		this.lastLoadedColumns = loaded;
	}

	private async loadColumnMobs(
		cx: number,
		cz: number,
		col: number,
	): Promise<void> {
		try {
			const persisted = await this.storage.loadChunkMobs(cx, cz);
			if (persisted.length === 0) return;

			if (!this.lastLoadedColumns.has(col)) return;

			const kept: PersistedMob[] = [];
			for (const pm of persisted) {
				const stats = MOB_STATS[pm.typeId];
				if (!stats) continue;

				if (this.mobs.has(pm.id)) {
					kept.push(pm);
					continue;
				}

				const spawnConfig = MOB_SPAWN_CONFIGS[pm.typeId];
				const naturalCount = this.naturalTypeCounts.get(pm.typeId) ?? 0;
				if (!pm.egg && naturalCount >= spawnConfig.maxCount) {
					kept.push(pm);
					continue;
				}

				const mob = this.restoreMob(pm);
				this.addActiveMob(mob);
				this.asyncEvents.push({ kind: ServerMobEventKind.Spawn, mob });
			}

			if (kept.length !== persisted.length) {
				void this.storage.saveChunkMobs(cx, cz, kept);
			}
		} finally {
			this.pendingColumnLoads.delete(col);
		}
	}

	private persistMob(mob: ServerMob): PersistedMob {
		return {
			id: mob.id,
			typeId: mob.typeId,
			x: mob.x,
			y: mob.y,
			z: mob.z,
			yaw: mob.yaw,
			hp: mob.hp,
			headingTimer: mob.headingTimer,
			stuckTimer: mob.stuckTimer,
			fleeing: mob.fleeing,
			fleeTimer: mob.fleeTimer,
			path: mob.path.map((w) => ({ x: w.x, z: w.z, groundY: w.groundY })),
			pathIndex: mob.pathIndex,
			pathTimer: mob.pathTimer,
			egg: mob.egg,
		};
	}

	private restoreMob(pm: PersistedMob): ServerMob {
		if (pm.id >= this.nextId) this.nextId = pm.id + 1;

		return {
			id: pm.id,
			typeId: pm.typeId,
			x: pm.x,
			y: pm.y,
			z: pm.z,
			yaw: pm.yaw,
			hp: pm.hp ?? MOB_STATS[pm.typeId].hp,
			fallStartY: Number.NaN,
			headingTimer: pm.headingTimer,
			stuckTimer: pm.stuckTimer,
			fleeing: pm.fleeing,
			fleeTimer: pm.fleeTimer ?? 0,
			path: pm.path.map((w) => ({ x: w.x, z: w.z, groundY: w.groundY })),
			pathIndex: pm.pathIndex,
			pathTimer: pm.pathTimer,
			egg: pm.egg ?? false,
			tx: 0,
			ty: 0,
			tz: 0,
			hasTarget: false,
			perchTarget: false,
			perchTimer: 0,
		};
	}

	async persistAll(): Promise<void> {
		const byColumn = new Map<number, PersistedMob[]>();

		for (const mob of this.mobs.values()) {
			if (isBirdTypeId(mob.typeId)) continue;

			const cx = Math.floor(mob.x / CHUNK_SIZE);
			const cz = Math.floor(mob.z / CHUNK_SIZE);
			const col = packChunkKeyFast(cx, 0, cz);

			let list = byColumn.get(col);
			if (!list) {
				list = [];
				byColumn.set(col, list);
			}

			list.push(this.persistMob(mob));
		}

		const writes: Promise<void>[] = [];

		for (const [col, list] of byColumn) {
			const coords = unpackChunkKeyFast(col);
			writes.push(this.storage.saveChunkMobs(coords[0], coords[2], list));
		}

		await Promise.allSettled(writes);
	}

	private findSpawnPosition(
		player: { x: number; y: number; z: number },
		typeId: number,
	): { x: number; y: number; z: number } | null {
		const stats = MOB_STATS[typeId];
		const isAquatic = stats.aquatic;

		if (typeId === MobTypeId.Bird) {
			const angle = Math.random() * Math.PI * 2;
			const dist =
				SPAWN_RING_MIN + Math.random() * (SPAWN_RING_MAX - SPAWN_RING_MIN);
			const wx = Math.floor(player.x + Math.cos(angle) * dist);
			const wz = Math.floor(player.z + Math.sin(angle) * dist);
			const wy = Math.floor(player.y) + 12 + Math.floor(Math.random() * 9);

			const cell = this.sampler.sample(wx, wy, wz);
			if (cell === null || cell !== BlockType.Air) return null;
			if (this.isSpawnTooClose(wx, wz)) return null;

			return { x: wx + 0.5, y: wy + 0.5, z: wz + 0.5 };
		}
		const angle = Math.random() * Math.PI * 2;
		const dist =
			SPAWN_RING_MIN + Math.random() * (SPAWN_RING_MAX - SPAWN_RING_MIN);

		const wx = Math.floor(player.x + Math.cos(angle) * dist);
		const wz = Math.floor(player.z + Math.sin(angle) * dist);

		if (
			MOB_SPAWN_CONFIGS[typeId]?.caveSpawn === true &&
			player.y <= CAVE_SPAWN_PLAYER_MAX_Y
		) {
			return this.findCaveSpawnPosition(wx, wz, typeId, player.y);
		}

		const cx = Math.floor(wx / CHUNK_SIZE);
		const cz = Math.floor(wz / CHUNK_SIZE);
		const localX = wx - cx * CHUNK_SIZE;
		const localZ = wz - cz * CHUNK_SIZE;

		const maxCy = Math.floor(MAX_SPAWN_SCAN_Y / CHUNK_SIZE);
		const minCy = -4;
		const aquaticCandidates: { x: number; y: number; z: number }[] = [];

		for (let cy = maxCy; cy >= minCy; cy--) {
			const blocks = this.storage.getCachedChunkBlocks(cx, cy, cz);
			if (!blocks) continue;

			const chunkBaseY = cy * CHUNK_SIZE;
			const startLocalY =
				cy === maxCy
					? Math.min(CHUNK_SIZE - 1, MAX_SPAWN_SCAN_Y - chunkBaseY)
					: CHUNK_SIZE - 1;
			const endLocalY = cy === minCy ? 0 : 0;

			const columnBase = localX + (localZ << 10);

			for (let localY = startLocalY; localY >= endLocalY; localY--) {
				const blockId = unpackBlockId(blocks[columnBase + (localY << 5)]);

				if (isAquatic) {
					if (blockId !== BlockType.Water) continue;

					const wy = chunkBaseY + localY;
					const above = this.sampler.sample(wx, wy + 1, wz);
					if (above !== BlockType.Water && above !== BlockType.Air) continue;

					if (this.isSpawnTooClose(wx, wz)) continue;

					aquaticCandidates.push({
						x: wx + 0.5,
						y: wy + 0.5,
						z: wz + 0.5,
					});
				} else {
					if (!SPAWNABLE_BLOCK_ID_SET.has(blockId)) continue;

					const wy = chunkBaseY + localY;

					if (
						wy < 0 &&
						(typeId === MobTypeId.Sheep ||
							typeId === MobTypeId.Chicken ||
							typeId === MobTypeId.Cow)
					) {
						continue;
					}

					if (this.sampler.sample(wx, wy + 1, wz) !== 0) continue;

					if (this.isSpawnTooClose(wx, wz)) continue;

					return {
						x: wx + 0.5,
						y: wy + 1.02 + stats.feetHeight,
						z: wz + 0.5,
					};
				}
			}
		}

		if (isAquatic && aquaticCandidates.length > 0) {
			const bias = typeId === 4 ? 0.7 : typeId === 6 ? 0.8 : 0.3;
			aquaticCandidates.sort((a, b) => a.y - b.y);
			let idx: number;
			if (Math.random() < bias) {
				const half = Math.floor(aquaticCandidates.length / 2);
				idx = half + ((Math.random() * (aquaticCandidates.length - half)) | 0);
			} else {
				idx = (Math.random() * aquaticCandidates.length) | 0;
			}
			return aquaticCandidates[idx]!;
		}

		return null;
	}

	private findCaveSpawnPosition(
		wx: number,
		wz: number,
		typeId: number,
		playerY: number,
	): { x: number; y: number; z: number } | null {
		const stats = MOB_STATS[typeId];

		const cx = Math.floor(wx / CHUNK_SIZE);
		const cz = Math.floor(wz / CHUNK_SIZE);
		const localX = wx - cx * CHUNK_SIZE;
		const localZ = wz - cz * CHUNK_SIZE;
		const columnBase = localX + (localZ << 10);

		const centerY = Math.floor(playerY);
		const startY = centerY + CAVE_SPAWN_ABOVE;
		const endY = centerY - CAVE_SPAWN_BELOW;

		const maxCy = Math.floor(startY / CHUNK_SIZE);
		const minCy = Math.floor(endY / CHUNK_SIZE);

		for (let cy = maxCy; cy >= minCy; cy--) {
			const blocks = this.storage.getCachedChunkBlocks(cx, cy, cz);
			if (!blocks) continue;

			const chunkBaseY = cy * CHUNK_SIZE;
			const startLocalY = Math.min(CHUNK_SIZE - 1, startY - chunkBaseY);
			const endLocalY = Math.max(0, endY - chunkBaseY);

			for (let localY = startLocalY; localY >= endLocalY; localY--) {
				const blockId = unpackBlockId(blocks[columnBase + (localY << 5)]);

				if (!isCollidableBlock(blockId)) continue;

				const wy = chunkBaseY + localY;

				if (this.sampler.sample(wx, wy + 1, wz) !== 0) continue;
				if (this.sampler.sample(wx, wy + 2, wz) !== 0) continue;
				if (this.isSpawnTooClose(wx, wz)) continue;

				return {
					x: wx + 0.5,
					y: wy + 1.02 + stats.feetHeight,
					z: wz + 0.5,
				};
			}
		}

		return null;
	}

	private isSpawnTooClose(wx: number, wz: number): boolean {
		for (const mob of this.mobs.values()) {
			const dx = mob.x - wx;
			const dz = mob.z - wz;
			if (dx * dx + dz * dz < 4) return true;
		}
		return false;
	}

	private countMobsNear(player: PlayerColumnPosition, radius: number): number {
		const radiusSq = radius * radius;
		const playerX = player.x;
		const playerZ = player.z;

		let count = 0;

		for (const mob of this.mobs.values()) {
			const dx = mob.x - playerX;
			const dz = mob.z - playerZ;

			if (dx * dx + dz * dz <= radiusSq) {
				count++;
			}
		}

		return count;
	}
}
