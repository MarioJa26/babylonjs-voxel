import { playFootstep, playLand } from "@/code/Audio/SurfaceAudio";
import {
	addToScene,
	addVec3InPlace,
	type EngineContext,
	type Mesh,
	type SceneContext,
	type ShaderMaterial,
	scaleVec3InPlace,
	scaleVec3ToRef,
	setMeshVisible,
	type Vec3,
	vec3,
} from "@/code/Engine";
import { CustomBoat } from "@/code/Entities/Boats/CustomBoat";
import {
	FALL_DAMAGE_PER_BLOCK,
	FALL_DAMAGE_THRESHOLD,
} from "@/code/Entities/Mobs/MobConfig";
import type { Mount } from "@/code/Entities/Mount/Mount";
import { copyVec3, lengthSqVec3, Quaternion, setVec3 } from "@/code/Lib/Math";
import { playLandingDust } from "@/code/Maps/PlayParticles";
import { WorldEnvironment } from "@/code/Maps/WorldEnvironment";
import type { BoatChunk } from "@/code/World/Boat/BoatChunk";
import {
	getBlockAndStateByWorldCoordsInto,
	getBlockByWorldCoords,
	getLightByWorldCoords,
	type ResolvedBlock,
	resolveBlockAtWorldCoordsInto,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	_voxelResolveScratch,
	Axis,
	createVoxelColliderBlockSampler,
	UNLOADED_SOLID_RESOLVE,
	VoxelAabbCollider,
	voxelStepUp,
} from "@/code/World/Collision/VoxelAabbCollider";
import {
	getSpawnPosition,
	isSpawnPrepared,
} from "@/code/World/Core/SpawnPoint";
import { isLiquidBlockId } from "@/code/World/Liquid/LiquidRegistry";
import { beltDisplacementAtWorld } from "@/code/World/Machines/BeltCarry";
import { getShapeForBlockId } from "@/code/World/Shape/BlockShapes";
import {
	computeFenceNeighborMask,
	getFenceDynamicShape,
	isFenceBlockId,
} from "@/code/World/Shape/FenceConnect";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import type { PlayerCamera } from "../Camera/PlayerCamera";
import {
	applyRigSkin,
	createPlayerRigMesh,
	createRigShaderMaterial,
	PLAYER_LIGHT_SAMPLE_Y_OFFSET,
	packedLightToLightColor,
	setRigHeadPitch,
	setRigLightColor,
	setRigWalk,
	WALK_REF_SPEED,
	WALK_STRIDE_FACTOR,
} from "../Model/PlayerModel";
import { Gamemodes, type PlayerStats } from "../State/PlayerStats";
import type { IPlayerBody, PlayerBodyControlState } from "./PlayerBody";
import { SimpleCharacterController } from "./SimpleCharacterController";

type PlayerVehicleMotorOptions = {
	scene: SceneContext;
	engine: EngineContext;
	camera: PlayerCamera;
	controls: PlayerBodyControlState;
	playerStats: PlayerStats;
};

const _scratchA: Vec3 = vec3(0, 0, 0);
const _scratchB: Vec3 = vec3(0, 0, 0);
const _scratchC: Vec3 = vec3(0, 0, 0);

const _playerVoxelScratch: ResolvedBlock = {
	blockId: 0,
	blockState: 0,
	loaded: false,
	unloaded: false,
};

const _climbAbove: { blockId: number; blockState: number } = {
	blockId: 0,
	blockState: 0,
};
const _climbBelow: { blockId: number; blockState: number } = {
	blockId: 0,
	blockState: 0,
};

function _rotateVec3ByQuat(
	vx: number,
	vy: number,
	vz: number,
	qx: number,
	qy: number,
	qz: number,
	qw: number,
	out: Vec3,
): void {
	const ix = qw * vx + qy * vz - qz * vy;
	const iy = qw * vy + qz * vx - qx * vz;
	const iz = qw * vz + qx * vy - qy * vx;
	const iw = -qx * vx - qy * vy - qz * vz;
	out.x = ix * qw + iw * -qx + iy * -qz - iz * -qy;
	out.y = iy * qw + iw * -qy + iz * -qx - ix * -qz;
	out.z = iz * qw + iw * -qz + ix * -qy - iy * -qx;
}

export class PlayerVehicleMotor implements IPlayerBody {
	readonly scene: SceneContext;
	readonly #engine: EngineContext;
	readonly #camera: PlayerCamera;
	readonly #controls: PlayerBodyControlState;
	readonly #playerStats: PlayerStats;
	public mount: Mount | null = null;
	public isMounted = false;

	public onAudibleStep: (() => void) | null = null;

	#displayCapsule!: Mesh;
	#displayMat: ShaderMaterial | null = null;
	#displayLightX = Number.NaN;
	#displayWalkPhase = 0;
	#displayWalkAmp = 0;
	#displayLightY = Number.NaN;
	#displayLightZ = Number.NaN;
	#displayLightWetness = Number.NaN;
	#characterController!: SimpleCharacterController;
	#characterOrientation = Quaternion.Identity();
	#characterGravity: Vec3 = vec3(0, -18, 0);
	#characterGravityLen = 18;
	readonly #upX = -this.#characterGravity.x / this.#characterGravityLen;
	#previousSneaking = false;
	readonly #tmpHalfExtents: Vec3 = vec3(0, 0, 0);
	readonly #upY = -this.#characterGravity.y / this.#characterGravityLen;
	readonly #upZ = -this.#characterGravity.z / this.#characterGravityLen;
	#movementLocked = false;
	#lockedPosition: Vec3 | null = null;
	#savedPositionRestored = false;
	readonly #zeroVelocity: Vec3 = vec3(0, 0, 0);

	#collisionBoat: CustomBoat | null = null;
	readonly #boatLocalPos: Vec3 = vec3(0, 0, 0);
	readonly #boatLocalVel: Vec3 = vec3(0, 0, 0);
	readonly #boatSupportLocal: Vec3 = vec3(0, 0, 0);
	#supportBoat: CustomBoat | null = null;
	#lastBoatSupportMs = 0;
	private readonly boatSupportGraceMs = 150;

	#boatWorldPoint: Vec3 = vec3(0, 0, 0);
	#boatMotionCandidate: Vec3 = vec3(0, 0, 0);
	#supportProbe: Vec3 = vec3(0, 0, 0);
	#supportProbeLocal: Vec3 = vec3(0, 0, 0);
	#sweepCandidate: Vec3 = vec3(0, 0, 0);
	#transformEndIn: Vec3 = vec3(0, 0, 0);
	#transformStartOut: Vec3 = vec3(0, 0, 0);
	#transformEndOut: Vec3 = vec3(0, 0, 0);
	readonly #tmpDesiredH: Vec3 = vec3(0, 0, 0);
	readonly #tmpCurH: Vec3 = vec3(0, 0, 0);
	readonly #tmpNextH: Vec3 = vec3(0, 0, 0);
	readonly #tmpDv: Vec3 = vec3(0, 0, 0);
	readonly #tmpV: Vec3 = vec3(0, 0, 0);
	readonly #tmpProbe: Vec3 = vec3(0, 0, 0);
	readonly #beltCarry = { x: 0, z: 0 };

