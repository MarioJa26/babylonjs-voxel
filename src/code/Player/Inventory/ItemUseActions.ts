import { vec3 } from "@/code/Engine";
import { Arrow } from "@/code/Entities/Arrow/Arrow";
import {
	ARROW_TYPES,
	getArrowTypeIndexByItemId,
} from "@/code/Entities/Arrow/ArrowTypes";
import { CustomBoat } from "@/code/Entities/Boats/CustomBoat";
import { MobTypeId } from "@/code/Entities/Mobs/MobConfig";
import { GenerationParams } from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { Map1 } from "@/code/Maps/Map1";
import {
	deleteBlock,
	getBlockByWorldCoords,
	setBlock,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	CAULDRON_BUCKET_AMOUNT,
	CAULDRON_MAX_AMOUNT,
	getCauldronAmount,
	getCauldronLiquid,
	getCauldronLiquidType,
	getCauldronLiquidTypeFor,
	getLiquidDefinitionByBlockId,
	isLiquidSourceBlock,
	makeCauldronState,
} from "@/code/World/Liquid/LiquidRegistry";
import { BlockType, isCollidableBlock } from "@/code/World/Texture/BlockType";
import {
	type BlockRaycastHit,
	getPlacementHit,
	pickLiquidTarget,
	pickTarget,
	pickWaterTarget,
} from "../Hud/BlockHighlight/BlockRaycaster";
import type { Player } from "../Player";
import { Gamemodes } from "../State/PlayerStats";
import { getRegisteredItemById } from "./ItemRegistry";

export type ItemUseAction = (player: Player) => void;

const ARROW_ITEM_IDS: readonly number[] = ARROW_TYPES.map((t) => t.itemId);

const DEFAULT_ARROW_ITEM_ID = ARROW_TYPES[0]!.itemId;

const ARROW_SPAWN_OFFSET = 0.3;


export const BOW_DRAW_TIME = 0.8;

export const BOW_MIN_DRAW_TIME = 0.2;

export const ARROW_SPEED_MIN = 8;

export const ARROW_SPEED_MAX = 40;

export function arrowSpeedForDrawProgress(drawProgress: number): number {
	const t = drawProgress < 0 ? 0 : drawProgress > 1 ? 1 : drawProgress;
	return ARROW_SPEED_MIN + (ARROW_SPEED_MAX - ARROW_SPEED_MIN) * t;
}

export function playerHasArrows(player: Player): boolean {
	if (player.stats.gamemode === Gamemodes.Creative) return true;
	return ARROW_ITEM_IDS.some((id) => player.playerInventory.hasItem(id, 1));
}

const BLOCK_CENTER_OFFSET = 0.5;

const DEFAULT_MOB_SPAWN_Y_OFFSET = 0.2;

const BOAT_CHECK_MIN_X_OFFSET = -1;
const BOAT_CHECK_MAX_X_OFFSET = 1;
const BOAT_CHECK_MIN_Z_OFFSET = -2;
const BOAT_CHECK_MAX_Z_OFFSET = 2;
const BOAT_CHECK_HEIGHT = 2;

const SPAWN_EGG_MOB_TYPE_IDS: Readonly<Record<string, number>> = {
	chicken: MobTypeId.Chicken,
	sheep: MobTypeId.Sheep,
	cow: MobTypeId.Cow,
	squid: MobTypeId.Squid,
	fish: MobTypeId.Fish,
	kraken: MobTypeId.Kraken,
	zombie: MobTypeId.Zombie,
	skeleton: MobTypeId.Skeleton,
	bird: MobTypeId.Bird,
	songbird: MobTypeId.Songbird,
};

function useTool(player: Player): void {
	console.debug("use_tool invoked by", player);
}

function openCrafting(player: Player): void {
	console.debug("open_crafting invoked by", player);
}

