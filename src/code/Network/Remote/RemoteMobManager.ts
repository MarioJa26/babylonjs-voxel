
import { BIRD_HIT_HALF, getBirdInstancePool } from "@/code/Entities/Mobs/Bird";
import {
	CHICKEN_HIT_HALF,
	getChickenInstancePool,
} from "@/code/Entities/Mobs/Chicken";
import { COW_HIT_HALF, getCowInstancePool } from "@/code/Entities/Mobs/Cow";
import {
	FISH_COLORS,
	FISH_HIT_HALF,
	getFishInstancePool,
} from "@/code/Entities/Mobs/Fish";
import {
	getKrakenInstancePool,
	KRAKEN_HIT_HALF,
} from "@/code/Entities/Mobs/Kraken";
import {
	GUARDIAN_HIT_HALF,
	getGuardianInstancePool,
} from "@/code/Entities/Mobs/MayaGuardian";
import { segmentMobHit } from "@/code/Entities/Mobs/MobHitTest";
import type {
	InstanceSlotHandle,
	MobInstancePool,
} from "@/code/Entities/Mobs/MobInstancePool";
import {
	getCachedLightColor,
	registerMobLight,
	releaseMobRenderSlot,
} from "@/code/Entities/Mobs/MobLighting";
import {
	getSheepInstancePool,
	SHEEP_COLORS,
	SHEEP_HIT_HALF,
} from "@/code/Entities/Mobs/Sheep";
import {
	getSkeletonInstancePool,
	SKELETON_HIT_HALF,
} from "@/code/Entities/Mobs/Skeleton";
import {
	getSongbirdInstancePool,
	SONGBIRD_HIT_HALF,
} from "@/code/Entities/Mobs/Songbird";
import {
	getSquidInstancePool,
	SQUID_HIT_HALF,
} from "@/code/Entities/Mobs/Squid";
import { spawnXpOrbs, trySpawnModOrb } from "@/code/Entities/Mobs/XpOrb";
import {
	getZombieAttackPool,
	getZombieInstancePool,
	ZOMBIE_HIT_HALF,
} from "@/code/Entities/Mobs/Zombie";
import {
	getMeleeDamage,
	getMeleeRange,
	getMobWeaponIdByTypeId,
} from "@/code/Entities/WeaponStats";
import { Map1 } from "@/code/Maps/Map1";
import {
	playLandingDust,
	playMobDamage,
	playMobDamageDirected,
	playMobDeath,
	playMobFire,
} from "@/code/Maps/PlayParticles";
import { Gamemodes } from "@/code/Player/State/PlayerStats";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import { BlockType } from "@/code/World/Texture/BlockType";
import { isHostileTypeId, MobTypeId } from "../../Entities/Mobs/MobConfig";
import type { NetClient } from "../NetClient";
import { ClientHandlerBinding } from "../PendingOpenBroker";
import {
	BinaryDecoder,
	decodeMobDamageInto,
	decodeMobDespawn,
	decodeMobImpactInto,
	decodeMobSpawnInto,
} from "../protocol/encoder";
import { MessageType } from "../protocol/messages";

const YAW_BYTE_TO_RAD = (Math.PI * 2) / 255;

const WALK_STRIDE_FACTOR = 2;

const WALK_PHASE_DECAY = 6;

const WALK_DISTANCE_EPSILON_SQ = 0.0001;

const MOB_DEATH_BLEED_WINDOW_MS = 1500;

const WALK_PHASE_EPSILON = 0.01;

interface MutablePosition {
	x: number;
	y: number;
	z: number;
}

interface RemoteMobInstance {
	id: number;

	slot: InstanceSlotHandle;
	pool: MobInstancePool;
	typeId: number;

	halfX: number;
	halfY: number;
	halfZ: number;

	currentX: number;
	currentY: number;
	currentZ: number;

	targetX: number;
	targetY: number;
	targetZ: number;

	currentYawRad: number;
	targetYawRad: number;

	walkPhase: number;
	prevX: number;
	prevZ: number;

	writtenX: number;
	writtenY: number;
	writtenZ: number;
	writtenYawRad: number;

	lightPosition: MutablePosition;

	getLightPosition: () => MutablePosition;

	strikeCooldown: number;

	inAttackPool: boolean;

	fireParticleTimer: number;
}

export class RemoteMobManager {
	private readonly mobs = new Map<number, RemoteMobInstance>();

	private readonly recentDamage = new Map<number, number>();

	private readonly binding: ClientHandlerBinding;

