import type { SceneContext, Vec3 } from "@/code/Engine";
import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { playLandingDust } from "@/code/Maps/PlayParticles";
import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	getBlockByWorldCoords,
	type ResolvedBlock,
	resolveBlockAtWorldCoordsInto,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { getChunkFast } from "@/code/World/Chunk/Runtime/ChunkRegistry";
import { Axis } from "@/code/World/Collision/VoxelAabbCollider";
import {
	findLandSurface,
	findPathInto,
	PathNodeKind,
	type PathWaypoint,
} from "@/code/World/Pathfinding/Pathfinding";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import { BaseMob, MobTickSet } from "./BaseMob";
import { FALL_DAMAGE_PER_BLOCK, FALL_DAMAGE_THRESHOLD } from "./MobConfig";

const GRAVITY = -18;
const PANIC_SPEED = 5.0;
const PANIC_RADIUS = 5;
const PANIC_RADIUS_SQ = PANIC_RADIUS * PANIC_RADIUS;

const WALK_STRIDE_FACTOR = 2.0;
const WALK_PHASE_DECAY = 6.0;

const BREATH_MAX = 5.0;
const DROWN_INTERVAL = 2.0;
const DROWN_DAMAGE = 1;
const MAX_SAFE_LEDGE_DROP = 3;
const LEDGE_SCAN_SLACK = 2;
const LEDGE_WATER_SCAN_DEPTH = 12;
const SWIM_BUOYANCY = 6.0;

const _ledgeScratch: ResolvedBlock = {
	blockId: 0,
	blockState: 0,
	loaded: false,
	unloaded: false,
};
const SWIM_SPEED_FACTOR = 0.75;
const WATER_ESCAPE_BUOYANCY = 3.5;
const WATER_ESCAPE_MAX_UP_SPEED = 1.6;
const WATER_GRAVITY = -3.0;
const WATER_FLOAT_ACCEL = 18.0;
const WATER_SURFACE_OFFSET = 0.1;
const WATER_MAX_UP_SPEED = 1.25;
const WATER_MAX_DOWN_SPEED = -0.35;
const WATER_HORIZONTAL_DAMPING = 2.0;
const WATER_VERTICAL_DAMPING = 3.3;

const enum NeutralMobState {
	Idle,
	Wander,
}

export abstract class NeutralMob extends BaseMob {
	abstract readonly mobType: string;
	abstract readonly CHUNK_ENTITY_TYPE: string;

	#state: NeutralMobState = NeutralMobState.Idle;
	#stateTimer = 0;
	#fleeTimer = 0;
	#breathTimer = BREATH_MAX;

	#ledgePx = 0x7fffffff;
	#ledgeFeetY = 0x7fffffff;
	#ledgePz = 0x7fffffff;
	#ledgeResult = false;
	#ledgeRevA = -1;
	#ledgeRevB = -1;

	#path: PathWaypoint[] = [];
	#pathIndex = 0;
	#shoreSearchTimer = 0;
	#waterWanderTimer = 0;
	readonly #requiredHeadroom: number;
	#inWaterCached = false;
	#headSubmergedCached = false;
	#waterSurfaceY = 0;

	abstract configureChunkLoader(scene: SceneContext): void;
	abstract getWanderSpeed(): number;
	abstract onDeath(): void;
	protected abstract syncToInstances(): void;

	protected getPanicRadiusSq(): number {
		return PANIC_RADIUS_SQ;
	}

	protected triggerPanic(duration: number): void {
		this.#fleeTimer = Math.max(this.#fleeTimer, duration);
	}

	static readonly ticks = new MobTickSet<NeutralMob>(NeutralMob.tickAll);

	static #pathSlotsRemaining = 0;
	private static readonly PATH_SLOTS_PER_TICK = 2;

