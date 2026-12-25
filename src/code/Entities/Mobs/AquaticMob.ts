import type { SceneContext, Vec3 } from "@/code/Engine";
import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { setVec3, vec3Zero } from "@/code/Lib/Math";
import { Map1 } from "@/code/Maps/Map1";
import { playLandingDust } from "@/code/Maps/PlayParticles";
import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	getBlockByWorldCoords,
	type ResolvedBlock,
	resolveBlockAtWorldCoordsInto,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { getChunkFast } from "@/code/World/Chunk/Runtime/ChunkRegistry";
import { Axis } from "@/code/World/Collision/VoxelAabbCollider";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import { BaseMob, MobTickSet } from "./BaseMob";
import { FALL_DAMAGE_PER_BLOCK, FALL_DAMAGE_THRESHOLD } from "./MobConfig";

const GRAVITY = -18;
const STEP_SIZE = 0.2;

const WALK_STRIDE_FACTOR = 2.0;

const WATER_VERTICAL_DAMPING = 2.5;
const WATER_HORIZONTAL_DAMPING = 1.2;
const WATER_MAX_UP = 1.0;
const WATER_MAX_DOWN = -0.6;
const SWIM_SPEED_FACTOR = 1.0;

const STRANDED_DESPAWN_SECONDS = 8;
const MIN_MOVEMENT_DISTANCE_SQ = 0.000001;
const MIN_HORIZONTAL_SPEED_SQ = 0.05;
const TARGET_HORIZONTAL_DISTANCE_SQ = 0.25;
const TARGET_VERTICAL_DISTANCE = 0.5;

const CHUNK_SHIFT = 5;
const CHUNK_MASK = Chunk.SIZE - 1;

const _waterTarget: ResolvedBlock = {
	blockId: 0,
	blockState: 0,
	loaded: false,
	unloaded: false,
};
const _waterHead: ResolvedBlock = {
	blockId: 0,
	blockState: 0,
	loaded: false,
	unloaded: false,
};

const enum WaterSampleResult {
	NotReady = -1,
	Dry = 0,
	InWater = 1,
}

export abstract class AquaticMob extends BaseMob {
	abstract readonly mobType: string;
	abstract readonly CHUNK_ENTITY_TYPE: string;

	#groundProbe = vec3Zero();
	#groundProbeExtents = vec3Zero();
	#wanderTargetScratch = vec3Zero();
	#nudgeScratch = vec3Zero();

	#inWaterCached = false;
	#headSubmergedCached = false;
	#waterSurfaceY = 0;
	#targetDepth: number | null = null;

	#wanderTarget: Vec3 | null = null;

	#swimTimer = 0;
	#strandedTimer = 0;
	#idleTime = 0;

	abstract configureChunkLoader(scene: SceneContext): void;
	abstract getWanderSpeed(): number;
	abstract onDeath(): void;
	protected abstract syncToInstances(): void;

	private static readonly DEFAULT_DEPTH_RANGE: Readonly<{
		min: number;
		max: number;
	}> = Object.freeze({ min: 1, max: 3 });
	protected getDepthRange(): { min: number; max: number } {
		return AquaticMob.DEFAULT_DEPTH_RANGE as { min: number; max: number };
	}

	protected getWaterSearchBias(): number {
		return 0.5;
	}

	protected getIdleChance(): number {
		return 0.3;
	}

	private static readonly DEFAULT_IDLE_DURATION: Readonly<{
		min: number;
		max: number;
	}> = Object.freeze({ min: 1.2, max: 3.0 });
	protected getIdleDuration(): { min: number; max: number } {
		return AquaticMob.DEFAULT_IDLE_DURATION as { min: number; max: number };
	}

	protected getPanicRadiusSq(): number {
		return 25;
	}

	static readonly ticks = new MobTickSet<AquaticMob>(AquaticMob.tickAll);

	private static tickAll(deltaMs: number): void {
		if (deltaMs <= 0) {
			return;
		}

		const dt = deltaMs * 0.001;

		AquaticMob.ticks.drain();

		frameProfiler.begin("aquaticMobs");

		try {
			for (const mob of AquaticMob.ticks) {
				if (mob.isDisposed) {
					continue;
				}

				const pos = mob.bodyPosition;

				const chunk = getChunkFast(
					Math.floor(pos.x) >> CHUNK_SHIFT,
					Math.floor(pos.y) >> CHUNK_SHIFT,
					Math.floor(pos.z) >> CHUNK_SHIFT,
				);

				if (!chunk?.isLoaded || chunk.lodLevel > 1) {
					continue;
				}

				mob.tick(dt);
			}
		} finally {
			frameProfiler.end("aquaticMobs");
		}
	}