	private readonly decoder = new BinaryDecoder(new Uint8Array(0));
	private readonly mobSpawnScratch = {
		mobId: 0,
		mobType: 0,
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
	};
	private readonly mobDamageScratch = { mobId: 0, damage: 0 };
	private readonly mobImpactScratch = {
		mobId: 0,
		x: 0,
		y: 0,
		z: 0,
		fallDistance: 0,
	};

	constructor(private readonly client: NetClient) {
		this.binding = new ClientHandlerBinding(
			client,
			(data) => {
				this.handleBinaryMessage(data);
			},
			() => {
				this.clearAll();
			},
		);
	}

	noteOutgoingDamage(mobId: number): void {
		this.recentDamage.set(mobId, performance.now());
	}

	findSegmentHit(
		startX: number,
		startY: number,
		startZ: number,
		endX: number,
		endY: number,
		endZ: number,
	): { id: number; x: number; y: number; z: number } | null {
		let bestT = Number.POSITIVE_INFINITY;
		let bestMob: RemoteMobInstance | null = null;

		const iterator = this.mobs.values();

		for (let result = iterator.next(); !result.done; result = iterator.next()) {
			const mob = result.value;

			const t = segmentMobHit(
				startX,
				startY,
				startZ,
				endX,
				endY,
				endZ,
				mob.currentX,
				mob.currentY,
				mob.currentZ,
				mob.currentYawRad,
				mob.halfX,
				mob.halfY,
				mob.halfZ,
			);

			if (t !== null && t < bestT) {
				bestT = t;
				bestMob = mob;
			}
		}

		if (bestMob === null) {
			return null;
		}

		return {
			id: bestMob.id,
			x: startX + (endX - startX) * bestT,
			y: startY + (endY - startY) * bestT,
			z: startZ + (endZ - startZ) * bestT,
		};
	}

	getMobPosition(
		id: number,
	): { x: number; y: number; z: number; yaw: number } | null {
		const mob = this.mobs.get(id);

		if (mob === undefined) {
			return null;
		}

		return {
			x: mob.currentX,
			y: mob.currentY,
			z: mob.currentZ,
			yaw: mob.currentYawRad,
		};
	}

	getMobLightColor(id: number): readonly [number, number, number] | null {
		const mob = this.mobs.get(id);

		if (mob === undefined) {
			return null;
		}

		return getCachedLightColor(mob.slot);
	}

	getDebugStats(): {
		total: number;
		perType: { typeId: number; count: number }[];
	} {
		const byType = new Map<number, number>();
		const mobIterator = this.mobs.values();

		for (
			let result = mobIterator.next();
			!result.done;
			result = mobIterator.next()
		) {
			const typeId = result.value.typeId;
			byType.set(typeId, (byType.get(typeId) ?? 0) + 1);
		}

		const perType: { typeId: number; count: number }[] = [];
		const typeIterator = byType.entries();

		for (
			let result = typeIterator.next();
			!result.done;
			result = typeIterator.next()
		) {
			const entry = result.value;

			perType.push({
				typeId: entry[0],
				count: entry[1],
			});
		}

		return {
			total: this.mobs.size,
			perType,
		};
	}

	private handleBinaryMessage(data: Uint8Array): void {
		if (data.byteLength === 0) {
			return;
		}

		const messageType = data[0];

		switch (messageType) {
			case MessageType.MobDamage: {
				this.decoder.setBuffer(data);
				this.decoder.readUint8();
				const damage = decodeMobDamageInto(this.decoder, this.mobDamageScratch);
				const mob = this.mobs.get(damage.mobId);
				if (mob !== undefined) {
					playMobDamage(
						mob.currentX,
						mob.currentY,
						mob.currentZ,
						damage.damage,
					);
					this.recentDamage.set(damage.mobId, performance.now());
				}
				return;
			}

			case MessageType.MobImpact: {
				this.decoder.setBuffer(data);
				this.decoder.readUint8();
				const impact = decodeMobImpactInto(this.decoder, this.mobImpactScratch);
				playLandingDust(impact.x, impact.y, impact.z, impact.fallDistance);
				return;
			}

			case MessageType.MobSpawn: {
				this.decoder.setBuffer(data);
				this.decoder.readUint8();
				const spawn = decodeMobSpawnInto(this.decoder, this.mobSpawnScratch);

				this.spawnMob(
					spawn.mobId,
					spawn.mobType,
					spawn.x,
					spawn.y,
					spawn.z,
					spawn.yaw,
				);

				return;
			}

			case MessageType.MobUpdateBatch:
				this.handleMobUpdateBatch(data);
				return;

			case MessageType.MobDespawn:
				this.despawnMob(decodeMobDespawn(data));
				return;

			default:
				return;
		}
	}

