import { onBeforeRender, type SceneContext, type Vec3 } from "@/code/Engine";
import { getIsPaused } from "@/code/Lib/GameRuntimeState";
import { setVec3, vec3Zero } from "@/code/Lib/Math";
import { Map1 } from "@/code/Maps/Map1";
import { playMobDamage, playMobFire } from "@/code/Maps/PlayParticles";
import type { Player } from "@/code/Player/Player";
import {
	getBlockByWorldCoords,
	registerChunkBoundEntity,
	resolveBlockAtWorldCoordsInto,
	unregisterChunkBoundEntity,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	_voxelResolveScratch,
	Axis,
	createVoxelColliderBlockSampler,
	UNLOADED_SOLID_RESOLVE,
	VoxelAabbCollider,
	voxelStepUp,
} from "@/code/World/Collision/VoxelAabbCollider";
import type { SavedChunkEntityData } from "@/code/World/Core/WorldStorage";
import { getShapeForBlockId } from "@/code/World/Shape/BlockShapes";
import {
	computeFenceNeighborMask,
	getFenceDynamicShape,
	isFenceBlockId,
} from "@/code/World/Shape/FenceConnect";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import type { Mob } from "./Mob";

const STEP_SIZE = 0.2;
const EPSILON = 0.001;

export class MobTickSet<
	T extends { readonly isDisposed: boolean; dispose(): void },
> {
	#live = new Set<T>();
	#pending: T[] = [];
	#observedScene: SceneContext | null = null;

	constructor(private readonly tickAll: (deltaMs: number) => void) {}

	stage(mob: T): void {
		this.#pending.push(mob);
		this.ensureObserver();
	}

	remove(mob: T): void {
		this.#live.delete(mob);
	}

	drain(): void {
		const pending = this.#pending;

		if (pending.length === 0) {
			return;
		}

		for (const mob of pending) {
			if (!mob.isDisposed) {
				this.#live.add(mob);
			}
		}

		pending.length = 0;
	}

	disposeAll(): void {
		for (const mob of this.#pending) {
			mob.dispose();
		}

		this.#pending.length = 0;

		for (const mob of this.#live) {
			mob.dispose();
		}
	}

	ensureObserver(): void {
		if (this.#observedScene === Map1.mainScene) {
			return;
		}

		this.#observedScene = Map1.mainScene;

		const tickAll = this.tickAll;

		onBeforeRender(Map1.mainScene, (deltaMs: number) => {
			if (deltaMs <= 0 || getIsPaused()) return;
			tickAll(deltaMs);
		});
	}

	[Symbol.iterator](): IterableIterator<T> {
		return this.#live.values();
	}
}

export abstract class BaseMob implements Mob {
	abstract readonly mobType: string;
	readonly CHUNK_ENTITY_TYPE: string = "";

	countsTowardMobCap = true;

	#hp: number;
	#maxHp: number;
	#scene: SceneContext;
	#isDisposed = false;
	#fireParticleTimer = 0;
	#chunkBindingHandle?: symbol;

	protected bodyPosition = vec3Zero();
	protected bodyVelocity = vec3Zero();
	protected bodyCollider: VoxelAabbCollider;
	protected hitExtents: Vec3;
	protected facingAngle = 0;
	protected walkPhase = 0;
	protected prevX = Number.NaN;
	protected prevZ = Number.NaN;
	protected fallStartY = Number.NaN;
	protected halfHeight: number;
	protected feetHeight: number;
	protected wanderSpeed: number;
	protected playerPosition: Vec3 | null = null;

	protected tmpProbe = vec3Zero();
	protected tmpGroundExtents = vec3Zero();
	protected tmpFallNudge = vec3Zero();

	abstract getWanderSpeed(): number;
	abstract onDeath(): void;
	protected abstract syncToInstances(): void;
	abstract configureChunkLoader(scene: SceneContext): void;
	protected abstract stageForTick(): void;
	protected abstract unstageFromTick(): void;

