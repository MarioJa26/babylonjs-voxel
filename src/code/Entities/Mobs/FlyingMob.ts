import type { SceneContext, Vec3 } from "@/code/Engine";
import { frameProfiler } from "@/code/Lib/FrameProfiler";
import { setVec3, vec3Zero } from "@/code/Lib/Math";
import { Map1 } from "@/code/Maps/Map1";
import { Chunk } from "@/code/World/Chunk/Chunk";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import { getChunkFast } from "@/code/World/Chunk/Runtime/ChunkRegistry";
import { Axis } from "@/code/World/Collision/VoxelAabbCollider";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import { BlockType } from "@/code/World/Texture/BlockType";
import { BaseMob, MobTickSet } from "./BaseMob";
import { DEFAULT_FLEE_RADIUS_SQ, isNightTimeFraction } from "./MobConfig";

const STEP_SIZE = 0.2;

const STEER_DAMPING = 2.5;
const PANIC_SPEED_MULT = 1.8;
const PANIC_DURATION = 2.5;
const WAYPOINT_REACH = 0.9;
const CLIMB_SPEED = 2.5;
const BLOCKED_REPICK_TICKS = 3;
const BLOCKED_MOVE_FRACTION = 0.3;

const FLAP_STRIDE_FACTOR = 2.0;
const FLAP_PHASE_DECAY = 6.0;

function isNightNow(): boolean {
	const env = Map1.environment;
	if (!env) return false;
	return isNightTimeFraction(
		env.getTimeOfDayMs() / SETTING_PARAMS.DAY_DURATION_MS,
	);
}

export abstract class FlyingMob extends BaseMob {
	abstract readonly mobType: string;

	#fleeTimer = 0;

	#waypoint = vec3Zero();
	#hasWaypoint = false;
	#idleTimer = 0;
	#blockedTicks = 0;
	#holdTimer = 0;

	#prevY = Number.NaN;

	abstract getWanderSpeed(): number;
	abstract onDeath(): void;
	protected abstract syncToInstances(): void;
	protected abstract pickWaypoint(pos: Vec3): Vec3 | null;
	protected onWaypointReached(): void {}

	protected getPanicRadiusSq(): number {
		return DEFAULT_FLEE_RADIUS_SQ;
	}

	protected onDamaged(): void {
		this.triggerPanic(PANIC_DURATION);
	}

	protected triggerPanic(duration: number): void {
		this.#fleeTimer = Math.max(this.#fleeTimer, duration);
	}

	protected holdStill(seconds: number): void {
		this.#holdTimer = Math.max(this.#holdTimer, seconds);
	}

	protected get isHolding(): boolean {
		return this.#holdTimer > 0;
	}

	static readonly ticks = new MobTickSet<FlyingMob>(FlyingMob.tickAll);

	private static tickAll(deltaMs: number): void {
		const dt = deltaMs * 0.001;
		if (dt <= 0) return;

		const night = isNightNow();

		FlyingMob.ticks.drain();

		frameProfiler.begin("birds");
		for (const mob of FlyingMob.ticks) {
			const pos = mob.bodyPosition;
			const chunk = getChunkFast(
				Math.floor(pos.x / Chunk.SIZE),
				Math.floor(pos.y / Chunk.SIZE),
				Math.floor(pos.z / Chunk.SIZE),
			);

			if (!chunk?.isLoaded || !chunk.hasVoxelData || chunk.lodLevel > 1) {
				continue;
			}

			mob.tick(dt, night);
		}
		frameProfiler.end("birds");
	}

	static disposeAll(): void {
		FlyingMob.ticks.disposeAll();
	}

	protected constructor(
		hp: number,
		scene: SceneContext,
		halfSize: Vec3,
		_feetHeight?: number,
	) {
		super(hp, scene, halfSize, _feetHeight);
	}

	protected override stageForTick(): void {
		FlyingMob.ticks.stage(this);
	}

	protected override unstageFromTick(): void {
		FlyingMob.ticks.remove(this);
	}

	protected override persistsToChunk(): boolean {
		return false;
	}

	override configureChunkLoader(_scene: SceneContext): void {
	}

