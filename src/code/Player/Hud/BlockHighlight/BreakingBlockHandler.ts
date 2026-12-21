import { playBlockBreak, playMineHit } from "@/code/Audio/SurfaceAudio";
import { setVec3, vec3Zero } from "@/code/Lib/Math";
import { play, playDebris, playMining } from "@/code/Maps/PlayParticles";
import {
	createEmptyInventory,
	getBlockInventory,
	saveBlockInventory,
} from "@/code/World/BlockInventory/BlockInventoryManager";
import {
	getStationState,
	stationKindForBlock,
} from "@/code/World/BlockInventory/StationManager";
import { notifyStationBlockBroken } from "@/code/World/BlockInventory/StationRuntime";
import type { StationKind } from "@/code/World/BlockInventory/StationTypes";
import {
	deleteBlock,
	getBlockByWorldCoords,
	getLightByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	forgetMachine,
	getMachineRecord,
	isMachineBlock,
	isSplitterBlock,
	machineKindForBlock,
	splitterFacingForBlock,
} from "@/code/World/Machines/MachineManager";
import { FACING_DELTAS } from "@/code/World/Machines/MachineTypes";
import { BlockType } from "@/code/World/Texture/BlockType";
import {
	canHarvestBlock,
	getBlockBreakTime,
	getBlockInfo,
} from "@/code/World/Texture/TextureDefinitions";
import { HARVEST_DURABILITY_COST } from "../../Inventory/Durability";
import { dropWorldItem } from "../../Inventory/dropWorldItem";
import { Item } from "../../Inventory/Item";
import { getToolKind } from "../../Inventory/ProceduralTools";
import type { Player } from "../../Player";
import { XP_PER_BLOCK_HARVEST } from "../../Progression/XpAwards";
import { Gamemodes } from "../../State/PlayerStats";
import { updateCrackingState } from "./BlockBreakingVisuals";
import { type BlockRaycastHit, pickTarget } from "./BlockRaycaster";
import {
	type BoatBlockHitContext,
	resolveBoatBlockContext,
} from "./BoatBlockContext";

const _scratchLightPos = vec3Zero();
const _scratchParticlePos = vec3Zero();
const _scratchMiningPos = vec3Zero();
/** Reused for every drop velocity: a break or spill allocates no vector. */
const _scratchDropVelocity = { x: 0, y: 0, z: 0 };

type ItemStackLike = { itemId: number; stackSize: number };

let variation = 1834927911;

// Module-level mirror of the multiplayer block-broken callback (set alongside
// the instance field in setOnBlockBroken). Systems that delete blocks outside
// the mining path — e.g. TNT ignition — use getOnBlockBroken() to notify the
// server without reaching into the handler instance.
let globalOnBlockBroken:
	| ((x: number, y: number, z: number, blockId: number) => void)
	| undefined;

export function getOnBlockBroken():
	| ((x: number, y: number, z: number, blockId: number) => void)
	| undefined {
	return globalOnBlockBroken;
}

// Mirror holder for the multiplayer explosion callback (single Explosion
// message per detonation — see ExplosionData). Wired alongside the block
// callbacks in Player.setDefaultBlockEditCallbacks; undefined in singleplayer.
let globalOnExplosion:
	| ((x: number, y: number, z: number, radius: number) => void)
	| undefined;

export function getOnExplosion():
	| ((x: number, y: number, z: number, radius: number) => void)
	| undefined {
	return globalOnExplosion;
}

export function setOnExplosion(
	callback: (x: number, y: number, z: number, radius: number) => void,
): void {
	globalOnExplosion = callback;
}

// Mirror holder for the multiplayer ignite callback (one TntIgnite message
// per ignition so other clients spawn the primed entity — the separate Break
// edit only removes the block for them). Undefined in singleplayer.
let globalOnTntIgnite:
	| ((x: number, y: number, z: number, fuse: number, radius: number) => void)
	| undefined;

export function getOnTntIgnite():
	| ((x: number, y: number, z: number, fuse: number, radius: number) => void)
	| undefined {
	return globalOnTntIgnite;
}