	private handleMobUpdateBatch(data: Uint8Array): void {
		const decoder = this.decoder;
		decoder.setBuffer(data);

		decoder.readUint8();
		const count = decoder.readUint8();

		for (let i = 0; i < count; i++) {
			const mobId = decoder.readUint16();
			const x = decoder.readFloat32();
			const y = decoder.readFloat32();
			const z = decoder.readFloat32();
			const yaw = decoder.readUint8();

			const mob = this.mobs.get(mobId);

			if (mob === undefined) {
				continue;
			}

			mob.targetX = x;
			mob.targetY = y;
			mob.targetZ = z;
			mob.targetYawRad = yaw * YAW_BYTE_TO_RAD;
		}
	}

	private poolFor(typeId: number): MobInstancePool {
		switch (typeId) {
			case MobTypeId.Sheep:
				return getSheepInstancePool();

			case MobTypeId.Cow:
				return getCowInstancePool();

			case MobTypeId.Squid:
				return getSquidInstancePool();

			case MobTypeId.Fish:
				return getFishInstancePool();

			case MobTypeId.Kraken:
				return getKrakenInstancePool();

			case MobTypeId.Zombie:
				return getZombieInstancePool();

			case MobTypeId.Skeleton:
				return getSkeletonInstancePool();

			case MobTypeId.Guardian:
				return getGuardianInstancePool();

			case MobTypeId.Bird:
				return getBirdInstancePool();

			case MobTypeId.Songbird:
				return getSongbirdInstancePool();

			case MobTypeId.Chicken:
			default:
				return getChickenInstancePool();
		}
	}

	private halfFor(
		typeId: number,
	): Readonly<{ x: number; y: number; z: number }> {
		switch (typeId) {
			case MobTypeId.Sheep:
				return SHEEP_HIT_HALF;

			case MobTypeId.Cow:
				return COW_HIT_HALF;

			case MobTypeId.Squid:
				return SQUID_HIT_HALF;

			case MobTypeId.Fish:
				return FISH_HIT_HALF;

			case MobTypeId.Kraken:
				return KRAKEN_HIT_HALF;

			case MobTypeId.Zombie:
				return ZOMBIE_HIT_HALF;

			case MobTypeId.Skeleton:
				return SKELETON_HIT_HALF;

			case MobTypeId.Guardian:
				return GUARDIAN_HIT_HALF;

			case MobTypeId.Bird:
				return BIRD_HIT_HALF;

			case MobTypeId.Songbird:
				return SONGBIRD_HIT_HALF;

			case MobTypeId.Chicken:
			default:
				return CHICKEN_HIT_HALF;
		}
	}

	private spawnMob(
		id: number,
		typeId: number,
		x: number,
		y: number,
		z: number,
		yaw: number,
	): void {
		const existing = this.mobs.get(id);

		if (existing !== undefined) {
			existing.targetX = x;
			existing.targetY = y;
			existing.targetZ = z;
			existing.targetYawRad = yaw * YAW_BYTE_TO_RAD;
			return;
		}

		const pool = this.poolFor(typeId);
		const slot = pool.acquire(null);
		const half = this.halfFor(typeId);
		const yawRad = yaw * YAW_BYTE_TO_RAD;

		let colorR = 1;
		let colorG = 1;
		let colorB = 1;

		if (typeId === MobTypeId.Sheep) {
			const colorCount = SHEEP_COLORS.length;
			const colorIndex = ((id % colorCount) + colorCount) % colorCount;
			const wool = SHEEP_COLORS[colorIndex]!.color;

			colorR = wool.r;
			colorG = wool.g;
			colorB = wool.b;
		} else if (typeId === MobTypeId.Fish) {
			const colorCount = FISH_COLORS.length;
			const colorIndex = ((id % colorCount) + colorCount) % colorCount;
			const scales = FISH_COLORS[colorIndex]!;

			colorR = scales.r;
			colorG = scales.g;
			colorB = scales.b;
		}

		pool.writeColor(slot, colorR, colorG, colorB, 0);
		pool.writeMatrix(slot, x, y, z, yawRad);

		const lightPosition: MutablePosition = { x, y, z };

		const entry: RemoteMobInstance = {
			id,
			slot,
			pool,
			typeId,

			halfX: half.x,
			halfY: half.y,
			halfZ: half.z,

			currentX: x,
			currentY: y,
			currentZ: z,

			targetX: x,
			targetY: y,
			targetZ: z,

			currentYawRad: yawRad,
			targetYawRad: yawRad,

			walkPhase: 0,
			prevX: x,
			prevZ: z,
			writtenX: x,
			writtenY: y,
			writtenZ: z,
			writtenYawRad: yawRad,

			lightPosition,
			getLightPosition: () => lightPosition,
			strikeCooldown: 0,
			inAttackPool: false,
			fireParticleTimer: 0,
		};

		this.mobs.set(id, entry);

		try {
			registerMobLight({
				pool,
				slot,
				getPos: entry.getLightPosition,
				baseColor: [colorR, colorG, colorB],
				owner: entry,
			});
		} catch (error) {
			this.mobs.delete(id);
			releaseMobRenderSlot(slot);
			throw error;
		}
	}