	static disposeAll(): void {
		AquaticMob.ticks.disposeAll();
	}

	protected constructor(hp: number, scene: SceneContext, halfSize: Vec3) {
		super(hp, scene, halfSize);
	}

	protected override stageForTick(): void {
		AquaticMob.ticks.stage(this);
	}

	protected override unstageFromTick(): void {
		AquaticMob.ticks.remove(this);
	}

	override dispose(): void {
		super.dispose();

		this.#wanderTarget = null;
	}

	#sampleWaterState(pos: Vec3): WaterSampleResult {
		const worldX = Math.floor(pos.x);
		const worldZ = Math.floor(pos.z);

		const centerY = Math.floor(pos.y);
		const feetY = Math.floor(pos.y - this.halfHeight + 0.05);
		const headY = Math.floor(pos.y + this.halfHeight - 0.05);

		const chunkX = worldX >> CHUNK_SHIFT;
		const chunkZ = worldZ >> CHUNK_SHIFT;

		const feetChunkY = feetY >> CHUNK_SHIFT;
		const centerChunkY = centerY >> CHUNK_SHIFT;
		const headChunkY = headY >> CHUNK_SHIFT;

		let feetInWater: boolean;
		let centerInWater: boolean;
		let headInWater: boolean;

		if (centerChunkY === feetChunkY && headChunkY === feetChunkY) {
			const chunk = getChunkFast(chunkX, feetChunkY, chunkZ);

			if (!chunk?.isLoaded || chunk.lodLevel > 1) {
				return WaterSampleResult.NotReady;
			}

			const localX = worldX & CHUNK_MASK;
			const localZ = worldZ & CHUNK_MASK;

			feetInWater =
				chunk.getBlock(localX, feetY & CHUNK_MASK, localZ) === BlockType.Water;

			centerInWater =
				chunk.getBlock(localX, centerY & CHUNK_MASK, localZ) ===
				BlockType.Water;

			headInWater =
				chunk.getBlock(localX, headY & CHUNK_MASK, localZ) === BlockType.Water;
		} else {
			const feetChunk = getChunkFast(chunkX, feetChunkY, chunkZ);

			if (!feetChunk?.isLoaded || feetChunk.lodLevel > 1) {
				return WaterSampleResult.NotReady;
			}

			const centerChunk =
				centerChunkY === feetChunkY
					? feetChunk
					: getChunkFast(chunkX, centerChunkY, chunkZ);

			if (!centerChunk?.isLoaded || centerChunk.lodLevel > 1) {
				return WaterSampleResult.NotReady;
			}

			let headChunk: Chunk | undefined;

			if (headChunkY === centerChunkY) {
				headChunk = centerChunk;
			} else if (headChunkY === feetChunkY) {
				headChunk = feetChunk;
			} else {
				headChunk = getChunkFast(chunkX, headChunkY, chunkZ);
			}

			if (!headChunk?.isLoaded || headChunk.lodLevel > 1) {
				return WaterSampleResult.NotReady;
			}

			feetInWater =
				getBlockByWorldCoords(worldX, feetY, worldZ) === BlockType.Water;

			centerInWater =
				getBlockByWorldCoords(worldX, centerY, worldZ) === BlockType.Water;

			headInWater =
				getBlockByWorldCoords(worldX, headY, worldZ) === BlockType.Water;
		}

		const inWater = feetInWater || centerInWater || headInWater;

		this.#inWaterCached = inWater;
		this.#headSubmergedCached = headInWater;

		if (headInWater) {
			this.#waterSurfaceY = headY + 1;
		} else if (centerInWater) {
			this.#waterSurfaceY = centerY + 1;
		} else if (feetInWater) {
			this.#waterSurfaceY = feetY + 1;
		} else {
			this.#waterSurfaceY = 0;
		}