	private static tryClaimPathSlot(): boolean {
		if (NeutralMob.#pathSlotsRemaining <= 0) return false;
		NeutralMob.#pathSlotsRemaining--;
		return true;
	}

	private static tickAll(deltaMs: number): void {
		const dt = deltaMs * 0.001;
		if (dt <= 0) return;

		NeutralMob.#pathSlotsRemaining = NeutralMob.PATH_SLOTS_PER_TICK;

		NeutralMob.ticks.drain();

		frameProfiler.begin("mobs");
		for (const mob of NeutralMob.ticks) {
			const pos = mob.bodyPosition;
			const chunk = getChunkFast(
				Math.floor(pos.x / Chunk.SIZE),
				Math.floor(pos.y / Chunk.SIZE),
				Math.floor(pos.z / Chunk.SIZE),
			);

			if (!chunk?.isLoaded || !chunk.hasVoxelData || chunk.lodLevel > 1) {
				continue;
			}

			mob.tick(dt);
		}
		frameProfiler.end("mobs");
	}

	static disposeAll(): void {
		NeutralMob.ticks.disposeAll();
	}

	protected constructor(
		hp: number,
		scene: SceneContext,
		halfSize: Vec3,
		feetHeight?: number,
	) {
		super(hp, scene, halfSize, feetHeight);
		this.#requiredHeadroom = Math.max(1, Math.ceil(halfSize.y * 2));
	}

	protected override stageForTick(): void {
		NeutralMob.ticks.stage(this);
	}

	protected override unstageFromTick(): void {
		NeutralMob.ticks.remove(this);
	}

	#updateWaterState(pos: Vec3): boolean {
		const x = Math.floor(pos.x);
		const z = Math.floor(pos.z);
		const feetY = Math.floor(pos.y - this.halfHeight + 0.05);
		const centerY = Math.floor(pos.y);
		const headY = Math.floor(pos.y + this.halfHeight - 0.05);

		const chunkCX = x >> 5;
		const chunkCY = feetY >> 5;
		const chunkCZ = z >> 5;

		let feetInWater = false;
		let centerInWater = false;
		let headInWater = false;

		if (centerY >> 5 === chunkCY && headY >> 5 === chunkCY) {
			const chunk = getChunkFast(chunkCX, chunkCY, chunkCZ);

			if (chunk?.isLoaded) {
				const lx = x & 31;
				const lz = z & 31;

				feetInWater = chunk.getBlock(lx, feetY & 31, lz) === BlockType.Water;
				centerInWater =
					chunk.getBlock(lx, centerY & 31, lz) === BlockType.Water;
				headInWater = chunk.getBlock(lx, headY & 31, lz) === BlockType.Water;
			}
		} else {
			feetInWater = getBlockByWorldCoords(x, feetY, z) === BlockType.Water;
			centerInWater = getBlockByWorldCoords(x, centerY, z) === BlockType.Water;
			headInWater = getBlockByWorldCoords(x, headY, z) === BlockType.Water;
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

		return inWater;
	}

	protected isInWater(): boolean {
		return this.#inWaterCached;
	}

	protected isHeadSubmerged(): boolean {
		return this.#headSubmergedCached;
	}

	tick(dt: number): void {
		if (this.isDisposed) {
			NeutralMob.ticks.remove(this);
			return;
		}

		const pos = this.bodyPosition;
		const velocity = this.bodyVelocity;
		const startY = pos.y;

		let currentSpeed = this.wanderSpeed;
		let fleeing = false;

		const playerPosition = this.playerPosition;

		if (playerPosition !== null) {
			const dx = pos.x - playerPosition.x;
			const dy = pos.y - playerPosition.y;
			const dz = pos.z - playerPosition.z;
			const panicRadiusSq = this.getPanicRadiusSq();

			if (panicRadiusSq > 0 && dx * dx + dy * dy + dz * dz < panicRadiusSq) {
				this.#fleeTimer = 2.5;
			}

			if (this.#fleeTimer > 0) {
				fleeing = true;
				currentSpeed = PANIC_SPEED;
				this.#state = NeutralMobState.Wander;

				if (this.#path.length !== 0) {
					this.#path.length = 0;
					this.#pathIndex = 0;
				}

				this.#fleeTimer = Math.max(0, this.#fleeTimer - dt);

				const horizontalDistSq = dx * dx + dz * dz;

				if (horizontalDistSq > 0.01) {
					this.facingAngle = Math.atan2(dx, dz);
				}
			}
		}

		const inWater = this.#updateWaterState(pos);

		if (!fleeing && !inWater) {
			this.#stateTimer -= dt;

			if (this.#stateTimer <= 0) {
				if (this.#state === NeutralMobState.Wander) {
					this.#state = NeutralMobState.Idle;
					this.#stateTimer = 2 + Math.random() * 3;

					velocity.x = 0;
					velocity.z = 0;

					if (this.#path.length !== 0) {
						this.#path.length = 0;
						this.#pathIndex = 0;
					}
				} else if (NeutralMob.tryClaimPathSlot()) {
					this.#state = NeutralMobState.Wander;
					this.#stateTimer = 1 + Math.random() * 4;
					this.#pickWanderTarget(pos);
				}

			}
		}

		let waterWandered = false;
		let hasActivePath =
			this.#path.length !== 0 && this.#pathIndex < this.#path.length;

		if (inWater && !fleeing) {
			this.#state = NeutralMobState.Wander;
			this.#stateTimer = 1;

			if (!hasActivePath) {
				if (this.#path.length !== 0 || this.#pathIndex !== 0) {
					this.#path.length = 0;
					this.#pathIndex = 0;
				}

				this.#shoreSearchTimer -= dt;

				if (this.#shoreSearchTimer <= 0 && NeutralMob.tryClaimPathSlot()) {
					this.#findNearestShore(pos);

					hasActivePath =
						this.#path.length !== 0 && this.#pathIndex < this.#path.length;

					if (!hasActivePath) {
						this.#shoreSearchTimer = 0.4 + Math.random() * 0.4;
					}
				}

				if (!hasActivePath) {
					this.#waterWander(dt);
					waterWandered = true;
				}
			}
		}

		if (this.#state === NeutralMobState.Wander) {
			hasActivePath =
				this.#path.length !== 0 && this.#pathIndex < this.#path.length;

			if (hasActivePath) {
				this.#advanceOnPath(currentSpeed, dt, pos, inWater);
			} else if (inWater && !fleeing) {
				if (!waterWandered) {
					this.#waterWander(dt);
				}
			} else {
				velocity.x = Math.sin(this.facingAngle) * currentSpeed;
				velocity.z = Math.cos(this.facingAngle) * currentSpeed;
			}
		}

		hasActivePath =
			this.#path.length !== 0 && this.#pathIndex < this.#path.length;

		if (inWater) {
			const escapingWater = hasActivePath && !fleeing;
			const headSubmerged = this.#headSubmergedCached;

			velocity.y += WATER_GRAVITY * dt;

			const targetCenterY =
				this.#waterSurfaceY - this.halfHeight + WATER_SURFACE_OFFSET;
			const surfaceError = targetCenterY - pos.y;

			if (headSubmerged) {
				velocity.y += SWIM_BUOYANCY * dt;
			} else if (surfaceError > 0) {
				velocity.y +=
					Math.min(surfaceError * WATER_FLOAT_ACCEL, SWIM_BUOYANCY) * dt;
			} else {
				velocity.y += Math.max(surfaceError * 2, -1) * dt;
			}

			if (escapingWater) {
				velocity.y += WATER_ESCAPE_BUOYANCY * dt;
			}

			velocity.y *= Math.max(0, 1 - WATER_VERTICAL_DAMPING * dt);

			const maxUpSpeed = escapingWater
				? WATER_ESCAPE_MAX_UP_SPEED
				: WATER_MAX_UP_SPEED;

			if (velocity.y > maxUpSpeed) {
				velocity.y = maxUpSpeed;
			} else if (velocity.y < WATER_MAX_DOWN_SPEED) {
				velocity.y = WATER_MAX_DOWN_SPEED;
			}

			const swimSpeedCap = hasActivePath
				? this.wanderSpeed * 0.9
				: this.wanderSpeed * SWIM_SPEED_FACTOR;
			const horizontalSpeedSq =
				velocity.x * velocity.x + velocity.z * velocity.z;
			const swimSpeedCapSq = swimSpeedCap * swimSpeedCap;

			if (horizontalSpeedSq > swimSpeedCapSq && horizontalSpeedSq > 0) {
				const scale = swimSpeedCap / Math.sqrt(horizontalSpeedSq);

				velocity.x *= scale;
				velocity.z *= scale;
			}
		} else {
			velocity.y += GRAVITY * dt;
		}

		if (inWater && this.#headSubmergedCached) {
			this.#breathTimer -= dt;

			if (this.#breathTimer <= 0) {
				this.takeDamage(DROWN_DAMAGE);

				if (this.isDisposed) {
					return;
				}

				this.#breathTimer = DROWN_INTERVAL;
			}
		} else {
			this.#breathTimer = BREATH_MAX;
		}

		const wasGrounded = this.isGrounded(pos);
		const canStepUp = wasGrounded || (inWater && hasActivePath);

		let moveX = velocity.x * dt;
		const moveY = velocity.y * dt;
		let moveZ = velocity.z * dt;

		if (
			!inWater &&
			wasGrounded &&
			(moveX !== 0 || moveZ !== 0) &&
			this.#hasLethalDropAhead(pos, moveX, moveZ)
		) {
			velocity.x = 0;
			velocity.z = 0;
			moveX = 0;
			moveZ = 0;
			this.facingAngle += Math.PI * (0.5 + Math.random() * 0.5);
			if (this.#path.length !== 0) {
				this.#path.length = 0;
				this.#pathIndex = 0;
			}
			if (!fleeing) {
				this.#state = NeutralMobState.Idle;
				this.#stateTimer = 1 + Math.random() * 2;
			}
		}

		if (moveX !== 0) {
			this.moveAxis(pos, Axis.X, moveX, canStepUp);
		}

		if (moveY !== 0) {
			this.moveAxis(pos, Axis.Y, moveY, canStepUp);
		}

		if (moveZ !== 0) {
			this.moveAxis(pos, Axis.Z, moveZ, canStepUp);
		}

		let grounded = this.isGrounded(pos);

		const hasCentralSupport = inWater || this.hasCentralSupport(pos);

		if (!hasCentralSupport) {
			grounded = false;

			if (Math.abs(velocity.y) < 0.01) {
				velocity.y = -0.5;
			}
		}

		if (grounded && velocity.y < 0) {
			velocity.y = 0;
		}

		if (inWater) {
			this.fallStartY = Number.NaN;
		} else if (grounded) {
			if (!Number.isNaN(this.fallStartY)) {
				const fallDistance = this.fallStartY - pos.y;

				if (fallDistance > 0.5) {
					playLandingDust(pos.x, pos.y - this.halfHeight, pos.z, fallDistance);
				}

				if (fallDistance > FALL_DAMAGE_THRESHOLD) {
					this.takeDamage(
						(fallDistance - FALL_DAMAGE_THRESHOLD) * FALL_DAMAGE_PER_BLOCK,
					);

					if (this.isDisposed) {
						return;
					}
				}

				this.fallStartY = Number.NaN;
			}
		} else if (Number.isNaN(this.fallStartY)) {
			this.fallStartY = startY;
		}

		const damping = inWater ? WATER_HORIZONTAL_DAMPING : grounded ? 8 : 1.8;
		const horizontalKeep = Math.max(0, 1 - damping * dt);

		velocity.x *= horizontalKeep;
		velocity.z *= horizontalKeep;

		if (Math.abs(velocity.x) < 0.03) {
			velocity.x = 0;
		}

		if (Math.abs(velocity.z) < 0.03) {
			velocity.z = 0;
		}

		if (Number.isNaN(this.prevX)) {
			this.prevX = pos.x;
			this.prevZ = pos.z;
		} else {
			const traveledX = pos.x - this.prevX;
			const traveledZ = pos.z - this.prevZ;
			const traveledSq = traveledX * traveledX + traveledZ * traveledZ;

			if (traveledSq > 0.0001) {
				this.walkPhase += Math.sqrt(traveledSq) * WALK_STRIDE_FACTOR;
			} else if (this.walkPhase !== 0) {
				this.walkPhase *= Math.max(0, 1 - WALK_PHASE_DECAY * dt);

				if (this.walkPhase < 0.01) {
					this.walkPhase = 0;
				}
			}

			this.prevX = pos.x;
			this.prevZ = pos.z;
		}

		if (!hasCentralSupport) {
			if (velocity.y > -2) {
				velocity.y -= 2 * dt;
			}

			if (Math.abs(velocity.y) < 0.1) {
				const nudge = this.tmpFallNudge;

				nudge.x = pos.x;
				nudge.y = pos.y - 0.03;
				nudge.z = pos.z;

				if (!this.bodyCollider.overlaps(nudge)) {
					pos.y -= 0.03;
				}
			}
		}

		if (this.commitTick(dt)) return;
	}

	#hasLethalDropAhead(pos: Vec3, moveX: number, moveZ: number): boolean {
		const stepLenSq = moveX * moveX + moveZ * moveZ;
		if (stepLenSq <= 0) return false;

		const stepLen = Math.sqrt(stepLenSq);
		const lookAhead = stepLen + 0.5;
		const px = Math.floor(pos.x + (moveX / stepLen) * lookAhead);
		const pz = Math.floor(pos.z + (moveZ / stepLen) * lookAhead);
		const feetY = Math.floor(pos.y - this.feetHeight);

		const cx = Math.floor(px / Chunk.SIZE);
		const cz = Math.floor(pz / Chunk.SIZE);
		const cyA = Math.floor(feetY / Chunk.SIZE);
		const cyB = Math.floor((feetY - LEDGE_WATER_SCAN_DEPTH) / Chunk.SIZE);
		const chA = getChunkFast(cx, cyA, cz);
		const revA = chA?.isLoaded && chA.hasVoxelData ? chA.blockRevision : -1;
		let revB = revA;
		if (cyB !== cyA) {
			const chB = getChunkFast(cx, cyB, cz);
			revB = chB?.isLoaded && chB.hasVoxelData ? chB.blockRevision : -1;
		}

		if (
			px === this.#ledgePx &&
			feetY === this.#ledgeFeetY &&
			pz === this.#ledgePz &&
			revA === this.#ledgeRevA &&
			revB === this.#ledgeRevB
		) {
			return this.#ledgeResult;
		}

		const result = this.#scanLedgeDropAhead(px, feetY, pz);

		this.#ledgePx = px;
		this.#ledgeFeetY = feetY;
		this.#ledgePz = pz;
		this.#ledgeResult = result;
		this.#ledgeRevA = revA;
		this.#ledgeRevB = revB;

		return result;
	}