	private swapZombiePool(mob: RemoteMobInstance, attacking: boolean): void {
		const want = attacking ? getZombieAttackPool() : getZombieInstancePool();
		if (want === mob.pool) {
			mob.inAttackPool = attacking;
			return;
		}

		releaseMobRenderSlot(mob.slot);
		mob.pool = want;
		mob.slot = want.acquire(null);
		mob.inAttackPool = attacking;
		want.writeColor(mob.slot, 1, 1, 1, mob.walkPhase);
		mob.writtenX = Number.NaN;
		mob.writtenY = Number.NaN;
		mob.writtenZ = Number.NaN;
		mob.writtenYawRad = Number.NaN;
		registerMobLight({
			pool: want,
			slot: mob.slot,
			getPos: mob.getLightPosition,
			baseColor: [1, 1, 1],
			owner: mob,
		});
	}

	private despawnMob(id: number): void {
		const mob = this.mobs.get(id);

		if (mob === undefined) {
			this.recentDamage.delete(id);
			return;
		}

		const hitAt = this.recentDamage.get(id);
		this.recentDamage.delete(id);
		if (
			hitAt !== undefined &&
			performance.now() - hitAt <= MOB_DEATH_BLEED_WINDOW_MS
		) {
			playMobDeath(mob.currentX, mob.currentY, mob.currentZ);
			if (isHostileTypeId(mob.typeId)) {
				spawnXpOrbs(mob.currentX, mob.currentY, mob.currentZ, 3, 6);
			} else {
				spawnXpOrbs(mob.currentX, mob.currentY, mob.currentZ, 1, 1);
			}
			if (
				mob.typeId === MobTypeId.Zombie ||
				mob.typeId === MobTypeId.Skeleton
			) {
				trySpawnModOrb(mob.currentX, mob.currentY, mob.currentZ);
			}
		}

		this.mobs.delete(id);
		releaseMobRenderSlot(mob.slot);
	}