	tick(dt: number, night: boolean): void {
		if (this.isDisposed) {
			FlyingMob.ticks.remove(this);
			return;
		}

		if (night) {
			this.dispose();
			return;
		}

		const pos = this.bodyPosition;
		const velocity = this.bodyVelocity;
		let speed = this.wanderSpeed;

		let panicking = false;
		if (this.#fleeTimer > 0) {
			this.#fleeTimer = Math.max(0, this.#fleeTimer - dt);
			panicking = this.#fleeTimer > 0;
		} else {
			const playerPosition = this.playerPosition;
			const panicRadiusSq = this.getPanicRadiusSq();
			if (playerPosition !== null && panicRadiusSq > 0) {
				const dx = pos.x - playerPosition.x;
				const dy = pos.y - playerPosition.y;
				const dz = pos.z - playerPosition.z;
				if (dx * dx + dy * dy + dz * dz < panicRadiusSq) {
					this.#fleeTimer = PANIC_DURATION;
					panicking = true;
				}
			}
		}

		if (panicking && this.playerPosition !== null) {
			this.#holdTimer = 0;
			const away = this.playerPosition;
			const dx = pos.x - away.x;
			const dy = pos.y - away.y + 1.5;
			const dz = pos.z - away.z;
			const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
			const panicSpeed = this.wanderSpeed * PANIC_SPEED_MULT;
			velocity.x = (dx / dist) * panicSpeed;
			velocity.y = (dy / dist) * panicSpeed;
			velocity.z = (dz / dist) * panicSpeed;
			this.#hasWaypoint = false;
			speed = panicSpeed;
		} else if (this.#holdTimer > 0) {
			this.#holdTimer = Math.max(0, this.#holdTimer - dt);
			const perchDamp = Math.max(0, 1 - STEER_DAMPING * 2 * dt);
			velocity.x *= perchDamp;
			velocity.y *= perchDamp;
			velocity.z *= perchDamp;
		} else {
			if (this.#hasWaypoint) {
				const dx = this.#waypoint.x - pos.x;
				const dy = this.#waypoint.y - pos.y;
				const dz = this.#waypoint.z - pos.z;
				if (dx * dx + dy * dy + dz * dz < WAYPOINT_REACH * WAYPOINT_REACH) {
					this.#hasWaypoint = false;
					this.onWaypointReached();
				}
			}

			if (!this.#hasWaypoint) {
				if (this.#idleTimer > 0) {
					this.#idleTimer = Math.max(0, this.#idleTimer - dt);
					velocity.x *= Math.max(0, 1 - STEER_DAMPING * dt);
					velocity.y *= Math.max(0, 1 - STEER_DAMPING * dt);
					velocity.z *= Math.max(0, 1 - STEER_DAMPING * dt);
				} else {
					const next = this.pickWaypoint(pos);
					if (next) {
						setVec3(this.#waypoint, next.x, next.y, next.z);
						this.#hasWaypoint = true;
					} else {
						this.#idleTimer = 0.5 + Math.random();
					}
				}
			}

			if (this.#hasWaypoint) {
				const dx = this.#waypoint.x - pos.x;
				const dy = this.#waypoint.y - pos.y;
				const dz = this.#waypoint.z - pos.z;
				const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
				const steer = Math.min(1, STEER_DAMPING * dt);
				velocity.x += ((dx / dist) * speed - velocity.x) * steer;
				velocity.y += ((dy / dist) * speed - velocity.y) * steer;
				velocity.z += ((dz / dist) * speed - velocity.z) * steer;
			}
		}

		if (
			getBlockByWorldCoords(
				Math.floor(pos.x),
				Math.floor(pos.y),
				Math.floor(pos.z),
			) === BlockType.Water
		) {
			velocity.y = Math.max(velocity.y, CLIMB_SPEED);
			this.#hasWaypoint = false;
		}

		if (pos.y < 1) {
			velocity.y = Math.max(velocity.y, CLIMB_SPEED);
		}

		const hSpeedSq = velocity.x * velocity.x + velocity.z * velocity.z;
		if (hSpeedSq > 0.09) {
			this.facingAngle = Math.atan2(velocity.x, velocity.z);
		}

		let blockedAxes = 0;
		{
			const deltaX = velocity.x * dt;
			if (deltaX !== 0) {
				const before = pos.x;
				this.bodyCollider.moveAxis(pos, velocity, Axis.X, deltaX, STEP_SIZE);
				if (
					Math.abs(deltaX) > 0.001 &&
					Math.abs(pos.x - before) < Math.abs(deltaX) * BLOCKED_MOVE_FRACTION
				) {
					blockedAxes++;
				}
			}
		}
		{
			const deltaY = velocity.y * dt;
			if (deltaY !== 0) {
				this.bodyCollider.moveAxis(pos, velocity, Axis.Y, deltaY, STEP_SIZE);
			}
		}
		{
			const deltaZ = velocity.z * dt;
			if (deltaZ !== 0) {
				const before = pos.z;
				this.bodyCollider.moveAxis(pos, velocity, Axis.Z, deltaZ, STEP_SIZE);
				if (
					Math.abs(deltaZ) > 0.001 &&
					Math.abs(pos.z - before) < Math.abs(deltaZ) * BLOCKED_MOVE_FRACTION
				) {
					blockedAxes++;
				}
			}
		}

		if (!panicking && blockedAxes > 0) {
			this.#blockedTicks++;
			if (this.#blockedTicks >= BLOCKED_REPICK_TICKS) {
				this.#blockedTicks = 0;
				this.#hasWaypoint = false;
				velocity.y = Math.max(velocity.y, CLIMB_SPEED);
			} else {
				velocity.y += CLIMB_SPEED * dt;
			}
		} else {
			this.#blockedTicks = 0;
		}

		if (Number.isNaN(this.prevX)) {
			this.prevX = pos.x;
			this.#prevY = pos.y;
			this.prevZ = pos.z;
		} else {
			const traveledX = pos.x - this.prevX;
			const traveledY = pos.y - this.#prevY;
			const traveledZ = pos.z - this.prevZ;
			const traveledSq =
				traveledX * traveledX + traveledY * traveledY + traveledZ * traveledZ;

			if (traveledSq > 0.0001) {
				this.walkPhase += Math.sqrt(traveledSq) * FLAP_STRIDE_FACTOR;
			} else if (this.walkPhase !== 0) {
				this.walkPhase *= Math.max(0, 1 - FLAP_PHASE_DECAY * dt);

				if (this.walkPhase < 0.01) {
					this.walkPhase = 0;
				}
			}

			this.prevX = pos.x;
			this.#prevY = pos.y;
			this.prevZ = pos.z;
		}

		if (this.commitTick(dt)) return;
	}
}