export function useBow(player: Player, drawProgress: number = 1.0): void {
	const inventory = player.playerInventory;
	const isCreative = player.stats.gamemode === Gamemodes.Creative;

	let arrowItemId: number;

	const hotbarRow = inventory.inventory[0];
	const bowSlot = player.playerHud.selectedHotbarSlot;
	const slotCount = hotbarRow.length;

	const arrowAtSlot = (slotIndex: number): number | null => {
		if (slotIndex < 0 || slotIndex >= slotCount) return null;
		const item = hotbarRow[slotIndex]?.item;
		if (item === null || item === undefined) return null;
		return ARROW_ITEM_IDS.includes(item.itemId) ? item.itemId : null;
	};

	const maxDistance = Math.max(bowSlot, slotCount - 1 - bowSlot);
	let selected: number | null = null;

	for (let d = 1; d <= maxDistance && selected === null; d++) {
		selected = arrowAtSlot(bowSlot + d) ?? arrowAtSlot(bowSlot - d);
	}

	if (selected === null) {
		selected = ARROW_ITEM_IDS.find((id) => inventory.hasItem(id, 1)) ?? -1;
	}

	arrowItemId = selected;

	if (arrowItemId < 0 && isCreative) {
		arrowItemId = DEFAULT_ARROW_ITEM_ID;
	}

	if (arrowItemId < 0) return;

	const camera = player.playerCamera;
	const cameraPosition = camera.position;
	const forward = camera.getForwardDirection();

	const forwardX = forward.x;
	const forwardY = forward.y;
	const forwardZ = forward.z;

	const spawnX = cameraPosition.x + forwardX * ARROW_SPAWN_OFFSET;
	const spawnY = cameraPosition.y + forwardY * ARROW_SPAWN_OFFSET;
	const spawnZ = cameraPosition.z + forwardZ * ARROW_SPAWN_OFFSET;

	const speed = arrowSpeedForDrawProgress(drawProgress);

	const velocityX = forwardX * speed;
	const velocityY = forwardY * speed;
	const velocityZ = forwardZ * speed;

	const arrowTypeIndex = getArrowTypeIndexByItemId(arrowItemId);

	new Arrow(
		player,
		spawnX,
		spawnY,
		spawnZ,
		velocityX,
		velocityY,
		velocityZ,
		arrowTypeIndex,
	);

	const netClient = player.networkManager?.netClient;

	if (netClient?.isConnected) {
		netClient.sendArrowShoot(
			spawnX,
			spawnY,
			spawnZ,
			velocityX,
			velocityY,
			velocityZ,
			arrowTypeIndex,
		);
		Arrow.ensureNetworkHandler(netClient);
	}

	if (!isCreative) {
		inventory.removeItems(arrowItemId, 1);
	}
}