export function setOnTntIgnite(
	callback: (
		x: number,
		y: number,
		z: number,
		fuse: number,
		radius: number,
	) => void,
): void {
	globalOnTntIgnite = callback;
}

type CrackBlockPosition = { x: number; y: number; z: number };

/**
 * Item id a block drops when broken.
 *
 * `toolLookupId` is the breaking tool's id, or 0 for bare hands / a spent tool.
 * A block whose `requiredLevel` exceeds the tool's mining level still breaks —
 * it just yields nothing, which is what makes high-tier stone read as a wall
 * without ever producing a dead end the player cannot leave.
 *
 * Multiplayer note: `dropWorldItem` is server-authoritative, so this must
 * resolve identically on both sides or MP will desync the drop.
 */
export function getDroppedBlockId(
	blockId: number,
	toolLookupId: number,
): number {
	if (toolLookupId !== 0 && !canHarvestBlock(blockId, toolLookupId)) {
		return 0;
	}

	// Directional belt variants are one belt in the economy: breaking any of
	// them returns the universal belt item, not the direction it was set to.
	if (
		blockId >= BlockType.WoodenBeltNorth &&
		blockId <= BlockType.WoodenBeltWest
	) {
		return BlockType.WoodenBelt;
	}
	if (blockId >= BlockType.IronBeltNorth && blockId <= BlockType.IronBeltWest) {
		return BlockType.IronBelt;
	}
	// Both splitter cells are one item in the economy.
	if (isSplitterBlock(blockId)) {
		return BlockType.Splitter;
	}

	if (blockId === BlockType.Grass001 || blockId === 14 || blockId === 51) {
		return 46;
	}

	if (blockId === BlockType.Torch) {
		return 1017;
	}

	if (blockId === BlockType.Tnt) {
		return 1110;
	}

	if (blockId === BlockType.RubyOre) {
		return 1046;
	}

	if (blockId === BlockType.SapphireOre) {
		return 1047;
	}

	if (blockId === BlockType.EmeraldOre) {
		return 1048;
	}

	if (blockId === BlockType.Cobblecoal) {
		return 1019;
	}

	return blockId;
}

function stirVariation(seed: number): void {
	variation ^= seed;
	variation ^= variation << 3;
	variation ^= variation >>> 2;
}

/**
 * Allocation-free form of computeDeterministicDropVelocity: writes into `out`
 * and returns it. Advances the shared variation state exactly like the
 * allocating form, so both produce the same sequence.
 */
export function writeDeterministicDropVelocity(
	seed: number,
	baseY: number,
	out: { x: number; y: number; z: number },
): { x: number; y: number; z: number } {
	stirVariation(seed);

	out.x = ((variation & 7) - 3.5) * 0.44;
	out.y = baseY + ((variation >>> 3) & 3);
	out.z = (((variation >>> 5) & 7) - 3.5) * 0.44;

	return out;
}

export function computeDeterministicDropVelocity(
	seed: number,
	baseY: number,
): { x: number; y: number; z: number } {
	return writeDeterministicDropVelocity(seed, baseY, { x: 0, y: 0, z: 0 });
}

function isBoatBlockContext(context: unknown): context is BoatBlockHitContext {
	// Almost every hit is a plain world block with no dynamic context; this
	// runs every frame while mining, so skip the resolver for it.
	if (context === null || context === undefined) return false;
	return (
		resolveBoatBlockContext(context) !== null &&
		typeof (context as Partial<BoatBlockHitContext>).boatChunk
			?.setBlockLocal === "function"
	);
}

export class BlockBreakingHandler {
	#player: Player;
	#onBlockBroken?: (x: number, y: number, z: number, blockId: number) => void;

	#active = false;

	#cachedX = 0;
	#cachedY = 0;
	#cachedZ = 0;
	#cachedBlockId = -1;
	#cachedBlockState = -1;

	#cachedBoatChunk: BoatBlockHitContext["boatChunk"] | null = null;
	#cachedLocalX = 0;
	#cachedLocalY = 0;
	#cachedLocalZ = 0;

