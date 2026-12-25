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
const _scratchDropVelocity = { x: 0, y: 0, z: 0 };

type ItemStackLike = { itemId: number; stackSize: number };

let variation = 1834927911;

let globalOnBlockBroken:
	| ((x: number, y: number, z: number, blockId: number) => void)
	| undefined;

export function getOnBlockBroken():
	| ((x: number, y: number, z: number, blockId: number) => void)
	| undefined {
	return globalOnBlockBroken;
}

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

export function getDroppedBlockId(
	blockId: number,
	toolLookupId: number,
): number {
	if (toolLookupId !== 0 && !canHarvestBlock(blockId, toolLookupId)) {
		return 0;
	}

	if (
		blockId >= BlockType.WoodenBeltNorth &&
		blockId <= BlockType.WoodenBeltWest
	) {
		return BlockType.WoodenBelt;
	}
	if (blockId >= BlockType.IronBeltNorth && blockId <= BlockType.IronBeltWest) {
		return BlockType.IronBelt;
	}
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

	#awardHarvestXp(blockId: number): void {
		if (this.#player.stats.gamemode !== Gamemodes.Survival) return;
		if (!getBlockInfo(blockId)) return;
		this.#player.stats.addXp(XP_PER_BLOCK_HARVEST);
	}

	#spillStation(x: number, y: number, z: number, kind: StationKind): void {
		const state = getStationState(x, y, z, kind);

		this.#dropStack(x, y, z, state.input);
		this.#dropStack(x, y, z, state.fuel);
	}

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

		const stationKind = stationKindForBlock(blockId);
		if (stationKind !== undefined) {
			notifyStationBlockBroken(x, y, z);
			this.#spillStation(x, y, z, stationKind);
		}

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