function useSpawnEgg(player: Player): void {
	const inventory = player.playerInventory;
	const isCreative = player.stats.gamemode === Gamemodes.Creative;
	const hotbar = inventory.inventory[0];
	const selectedSlot = hotbar?.[player.playerHud.selectedHotbarSlot];
	const item = selectedSlot?.item;

	if (item == null) {
		return;
	}

	const itemDefinition = getRegisteredItemById(item.itemId);
	const mobType = itemDefinition?.spawnMobType;

	if (!mobType) {
		return;
	}

	const WATER_MOB_TYPES = new Set(["squid", "fish", "kraken"]);
	const isAquatic = WATER_MOB_TYPES.has(mobType);

	let hit = isAquatic ? pickWaterTarget(player) : pickTarget(player);
	if (!hit) {
		hit = isAquatic ? pickTarget(player) : pickWaterTarget(player);
	}
	if (!hit) return;

	let cellX: number;
	let cellY: number;
	let cellZ: number;
	if (isAquatic && hit.blockId === BlockType.Water) {
		cellX = hit.x;
		cellY = hit.y;
		cellZ = hit.z;
	} else {
		cellX = hit.x + hit.nx;
		cellY = hit.y + hit.ny;
		cellZ = hit.z + hit.nz;
	}

	if (isAquatic) {
		const block = getBlockByWorldCoords(cellX, cellY, cellZ);
		const above = getBlockByWorldCoords(cellX, cellY + 1, cellZ);
		const blockIsWater = block === BlockType.Water;
		const aboveIsClear = above === BlockType.Water || above === BlockType.Air;
		if (!blockIsWater || !aboveIsClear) {
			const candidates: [number, number, number][] = [
				[1, 0, 0],
				[-1, 0, 0],
				[0, 0, 1],
				[0, 0, -1],
				[1, -1, 0],
				[-1, -1, 0],
				[0, -1, 1],
				[0, -1, -1],
				[0, -1, 0],
			];
			for (const [dx, dy, dz] of candidates) {
				const cx = cellX + dx;
				const cy = cellY + dy;
				const cz = cellZ + dz;
				if (
					getBlockByWorldCoords(cx, cy, cz) === BlockType.Water &&
					(getBlockByWorldCoords(cx, cy + 1, cz) === BlockType.Water ||
						getBlockByWorldCoords(cx, cy + 1, cz) === BlockType.Air)
				) {
					const spawnX2 = cx + BLOCK_CENTER_OFFSET;
					const spawnZ2 = cz + BLOCK_CENTER_OFFSET;
					const spawnY2 = cy;
					const netClient2 = player.networkManager?.netClient;
					if (netClient2?.isConnected) {
						const typeId = SPAWN_EGG_MOB_TYPE_IDS[mobType];
						if (typeId === undefined) return;
						const registry2 = Map1.mobRegistry;
						const cfg2 = registry2?.getConfig(mobType);
						const yOff2 = cfg2?.spawnYOffset ?? DEFAULT_MOB_SPAWN_Y_OFFSET;
						netClient2.sendMobSpawnRequest(
							typeId,
							spawnX2,
							spawnY2 + yOff2,
							spawnZ2,
						);
					} else {
						const registry = Map1.mobRegistry;
						if (!registry) return;
						const config = registry.getConfig(mobType);
						if (!config) return;
						const spawnY =
							spawnY2 + (config.spawnYOffset ?? DEFAULT_MOB_SPAWN_Y_OFFSET);
						const mob = config.factory(
							spawnX2,
							spawnY,
							spawnZ2,
							Map1.mainScene,
						);
						mob.countsTowardMobCap = false;
						registry.addMob(mob);
					}
					if (!isCreative) {
						inventory.removeItems(item.itemId, 1);
					}
					return;
				}
			}
			return;
		}
	} else {
		if (
			getBlockByWorldCoords(cellX, cellY, cellZ) !== BlockType.Air ||
			getBlockByWorldCoords(cellX, cellY + 1, cellZ) !== BlockType.Air
		) {
			return;
		}
	}

	const spawnX = cellX + BLOCK_CENTER_OFFSET;
	const spawnZ = cellZ + BLOCK_CENTER_OFFSET;
	const netClient = player.networkManager?.netClient;

	if (netClient?.isConnected) {
		const typeId = SPAWN_EGG_MOB_TYPE_IDS[mobType];
		if (typeId === undefined) return;
		const registry = Map1.mobRegistry;
		const cfg = registry?.getConfig(mobType);
		const yOff = cfg?.spawnYOffset ?? DEFAULT_MOB_SPAWN_Y_OFFSET;
		netClient.sendMobSpawnRequest(typeId, spawnX, cellY + yOff, spawnZ);
	} else {
		const registry = Map1.mobRegistry;
		if (registry == null) return;
		const config = registry.getConfig(mobType);
		if (!config) {
			console.warn(`Spawn egg references unknown mob type: ${mobType}`);
			return;
		}
		const spawnY = cellY + (config.spawnYOffset ?? DEFAULT_MOB_SPAWN_Y_OFFSET);
		const mob = config.factory(spawnX, spawnY, spawnZ, Map1.mainScene);
		mob.countsTowardMobCap = false;
		registry.addMob(mob);
	}

	if (!isCreative) {
		inventory.removeItems(item.itemId, 1);
	}
}