	readonly boatVoxelCollider: VoxelAabbCollider;
	private readonly voxelCollider: VoxelAabbCollider;
	private voxelPosition: Vec3 = vec3(0, 165, 0);
	private voxelVelocity: Vec3 = vec3(0, 0, 0);
	private voxelIsGrounded = false;
	private prevJumpHeld = false;
	private lastJumpPressMs = Number.NEGATIVE_INFINITY;
	#isClimbing = false;
	#fallStartY = Number.NaN;
	private lastStepUpTime = 0;
	private now = 0;
	private frameIsInLiquid = false;
	#wallContact = false;
	readonly #tmpHullProbe: Vec3 = vec3(0, 0, 0);

	private readonly deceleration = 0.85;
	private readonly inAirSpeed = 4.0;
	private readonly onGroundSpeed = 4.0;
	private readonly jumpHeight = 0.35;
	private readonly jumpStaminaCost = 10;
	private readonly accelRateGround = 36;
	private readonly sprintMultiplier = 1.75;
	private readonly sneakMultiplier = 0.5;
	private readonly colliderHalfWidth = 0.3;
	private readonly standingHalfHeight = 0.875;
	private readonly crouchHalfHeight = 0.725;
	private colliderHalfHeight = this.standingHalfHeight;
	private readonly voxelStepSize = 0.25;
	private readonly collisionEpsilon = 0.001;
	private readonly swimSpeed = 4.0;
	private readonly swimAcceleration = 14;
	private readonly swimSinkSpeed = -2.2;
	private readonly swimRiseSpeed = 3.2;
	private readonly swimVerticalAcceleration = 18;
	private readonly swimHorizontalDrag = 0.97;
	private readonly stepUpHeight = 1.01;
	private readonly stepUpCooldown = 0.01;

	private readonly noStaminaSlideSpeed = 0.15;
	private readonly climbLatchWindowMs = 200;
	private readonly climbDownSneakSpeed = 5.0;
	private readonly climbGroundMaxDist = 1.0;
	private readonly footProbeHalfWidth: number;
	private readonly footProbeHalfHeight = 0.04;
	private readonly wallProbeHalfHeight: number;

	private readonly colliderHalfWidthProbe: number;

	private readonly stepUpCooldownMs: number;
	private readonly jumpImpulse: number;
	private readonly _groundProbeOffsets: ReadonlyArray<
		readonly [number, number]
	>;

	constructor(options: PlayerVehicleMotorOptions) {
		this.scene = options.scene;
		this.#engine = options.engine;
		this.#camera = options.camera;
		this.#controls = options.controls;
		this.#playerStats = options.playerStats;

		this.colliderHalfWidthProbe = this.colliderHalfWidth * 0.75;
		this.stepUpCooldownMs = this.stepUpCooldown * 1000;
		this.jumpImpulse = this.#characterGravityLen * this.jumpHeight;
		this.footProbeHalfWidth = this.colliderHalfWidth * 0.7;
		this.wallProbeHalfHeight = this.colliderHalfHeight * 0.6;

		const r = this.colliderHalfWidthProbe;
		this._groundProbeOffsets = [
			[0, 0],
			[r, 0],
			[-r, 0],
			[0, r],
			[0, -r],
		] as const;

		this.voxelCollider = new VoxelAabbCollider(
			{
				x: this.colliderHalfWidth,
				y: this.colliderHalfHeight,
				z: this.colliderHalfWidth,
			},
			createVoxelColliderBlockSampler(
				(x, y, z) => {
					resolveBlockAtWorldCoordsInto(x, y, z, _playerVoxelScratch);
					const r = _playerVoxelScratch;
					if (r.unloaded) {
						return UNLOADED_SOLID_RESOLVE;
					}
					if (!isCollidableBlock(r.blockId)) return null;
					return r;
				},
				{
					getFenceDynamicShape,
					getShapeForBlockId,
					isFenceBlockId,
					computeFenceNeighborMask,
				},
			),
			this.collisionEpsilon,
			{
				scene: this.scene,
				name: "playerAABB",
				position: this.voxelPosition,
				renderOrder: 1,
			},
		);

		this.boatVoxelCollider = new VoxelAabbCollider(
			{
				x: this.colliderHalfWidth,
				y: this.colliderHalfHeight,
				z: this.colliderHalfWidth,
			},
			createVoxelColliderBlockSampler(
				(x, y, z) => {
					const chunk = this.#collisionBoat?.boatChunk;
					if (!chunk) return null;
					const packed = chunk.getBlockLocal(x, y, z);
					const blockId = packed & 0x3ff;
					if (!isCollidableBlock(blockId)) return null;
					_voxelResolveScratch.blockId = blockId;
					_voxelResolveScratch.blockState = (packed >>> 10) & 0x3f;
					return _voxelResolveScratch;
				},
				{
					getFenceDynamicShape,
					getShapeForBlockId,
					isFenceBlockId,
					computeFenceNeighborMask,
				},
			),
		);

		this.initializeCharacter();
	}

	public get characterController(): SimpleCharacterController {
		return this.#characterController;
	}
	public get displayCapsule(): Mesh {
		return this.#displayCapsule;
	}
	public getSceneContext(): SceneContext {
		return this.scene;
	}
	public get camera(): PlayerCamera {
		return this.#camera;
	}
	public get position(): Vec3 {
		return this.voxelPosition;
	}

	public get isGrounded(): boolean {
		return this.voxelIsGrounded;
	}
	public get isMovementLocked(): boolean {
		return this.#movementLocked;
	}
	public get climbing(): boolean {
		return this.#isClimbing;
	}
	public get isClimbing(): boolean {
		return this.#isClimbing;
	}

	public get inputDirection(): Vec3 {
		return this.#controls.inputDirection;
	}
	public get wantJump(): number {
		return this.#controls.wantJump;
	}
	public set wantJump(v: number) {
		this.#controls.wantJump = v;
	}
	public get isSprinting(): boolean {
		return this.#controls.isSprinting;
	}
	public set isSprinting(v: boolean) {
		this.#controls.isSprinting = v;
	}
	public get isFlying(): boolean {
		return this.#controls.isFlying;
	}
	public set isFlying(v: boolean) {
		this.#controls.isFlying = v;
	}
	public get isJumpHeld(): boolean {
		return this.#controls.isJumpHeld;
	}
	public set isJumpHeld(v: boolean) {
		this.#controls.isJumpHeld = v;
	}
	public get isSneaking(): boolean {
		return this.#controls.isSneaking;
	}
	public set isSneaking(v: boolean) {
		this.#controls.isSneaking = v;
	}

