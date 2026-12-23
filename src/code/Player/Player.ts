import type {
	EngineContext,
	Mesh,
	SceneContext,
	ShaderMaterial,
	Vec3,
} from "@/code/Engine";
import { addToScene, setMeshVisible } from "@/code/Engine";
import { CustomBoat } from "@/code/Entities/Boats/CustomBoat";
import { interactWithGlyph } from "@/code/Entities/Maya/MayaTempleGlyphs";
import { activeWorldSeedAsInt } from "@/code/Entities/Maya/TempleLootTable";
import { type IMountableUser, Mount } from "@/code/Entities/Mount/Mount";
import { igniteTnt } from "@/code/Entities/PrimedTnt";
import { Map1 } from "@/code/Maps/Map1";
import { isFuel } from "@/code/World/BlockInventory/StationTypes";
import type { BoatChunk } from "@/code/World/Boat/BoatChunk";
import { tryCreateBoatFromMarker } from "@/code/World/Boat/BoatCreatorSystem";
import {
	getLightByWorldCoords,
	setBlock,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { tntBlastRadius } from "@/code/World/Explosion/ExplosionSim";
import {
	hostRuntimeCoords,
	type MachineAddress,
} from "@/code/World/Machines/MachineHost";
import {
	getMachineRecord,
	isMachineBlock,
	machineKindForBlock,
	rotateMachine,
	saveMachineRecord,
} from "@/code/World/Machines/MachineManager";
import {
	getLiveMachineRecord,
	invalidateMachineChunkAt,
	refreshTrackedMachine,
} from "@/code/World/Machines/MachineRuntime";
import { MachineKind } from "@/code/World/Machines/MachineTypes";
import { BlockType } from "@/code/World/Texture/BlockType";
import type { IControls } from "../Interface/IControls";
import { isTouchDevice } from "../Lib/DeviceProfile";
import { getIsPaused, isUiOpen, setIsPaused } from "../Lib/GameRuntimeState";
import { PlayerBodyControlState } from "./Body/PlayerBody";
import { PlayerVehicleMotor } from "./Body/PlayerVehicleMotor";
import type { PlayerCamera } from "./Camera/PlayerCamera";
import { Recipes } from "./Crafting/CraftingManager";
import {
	pickDroppedItem,
	pickTarget,
} from "./Hud/BlockHighlight/BlockRaycaster";
import {
	setOnExplosion,
	setOnTntIgnite,
} from "./Hud/BlockHighlight/BreakingBlockHandler";
import { PauseMenu } from "./Hud/PauseMenu";
import { PlayerHud } from "./Hud/PlayerHud";
import { WalkingControls } from "./Input/Controls/WalkingControls";
import { PlayerInputController } from "./Input/PlayerInputController";
import { DroppedItem } from "./Inventory/DroppedItem";
import { HeldItemView } from "./Inventory/HeldItemView";
import { setOnBlockPlaced } from "./Inventory/Item";
import { getItemMaxStack } from "./Inventory/ItemRegistry";
import { PlayerInventory } from "./Inventory/PlayerInventory";
import { PlayerLoopController } from "./Loop/PlayerLoopController";
import { PlayerFlashLight } from "./Model/PlayerFlashLight";
import {
	applyRigSkin,
	createPlayerRigMesh,
	createRigShaderMaterial,
	PLAYER_LIGHT_SAMPLE_Y_OFFSET,
	PUNCH_DURATION_S,
	packedLightToLightColor,
	setRigHeadPitch,
	setRigLightColor,
	setRigPunch,
	setRigWalk,
	WALK_REF_SPEED,
	WALK_STRIDE_FACTOR,
} from "./Model/PlayerModel";
import { PlayerMods } from "./Progression/PlayerMods";
import { PlayerStats } from "./State/PlayerStats";

const BODY_LIGHT_REFRESH_INTERVAL_MS = 250;
const BODY_WALK_SMOOTHING_RATE = 10;
const BODY_YAW_INTERPOLATION = 0.25;
const BODY_MOVEMENT_EPSILON_SQUARED = 1e-6;
const SECONDS_PER_MILLISECOND = 0.001;
const THROW_VELOCITY = 8;

/** One full walk cycle, in radians. The stride phase wraps to this. */
const WALK_CYCLE_RADIANS = Math.PI * 2;

interface WorldBlockPosition {
	x: number;
	y: number;
	z: number;
}

interface BoatDynamicContext {
	kind?: unknown;
	boatChunk?: BoatChunk;
	localX?: number;
	localY?: number;
	localZ?: number;
}

interface BlockEditCallbacks {
	onBlockPlaced: (
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState: number,
	) => void;
	onBlockBroken: (x: number, y: number, z: number, blockId: number) => void;
	onExplosion: (x: number, y: number, z: number, radius: number) => void;
	onTntIgnite: (
		x: number,
		y: number,
		z: number,
		fuse: number,
		radius: number,
	) => void;
}

function floorBlockPosition(
	position: Pick<WorldBlockPosition, "x" | "y" | "z">,
): WorldBlockPosition {
	return {
		x: Math.floor(position.x),
		y: Math.floor(position.y),
		z: Math.floor(position.z),
	};
}

// Mount must not import Player because that would introduce an import cycle.
// The Player module therefore supplies the structural mountability predicate.
Mount.isMountableUser = (value: unknown): value is IMountableUser => {
	if (value === null || typeof value !== "object") {
		return false;
	}

	return (
		"playerVehicle" in value &&
		"playerCamera" in value &&
		"keyboardControls" in value &&
		"defaultKeyboardControls" in value
	);
};

/**
 * Lite native Player implementation.
 *
 * Movement is owned by PlayerVehicleMotor. Player coordinates input, HUD,
 * world interaction, third-person rendering and multiplayer callbacks.
 */
export class Player {
	public static readonly USE_REPEAT_INTERVAL_MS = 120;

	readonly #engine: EngineContext;
	readonly #scene: SceneContext;
	readonly #canvas: HTMLCanvasElement;

	readonly #playerCamera: PlayerCamera;
	readonly #stats: PlayerStats;
	readonly #mods: PlayerMods;
	readonly #playerVehicle: PlayerVehicleMotor;
	readonly #walkingControls: WalkingControls;
	readonly #flashlight: PlayerFlashLight;
	readonly #playerInventory: PlayerInventory;
	readonly #inputController: PlayerInputController;

	#playerHud!: PlayerHud;
	#pauseMenu!: PauseMenu;
	#loopController!: PlayerLoopController;

	#pickInFlight = false;
	/** Scratch address for boat machine interactions (never retained). */
	#boatMachineAddress: MachineAddress = {
		host: null,
		x: 0,
		y: 0,
		z: 0,
		lx: 0,
		ly: 0,
		lz: 0,
	};
	#useHeld = false;
	#lastUseRepeatMs = 0;

	#playerBodyMesh: Mesh | null = null;
	#playerBodyMat: ShaderMaterial | null = null;
	#bodyHeldItem: HeldItemView | null = null;
	#bodySkinBound = false;

	#lastBodyX = Number.NaN;
	#lastBodyZ = Number.NaN;
	#bodyYaw = 0;

	#bodyLightX = Number.NaN;
	#bodyLightY = Number.NaN;
	#bodyLightZ = Number.NaN;
	#bodyLightSampleMs = Number.NEGATIVE_INFINITY;

	/**
	 * Walk-stride phase and swing amplitude.
	 *
	 * The Player owns both, so the third-person rig and the first-person
	 * viewmodel animate from one stride instead of two drifting clocks.
	 */
	#walkPhase = 0;
	#walkAmplitude = 0;

	// Infinity represents the resting punch pose.
	#punchT = Number.POSITIVE_INFINITY;

	public networkManager?: import("../Network/NetworkManager").NetworkManager;

	/** Current active keyboard control scheme. */
	public keyboardControls: IControls<unknown>;

	constructor(
		engine: EngineContext,
		scene: SceneContext,
		playerCam: PlayerCamera,
		canvas: HTMLCanvasElement,
	) {
		this.#engine = engine;
		this.#scene = scene;
		this.#canvas = canvas;
		this.#playerCamera = playerCam;
		this.#stats = new PlayerStats();
		this.#mods = new PlayerMods(
			this.#stats.attributes,
			() => this.#stats.xpLevel,
		);
		this.#mods.onChanged = () => this.#applyModBonuses();
		this.#applyModBonuses();

		this.#playerVehicle = new PlayerVehicleMotor({
			scene,
			engine,
			camera: playerCam,
			controls: new PlayerBodyControlState(),
			playerStats: this.#stats,
		});

		this.#walkingControls = new WalkingControls(this);
		this.keyboardControls = this.#walkingControls;

		this.#flashlight = new PlayerFlashLight(scene, playerCam.playerCamera);

		this.#playerInventory = new PlayerInventory(scene, this, 10, 10);

		this.#inputController = new PlayerInputController(
			canvas,
			playerCam,
			(key, down) => this.onKeyEvent(key, down),
			() => this.keyboardControls,
			() => this.#onPauseRequested(),
		);

		this.#inputController.bind();

		// A machine placed into an already-scanned chunk must be discovered at
		// once, not when that chunk is next rescanned.
		setOnBlockPlaced((x, y, z, blockId) => {
			if (isMachineBlock(blockId)) invalidateMachineChunkAt(x, y, z);
		});
	}

	/** Push the non-attribute mod effects into PlayerStats. */
	#applyModBonuses(): void {
		this.#stats.setModMaxHealthBonus(this.#mods.getFlatBonus("maxHealth"));
		this.#stats.modDamageReduction =
			this.#mods.getFlatBonus("damageResistance");
	}

	/**
	 * Builds the HUD after world initialization.
	 */
	public createHud(scene: SceneContext): void {
		if (this.#playerHud) {
			return;
		}

		this.#playerHud = new PlayerHud(scene, this);
		this.#createPlayerBody(scene);

		this.#loopController = new PlayerLoopController(
			scene,
			this.#playerVehicle,
			this.#stats,
			this.#playerHud,
			this.#playerCamera,
			() => this.keyboardControls,
			() => this.#playerVehicle.position,
			() => this.die(),
		);

		this.#loopController.bind();

		this.#pauseMenu = new PauseMenu(() => this.#resume(), this);

		this.#pauseMenu.setLeaveServerCallback(() => {
			this.networkManager?.disconnect();
			window.location.href = "/";
		});
	}

	/**
	 * Creates the visible Minecraft-style third-person body.
	 */
	#createPlayerBody(scene: SceneContext): void {
		const body = createPlayerRigMesh(this.#engine, "playerBodyRig", "center");

		const material = createRigShaderMaterial("playerBodyRigMat");

		body.material = material;
		body.pickable = false;

		// An unbound skin sampler produces an invalid render pass.
		setMeshVisible(body, false);

		addToScene(scene, body);

		this.#playerBodyMesh = body;
		this.#playerBodyMat = material;
		this.#bodyHeldItem = new HeldItemView();

		applyRigSkin(this.#engine, material, () => {
			this.#bodySkinBound = true;
		});
	}

	/**
	 * Recomputes spawn height against currently loaded terrain.
	 */
	public respawn(): void {
		this.#playerVehicle.respawn();
	}

	#handlingDeath = false;

	/**
	 * Minimal death loop: the inventory grid drops where the player died,
	 * the secure container and worn gear are kept, then the player respawns
	 * at the world spawn with full health and hunger.
	 *
	 * Called from the loop controller when health reaches 0.
	 */
	public die(): void {
		if (this.#handlingDeath) return;
		this.#handlingDeath = true;
		try {
			this.#playerInventory.dropGridAtDeath();
			this.respawn();
			this.#stats.health = this.#stats.maxHealth;
			this.#stats.hunger = this.#stats.maxHunger;
		} finally {
			this.#handlingDeath = false;
		}
	}

	public tick(deltaMs: number): void {
		const loopController = this.#loopController;

		if (!loopController) {
			return;
		}

		/*
		 * The controller must continue receiving ticks while paused so frame
		 * profiling sections outside the pause gate can still be committed.
		 */
		loopController.tick(deltaMs);

		if (!getIsPaused()) {
			this.#updatePlayerBody(deltaMs);
		}
	}

	/**
	 * Starts the third-person punch or mining animation.
	 */
	public triggerPunch(): void {
		this.#punchT = 0;
	}

	#updatePlayerBody(deltaMs: number): void {
		const deltaSeconds = deltaMs * SECONDS_PER_MILLISECOND;

		this.#advancePunchAnimation(deltaSeconds);
		this.#updateWalkAnimation(deltaSeconds);

		const body = this.#playerBodyMesh;

		if (body === null) {
			return;
		}

		const isVisible = this.#playerCamera.isThirdPerson && this.#bodySkinBound;

		setMeshVisible(body, isVisible);

		if (!isVisible) {
			this.#bodyHeldItem?.hide();
			this.#lastBodyX = Number.NaN;
			this.#lastBodyZ = Number.NaN;
			return;
		}

		const vehicle = this.#playerVehicle;
		const position = vehicle.position;

		const x = position.x;
		const y = position.y;
		const z = position.z;

		const walkPhase = this.#walkPhase;
		const walkAmplitude = this.#walkAmplitude;

		const material = this.#playerBodyMat;
		const punchT = this.#punchT;

		if (material !== null) {
			setRigWalk(material, walkPhase, walkAmplitude);
			setRigHeadPitch(material, this.#playerCamera.cameraPitch);
			setRigPunch(material, punchT);
		}

		body.position.set(x, y, z);

		this.#updateBodyLighting(material, x, y, z);
		this.#updateBodyFacing(body, x, z);
		this.#updateBodyHeldItem(body, walkPhase, walkAmplitude, punchT);
	}

	/**
	 * Advances the walk-stride phase and smooths the swing amplitude.
	 *
	 * The phase is driven by the distance covered, so the stride stays in
	 * step with the ground no matter the frame rate, and it is wrapped to one
	 * cycle to keep the trigonometry precise over a long session.
	 */
	#updateWalkAnimation(deltaSeconds: number): void {
		const velocity = this.#playerVehicle.velocity;

		const horizontalSpeed = Math.sqrt(
			velocity.x * velocity.x + velocity.z * velocity.z,
		);

		const phase =
			this.#walkPhase + horizontalSpeed * deltaSeconds * WALK_STRIDE_FACTOR;

		const wrapped = phase % WALK_CYCLE_RADIANS;

		this.#walkPhase = wrapped < 0 ? wrapped + WALK_CYCLE_RADIANS : wrapped;

		const targetAmplitude = Math.min(1, horizontalSpeed / WALK_REF_SPEED);

		const smoothing = Math.min(1, deltaSeconds * BODY_WALK_SMOOTHING_RATE);

		this.#walkAmplitude += (targetAmplitude - this.#walkAmplitude) * smoothing;
	}

	#advancePunchAnimation(deltaSeconds: number): void {
		const punchT = this.#punchT;

		if (punchT >= 1) {
			return;
		}

		const nextPunchT = punchT + deltaSeconds / PUNCH_DURATION_S;

		this.#punchT = nextPunchT >= 1 ? Number.POSITIVE_INFINITY : nextPunchT;
	}

	#updateBodyLighting(
		material: ShaderMaterial | null,
		x: number,
		y: number,
		z: number,
	): void {
		const sampledY = y + PLAYER_LIGHT_SAMPLE_Y_OFFSET;

		const lightX = Math.floor(x);
		const lightY = Math.floor(sampledY);
		const lightZ = Math.floor(z);
		const nowMs = performance.now();

		const voxelChanged =
			lightX !== this.#bodyLightX ||
			lightY !== this.#bodyLightY ||
			lightZ !== this.#bodyLightZ;

		const refreshExpired =
			nowMs - this.#bodyLightSampleMs > BODY_LIGHT_REFRESH_INTERVAL_MS;

		if (!voxelChanged && !refreshExpired) {
			return;
		}

		this.#bodyLightX = lightX;
		this.#bodyLightY = lightY;
		this.#bodyLightZ = lightZ;
		this.#bodyLightSampleMs = nowMs;

		if (material === null) {
			return;
		}

		const packedLight = getLightByWorldCoords(x, sampledY, z);

		setRigLightColor(
			material,
			packedLightToLightColor(
				packedLight,
				Map1.environment?.effectiveWetness ?? 0,
			),
		);
	}

	#updateBodyFacing(body: Mesh, x: number, z: number): void {
		const lastX = this.#lastBodyX;
		const lastZ = this.#lastBodyZ;

		this.#lastBodyX = x;
		this.#lastBodyZ = z;

		if (Number.isNaN(lastX)) {
			return;
		}

		const deltaX = x - lastX;
		const deltaZ = z - lastZ;
		const movementSquared = deltaX * deltaX + deltaZ * deltaZ;

		if (movementSquared <= BODY_MOVEMENT_EPSILON_SQUARED) {
			return;
		}

		const targetYaw = Math.atan2(deltaX, deltaZ);
		const yawDelta = targetYaw - this.#bodyYaw;

		// Normalize the angular difference to [-PI, PI].
		const shortestDelta = Math.atan2(Math.sin(yawDelta), Math.cos(yawDelta));

		this.#bodyYaw += shortestDelta * BODY_YAW_INTERPOLATION;
		body.rotation.y = this.#bodyYaw;
	}

	#updateBodyHeldItem(
		body: Mesh,
		walkPhase: number,
		walkAmplitude: number,
		punchT: number,
	): void {
		const item = this.#playerInventory.getSelectedHotbarItem();

		this.#bodyHeldItem?.updateAvatar(
			item !== null && item.stackSize > 0 ? item.itemId : 0,
			item?.blockState ?? 0,
			body,
			walkPhase,
			walkAmplitude,
			punchT,
		);
	}

	#onPauseRequested(): void {
		if (getIsPaused() || isUiOpen() || !this.#pauseMenu) {
			return;
		}

		const isMultiplayer = this.networkManager !== undefined;

		if (!isMultiplayer) {
			setIsPaused(true);
			Map1.isPaused = true;
		}

		this.#pauseMenu.show(isMultiplayer);

		if (document.pointerLockElement !== null) {
			void document.exitPointerLock();
		}
	}

	#resume(): void {
		if (this.networkManager === undefined) {
			setIsPaused(false);
			Map1.isPaused = false;
		}

		this.#pauseMenu.hide();
		// Touch devices have no pointer lock; resume just hides the menu.
		if (!isTouchDevice()) {
			void this.#canvas.requestPointerLock();
		}
	}

	public onKeyEvent(key: string, isKeyDown: boolean): void {
		this.keyboardControls.handleKeyEvent(key, isKeyDown);
	}

	public get position(): Vec3 {
		return this.#playerVehicle.position;
	}

	/**
	 * Current world-space body velocity in metres per second.
	 */
	public get velocity(): Vec3 {
		return this.#playerVehicle.velocity;
	}

	/**
	 * Current walk-swing amplitude in [0, 1].
	 *
	 * It ramps up with the horizontal speed, so standing still produces no
	 * swing at all.
	 */
	public get walkAmplitude(): number {
		return this.#walkAmplitude;
	}

	public get playerVehicle(): PlayerVehicleMotor {
		return this.#playerVehicle;
	}

	public get playerHud(): PlayerHud {
		return this.#playerHud;
	}

	public get playerInventory(): PlayerInventory {
		return this.#playerInventory;
	}

	public get playerCamera(): PlayerCamera {
		return this.#playerCamera;
	}

	public get stats(): PlayerStats {
		return this.#stats;
	}

	public get mods(): PlayerMods {
		return this.#mods;
	}

	public get flashlight(): PlayerFlashLight {
		return this.#flashlight;
	}

	public get defaultKeyboardControls(): WalkingControls {
		return this.#walkingControls;
	}

	public get sceneRef(): SceneContext {
		return this.#scene;
	}

	/**
	 * KEY_USE ("e"): interacts with the usable target under the crosshair.
	 */
	/**
	 * Interact with whatever is under the crosshair.
	 *
	 * `source` distinguishes the two triggers: the use key (E) and the mouse
	 * button. Belts treat them differently - right-click opens the belt
	 * section, E pops or places the item.
	 */
	public use(source: "key" | "mouse" = "key"): void {
		if (this.#pickInFlight) {
			return;
		}

		const vehicle = this.#playerVehicle;

		// While mounted, E always dismounts.
		if (vehicle.isMounted && vehicle.mount) {
			vehicle.mount.dismount();
			return;
		}

		// Dropped items take priority over block interactions.
		if (this.tryPickupItem()) {
			return;
		}

		this.#pickInFlight = true;

		try {
			const blockHit = pickTarget(this);

			if (!blockHit) {
				return;
			}

			switch (blockHit.blockId) {
				case BlockType.MasonTable:
					this.#toggleMasonTable();
					return;

				case BlockType.BoatCreator:
					this.#useBoatCreator(blockHit);
					return;

				case BlockType.WoodCrate:
					this.#toggleWoodCrate(blockHit);
					return;

				case BlockType.Kiln:
				case BlockType.Furnace:
				case BlockType.Whetstone:
				case BlockType.Crucible:
				case BlockType.Anvil:
				case BlockType.Smeltery:
					this.#toggleStation(blockHit);
					return;

				case BlockType.Tnt:
					this.#igniteBlock(blockHit);
					return;

				case BlockType.TempleGlyph:
					this.#useTempleGlyph(blockHit);
					return;

				default:
					if (machineKindForBlock(blockHit.blockId) !== undefined) {
						this.#useMachine(blockHit, source);
						return;
					}
					if (tntBlastRadius(blockHit.blockId) !== null) {
						this.#igniteBlock(blockHit);
					}
			}
		} finally {
			this.#pickInFlight = false;
		}
	}

	#toggleMasonTable(): void {
		const hud = this.#playerHud;

		if (hud.isMasonTableOpen) {
			hud.hideMasonTableUI();
		} else {
			hud.showMasonTableUI();
		}
	}

	#useBoatCreator(blockHit: {
		x: number;
		y: number;
		z: number;
		dynamicContext?: unknown;
	}): void {
		const dynamicContext = blockHit.dynamicContext as BoatDynamicContext | null;

		if (dynamicContext?.kind === "boatChunk" && dynamicContext.boatChunk) {
			const wheelBoat = CustomBoat.getBoatForChunk(dynamicContext.boatChunk);

			wheelBoat?.mount.mount(this);
			return;
		}

		const { x, y, z } = floorBlockPosition(blockHit);
		tryCreateBoatFromMarker(this, x, y, z);
	}

	#toggleWoodCrate(blockHit: WorldBlockPosition): void {
		const hud = this.#playerHud;

		if (hud.isWoodCrateOpen) {
			hud.hideWoodCrateUI();
			return;
		}

		const { x, y, z } = floorBlockPosition(blockHit);
		hud.showWoodCrateUI(x, y, z);
	}

	#toggleStation(blockHit: WorldBlockPosition): void {
		const hud = this.#playerHud;

		if (hud.isStationOpen) {
			hud.hideStationUI();
			return;
		}

		const { x, y, z } = floorBlockPosition(blockHit);
		hud.showStationUI(x, y, z);
	}

	/**
	 * Use key (E) on a factory machine.
	 *
	 * - Assembler: holding a craftable item sets it as the target recipe;
	 *   otherwise the held stack feeds the input buffer.
	 * - Drill / generator: holding fuel inserts one unit.
	 * - Drill / belt / loader with an empty hand rotates the facing.
	 */
	#useMachine(
		blockHit: {
			x: number;
			y: number;
			z: number;
			blockId: number;
			dynamicContext?: unknown;
		},
		source: "key" | "mouse",
	): void {
		const { x, y, z } = floorBlockPosition(blockHit);
		const kind = machineKindForBlock(blockHit.blockId);
		if (kind === undefined) return;

		// Boat blocks are addressed in the boat's local grid: their world
		// position moves with the boat and is not a stable machine key.
		const boatContext = blockHit.dynamicContext as BoatDynamicContext | null;
		const boatChunk =
			boatContext?.kind === "boatChunk" &&
			boatContext.boatChunk !== undefined &&
			boatContext.localX !== undefined &&
			boatContext.localY !== undefined &&
			boatContext.localZ !== undefined
				? boatContext.boatChunk
				: null;
		const address: MachineAddress | null =
			boatChunk === null
				? null
				: hostRuntimeCoords(
						boatChunk,
						boatContext?.localX as number,
						boatContext?.localY as number,
						boatContext?.localZ as number,
						this.#boatMachineAddress,
					);

		const held =
			this.#playerInventory.inventory[0][this.#playerHud.selectedHotbarSlot]
				?.item ?? null;

		if (held !== null && kind === MachineKind.Assembler) {
			if (Recipes.some((r) => r.resultId === held.itemId)) {
				const record = getMachineRecord(x, y, z, kind);
				record.targetId = held.itemId;
				saveMachineRecord(x, y, z, record);
				refreshTrackedMachine(x, y, z);
				return;
			}

			const record = getMachineRecord(x, y, z, kind);
			const maxStack = getItemMaxStack(held.itemId);
			for (let i = 0; i < record.inputs.length; i++) {
				const slot = record.inputs[i];
				if (slot === null) {
					record.inputs[i] = { itemId: held.itemId, stackSize: 1 };
					saveMachineRecord(x, y, z, record);
					refreshTrackedMachine(x, y, z);
					held.stackSize--;
					if (held.stackSize <= 0) this.#playerInventory.deleteItem(held);
					return;
				}
				if (slot.itemId === held.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					saveMachineRecord(x, y, z, record);
					refreshTrackedMachine(x, y, z);
					held.stackSize--;
					if (held.stackSize <= 0) this.#playerInventory.deleteItem(held);
					return;
				}
			}
		}

		if (
			held !== null &&
			(kind === MachineKind.Drill || kind === MachineKind.Generator) &&
			isFuel(held.itemId)
		) {
			const record = getMachineRecord(x, y, z, kind);
			const maxStack = getItemMaxStack(held.itemId);
			if (
				record.fuel === null ||
				(record.fuel.itemId === held.itemId && record.fuel.stackSize < maxStack)
			) {
				if (record.fuel === null) {
					record.fuel = { itemId: held.itemId, stackSize: 0 };
				}
				record.fuel.stackSize++;
				saveMachineRecord(x, y, z, record);
				refreshTrackedMachine(x, y, z);
				held.stackSize--;
				if (held.stackSize <= 0) this.#playerInventory.deleteItem(held);
				return;
			}
		}

		if (kind === MachineKind.Belt) {
			// Mouse opens the belt section of the inventory; the use key pops
			// the item off (or places one held item on an empty belt).
			const bx = address?.x ?? x;
			const by = address?.y ?? y;
			const bz = address?.z ?? z;
			if (source === "mouse") {
				this.#playerHud.showBeltUI(
					bx,
					by,
					bz,
					blockHit.blockId,
					boatChunk,
					address?.ly ?? y,
				);
				return;
			}
			this.#popOrPlaceBeltItem(bx, by, bz, boatChunk, address?.ly ?? y);
			return;
		}

		if (held !== null) return;

		if (kind === MachineKind.Drill || kind === MachineKind.Loader) {
			const facing = rotateMachine(x, y, z, kind);
			// Keep block state aligned with the record for the machine shape.
			setBlock(x, y, z, blockHit.blockId, facing);
			refreshTrackedMachine(x, y, z);
		}
	}

	/** Use key on a belt: take the carried stack, or place one held item. */
	#popOrPlaceBeltItem(
		x: number,
		y: number,
		z: number,
		host: BoatChunk | null = null,
		localY = y,
	): void {
		const record = getLiveMachineRecord(x, y, z, MachineKind.Belt);

		if (record.carried !== null) {
			this.#playerInventory.createAndAddItem(
				record.carried.itemId,
				record.carried.stackSize,
			);
			record.carried = null;
		} else {
			const held =
				this.#playerInventory.inventory[0][this.#playerHud.selectedHotbarSlot]
					?.item ?? null;
			if (held === null) return;
			record.carried = { itemId: held.itemId, stackSize: 1 };
			held.stackSize--;
			if (held.stackSize <= 0) this.#playerInventory.deleteItem(held);
		}

		if (host !== null) {
			host.saveHostMachineRecord(x, localY, z, record);
		} else {
			saveMachineRecord(x, y, z, record);
		}
		refreshTrackedMachine(x, y, z);
	}

	#igniteBlock(blockHit: WorldBlockPosition): void {
		const { x, y, z } = floorBlockPosition(blockHit);
		igniteTnt(x, y, z);
	}

	#useTempleGlyph(blockHit: WorldBlockPosition): void {
		const { x, y, z } = floorBlockPosition(blockHit);
		const networkManager = this.networkManager;

		const result = interactWithGlyph(
			x,
			y,
			z,
			activeWorldSeedAsInt(),
			networkManager?.isConnected === true
				? networkManager.onBlockPlaced
				: undefined,
		);

		const hud = this.#playerHud;

		switch (result.kind) {
			case "toggled":
				hud.showTempleMessage(
					result.charged ? "The seal takes the light." : "The seal dims.",
				);
				return;

			case "gate-locked":
				hud.showTempleMessage(
					`The gate is sealed. ${result.chargedCount} of ${result.requiredCount} seals answer.`,
				);
				return;

			case "gate-open":
				hud.showTempleMessage("The gate grinds open. Something stirs below.");
				return;
		}
	}

	/**
	 * Picks up one nearby dropped item, prioritizing the crosshair target.
	 *
	 * Returns true when an item was found and used.
	 */
	public tryPickupItem(): boolean {
		if (this.#pickInFlight) {
			return false;
		}

		this.#pickInFlight = true;

		try {
			const dropped = pickDroppedItem(this) ?? DroppedItem.nearestTo(this);

			if (!dropped) {
				return false;
			}

			dropped.use(this);
			return true;
		} finally {
			this.#pickInFlight = false;
		}
	}

	/**
	 * Tracks the physical E key state for hold-to-pick-up behavior.
	 */
	public setUseHeld(held: boolean): void {
		if (this.#useHeld === held) {
			return;
		}

		this.#useHeld = held;

		if (held) {
			this.#lastUseRepeatMs = performance.now();
		}
	}

	/**
	 * Collects one nearby item per repeat interval while E is held.
	 */
	public updateUseHeld(): void {
		if (!this.#useHeld || isUiOpen() || this.#pickInFlight) {
			return;
		}

		const nowMs = performance.now();

		if (nowMs - this.#lastUseRepeatMs < Player.USE_REPEAT_INTERVAL_MS) {
			return;
		}

		this.#lastUseRepeatMs = nowMs;
		this.tryPickupItem();
	}

	/**
	 * Wires multiplayer block-edit callbacks.
	 */
	public setDefaultBlockEditCallbacks(net: BlockEditCallbacks): void {
		setOnBlockPlaced((x, y, z, blockId, blockState) => {
			if (isMachineBlock(blockId)) invalidateMachineChunkAt(x, y, z);
			net.onBlockPlaced(x, y, z, blockId, blockState);
		});
		this.#walkingControls.setOnBlockBroken(net.onBlockBroken);
		setOnExplosion(net.onExplosion);
		setOnTntIgnite(net.onTntIgnite);
	}
}