function placeBoat(player: Player): void {
	const hit = pickWaterTarget(player);

	if (!hit) {
		return;
	}

	const hitX = hit.x;
	const hitY = hit.y;
	const hitZ = hit.z;

	if (getBlockByWorldCoords(hitX, hitY, hitZ) !== BlockType.Water) {
		return;
	}

	const spawnBlockY = hitY + 1;

	for (
		let checkY = spawnBlockY;
		checkY < spawnBlockY + BOAT_CHECK_HEIGHT;
		checkY++
	) {
		for (
			let checkX = hitX + BOAT_CHECK_MIN_X_OFFSET;
			checkX <= hitX + BOAT_CHECK_MAX_X_OFFSET;
			checkX++
		) {
			for (
				let checkZ = hitZ + BOAT_CHECK_MIN_Z_OFFSET;
				checkZ <= hitZ + BOAT_CHECK_MAX_Z_OFFSET;
				checkZ++
			) {
				const blockId = getBlockByWorldCoords(checkX, checkY, checkZ);

				if (isCollidableBlock(blockId)) {
					return;
				}
			}
		}
	}

	const spawnPosition = vec3(
		hitX + BLOCK_CENTER_OFFSET,
		spawnBlockY + BLOCK_CENTER_OFFSET,
		hitZ + BLOCK_CENTER_OFFSET,
	);

	new CustomBoat(player, GenerationParams.SEA_LEVEL, spawnPosition);
}

function useFood(player: Player): void {
	const inventory = player.playerInventory;
	const hotbar = inventory.inventory[0];
	const selectedSlot = hotbar?.[player.playerHud.selectedHotbarSlot];
	const item = selectedSlot?.item;

	if (item == null) {
		return;
	}

	const itemDefinition = getRegisteredItemById(item.itemId);
	if (itemDefinition?.useAction !== "use_food") {
		return;
	}

	player.stats.eat(itemDefinition.hunger ?? 20);

	if (player.stats.gamemode !== Gamemodes.Creative) {
		inventory.removeItems(item.itemId, 1);
	}
}


const EMPTY_BUCKET_ITEM_ID = 1018;

type RayHitSnapshot = {
	x: number;
	y: number;
	z: number;
	t: number;
	blockId: number;
	blockState: number;
};

function snapshotRayHit(hit: BlockRaycastHit | null): RayHitSnapshot | null {
	if (hit === null) return null;
	return {
		x: hit.x,
		y: hit.y,
		z: hit.z,
		t: hit.t,
		blockId: hit.blockId,
		blockState: hit.blockState,
	};
}

function isBucketReplaceableBlock(blockId: number): boolean {
	return (
		blockId === BlockType.Air ||
		blockId === BlockType.GrassCross ||
		blockId === BlockType.SavannahGrassCross ||
		blockId === BlockType.Grass006Cross
	);
}

function replaceHeldBucket(player: Player, newItemId: number): void {
	const inventory = player.playerInventory;
	const hotbar = inventory.inventory[0];
	const item = hotbar?.[player.playerHud.selectedHotbarSlot]?.item;
	if (item == null) return;

	inventory.removeItems(item.itemId, 1);
	inventory.createAndAddItem(newItemId, 1);
}

function notifyBlockBroken(
	player: Player,
	x: number,
	y: number,
	z: number,
	blockId: number,
): void {
	const networkManager = player.networkManager;
	if (networkManager?.isConnected === true) {
		networkManager.onBlockBroken(x, y, z, blockId);
	}
}

function notifyBlockPlaced(
	player: Player,
	x: number,
	y: number,
	z: number,
	blockId: number,
	blockState: number,
): void {
	const networkManager = player.networkManager;
	if (networkManager?.isConnected === true) {
		networkManager.onBlockPlaced(x, y, z, blockId, blockState);
	}
}