	public toggleFlying(): void {
		this.#controls.isFlying = !this.#controls.isFlying;
	}

	public clearControlState(): void {
		this.#controls.reset();
	}

	private resetTo(x: number, y: number, z: number): void {
		this.voxelPosition.x = x;
		this.voxelPosition.y = y;
		this.voxelPosition.z = z;
		setVec3(this.voxelVelocity, 0, 0, 0);
		this.#fallStartY = Number.NaN;
		this.#isClimbing = false;
		this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
		this.prevJumpHeld = this.isJumpHeld;
		this.#characterController.setPosition(this.voxelPosition);
		this.#camera.snapToPlayer(this.voxelPosition);
		this.#displayCapsule?.position.copyFrom(this.voxelPosition);
		this.#syncDisplayLight(x, y, z);
		this.voxelCollider.syncDebugMesh(this.voxelPosition);
	}

	public respawn(): void {
		if (!isSpawnPrepared()) return;
		const spawn = getSpawnPosition();
		this.resetTo(spawn.x, spawn.y, spawn.z);
	}

	public teleportTo(x: number, y: number, z: number): void {
		this.resetTo(x, y, z);
	}

	private isOnBoat(): boolean {
		return !!this.#collisionBoat?.boatChunk;
	}

	#toBoatLocal(world: Vec3, _yaw: number, out: Vec3): void {
		const boat = this.#collisionBoat;

		if (!boat) {
			copyVec3(out, world);
			return;
		}

		const start = this.voxelPosition;

		setVec3(
			this.#transformEndIn,
			start.x + world.x,
			start.y + world.y,
			start.z + world.z,
		);

		const localStart = boat.worldToBoatChunkLocalPoint(
			start,
			this.#transformStartOut,
		);
		const localEnd = boat.worldToBoatChunkLocalPoint(
			this.#transformEndIn,
			this.#transformEndOut,
		);

		if (!localStart || !localEnd) {
			copyVec3(out, world);
			return;
		}