	#scanLedgeDropAhead(px: number, feetY: number, pz: number): boolean {
		const solidScanDepth = MAX_SAFE_LEDGE_DROP + LEDGE_SCAN_SLACK;
		for (let dy = 0; dy <= solidScanDepth; dy++) {
			resolveBlockAtWorldCoordsInto(px, feetY - dy, pz, _ledgeScratch);
			const r = _ledgeScratch;
			if (r.unloaded) return false;
			if (r.blockId === BlockType.Water) return false;
			if (isCollidableBlock(r.blockId)) return dy > MAX_SAFE_LEDGE_DROP;
		}

		for (let dy = solidScanDepth + 1; dy <= LEDGE_WATER_SCAN_DEPTH; dy++) {
			resolveBlockAtWorldCoordsInto(px, feetY - dy, pz, _ledgeScratch);
			const r = _ledgeScratch;
			if (r.unloaded) return false;
			if (r.blockId === BlockType.Water) return false;
			if (isCollidableBlock(r.blockId)) return true;
		}

		return true;
	}

	#findNearestShore(pos: Vec3): void {
		const sx = Math.round(pos.x);
		const sz = Math.round(pos.z);
		const sy =
			this.#inWaterCached && this.#waterSurfaceY > 0
				? Math.floor(this.#waterSurfaceY - 1)
				: Math.floor(pos.y - 0.5);

		let attempts = 0;

		for (let r = 1; r <= 20 && attempts < 6; r++) {
			for (let dx = -r; dx <= r && attempts < 6; dx++) {
				for (let dz = -r; dz <= r && attempts < 6; dz++) {
					if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;

					const tx = sx + dx;
					const tz = sz + dz;
					const land = findLandSurface(tx, tz, sy, this.#requiredHeadroom);

					if (!land) continue;

					attempts++;

					if (
						findPathInto(
							this.#path,
							sx,
							sz,
							sy,
							tx,
							tz,
							this.#requiredHeadroom,
							700,
							land.groundY,
						)
					) {
						this.#pathIndex = 0;
						this.#state = NeutralMobState.Wander;
						this.#stateTimer = this.#path.length * 0.5 + 1;

						const first = this.#path[0];
						this.facingAngle = Math.atan2(
							first.x + 0.5 - pos.x,
							first.z + 0.5 - pos.z,
						);

						return;
					}
				}
			}
		}

		this.#path.length = 0;
		this.#pathIndex = 0;
	}

	#pickWanderTarget(pos: Vec3): void {
		const sx = Math.round(pos.x);
		const sz = Math.round(pos.z);
		const startGroundY = Math.floor(pos.y - 0.5);

		for (let attempt = 0; attempt < 2; attempt++) {
			const angle = Math.random() * Math.PI * 2;
			const dist = 5 + Math.random() * 15;
			const tx = Math.round(pos.x + Math.sin(angle) * dist);
			const tz = Math.round(pos.z + Math.cos(angle) * dist);

			if (
				findPathInto(
					this.#path,
					sx,
					sz,
					startGroundY,
					tx,
					tz,
					this.#requiredHeadroom,
					250,
				)
			) {
				this.#pathIndex = 0;

				const first = this.#path[0];
				this.facingAngle = Math.atan2(
					first.x + 0.5 - pos.x,
					first.z + 0.5 - pos.z,
				);

				return;
			}
		}

		this.#state = NeutralMobState.Idle;
		this.#stateTimer = 1 + Math.random() * 2;
		this.bodyVelocity.x = 0;
		this.bodyVelocity.z = 0;
		this.#path.length = 0;
		this.#pathIndex = 0;
	}

	#waterWander(dt: number): void {
		this.#waterWanderTimer -= dt;

		const hSpeedSq =
			this.bodyVelocity.x * this.bodyVelocity.x +
			this.bodyVelocity.z * this.bodyVelocity.z;

		if (this.#waterWanderTimer <= 0 || hSpeedSq < 0.0025) {
			this.#waterWanderTimer = 0.75 + Math.random() * 1.25;
			this.facingAngle += -1.5 + Math.random() * 3.0;
		}

		const swimSpeed = this.wanderSpeed * SWIM_SPEED_FACTOR;

		this.bodyVelocity.x = Math.sin(this.facingAngle) * swimSpeed;
		this.bodyVelocity.z = Math.cos(this.facingAngle) * swimSpeed;
	}

	#advanceOnPath(speed: number, dt: number, pos: Vec3, inWater: boolean): void {
		while (this.#pathIndex < this.#path.length) {
			const wp = this.#path[this.#pathIndex];
			const dx = wp.x + 0.5 - pos.x;
			const dz = wp.z + 0.5 - pos.z;

			if (
				inWater &&
				this.#pathIndex === this.#path.length - 1 &&
				wp.kind === PathNodeKind.Land
			) {
				break;
			}

			if (dx * dx + dz * dz >= (inWater ? 0.25 : 0.04)) break;

			this.#pathIndex++;
		}

		if (this.#pathIndex >= this.#path.length) {
			this.#path.length = 0;
			this.#pathIndex = 0;
			this.bodyVelocity.x = 0;
			this.bodyVelocity.z = 0;

			if (this.#inWaterCached || !this.isGrounded(pos)) {
				this.#state = NeutralMobState.Wander;
				this.#shoreSearchTimer = 0;
			} else {
				this.#state = NeutralMobState.Idle;
				this.#stateTimer = 2 + Math.random() * 3;
			}

			return;
		}

		const wp = this.#path[this.#pathIndex];

		if (wp.kind === PathNodeKind.Water) {
			const targetY = wp.groundY + 0.45;
			const dy = targetY - pos.y;
			this.bodyVelocity.y += Math.max(-1, Math.min(1, dy)) * 4.0 * dt;
		}

		const dx = wp.x + 0.5 - pos.x;
		const dz = wp.z + 0.5 - pos.z;
		const distSq = dx * dx + dz * dz;

		if (distSq < 0.0001) {
			this.bodyVelocity.x = 0;
			this.bodyVelocity.z = 0;
			return;
		}

		const invDist = 1 / Math.sqrt(distSq);

		this.bodyVelocity.x = dx * invDist * speed;
		this.bodyVelocity.z = dz * invDist * speed;
		this.facingAngle = Math.atan2(dx, dz);
	}
}