		return inWater ? WaterSampleResult.InWater : WaterSampleResult.Dry;
	}

	protected isInWater(): boolean {
		return this.#inWaterCached;
	}

	protected isHeadSubmerged(): boolean {
		return this.#headSubmergedCached;
	}

	protected shouldStrandedDespawn(): boolean {
		return true;
	}

	tick(dt: number): void {
		if (this.isDisposed) {
			return;
		}

		const pos = this.bodyPosition;
		const startY = pos.y;
		const waterState = this.#sampleWaterState(pos);

		const velocity = this.bodyVelocity;
		const inWater = waterState === WaterSampleResult.InWater;
		const wasNotReady = waterState === WaterSampleResult.NotReady;
		if (wasNotReady) {
			this.#inWaterCached = false;
		}

		if (inWater) {
			this.#tickSwimming(dt, pos, velocity);
		} else if (!this.#tickStranded(dt, velocity)) {
			return;
		}

		this.bodyCollider.moveAxis(
			pos,
			velocity,
			Axis.X,
			velocity.x * dt,
			STEP_SIZE,
		);

		this.bodyCollider.moveAxis(
			pos,
			velocity,
			Axis.Y,
			velocity.y * dt,
			STEP_SIZE,
		);

		this.bodyCollider.moveAxis(
			pos,
			velocity,
			Axis.Z,
			velocity.z * dt,
			STEP_SIZE,
		);

		if (!inWater) {
			this.#applyLandDamping(dt, pos, velocity);

			let grounded = this.#isGrounded(pos);
			{
				const cx = Math.floor(pos.x);
				const cy = Math.floor(pos.y - this.halfHeight - 0.05);
				const cz = Math.floor(pos.z);
				const belowCollidable = isCollidableBlock(
					getBlockByWorldCoords(cx, cy, cz),
				);
				if (!belowCollidable && grounded) {
					grounded = false;
				}
				if (!belowCollidable && Math.abs(velocity.y) < 0.01) {
					velocity.y = -0.5;
				}
			}
			if (grounded) {
				if (!Number.isNaN(this.fallStartY)) {
					const fallDistance = this.fallStartY - pos.y;
					if (fallDistance > 0.5) {
						playLandingDust(
							pos.x,
							pos.y - this.halfHeight,
							pos.z,
							fallDistance,
						);
					}
					if (fallDistance > FALL_DAMAGE_THRESHOLD) {
						this.takeDamage(
							(fallDistance - FALL_DAMAGE_THRESHOLD) * FALL_DAMAGE_PER_BLOCK,
						);
						if (this.isDisposed) return;
					}
					this.fallStartY = Number.NaN;
				}
			} else if (Number.isNaN(this.fallStartY)) {
				this.fallStartY = startY;
			}
		} else {
			this.fallStartY = Number.NaN;
		}

		if (!inWater) {
			const cx2 = Math.floor(pos.x);
			const cy2 = Math.floor(pos.y - this.halfHeight - 0.05);
			const cz2 = Math.floor(pos.z);
			if (!isCollidableBlock(getBlockByWorldCoords(cx2, cy2, cz2))) {
				if (velocity.y > -2) velocity.y -= 2 * dt;
				if (Math.abs(velocity.y) < 0.1) {
					const nudge = this.#nudgeScratch;
					nudge.x = pos.x;
					nudge.y = pos.y - 0.03;
					nudge.z = pos.z;
					if (!this.bodyCollider.overlaps(nudge)) pos.y -= 0.03;
				}
			}
		}

		if (this.tickFireAndLava(dt)) return;
		Map1.mobRegistry?.updateMobPosition(this);
		this.#updateAnimationPhase(dt, pos);
		this.syncToInstances();
	}

	#tickStranded(dt: number, velocity: Vec3): boolean {
		this.#strandedTimer += dt;

		if (
			this.shouldStrandedDespawn() &&
			this.#strandedTimer > STRANDED_DESPAWN_SECONDS
		) {
			this.dispose();
			return false;
		}

		velocity.y += GRAVITY * dt;
		this.#swimTimer -= dt;

		if (this.#swimTimer <= 0) {
			this.#swimTimer = 0.5 + Math.random() * 0.8;

			this.facingAngle += Math.random() * 2.0 - 1.0;
		}

		const flopSpeed = this.wanderSpeed * 0.3;

		velocity.x = Math.sin(this.facingAngle) * flopSpeed;

		velocity.z = Math.cos(this.facingAngle) * flopSpeed;

		return true;
	}

	#findRandomWaterTarget(pos: Vec3): Vec3 | null {
		const attempts = 4;
		const bias = this.getWaterSearchBias();

		const baseX = Math.floor(pos.x);
		const baseY = Math.floor(pos.y);
		const baseZ = Math.floor(pos.z);

		for (let i = 0; i < attempts; i++) {
			const targetX = baseX + ((Math.random() * 5) | 0) - 2;

			const targetZ = baseZ + ((Math.random() * 5) | 0) - 2;

			let targetOffsetY: number;

			if (Math.random() < bias) {
				targetOffsetY = -((Math.random() * 4) | 0) - 1;
			} else {
				targetOffsetY = ((Math.random() * 8) | 0) - 4;
			}

			const targetY = baseY + targetOffsetY;

			const chunk = getChunkFast(
				targetX >> CHUNK_SHIFT,
				targetY >> CHUNK_SHIFT,
				targetZ >> CHUNK_SHIFT,
			);

			if (!chunk?.isLoaded || chunk.lodLevel > 1) {
				continue;
			}

			resolveBlockAtWorldCoordsInto(targetX, targetY, targetZ, _waterTarget);

			if (_waterTarget.unloaded || _waterTarget.blockId !== BlockType.Water) {
				continue;
			}

			resolveBlockAtWorldCoordsInto(targetX, targetY + 1, targetZ, _waterHead);

			if (!_waterHead.unloaded && isCollidableBlock(_waterHead.blockId)) {
				continue;
			}

			setVec3(
				this.#wanderTargetScratch,
				targetX + 0.5,
				targetY + 0.5,
				targetZ + 0.5,
			);

			return this.#wanderTargetScratch;
		}

		return null;
	}

	#tickSwimming(dt: number, pos: Vec3, velocity: Vec3): void {
		this.#strandedTimer = 0;

		if (this.#idleTime > 0) {
			this.#idleTime -= dt;

			const idleHorizontalKeep = Math.max(
				0,
				1 - WATER_HORIZONTAL_DAMPING * 0.6 * dt,
			);

			const idleVerticalKeep = Math.max(
				0,
				1 - WATER_VERTICAL_DAMPING * 0.8 * dt,
			);

			velocity.x *= idleHorizontalKeep;
			velocity.z *= idleHorizontalKeep;
			velocity.y *= idleVerticalKeep;

			if (Math.abs(velocity.x) < 0.02) {
				velocity.x = 0;
			}

			if (Math.abs(velocity.z) < 0.02) {
				velocity.z = 0;
			}

			if (Math.abs(velocity.y) < 0.02) {
				velocity.y = 0;
			}

			if (this.#idleTime <= 0) {
				this.#swimTimer = 0;
			}

			return;
		}

		this.#swimTimer -= dt;

		const horizontalSpeedSq = velocity.x * velocity.x + velocity.z * velocity.z;

		const wanderTarget = this.#wanderTarget;
		let nearTarget = false;

		if (wanderTarget !== null) {
			const targetDx = wanderTarget.x - pos.x;
			const targetDz = wanderTarget.z - pos.z;

			nearTarget =
				targetDx * targetDx + targetDz * targetDz <
					TARGET_HORIZONTAL_DISTANCE_SQ &&
				Math.abs(wanderTarget.y - pos.y) < TARGET_VERTICAL_DISTANCE;
		}

		const chooseNewDirection =
			this.#swimTimer <= 0 ||
			horizontalSpeedSq < MIN_HORIZONTAL_SPEED_SQ ||
			nearTarget ||
			wanderTarget === null;

		if (chooseNewDirection) {
			if (Math.random() < this.getIdleChance()) {
				const duration = this.getIdleDuration();

				this.#idleTime =
					duration.min + Math.random() * (duration.max - duration.min);

				this.#swimTimer = this.#idleTime + Math.random() * 0.5;

				this.#wanderTarget = null;

				velocity.x *= 0.5;
				velocity.z *= 0.5;
				return;
			}

			this.#swimTimer = 1.0 + Math.random() * 2.0;

			const target = this.#findRandomWaterTarget(pos);

			if (target !== null) {
				this.#wanderTarget = target;

				const dx = target.x - pos.x;
				const dz = target.z - pos.z;

				if (dx * dx + dz * dz > 0.0001) {
					this.facingAngle = Math.atan2(dx, dz);
				}
			} else {
				this.facingAngle += Math.random() * 2.4 - 1.2;

				if (nearTarget) {
					this.#wanderTarget = null;
				}
			}

			if (this.#wanderTarget === null) {
				this.#chooseTargetDepth();
			}
		} else if (this.#targetDepth === null && this.#wanderTarget === null) {
			this.#chooseTargetDepth();
		}

		const swimSpeed = this.wanderSpeed * SWIM_SPEED_FACTOR;

		const horizontalKeep = Math.max(0, 1 - WATER_HORIZONTAL_DAMPING * dt);

		velocity.x = Math.sin(this.facingAngle) * swimSpeed * horizontalKeep;

		velocity.z = Math.cos(this.facingAngle) * swimSpeed * horizontalKeep;

		const currentTarget = this.#wanderTarget;

		const targetY =
			currentTarget !== null
				? currentTarget.y
				: this.#waterSurfaceY - (this.#targetDepth ?? 1) - this.halfHeight;

		const depthError = targetY - pos.y;

		velocity.y += depthError * 0.1 * dt;
		velocity.y *= Math.max(0, 1 - WATER_VERTICAL_DAMPING * dt);

		if (velocity.y > WATER_MAX_UP) {
			velocity.y = WATER_MAX_UP;
		} else if (velocity.y < WATER_MAX_DOWN) {
			velocity.y = WATER_MAX_DOWN;
		}
	}

	#chooseTargetDepth(): void {
		const range = this.getDepthRange();
		const maxDepth = 22;

		let minDepth = Math.min(range.min, maxDepth);
		let maxRangeDepth = Math.min(range.max, maxDepth);

		if (!Number.isFinite(minDepth)) {
			minDepth = 1;
		}

		if (!Number.isFinite(maxRangeDepth)) {
			maxRangeDepth = minDepth;
		}

		if (minDepth > maxRangeDepth) {
			const temporary = minDepth;
			minDepth = maxRangeDepth;
			maxRangeDepth = temporary;
		}

		this.#targetDepth = minDepth + Math.random() * (maxRangeDepth - minDepth);
	}

	#applyLandDamping(dt: number, pos: Vec3, velocity: Vec3): void {
		const grounded = velocity.y <= 0.01 && this.#isGrounded(pos);

		if (grounded && velocity.y < 0) {
			velocity.y = 0;
		}

		const damping = grounded ? 6.0 : 1.8;
		const keep = Math.max(0, 1 - damping * dt);

		velocity.x *= keep;
		velocity.z *= keep;

		if (Math.abs(velocity.x) < 0.03) {
			velocity.x = 0;
		}

		if (Math.abs(velocity.z) < 0.03) {
			velocity.z = 0;
		}
	}

	#updateAnimationPhase(dt: number, pos: Vec3): void {
		const currentX = pos.x;
		const currentZ = pos.z;
		const previousX = this.prevX;

		if (Number.isNaN(previousX)) {
			this.prevX = currentX;
			this.prevZ = currentZ;
			this.walkPhase += dt;
			return;
		}

		const dx = currentX - previousX;
		const dz = currentZ - this.prevZ;
		const distanceSq = dx * dx + dz * dz;

		if (distanceSq > MIN_MOVEMENT_DISTANCE_SQ) {
			this.walkPhase += Math.sqrt(distanceSq) * WALK_STRIDE_FACTOR + dt * 2.0;
		} else {
			this.walkPhase += dt;
		}

		this.prevX = currentX;
		this.prevZ = currentZ;
	}

	#isGrounded(pos: Vec3): boolean {
		const cx = Math.floor(pos.x);
		const cy = Math.floor(pos.y - this.halfHeight - 0.02);
		const cz = Math.floor(pos.z);
		if (!isCollidableBlock(getBlockByWorldCoords(cx, cy, cz))) return false;
		const probe = this.#groundProbe;
		const footY = pos.y - this.halfHeight;
		probe.x = pos.x;
		probe.y = footY - 0.04;
		probe.z = pos.z;
		const ext = this.#groundProbeExtents;
		setVec3(ext, this.hitExtents.x * 0.7, 0.04, this.hitExtents.z * 0.7);
		return this.bodyCollider.overlapsBox(probe, ext);
	}
}