		out.x = localEnd.x - localStart.x;
		out.y = world.y;
		out.z = localEnd.z - localStart.z;
	}

	#toWorld(local: Vec3, _yaw: number, out: Vec3): void {
		const boat = this.#collisionBoat;

		if (!boat) {
			copyVec3(out, local);
			return;
		}

		const start = this.#boatLocalPos;

		setVec3(
			this.#transformEndIn,
			start.x + local.x,
			start.y + local.y,
			start.z + local.z,
		);

		const worldStart = boat.boatChunkLocalPointToWorld(
			start,
			this.#transformStartOut,
		);
		const worldEnd = boat.boatChunkLocalPointToWorld(
			this.#transformEndIn,
			this.#transformEndOut,
		);

		if (!worldStart || !worldEnd) {
			copyVec3(out, local);
			return;
		}

		out.x = worldEnd.x - worldStart.x;
		out.y = local.y;
		out.z = worldEnd.z - worldStart.z;
	}

	#resolveEntryOverlap(): void {
		if (!this.boatVoxelCollider.overlaps(this.#boatLocalPos)) return;
		const step = 0.1;
		for (let i = 0; i < 32; i++) {
			this.#boatLocalPos.y += step;
			if (!this.boatVoxelCollider.overlaps(this.#boatLocalPos)) return;
		}
		this.#boatLocalPos.y -= 32 * step;
		for (let i = 0; i < 32; i++) {
			this.#boatLocalPos.y -= step;
			if (!this.boatVoxelCollider.overlaps(this.#boatLocalPos)) return;
		}
	}

	#flushToWorld(): void {
		const boat = this.#collisionBoat;
		if (!boat) return;

		const world = boat.boatChunkLocalPointToWorld(
			this.#boatLocalPos,
			this.#boatWorldPoint,
		);

		if (!world) {
			this.#collisionBoat = null;
			return;
		}

		copyVec3(this.voxelPosition, world);
	}

	public wouldBlockOverlapPlayer(
		blockX: number,
		blockY: number,
		blockZ: number,
		blockShape: {
			boxes: Array<{
				min: [number, number, number];
				max: [number, number, number];
			}>;
			rotateY: boolean;
			usesSliceState: boolean;
		},
		rotation: number,
		slice: number,
		flipY: boolean,
	): boolean {
		const pos = this.#characterController.getPosition();
		return this.voxelCollider.wouldOverlapBlock(
			pos,
			blockX,
			blockY,
			blockZ,
			blockShape,
			rotation,
			slice,
			flipY,
		);
	}

	#applyBoatMotion(): void {
		if (!this.#supportBoat) return;
		const w = this.#supportBoat.boatChunkLocalPointToWorld(
			this.#boatSupportLocal,
			this.#boatWorldPoint,
		);
		if (!w) {
			this.#supportBoat = null;
			return;
		}

		const dx = w.x - this.voxelPosition.x;
		const dy = w.y - this.voxelPosition.y;
		const dz = w.z - this.voxelPosition.z;
		if (dx * dx + dy * dy + dz * dz < 1e-10) return;

		setVec3(
			this.#boatMotionCandidate,
			this.voxelPosition.x + dx,
			this.voxelPosition.y + dy,
			this.voxelPosition.z + dz,
		);
		if (!this.voxelCollider.overlaps(this.#boatMotionCandidate)) {
			copyVec3(this.voxelPosition, this.#boatMotionCandidate);
		}
	}

	#tryBoatSupport(boat: CustomBoat, chunk: BoatChunk, footY: number): boolean {
		for (const [sx, sz] of this._groundProbeOffsets) {
			setVec3(
				this.#supportProbe,
				this.voxelPosition.x + sx,
				footY,
				this.voxelPosition.z + sz,
			);

			const local = boat.worldToBoatChunkLocalPoint(
				this.#supportProbe,
				this.#supportProbeLocal,
			);
			if (!local) continue;

			const bx = Math.floor(local.x);
			const by = Math.floor(local.y);
			const bz = Math.floor(local.z);

			const blockHereId = chunk.getBlockLocal(bx, by, bz) & 0x3ff;
			const blockBelowId = chunk.getBlockLocal(bx, by - 1, bz) & 0x3ff;

			if (isCollidableBlock(blockHereId) || isCollidableBlock(blockBelowId)) {
				this.#supportBoat = boat;

				const supportLocal = boat.worldToBoatChunkLocalPoint(
					this.voxelPosition,
					this.#boatSupportLocal,
				);

				return !!supportLocal;
			}
		}

		return false;
	}

	#tryBoatHullContact(boat: CustomBoat): boolean {
		const local = boat.worldToBoatChunkLocalPoint(
			this.voxelPosition,
			this.#transformEndIn,
		);
		if (!local) return false;
		const prev = this.#collisionBoat;
		this.#collisionBoat = boat;
		setVec3(
			this.#tmpHullProbe,
			this.colliderHalfWidth + 0.15,
			this.colliderHalfHeight + 0.15,
			this.colliderHalfWidth + 0.15,
		);
		const touches = this.boatVoxelCollider.overlapsBox(
			local,
			this.#tmpHullProbe,
		);
		this.#collisionBoat = prev;
		if (touches) {
			this.#supportBoat = boat;
			return true;
		}
		return false;
	}

	#updateSupportBoat(): void {
		this.#supportBoat = null;

		const footY = this.voxelPosition.y - this.colliderHalfHeight - 0.1;

		const boats = CustomBoat.getActiveBoats();
		const collisionBoat = this.#collisionBoat;

		if (!this.voxelIsGrounded && !this.frameIsInLiquid) {
			for (const boat of boats) {
				if (this.#tryBoatHullContact(boat)) return;
			}
		}

		if (collisionBoat) {
			const chunk = collisionBoat.boatChunk;
			if (chunk && this.#tryBoatSupport(collisionBoat, chunk, footY)) return;
		}
		for (const boat of boats) {
			if (boat === collisionBoat) continue;
			const chunk = boat.boatChunk;
			if (!chunk) continue;
			if (this.#tryBoatSupport(boat, chunk, footY)) return;
		}

		if (collisionBoat) {
			if (this.#isInsideBoatObb(collisionBoat)) {
				this.#supportBoat = collisionBoat;
				collisionBoat.worldToBoatChunkLocalPoint(
					this.voxelPosition,
					this.#boatSupportLocal,
				);
				return;
			}
		}
		for (const boat of boats) {
			if (boat === collisionBoat) continue;
			if (!this.#isInsideBoatObb(boat)) continue;
			this.#supportBoat = boat;
			boat.worldToBoatChunkLocalPoint(
				this.voxelPosition,
				this.#boatSupportLocal,
			);
			return;
		}
	}

	#syncBoatMode(): void {
		if (this.#supportBoat?.boatChunk) {
			this.#lastBoatSupportMs = this.now;

			if (this.#collisionBoat !== this.#supportBoat) {
				this.#collisionBoat = this.#supportBoat;
				this.#supportBoat.worldToBoatChunkLocalPoint(
					this.voxelPosition,
					this.#boatLocalPos,
				);
				this.#resolveEntryOverlap();
				this.#toBoatLocal(
					this.voxelVelocity,
					this.#supportBoat.boatYaw,
					this.#boatLocalVel,
				);
			}

			return;
		}

		if (
			this.#collisionBoat &&
			this.now - this.#lastBoatSupportMs <= this.boatSupportGraceMs
		) {
			return;
		}

		if (this.#collisionBoat) {
			this.#toWorld(
				this.#boatLocalVel,
				this.#collisionBoat.boatYaw,
				this.voxelVelocity,
			);
			this.#collisionBoat = null;
		}
	}

	#currentJumpImpulse(): number {
		return (
			this.jumpImpulse *
			this.#playerStats.attributes.getMultiplier("jumpHeight")
		);
	}

	#getDesiredVelocity(speed: number, boatYaw: number | null, out: Vec3): void {
		scaleVec3ToRef(this.inputDirection, speed, out);
		const q = this.#characterOrientation;
		_rotateVec3ByQuat(out.x, out.y, out.z, q.x, q.y, q.z, q.w, out);

		if (boatYaw !== null) {
			this.#toBoatLocal(out, boatYaw, _scratchA);
			copyVec3(out, _scratchA);
		}
	}

	#sweepAxis(
		pos: Vec3,
		vel: Vec3,
		collider: VoxelAabbCollider,
		axis: Axis,
		delta: number,
	): void {
		if (delta === 0) return;
		let remaining = delta;
		const stepSize = this.voxelStepSize;
		while (Math.abs(remaining) > 0) {
			const step =
				Math.abs(remaining) > stepSize
					? stepSize * Math.sign(remaining)
					: remaining;

			copyVec3(this.#sweepCandidate, pos);
			if (axis === Axis.X) this.#sweepCandidate.x += step;
			else if (axis === Axis.Y) this.#sweepCandidate.y += step;
			else this.#sweepCandidate.z += step;

			if (collider.overlaps(this.#sweepCandidate)) {
				if (axis === Axis.X) vel.x = 0;
				else if (axis === Axis.Y) vel.y = 0;
				else vel.z = 0;
				return;
			}
			copyVec3(pos, this.#sweepCandidate);
			remaining -= step;
		}
	}

	#stepUpVel: Vec3 | null = null;
	readonly #onStepUp = (_steppedPos: Vec3): void => {
		if (this.#stepUpVel !== null) this.#stepUpVel.y = 0;
		this.lastStepUpTime = this.now;

		if (this.isMounted || this.isFlying) return;

		const blockX = Math.floor(_steppedPos.x);
		const blockZ = Math.floor(_steppedPos.z);
		const feetBlockY = Math.floor(_steppedPos.y - this.colliderHalfHeight);
		for (let d = 0; d <= 2; d++) {
			const steppedId = getBlockByWorldCoords(blockX, feetBlockY - d, blockZ);
			if (steppedId === BlockType.Water || isCollidableBlock(steppedId)) {
				if (playFootstep(steppedId, 0.7)) this.onAudibleStep?.();
				return;
			}
		}
	};

	#attemptStepUp(
		pos: Vec3,
		vel: Vec3,
		collider: VoxelAabbCollider,
		axis: Axis.X | Axis.Z,
		delta: number,
	): boolean {
		this.#stepUpVel = vel;
		return voxelStepUp(
			collider,
			pos,
			axis,
			delta,
			this.stepUpHeight,
			this.#onStepUp,
		);
	}

	#moveAxis(
		pos: Vec3,
		vel: Vec3,
		collider: VoxelAabbCollider,
		input: Vec3,
		axis: Axis,
		delta: number,
	): void {
		if (
			axis !== Axis.Y &&
			this.voxelIsGrounded &&
			Math.abs(delta) > 1e-6 &&
			(input.x !== 0 || input.z !== 0) &&
			this.now - this.lastStepUpTime > this.stepUpCooldownMs
		) {
			const savedX = pos.x,
				savedY = pos.y,
				savedZ = pos.z;
			if (
				this.#attemptStepUp(pos, vel, collider, axis as Axis.X | Axis.Z, delta)
			)
				return;
			setVec3(pos, savedX, savedY, savedZ);
		}
		this.#sweepAxis(pos, vel, collider, axis, delta);
	}

	#checkGrounded(pos: Vec3, collider: VoxelAabbCollider): boolean {
		const footY = pos.y - this.colliderHalfHeight;
		const p = this.#tmpProbe;
		setVec3(p, pos.x, footY - this.footProbeHalfHeight, pos.z);
		const extents = setVec3(
			this.#tmpV,
			this.footProbeHalfWidth,
			this.footProbeHalfHeight,
			this.footProbeHalfWidth,
		);
		return collider.overlapsBox(p, extents);
	}

	#checkWallContactInto(pos: Vec3, collider: VoxelAabbCollider): void {
		this.#wallContact = false;
		const cy = pos.y;
		const hx = this.colliderHalfWidth + 0.06;
		const hz = this.colliderHalfWidth + 0.06;
		const hy = this.wallProbeHalfHeight;
		const p = this.#tmpProbe;
		const extents = setVec3(this.#tmpV, hx, hy, hz);

		setVec3(p, pos.x + this.colliderHalfWidth + 0.04, cy, pos.z);
		const v1 = collider.firstSolidVoxelScratch(p, extents);
		if (v1 && this.#isClimbableWall(v1)) {
			this.#wallContact = true;
			return;
		}
		setVec3(p, pos.x - this.colliderHalfWidth - 0.04, cy, pos.z);
		const v2 = collider.firstSolidVoxelScratch(p, extents);
		if (v2 && this.#isClimbableWall(v2)) {
			this.#wallContact = true;
			return;
		}
		setVec3(p, pos.x, cy, pos.z + this.colliderHalfWidth + 0.04);
		const v3 = collider.firstSolidVoxelScratch(p, extents);
		if (v3 && this.#isClimbableWall(v3)) {
			this.#wallContact = true;
			return;
		}
		setVec3(p, pos.x, cy, pos.z - this.colliderHalfWidth - 0.04);
		const v4 = collider.firstSolidVoxelScratch(p, extents);
		if (v4 && this.#isClimbableWall(v4)) {
			this.#wallContact = true;
		}
	}

	#isClimbableWall(v: { x: number; y: number; z: number }): boolean {
		let aboveCollidable: boolean;
		let belowCollidable: boolean;
		if (this.isOnBoat()) {
			const chunk = this.#collisionBoat!.boatChunk!;
			const above = chunk.getBlockLocal(v.x, v.y + 1, v.z) & 0x3ff;
			const below = chunk.getBlockLocal(v.x, v.y - 1, v.z) & 0x3ff;
			aboveCollidable = isCollidableBlock(above);
			belowCollidable = isCollidableBlock(below);
		} else {
			getBlockAndStateByWorldCoordsInto(v.x, v.y + 1, v.z, _climbAbove);
			aboveCollidable = isCollidableBlock(_climbAbove.blockId);
			getBlockAndStateByWorldCoordsInto(v.x, v.y - 1, v.z, _climbBelow);
			belowCollidable = isCollidableBlock(_climbBelow.blockId);
		}
		return aboveCollidable || !belowCollidable;
	}

	#hasGroundBelowFeet(
		pos: Vec3,
		collider: VoxelAabbCollider,
		dist: number,
	): boolean {
		const feetY = pos.y - this.colliderHalfHeight;
		setVec3(this.#tmpProbe, pos.x, feetY - dist * 0.5, pos.z);
		const h = setVec3(
			this.#tmpV,
			this.colliderHalfWidth,
			dist * 0.5,
			this.colliderHalfWidth,
		);
		return collider.overlapsBox(this.#tmpProbe, h);
	}

	#isInsideBoatObb(boat: CustomBoat): boolean {
		const local = boat.worldToBoatChunkLocalPoint(
			this.voxelPosition,
			_scratchC,
		);
		if (!local) return false;
		const he = boat.collisionHalfExtents;
		if (!he) return false;

		const xzMargin = 0.2;
		const yBelowMargin = 0.9;
		const yAboveMargin = 0.35;

		return (
			Math.abs(local.x) <= he.x + xzMargin &&
			Math.abs(local.z) <= he.z + xzMargin &&
			local.y >= -he.y - yBelowMargin &&
			local.y <= he.y + yAboveMargin
		);
	}

	private integrateVoxelMovementStep(deltaTime: number): void {
		this.#flushToWorld();
		this.#applyBoatMotion();
		this.#updateSupportBoat();
		this.#syncBoatMode();

		const nowOnBoat = this.isOnBoat();
		const activePos = nowOnBoat ? this.#boatLocalPos : this.voxelPosition;
		const activeVel = nowOnBoat ? this.#boatLocalVel : this.voxelVelocity;
		const activeCol = nowOnBoat ? this.boatVoxelCollider : this.voxelCollider;
		const activeBoatYaw = nowOnBoat ? this.#collisionBoat!.boatYaw : null;
		const stepStartY = activePos.y;

		this.voxelIsGrounded = this.#checkGrounded(activePos, activeCol);

		const isInLiquid = this.frameIsInLiquid;

		const jumpPressed = this.isJumpHeld && !this.prevJumpHeld;
		this.prevJumpHeld = this.isJumpHeld;
		if (jumpPressed && !this.voxelIsGrounded && !isInLiquid)
			this.lastJumpPressMs = this.now;

		this.#wallContact = false;
		if (!isInLiquid && (!this.voxelIsGrounded || this.isClimbing)) {
			this.#checkWallContactInto(activePos, activeCol);
		}

		const nearGroundBelow =
			!isInLiquid &&
			!this.voxelIsGrounded &&
			(this.isClimbing || this.#wallContact) &&
			this.#hasGroundBelowFeet(activePos, activeCol, this.climbGroundMaxDist);

		let latchedThisStep = false;
		if (this.isClimbing) {
			if (!this.#wallContact || this.voxelIsGrounded || nearGroundBelow)
				this.#isClimbing = false;
		} else if (
			this.#wallContact &&
			!this.voxelIsGrounded &&
			!nearGroundBelow &&
			this.now - this.lastJumpPressMs <= this.climbLatchWindowMs
		) {
			this.#isClimbing = true;
			latchedThisStep = jumpPressed;
		}

		const speed = this.#playerStats.attributes.apply(
			"moveSpeed",
			isInLiquid
				? this.swimSpeed
				: this.voxelIsGrounded
					? this.onGroundSpeed
					: this.inAirSpeed,
		);

		const input = this.inputDirection;

		const desired = this.#tmpDesiredH;
		this.#getDesiredVelocity(speed, activeBoatYaw, desired);

		if (
			this.isSprinting &&
			!isInLiquid &&
			this.voxelIsGrounded &&
			(input.x !== 0 || input.z !== 0)
		) {
			scaleVec3InPlace(desired, this.sprintMultiplier);
		}

		if (this.#controls.isSneaking && this.voxelIsGrounded) {
			scaleVec3InPlace(desired, this.sneakMultiplier);
		}

		const curH = this.#tmpCurH;
		setVec3(curH, activeVel.x, 0, activeVel.z);
		const tgtH = desired;
		tgtH.y = 0;

		const accel = isInLiquid
			? this.swimAcceleration
			: this.voxelIsGrounded
				? this.accelRateGround
				: this.accelRateGround * 0.5;

		const nextH = this.accelerateInto(
			curH,
			tgtH,
			accel,
			deltaTime,
			this.#tmpNextH,
		);
		activeVel.x = nextH.x;
		activeVel.z = nextH.z;

		if (!isInLiquid && this.voxelIsGrounded && input.x === 0 && input.z === 0) {
			activeVel.x *= this.deceleration;
			activeVel.z *= this.deceleration;
		}

		if (isInLiquid) {
			const wantsRise = this.isJumpHeld || this.wantJump > 0;
			const tgtV = wantsRise ? this.swimRiseSpeed : this.swimSinkSpeed;
			const dv = tgtV - activeVel.y;
			const maxDv = this.swimVerticalAcceleration * deltaTime;
			activeVel.y += Math.max(-maxDv, Math.min(dv, maxDv));
			activeVel.y *= this.swimHorizontalDrag;
			activeVel.x *= this.swimHorizontalDrag;
			activeVel.z *= this.swimHorizontalDrag;
			this.wantJump = 0;
		} else {
			if (this.wantJump > 0 && this.voxelIsGrounded) {
				this.wantJump--;
				const canJump = this.#playerStats.consumeStamina(this.jumpStaminaCost);
				if (this.#playerStats.gamemode === Gamemodes.Creative || canJump) {
					activeVel.y = Math.max(this.#currentJumpImpulse(), activeVel.y);
					this.voxelIsGrounded = false;
				}
			} else if (jumpPressed && this.isClimbing && !latchedThisStep) {
				const canJump = this.#playerStats.consumeStamina(this.jumpStaminaCost);
				if (canJump || this.#playerStats.gamemode === Gamemodes.Creative) {
					activeVel.y = Math.max(this.#currentJumpImpulse(), activeVel.y);
				}
			}
			activeVel.y += this.#characterGravity.y * deltaTime;

			if (this.isClimbing) {
				const downCap = this.#controls.isSneaking
					? this.climbDownSneakSpeed
					: this.noStaminaSlideSpeed;
				if (activeVel.y < -downCap) activeVel.y = -downCap;
				if (input.x === 0) activeVel.x *= 0.98;
				if (input.z === 0) activeVel.z *= 0.98;
			}
		}

		this.#moveAxis(
			activePos,
			activeVel,
			activeCol,
			input,
			Axis.X,
			activeVel.x * deltaTime,
		);
		this.#moveAxis(
			activePos,
			activeVel,
			activeCol,
			input,
			Axis.Y,
			activeVel.y * deltaTime,
		);
		this.#moveAxis(
			activePos,
			activeVel,
			activeCol,
			input,
			Axis.Z,
			activeVel.z * deltaTime,
		);

		if (
			!nowOnBoat &&
			!isInLiquid &&
			!this.isFlying &&
			this.mount === null &&
			!this.isClimbing &&
			this.voxelIsGrounded &&
			beltDisplacementAtWorld(
				activePos.x,
				activePos.y - this.colliderHalfHeight,
				activePos.z,
				deltaTime,
				(x, y, z) => getBlockByWorldCoords(x, y, z),
				this.#beltCarry,
			)
		) {
			if (this.#beltCarry.x !== 0) {
				this.#sweepAxis(
					activePos,
					activeVel,
					activeCol,
					Axis.X,
					this.#beltCarry.x,
				);
			}
			if (this.#beltCarry.z !== 0) {
				this.#sweepAxis(
					activePos,
					activeVel,
					activeCol,
					Axis.Z,
					this.#beltCarry.z,
				);
			}
		}

		this.voxelIsGrounded = this.#checkGrounded(activePos, activeCol);

		{
			const isCreative = this.#playerStats.gamemode === Gamemodes.Creative;
			const shouldResetFall =
				isInLiquid ||
				this.isFlying ||
				this.#isClimbing ||
				nowOnBoat ||
				this.mount !== null;
			if (shouldResetFall) {
				this.#fallStartY = Number.NaN;
			} else if (this.voxelIsGrounded) {
				if (!Number.isNaN(this.#fallStartY)) {
					const fallDistance = this.#fallStartY - activePos.y;
					if (fallDistance > 0.5) {
						playLandingDust(
							activePos.x,
							activePos.y - this.colliderHalfHeight,
							activePos.z,
							fallDistance,
						);
						const landX = Math.floor(activePos.x);
						const landZ = Math.floor(activePos.z);
						const feetBlockY = Math.floor(
							activePos.y - this.colliderHalfHeight,
						);
						for (let d = 0; d <= 2; d++) {
							const landId = getBlockByWorldCoords(
								landX,
								feetBlockY - d,
								landZ,
							);
							if (landId === BlockType.Water || isCollidableBlock(landId)) {
								playLand(landId, fallDistance);
								break;
							}
						}
					}
					if (fallDistance > FALL_DAMAGE_THRESHOLD && !isCreative) {
						this.#playerStats.takeDamage(
							(fallDistance - FALL_DAMAGE_THRESHOLD) * FALL_DAMAGE_PER_BLOCK,
						);
					}
					this.#fallStartY = Number.NaN;
				}
			} else if (Number.isNaN(this.#fallStartY)) {
				this.#fallStartY = stepStartY;
			}
		}

		if (this.isOnBoat()) {
			this.#flushToWorld();
			this.#collisionBoat?.worldToBoatChunkLocalPoint(
				this.voxelPosition,
				this.#boatSupportLocal,
			);
			if (this.#collisionBoat) {
				this.#toWorld(
					this.#boatLocalVel,
					this.#collisionBoat.boatYaw,
					this.voxelVelocity,
				);
			}
		}

		this.#characterController.setPosition(this.voxelPosition);
		this.#characterController.setVelocity(this.#zeroVelocity);
	}

	public updateCameraAndVisuals(deltaMs?: number): void {
		Quaternion.FromEulerAnglesToRef(
			0,
			this.#camera.cameraYaw,
			0,
			this.#characterOrientation,
		);
		this.#camera.moveWithPlayer(
			this.getPositionInternal(),
			deltaMs !== undefined ? deltaMs / 1000 : undefined,
		);
		this.#displayCapsule.position.copyFrom(this.getPositionInternal());
		this.#syncDisplayLight(
			this.voxelPosition.x,
			this.voxelPosition.y,
			this.voxelPosition.z,
		);
		{
			const v = this.velocity;
			const hSpeed = Math.sqrt(v.x * v.x + v.z * v.z);
			const dt = (deltaMs ?? 16.6) / 1000;
			this.#displayWalkPhase += hSpeed * dt * WALK_STRIDE_FACTOR;
			const targetAmp = Math.min(1, hSpeed / WALK_REF_SPEED);
			this.#displayWalkAmp +=
				(targetAmp - this.#displayWalkAmp) * Math.min(1, dt * 10);
			const mat = this.#displayMat;
			if (mat) {
				setRigWalk(mat, this.#displayWalkPhase, this.#displayWalkAmp);
				setRigHeadPitch(mat, this.#camera.cameraPitch);
			}
		}
		const rq = this.#displayCapsule.rotationQuaternion;
		rq.set(
			this.#characterOrientation.x,
			this.#characterOrientation.y,
			this.#characterOrientation.z,
			this.#characterOrientation.w,
		);
	}

	public update(deltaTimeMs: number): void {
		const deltaTimeSeconds = deltaTimeMs / 1000;
		if (this.isJumpHeld) this.wantJump = Math.max(this.wantJump, 1);

		if (this.#movementLocked) {
			if (this.#lockedPosition) {
				copyVec3(this.voxelPosition, this.#lockedPosition);
				this.#characterController.setPosition(this.#lockedPosition);
			}
			setVec3(this.voxelVelocity, 0, 0, 0);
			this.#characterController.setVelocity(this.#zeroVelocity);
			this.voxelCollider.syncDebugMesh(this.voxelPosition);
			this.#fallStartY = Number.NaN;
			this.#isClimbing = false;
			this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
			this.prevJumpHeld = this.isJumpHeld;
			return;
		}

		const isSneaking = this.#controls.isSneaking;
		if (isSneaking !== this.#previousSneaking) {
			this.#previousSneaking = isSneaking;
			const newHalfHeight = isSneaking
				? this.crouchHalfHeight
				: this.standingHalfHeight;
			const deltaY = newHalfHeight - this.colliderHalfHeight;
			let canChange = true;

			if (!isSneaking && deltaY > 0) {
				setVec3(
					this.#tmpProbe,
					this.voxelPosition.x,
					this.voxelPosition.y + this.colliderHalfHeight + deltaY,
					this.voxelPosition.z,
				);
				setVec3(
					this.#tmpV,
					this.colliderHalfWidth,
					deltaY,
					this.colliderHalfWidth,
				);
				if (this.voxelCollider.overlapsBox(this.#tmpProbe, this.#tmpV)) {
					this.#previousSneaking = true;
					canChange = false;
				}
			}

			if (canChange) {
				this.colliderHalfHeight = newHalfHeight;
				setVec3(
					this.#tmpHalfExtents,
					this.colliderHalfWidth,
					newHalfHeight,
					this.colliderHalfWidth,
				);
				this.voxelCollider.HalfExtents = this.#tmpHalfExtents;
				this.boatVoxelCollider.HalfExtents = this.#tmpHalfExtents;
				this.#displayCapsule.scaling.y =
					newHalfHeight / this.standingHalfHeight;
				this.voxelPosition.y += deltaY;
				this.#characterController.setPosition(this.voxelPosition);
			}
		}

		const mount = this.mount;
		if (mount) {
			mount.update();
			copyVec3(this.voxelPosition, this.#characterController.getPosition());
			setVec3(this.voxelVelocity, 0, 0, 0);
			this.#fallStartY = Number.NaN;
			this.#isClimbing = false;
			this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
			this.prevJumpHeld = this.isJumpHeld;
		} else {
			if (this.isFlying) {
				const dv = this.calculateFlyingVelocity(deltaTimeSeconds);
				this.setVelocityInternal(dv);
				scaleVec3ToRef(dv, deltaTimeSeconds, _scratchB);
				addVec3InPlace(this.voxelPosition, _scratchB);
				this.#characterController.setPosition(this.voxelPosition);
				this.#characterController.setVelocity(this.#zeroVelocity);
				this.voxelCollider.syncDebugMesh(this.voxelPosition);
				this.#fallStartY = Number.NaN;
				this.#isClimbing = false;
				this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
				this.prevJumpHeld = this.isJumpHeld;
				return;
			}
			this.integrateMovement(deltaTimeSeconds);
		}

		this.voxelCollider.syncDebugMesh(this.voxelPosition);
	}

	public lockMovementAtCurrentPosition(): void {
		const cur = this.getPositionInternal();
		this.#lockedPosition = vec3(cur.x, cur.y, cur.z);
		this.#movementLocked = true;
		copyVec3(this.voxelPosition, this.#lockedPosition);
		this.#characterController.setPosition(this.#lockedPosition);
		this.#characterController.setVelocity(this.#zeroVelocity);
		this.#camera.snapToPlayer(this.#lockedPosition);
		this.#displayCapsule.position.copyFrom(this.#lockedPosition);
		this.#syncDisplayLight(
			this.#lockedPosition.x,
			this.#lockedPosition.y,
			this.#lockedPosition.z,
		);
		this.voxelCollider.syncDebugMesh(this.voxelPosition);
		this.#fallStartY = Number.NaN;
	}

	public unlockMovement(): void {
		this.#movementLocked = false;
		this.#lockedPosition = null;
		setVec3(this.voxelVelocity, 0, 0, 0);
		this.#characterController.setVelocity(this.#zeroVelocity);
		this.#fallStartY = Number.NaN;
		this.#isClimbing = false;
		this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
		this.prevJumpHeld = this.isJumpHeld;
	}

	public getSavedPosition(): Vec3 {
		const p = this.getPositionInternal();
		return vec3(p.x, p.y, p.z);
	}

	public restoreSavedPosition(position: unknown): boolean {
		if (!this.isValidSavedPosition(position)) return false;
		const p = vec3(
			position.x,
			position.y < -1000 ? 32 : position.y,
			position.z,
		);
		copyVec3(this.voxelPosition, p);
		setVec3(this.voxelVelocity, 0, 0, 0);
		this.#fallStartY = Number.NaN;
		this.#isClimbing = false;
		this.lastJumpPressMs = Number.NEGATIVE_INFINITY;
		this.prevJumpHeld = this.isJumpHeld;
		this.#characterController.setPosition(p);
		if (this.#movementLocked) this.#lockedPosition = vec3(p.x, p.y, p.z);
		this.#camera.snapToPlayer(p);
		this.#displayCapsule.position.copyFrom(p);
		this.#syncDisplayLight(p.x, p.y, p.z);
		this.voxelCollider.syncDebugMesh(this.voxelPosition);
		const view = position as { yaw?: unknown; pitch?: unknown };
		if (
			typeof view.yaw === "number" &&
			Number.isFinite(view.yaw) &&
			typeof view.pitch === "number" &&
			Number.isFinite(view.pitch)
		) {
			this.#camera.cameraYaw = (view.yaw * Math.PI) / 180;
			this.#camera.cameraPitch = (-view.pitch * Math.PI) / 180;
		}
		this.#savedPositionRestored = true;
		return true;
	}

	public hasRestoredSavedPosition(): boolean {
		return this.#savedPositionRestored;
	}

	public getSavedViewState(): {
		x: number;
		y: number;
		z: number;
		yaw: number;
		pitch: number;
	} {
		const p = this.getPositionInternal();
		return {
			x: p.x,
			y: p.y,
			z: p.z,
			yaw: (this.#camera.cameraYaw * 180) / Math.PI,
			pitch: (-this.#camera.cameraPitch * 180) / Math.PI,
		};
	}

	private initializeCharacter(): void {
		this.#displayCapsule = this.createCharacterMesh();
		const start = vec3(0, 165, 0);
		this.#characterController = new SimpleCharacterController(start);
		copyVec3(this.voxelPosition, start);
		setVec3(this.voxelVelocity, 0, 0, 0);
		this.voxelCollider.syncDebugMesh(this.voxelPosition);
		this.#camera.target = start;
	}

	private createCharacterMesh(): Mesh {
		const body = createPlayerRigMesh(
			this.#engine,
			"playerDisplayRig",
			"center",
		);
		const mat = createRigShaderMaterial("playerDisplayRigMat");
		body.material = mat;
		body.pickable = false;
		setMeshVisible(body, false);
		addToScene(this.scene, body);
		this.#displayMat = mat;
		applyRigSkin(this.#engine, mat);
		return body;
	}

	#syncDisplayLight(x: number, y: number, z: number): void {
		const mat = this.#displayMat;
		if (!mat) return;
		const ly = y + PLAYER_LIGHT_SAMPLE_Y_OFFSET;
		const lx = Math.floor(x);
		const lz = Math.floor(z);
		const wetness = WorldEnvironment.instance?.effectiveWetness ?? 0;
		if (
			lx === this.#displayLightX &&
			Math.floor(ly) === this.#displayLightY &&
			lz === this.#displayLightZ &&
			wetness === this.#displayLightWetness
		) {
			return;
		}
		this.#displayLightX = lx;
		this.#displayLightY = Math.floor(ly);
		this.#displayLightZ = lz;
		this.#displayLightWetness = wetness;
		setRigLightColor(
			mat,
			packedLightToLightColor(getLightByWorldCoords(x, ly, z), wetness),
		);
	}

	private integrateMovement(deltaTime: number): void {
		this.integrateVoxelMovement(deltaTime);
	}

	private integrateVoxelMovement(deltaTime: number): void {
		this.now = performance.now();
		this.frameIsInLiquid = this.isInLiquid();
		if (deltaTime <= 1 / 60) {
			this.integrateVoxelMovementStep(deltaTime);
			return;
		}
		const sub = Math.min(4, Math.ceil(deltaTime / (1 / 120)));
		const dt = deltaTime / sub;
		for (let i = 0; i < sub; i++) this.integrateVoxelMovementStep(dt);
	}

	private calculateFlyingVelocity(deltaTime: number): Vec3 {
		const dv = this.#tmpDv;
		scaleVec3ToRef(this.inputDirection, this.onGroundSpeed * 112.5, dv);
		const q = this.#characterOrientation;
		_rotateVec3ByQuat(dv.x, dv.y, dv.z, q.x, q.y, q.z, q.w, dv);

		if (this.wantJump > 0) {
			const spd = this.onGroundSpeed * 112.5;
			dv.x += this.#upX * spd;
			dv.y += this.#upY * spd;
			dv.z += this.#upZ * spd;
		}
		if (this.#controls.isSneaking) {
			const spd = this.onGroundSpeed * 112.5;
			dv.x -= this.#upX * spd;
			dv.y -= this.#upY * spd;
			dv.z -= this.#upZ * spd;
			scaleVec3InPlace(dv, this.sneakMultiplier);
		}

		const cur = this.velocity;
		if (lengthSqVec3(dv) < 0.01) {
			return scaleVec3ToRef(cur, this.deceleration, this.#tmpV);
		}
		return this.accelerateInto(
			cur,
			dv,
			this.accelRateGround,
			deltaTime,
			this.#tmpV,
		);
	}

	private accelerateInto(
		cur: Vec3,
		tgt: Vec3,
		maxA: number,
		dt: number,
		out: Vec3,
	): Vec3 {
		const dx = tgt.x - cur.x;
		const dy = tgt.y - cur.y;
		const dz = tgt.z - cur.z;
		const lenSq = dx * dx + dy * dy + dz * dz;
		if (lenSq < 0.01) {
			copyVec3(out, cur);
			return out;
		}
		const len = Math.sqrt(lenSq);
		const scale = Math.min(len, maxA * dt) / len;
		return setVec3(
			out,
			cur.x + dx * scale,
			cur.y + dy * scale,
			cur.z + dz * scale,
		);
	}

	private isInLiquid(): boolean {
		const pos = this.voxelPosition;
		const y = pos.y;
		return (
			isLiquidBlockId(getBlockByWorldCoords(pos.x, y, pos.z)) ||
			isLiquidBlockId(getBlockByWorldCoords(pos.x, y + 1, pos.z)) ||
			isLiquidBlockId(getBlockByWorldCoords(pos.x, y - 1, pos.z))
		);
	}

	private isValidSavedPosition(p: unknown): p is Vec3 {
		if (!p || typeof p !== "object") return false;
		const c = p as Partial<Vec3>;
		return Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z);
	}

	private getPositionInternal(): Vec3 {
		return this.voxelPosition;
	}

	private setVelocityInternal(v: Vec3): void {
		copyVec3(this.voxelVelocity, v);
	}

	public addExplosionImpulse(x: number, y: number, z: number): void {
		this.voxelVelocity.x += x;
		this.voxelVelocity.y += y;
		this.voxelVelocity.z += z;
	}

	public get velocity(): Vec3 {
		return this.voxelVelocity;
	}
}