function fillBucket(player: Player): void {
	const liquidHit = snapshotRayHit(pickLiquidTarget(player));
	const blockHit = snapshotRayHit(pickTarget(player));

	const liquidIsCloser =
		liquidHit !== null && (blockHit === null || liquidHit.t <= blockHit.t);

	if (liquidIsCloser) {
		if (!isLiquidSourceBlock(liquidHit.blockId, liquidHit.blockState)) return;
		const liquid = getLiquidDefinitionByBlockId(liquidHit.blockId);
		if (liquid === null) return;

		deleteBlock(liquidHit.x, liquidHit.y, liquidHit.z);
		notifyBlockBroken(
			player,
			liquidHit.x,
			liquidHit.y,
			liquidHit.z,
			liquidHit.blockId,
		);
		replaceHeldBucket(player, liquid.bucketItemId);
		return;
	}

	if (blockHit === null || blockHit.blockId !== BlockType.Cauldron) return;
	if (getCauldronAmount(blockHit.blockState) !== CAULDRON_MAX_AMOUNT) return;

	const liquid = getCauldronLiquid(blockHit.blockState);
	if (liquid === null) return;

	setBlock(blockHit.x, blockHit.y, blockHit.z, BlockType.Cauldron, 0);
	notifyBlockPlaced(
		player,
		blockHit.x,
		blockHit.y,
		blockHit.z,
		BlockType.Cauldron,
		0,
	);
	replaceHeldBucket(player, liquid.bucketItemId);
}

function emptyBucket(player: Player): void {
	const inventory = player.playerInventory;
	const hotbar = inventory.inventory[0];
	const item = hotbar?.[player.playerHud.selectedHotbarSlot]?.item;
	if (item == null) return;

	const definition = getRegisteredItemById(item.itemId);
	const fluidBlockId = definition?.fluidBlockId;
	if (fluidBlockId === undefined) return;

	const liquid = getLiquidDefinitionByBlockId(fluidBlockId);
	if (liquid === null) return;

	const liquidHit = snapshotRayHit(pickLiquidTarget(player));
	const blockHit = snapshotRayHit(pickTarget(player));

	const cauldronIsCloser =
		blockHit !== null &&
		blockHit.blockId === BlockType.Cauldron &&
		(liquidHit === null || blockHit.t <= liquidHit.t);

	if (cauldronIsCloser) {
		const amount = getCauldronAmount(blockHit.blockState);
		if (amount >= CAULDRON_MAX_AMOUNT) return;

		const liquidType = getCauldronLiquidTypeFor(liquid);
		const existingType = getCauldronLiquidType(blockHit.blockState);
		if (existingType !== 0 && existingType !== liquidType) return;

		const newAmount = amount + CAULDRON_BUCKET_AMOUNT;
		const newState = makeCauldronState(
			liquidType,
			newAmount > CAULDRON_MAX_AMOUNT ? CAULDRON_MAX_AMOUNT : newAmount,
		);

		setBlock(blockHit.x, blockHit.y, blockHit.z, BlockType.Cauldron, newState);
		notifyBlockPlaced(
			player,
			blockHit.x,
			blockHit.y,
			blockHit.z,
			BlockType.Cauldron,
			newState,
		);
		replaceHeldBucket(player, EMPTY_BUCKET_ITEM_ID);
		return;
	}

	const hit = getPlacementHit(player);
	if (hit === null) return;

	const x = hit.pos.x;
	const y = hit.pos.y;
	const z = hit.pos.z;
	if (!isBucketReplaceableBlock(getBlockByWorldCoords(x, y, z))) return;

	setBlock(x, y, z, fluidBlockId, 0);
	notifyBlockPlaced(player, x, y, z, fluidBlockId, 0);
	replaceHeldBucket(player, EMPTY_BUCKET_ITEM_ID);
}

export const ItemUseActions: Readonly<Record<string, ItemUseAction>> = {
	use_tool: useTool,
	open_crafting: openCrafting,
	use_bow: useBow,
	use_spawn_egg: useSpawnEgg,
	place_boat: placeBoat,
	use_food: useFood,
	fill_bucket: fillBucket,
	empty_bucket: emptyBucket,
};