	protected constructor(
		hp: number,
		scene: SceneContext,
		halfSize: Vec3,
		feetHeight?: number,
	) {
		this.#hp = hp;
		this.#maxHp = hp;
		this.#scene = scene;
		this.hitExtents = { x: halfSize.x, y: halfSize.y, z: halfSize.z };
		this.halfHeight = halfSize.y;
		this.feetHeight = feetHeight ?? halfSize.y;
		this.wanderSpeed = this.getWanderSpeed();

		this.bodyCollider = new VoxelAabbCollider(
			halfSize,
			createVoxelColliderBlockSampler(
				(wx, wy, wz) => {
					resolveBlockAtWorldCoordsInto(wx, wy, wz, _voxelResolveScratch);
					if (_voxelResolveScratch.unloaded) return UNLOADED_SOLID_RESOLVE;
					if (!isCollidableBlock(_voxelResolveScratch.blockId)) return null;

					return _voxelResolveScratch;
				},
				{
					getFenceDynamicShape,
					getShapeForBlockId,
					isFenceBlockId,
					computeFenceNeighborMask,
				},
			),
			EPSILON,
		);
	}

	protected setPosition(x: number, y: number, z: number): void {
		setVec3(this.bodyPosition, x, y, z);
	}

	get facingYaw(): number {
		return this.facingAngle;
	}

	get hitHalfExtents(): Vec3 {
		return this.hitExtents;
	}

	protected finalizeRegistration(): void {
		this.configureChunkLoader(this.#scene);

		this.#chunkBindingHandle = registerChunkBoundEntity({
			getWorldPosition: () => this.bodyPosition,
			unload: () => this.dispose(),
			isAlive: () => !this.#isDisposed,
			serializeForChunkReload: () => this.serializeForChunkReload(),
		});