	#hasCachedBlock = false;
	/** Last break-time lookup, keyed by (block, tool): see #breakTimeFor. */
	#btBlockId = -1;
	#btTool: number | undefined = -1;
	#btValue = 0;
	#breakTimer = 0;
	#lastUpdateMs = 0;

	readonly #crackBlock: CrackBlockPosition = { x: 0, y: 0, z: 0 };

	constructor(player: Player) {
		this.#player = player;
	}

	setOnBlockBroken(
		callback: (x: number, y: number, z: number, blockId: number) => void,
	): void {
		this.#onBlockBroken = callback;
		globalOnBlockBroken = callback;
	}

	public start(): void {
		this.#active = true;
	}

	/** True while the mouse is held for mining (until stop()/reset()). */
	public get isActive(): boolean {
		return this.#active;
	}

	public stop(): void {
		this.#active = false;
		this.reset();
	}

	public reset(): void {
		this.#hasCachedBlock = false;
		this.#breakTimer = 0;
		this.#lastUpdateMs = 0;

		this.#cachedBlockId = -1;
		this.#cachedBlockState = -1;
		this.#cachedBoatChunk = null;

		updateCrackingState(null, 0);
	}

	public update(hit?: BlockRaycastHit | null): void {
		if (!this.#active) return;

		const now = performance.now();
		const dt =
			this.#lastUpdateMs > 0
				? Math.min(0.1, (now - this.#lastUpdateMs) / 1000)
				: 0;
		this.#lastUpdateMs = now;

		hit ??= pickTarget(this.#player);

		if (!hit) {
			this.reset();
			return;
		}

		const x = hit.x;
		const y = hit.y;
		const z = hit.z;
		const blockId = hit.blockId;
		const blockState = hit.blockState;
		const boatContext = isBoatBlockContext(hit.dynamicContext)
			? hit.dynamicContext
			: null;

		const selectedHotbarSlot = this.#player.playerHud.selectedHotbarSlot;
		const item =
			this.#player.playerInventory.inventory[0][selectedHotbarSlot]?.item;

		// getToolLookupId() reports 0 once a tool is spent, which every lookup
		// already treats as bare hands — so a worn-out pickaxe mines slowly and
		// stops being able to harvest gated blocks without a special case here.
		const toolLookupId = item?.getToolLookupId();

		const breakTime = this.#breakTimeFor(blockId, toolLookupId);

		if (this.#isSameTarget(hit, boatContext)) {
			this.#breakTimer += dt;

			const frac = Math.min(this.#breakTimer / breakTime, 1);
			this.#updateCrackVisual(
				x,
				y,
				z,
				frac,
				blockId,
				blockState,
				hit.dynamicContext,
			);

			this.#emitMiningParticles(hit, x, y, z, blockId);

			if (this.#breakTimer >= breakTime) {
				const lightPos = _scratchLightPos;
				setVec3(lightPos, x + 0.5 + hit.nx, y + 0.5 + hit.ny, z + 0.5 + hit.nz);

				const packedLight = getLightByWorldCoords(
					lightPos.x,
					lightPos.y,
					lightPos.z,
				);

				this.#breakBlock(x, y, z, blockId, packedLight, boatContext);
			}

			return;
		}

		this.#cacheTarget(hit, boatContext);
		this.#breakTimer = 0;

		this.#updateCrackVisual(
			x,
			y,
			z,
			0,
			blockId,
			blockState,
			hit.dynamicContext,
		);
		this.#emitMiningParticles(hit, x, y, z, blockId);
	}

	/**
	 * Break time for a block with the held tool, recomputed only when the block
	 * or the tool changes. update() runs every frame while mining, and the
	 * answer is constant for the whole swing.
	 */
	#breakTimeFor(blockId: number, toolLookupId: number | undefined): number {
		if (this.#player.stats.gamemode === Gamemodes.Creative) return 0.1;

		if (blockId === this.#btBlockId && toolLookupId === this.#btTool) {
			return this.#btValue;
		}

		const value = getBlockBreakTime(blockId, toolLookupId) || 0.001;
		this.#btBlockId = blockId;
		this.#btTool = toolLookupId;
		this.#btValue = value;
		return value;
	}

	#isSameTarget(
		hit: BlockRaycastHit,
		boatContext: BoatBlockHitContext | null,
	): boolean {
		if (!this.#hasCachedBlock) {
			return false;
		}

		if (
			hit.blockId !== this.#cachedBlockId ||
			hit.blockState !== this.#cachedBlockState
		) {
			return false;
		}

		if (boatContext) {
			return (
				this.#cachedBoatChunk === boatContext.boatChunk &&
				this.#cachedLocalX === boatContext.localX &&
				this.#cachedLocalY === boatContext.localY &&
				this.#cachedLocalZ === boatContext.localZ
			);
		}

		return (
			this.#cachedBoatChunk === null &&
			hit.x === this.#cachedX &&
			hit.y === this.#cachedY &&
			hit.z === this.#cachedZ
		);
	}

	#cacheTarget(
		hit: BlockRaycastHit,
		boatContext: BoatBlockHitContext | null,
	): void {
		this.#cachedX = hit.x;
		this.#cachedY = hit.y;
		this.#cachedZ = hit.z;
		this.#cachedBlockId = hit.blockId;
		this.#cachedBlockState = hit.blockState;
		this.#hasCachedBlock = true;

		if (boatContext) {
			this.#cachedBoatChunk = boatContext.boatChunk;
			this.#cachedLocalX = boatContext.localX;
			this.#cachedLocalY = boatContext.localY;
			this.#cachedLocalZ = boatContext.localZ;
		} else {
			this.#cachedBoatChunk = null;
			this.#cachedLocalX = 0;
			this.#cachedLocalY = 0;
			this.#cachedLocalZ = 0;
		}
	}

	#updateCrackVisual(
		x: number,
		y: number,
		z: number,
		progress: number,
		blockId: number,
		blockState: number,
		dynamicContext: unknown,
	): void {
		const crackBlock = this.#crackBlock;
		crackBlock.x = x;
		crackBlock.y = y;
		crackBlock.z = z;

		updateCrackingState(
			crackBlock,
			progress,
			blockId,
			blockState,
			dynamicContext,
		);
	}