	update(deltaMs: number): void {
		if (this.recentDamage.size > 0) {
			const now = performance.now();
			const keyIterator = this.recentDamage.keys();
			for (
				let next = keyIterator.next();
				!next.done;
				next = keyIterator.next()
			) {
				const hitAt = this.recentDamage.get(next.value);
				if (hitAt === undefined || now - hitAt > MOB_DEATH_BLEED_WINDOW_MS) {
					this.recentDamage.delete(next.value);
				}
			}
		}

		if (this.mobs.size === 0) {
			return;
		}

		const dt = deltaMs * 0.001;
		const alpha = 1 - Math.exp(-dt * 12);
		const idlePhaseMultiplier = Math.max(0, 1 - WALK_PHASE_DECAY * dt);

		const player = Map1.mainPlayer;
		const playerHarmable =
			player !== null &&
			player !== undefined &&
			player.stats.gamemode !== Gamemodes.Creative;
		const playerX = player?.position.x ?? 0;
		const playerY = player?.position.y ?? 0;
		const playerZ = player?.position.z ?? 0;

		const iterator = this.mobs.values();

		for (let result = iterator.next(); !result.done; result = iterator.next()) {
			const mob = result.value;

			const currentX = mob.currentX + (mob.targetX - mob.currentX) * alpha;
			const currentY = mob.currentY + (mob.targetY - mob.currentY) * alpha;
			const currentZ = mob.currentZ + (mob.targetZ - mob.currentZ) * alpha;

			let yawDifference = mob.targetYawRad - mob.currentYawRad;

			yawDifference = Math.atan2(
				Math.sin(yawDifference),
				Math.cos(yawDifference),
			);

			const currentYawRad = mob.currentYawRad + yawDifference * alpha;

			const dx = currentX - mob.prevX;
			const dz = currentZ - mob.prevZ;
			const distanceSquared = dx * dx + dz * dz;

			if (distanceSquared > WALK_DISTANCE_EPSILON_SQ) {
				mob.walkPhase += Math.sqrt(distanceSquared) * WALK_STRIDE_FACTOR;
			} else {
				mob.walkPhase *= idlePhaseMultiplier;

				if (mob.walkPhase < WALK_PHASE_EPSILON) {
					mob.walkPhase = 0;
				}
			}

			mob.currentX = currentX;
			mob.currentY = currentY;
			mob.currentZ = currentZ;
			mob.currentYawRad = currentYawRad;

			mob.fireParticleTimer -= dt;
			const blockX = Math.floor(currentX);
			const blockZ = Math.floor(currentZ);
			const feetBlock = getBlockByWorldCoords(
				blockX,
				Math.floor(currentY - mob.halfY + 0.05),
				blockZ,
			);
			const centerBlock = getBlockByWorldCoords(
				blockX,
				Math.floor(currentY),
				blockZ,
			);
			const headBlock = getBlockByWorldCoords(
				blockX,
				Math.floor(currentY + mob.halfY - 0.05),
				blockZ,
			);
			const inWater =
				feetBlock === BlockType.Water ||
				centerBlock === BlockType.Water ||
				headBlock === BlockType.Water;
			const inHazard =
				!inWater &&
				(feetBlock === BlockType.Fire ||
					centerBlock === BlockType.Fire ||
					headBlock === BlockType.Fire ||
					feetBlock === BlockType.Lava ||
					centerBlock === BlockType.Lava ||
					headBlock === BlockType.Lava);
			if (inHazard) {
				if (mob.fireParticleTimer <= 0) {
					playMobFire(currentX, currentY, currentZ, mob.halfY * 2);
					mob.fireParticleTimer = 0.12;
				}
			} else {
				mob.fireParticleTimer = 0;
			}

			mob.prevX = currentX;
			mob.prevZ = currentZ;

			const lightPosition = mob.lightPosition;
			lightPosition.x = currentX;
			lightPosition.y = currentY;
			lightPosition.z = currentZ;

			if (playerHarmable && isHostileTypeId(mob.typeId)) {
				mob.strikeCooldown -= dt;
				const weaponId = getMobWeaponIdByTypeId(mob.typeId);
				const range = getMeleeRange(weaponId);
				const sdx = playerX - currentX;
				const sdz = playerZ - currentZ;
				const sdy = playerY - currentY;
				const inReach =
					sdx * sdx + sdz * sdz <= range * range && sdy >= -1 && sdy <= 2.5;
				if (mob.typeId === MobTypeId.Zombie) {
					const distSq = sdx * sdx + sdz * sdz;
					const chaseRadiusSq = mob.inAttackPool ? 32 * 32 : 16 * 16;
					const pursuing = distSq < chaseRadiusSq;
					if (pursuing !== mob.inAttackPool) {
						this.swapZombiePool(mob, pursuing);
					}
				}
				if (inReach && mob.strikeCooldown <= 0) {
					mob.strikeCooldown = 1.0;
					const strikeDamage = getMeleeDamage(weaponId);
					playMobDamageDirected(
						playerX,
						playerY,
						playerZ,
						strikeDamage,
						-sdx,
						-sdz,
					);
					player?.stats.takeDamage(strikeDamage);
				}
			}

			if (
				currentX === mob.writtenX &&
				currentY === mob.writtenY &&
				currentZ === mob.writtenZ &&
				currentYawRad === mob.writtenYawRad
			) {
				continue;
			}

			const pool = mob.pool;
			const slot = mob.slot;

			pool.writeMatrix(slot, currentX, currentY, currentZ, currentYawRad);

			pool.writeWalkPhase(slot, mob.walkPhase);

			mob.writtenX = currentX;
			mob.writtenY = currentY;
			mob.writtenZ = currentZ;
			mob.writtenYawRad = currentYawRad;
		}
	}

	clearAll(): void {
		this.recentDamage.clear();

		if (this.mobs.size === 0) {
			return;
		}

		const iterator = this.mobs.values();

		for (let result = iterator.next(); !result.done; result = iterator.next()) {
			const mob = result.value;

			releaseMobRenderSlot(mob.slot);
		}

		this.mobs.clear();
	}

	dispose(): void {
		this.binding.dispose(this.client);
		this.clearAll();
	}
}