		this.stageForTick();
	}

	get position(): Vec3 {
		return this.bodyPosition;
	}

	get hp(): number {
		return this.#hp;
	}

	set hp(value: number) {
		this.#hp = Math.max(0, Math.min(value, this.#maxHp));
	}

	get maxHp(): number {
		return this.#maxHp;
	}

	setPlayerPosition(pos: Vec3): void {
		this.playerPosition = pos;
	}

	takeDamage(amount: number, impactPosition?: Vec3): void {
		this.#hp -= amount;

		const bloodPosition = impactPosition ?? this.bodyPosition;
		playMobDamage(bloodPosition.x, bloodPosition.y, bloodPosition.z, amount);

		if (this.#hp <= 0) {
			this.#hp = 0;
			this.onDeath();
			this.dispose();
			return;
		}

		this.onDamaged();
	}

	protected onDamaged(): void {}

	protected triggerPanic(_duration: number): void {}

	protected applySilentDamage(amount: number): boolean {
		this.#hp -= amount;

		if (this.#hp <= 0) {
			this.#hp = 0;
			this.dispose();
			return true;
		}

		return false;
	}

	serializeForChunkReload(): SavedChunkEntityData | null {
		if (this.#isDisposed || !this.persistsToChunk()) {
			return null;
		}

		const pos = this.bodyPosition;
		const extra = this.getExtraPayload();

		return {
			type: this.CHUNK_ENTITY_TYPE,
			payload: {
				position: { x: pos.x, y: pos.y, z: pos.z },
				hp: this.#hp,
				...extra,
			},
		};
	}

	protected persistsToChunk(): boolean {
		return true;
	}

	protected getExtraPayload(): Record<string, unknown> {
		return {};
	}

	use(_player: Player): void {
	}

	dispose(): void {
		if (this.#isDisposed) return;

		this.#isDisposed = true;

		unregisterChunkBoundEntity(this.#chunkBindingHandle);
		this.#chunkBindingHandle = undefined;

		this.unstageFromTick();
		Map1.mobRegistry?.removeMob(this);

		this.bodyCollider.dispose();
		this.playerPosition = null;
	}

	get isDisposed(): boolean {
		return this.#isDisposed;
	}

	protected tickFireAndLava(dt: number): boolean {
		if (dt <= 0 || this.#isDisposed) return this.#isDisposed;
		this.#fireParticleTimer -= dt;

		const pos = this.bodyPosition;
		const x = Math.floor(pos.x);
		const z = Math.floor(pos.z);
		const feetY = Math.floor(pos.y - this.feetHeight + 0.05);
		const centerY = Math.floor(pos.y);
		const headY = Math.floor(pos.y + this.halfHeight - 0.05);

		let inWater = false;
		let inLava = false;
		let inFire = false;

		const feetBlock = getBlockByWorldCoords(x, feetY, z);
		const centerBlock = getBlockByWorldCoords(x, centerY, z);
		const headBlock = getBlockByWorldCoords(x, headY, z);
		inWater =
			feetBlock === BlockType.Water ||
			centerBlock === BlockType.Water ||
			headBlock === BlockType.Water;
		inLava =
			feetBlock === BlockType.Lava ||
			centerBlock === BlockType.Lava ||
			headBlock === BlockType.Lava;
		inFire =
			feetBlock === BlockType.Fire ||
			centerBlock === BlockType.Fire ||
			headBlock === BlockType.Fire;

		if (inWater || (!inLava && !inFire)) {
			this.#fireParticleTimer = 0;
			return false;
		}

		if (this.#fireParticleTimer <= 0) {
			playMobFire(pos.x, pos.y, pos.z, this.halfHeight * 2);
			this.#fireParticleTimer = 0.12;
		}

		this.takeDamage((inLava ? 4 : 2) * dt);
		return this.#isDisposed;
	}

	protected commitTick(dt: number): boolean {
		if (this.tickFireAndLava(dt)) return true;
		Map1.mobRegistry?.updateMobPosition(this);
		this.syncToInstances();
		return false;
	}

	protected moveAxis(
		pos: Vec3,
		axis: Axis,
		delta: number,
		canStepUp: boolean,
	): void {
		if (
			axis !== Axis.Y &&
			canStepUp &&
			(this.bodyVelocity.x !== 0 || this.bodyVelocity.z !== 0)
		) {
			const savedX = pos.x;
			const savedY = pos.y;
			const savedZ = pos.z;

			if (this.attemptStepUp(pos, axis, delta)) return;

			setVec3(pos, savedX, savedY, savedZ);
		}

		this.bodyCollider.moveAxis(pos, this.bodyVelocity, axis, delta, STEP_SIZE);
	}

	protected readonly onStepUp = (): void => {
		this.bodyVelocity.y = 0;
	};

	protected attemptStepUp(
		pos: Vec3,
		axis: Axis.X | Axis.Z,
		delta: number,
	): boolean {
		return voxelStepUp(this.bodyCollider, pos, axis, delta, 1.0, this.onStepUp);
	}

	protected isGrounded(pos: Vec3): boolean {
		const cx = Math.floor(pos.x);
		const cy = Math.floor(pos.y - this.feetHeight - 0.02);
		const cz = Math.floor(pos.z);
		if (!isCollidableBlock(getBlockByWorldCoords(cx, cy, cz))) return false;
		const probe = this.tmpProbe;
		const footY = pos.y - this.feetHeight;
		probe.x = pos.x;
		probe.y = footY - 0.04;
		probe.z = pos.z;
		const ext = this.tmpGroundExtents;
		setVec3(ext, this.hitExtents.x * 0.7, 0.04, this.hitExtents.z * 0.7);
		return this.bodyCollider.overlapsBox(probe, ext);
	}

	protected hasCentralSupport(pos: Vec3, yOffset = 0.05): boolean {
		return isCollidableBlock(
			getBlockByWorldCoords(
				Math.floor(pos.x),
				Math.floor(pos.y - this.feetHeight - yOffset),
				Math.floor(pos.z),
			),
		);
	}
}