	#emitMiningParticles(
		hit: BlockRaycastHit,
		x: number,
		y: number,
		z: number,
		blockId: number,
	): void {
		const miningPos = _scratchMiningPos;

		setVec3(
			miningPos,
			x + 0.5 + hit.nx * 0.5,
			y + 0.5 + hit.ny * 0.5,
			z + 0.5 + hit.nz * 0.5,
		);

		playMining(
			miningPos.x,
			miningPos.y,
			miningPos.z,
			hit.nx,
			hit.ny,
			hit.nz,
			blockId,
		);
		playMineHit(blockId);
	}

	/**
	 * Spend one point of durability from the held item after a successful break.
	 *
	 * Gated on three things so wear tracks work actually done:
	 *   - survival only (creative never wears, and unlike the existing
	 *     `!== Creative` checks elsewhere this excludes spectator/adventure too);
	 *   - the item must have a durability budget;
	 *   - a block with a `preferredTool` only wears that tool kind, so mining
	 *     stone with a sword costs nothing.
	 *
	 * Runs after the block has already broken, so a spent tool is never the
	 * reason a break silently fails.
	 */
	#wearToolForHarvest(blockId: number): void {
		if (this.#player.stats.gamemode !== Gamemodes.Survival) return;

		const selected = this.#player.playerHud.selectedHotbarSlot;
		const item = this.#player.playerInventory.inventory[0][selected]?.item;
		if (item === undefined || item === null || !item.isDurable) return;

		const preferredTool = getBlockInfo(blockId)?.preferredTool;
		if (
			preferredTool !== undefined &&
			getToolKind(item.itemId) !== preferredTool
		) {
			return;
		}

		item.wearDurability(HARVEST_DURABILITY_COST);
	}

	/**
	 * Award survival harvest XP for a broken block.
	 *
	 * Only registered blocks count (unregistered ids break like coral but give
	 * nothing), and only survival earns XP - the same rule as
	 * #wearToolForHarvest.
	 */
	#awardHarvestXp(blockId: number): void {
		if (this.#player.stats.gamemode !== Gamemodes.Survival) return;
		if (!getBlockInfo(blockId)) return;
		this.#player.stats.addXp(XP_PER_BLOCK_HARVEST);
	}

	/**
	 * Drop a broken station's contents into the world.
	 *
	 * Deliberately does *not* return the result slot: a half-finished smelt
	 * going back into the player's inventory would let them bank progress for
	 * free by breaking and replacing the block.
	 */
	#spillStation(x: number, y: number, z: number, kind: StationKind): void {
		const state = getStationState(x, y, z, kind);

		this.#dropStack(x, y, z, state.input);
		this.#dropStack(x, y, z, state.fuel);
	}

	/**
	 * Drop a broken machine's contents and forget its record: carried belt
	 * stacks, output, inputs and fuel. Machines hold item ids, not Item
	 * instances, so each stack is recreated before it is dropped.
	 */
	#spillMachine(x: number, y: number, z: number, blockId: number): void {
		const kind = machineKindForBlock(blockId);
		if (kind === undefined) {
			forgetMachine(x, y, z);
			return;
		}

		const record = getMachineRecord(x, y, z, kind);

		this.#dropStack(x, y, z, record.carried);
		this.#dropStack(x, y, z, record.output);
		this.#dropStack(x, y, z, record.fuel);
		const inputs = record.inputs;
		for (let i = 0; i < inputs.length; i++) {
			this.#dropStack(x, y, z, inputs[i]);
		}

		forgetMachine(x, y, z);
	}

	/**
	 * Drop one stack at a block centre (no-op for null/empty). Shared by the
	 * station, machine and crate paths. When `packedLight` is given the dropped
	 * item is tinted with it, like the main drop.
	 */
	#dropStack(
		x: number,
		y: number,
		z: number,
		stack: ItemStackLike | null,
		packedLight?: number,
	): void {
		if (stack === null || stack.stackSize <= 0) return;

		try {
			const item = Item.createById(stack.itemId);
			item.stackSize = stack.stackSize;
			const v = writeDeterministicDropVelocity(
				stack.itemId,
				0.5,
				_scratchDropVelocity,
			);
			const dropped = dropWorldItem(
				item,
				x + 0.5,
				y + 0.5,
				z + 0.5,
				v.x,
				v.y,
				v.z,
				this.#player,
			);
			if (packedLight !== undefined) dropped?.setInitialLight(packedLight);
		} catch {
			// Item id no longer registered; drop nothing rather than throw.
		}
	}

	#breakBlock(
		x: number,
		y: number,
		z: number,
		blockId: number,
		packedLight: number,
		boatContext: BoatBlockHitContext | null,
	): void {
		const isCreative = this.#player.stats.gamemode === Gamemodes.Creative;

		// Blocks without a blocks.json definition (coral, experimental ids...)
		// have no hardness/drop data, so survival can't mine them — but
		// CREATIVE CAN ALWAYS MINE EVERY BLOCK.
		if (!getBlockInfo(blockId) && !isCreative) return;

		this.#wearToolForHarvest(blockId);
		this.#awardHarvestXp(blockId);

		const heldItem =
			this.#player.playerInventory.inventory[0][
				this.#player.playerHud.selectedHotbarSlot
			]?.item;
		const dropId = isCreative
			? getDroppedBlockId(blockId, 0)
			: getDroppedBlockId(blockId, heldItem?.getToolLookupId() ?? 0);

		// The drop may not exist as an item (unregistered block id, or a block
		// gated above the tool's mining level) — still break the block, just
		// without a drop.
		let worldItem: Item | null = null;
		if (dropId !== 0) {
			try {
				worldItem = Item.createById(dropId);
				worldItem.stackSize = 1;
				worldItem.itemId = dropId;
			} catch {
				worldItem = null;
			}
		}

		const v = writeDeterministicDropVelocity(
			blockId,
			0.67,
			_scratchDropVelocity,
		);
		const di = worldItem
			? dropWorldItem(
					worldItem,
					x + 0.5,
					y + 0.5,
					z + 0.5,
					v.x,
					v.y,
					v.z,
					this.#player,
				)
			: null;

		// The item spawns inside the still-solid block, whose voxel stores no
		// light until the deferred light propagation lands. Tint it from the
		// lit air voxel beside the mined face instead.
		di?.setInitialLight(packedLight);

		const particlePos = _scratchParticlePos;
		setVec3(particlePos, x + 0.5, y + 0.5, z + 0.5);

		play(particlePos, blockId, packedLight);
		playDebris(
			particlePos.x,
			particlePos.y,
			particlePos.z,
			blockId,
			packedLight,
		);
		playBlockBreak(blockId);

		this.reset();

		// Notify multiplayer of block break.
		this.#onBlockBroken?.(x, y, z, blockId);

		if (boatContext) {
			boatContext.boatChunk.setBlockLocal(
				boatContext.localX,
				boatContext.localY,
				boatContext.localZ,
				0,
				0,
			);
		} else {
			deleteBlock(x, y, z);
		}

		// A station spills its contents on break and drops its record, so a player
		// cannot mine a furnace and leave a half-smelted job in storage for ever.
		const stationKind = stationKindForBlock(blockId);
		if (stationKind !== undefined) {
			notifyStationBlockBroken(x, y, z);
			this.#spillStation(x, y, z, stationKind);
		}

		// A splitter is two cells but one machine: breaking either cell
		// removes the pair (one drop, handled above) and spills the
		// anchor's carried stack whichever cell was mined. The broken
		// cell itself is already deleted above; clear+spill the other.
		if (isSplitterBlock(blockId) && boatContext === null) {
			const facing = splitterFacingForBlock(blockId) ?? 0;
			const [rdx, rdz] = FACING_DELTAS[(facing + 1) & 3];
			const leftId = getBlockByWorldCoords(x - rdx, y, z - rdz);
			const rightId = getBlockByWorldCoords(x + rdx, y, z + rdz);
			let otherX = 0;
			let otherZ = 0;
			let otherId = -1;
			if (leftId !== undefined && splitterFacingForBlock(leftId) === facing) {
				otherX = x - rdx;
				otherZ = z - rdz;
				otherId = leftId;
			} else if (
				rightId !== undefined &&
				splitterFacingForBlock(rightId) === facing
			) {
				otherX = x + rdx;
				otherZ = z + rdz;
				otherId = rightId;
			}
			if (otherId !== -1) {
				deleteBlock(otherX, y, otherZ);
				this.#spillMachine(otherX, y, otherZ, otherId);
			}
		}

		if (isMachineBlock(blockId)) {
			this.#spillMachine(x, y, z, blockId);
		}

		if (blockId === BlockType.WoodCrate) {
			// Multiplayer: crate contents are server-owned — the server
			// scatters them as world items and force-closes viewers on the
			// authoritative break path. Scattering locally would duplicate
			// items and desync every other viewer.
			if (this.#player.networkManager?.isConnected === true) {
				if (di && this.#player.stats.gamemode === Gamemodes.Creative) {
					di.use(this.#player);
				}
				return;
			}
			const blockInventory = getBlockInventory(x, y, z);

			for (const row of blockInventory.slots) {
				for (let i = 0; i < row.length; i++) {
					this.#dropStack(x, y, z, row[i], packedLight);
				}
			}

			const emptyInv = createEmptyInventory(
				blockInventory.width,
				blockInventory.height,
			);
			saveBlockInventory(x, y, z, emptyInv);
		}

		if (di && this.#player.stats.gamemode === Gamemodes.Creative) {
			di.use(this.#player);
		}
	}
}
