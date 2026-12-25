import { playBlockPlace } from "@/code/Audio/SurfaceAudio";
import type { ShaderMaterial } from "@/code/Engine";
import type { IUsable } from "@/code/Interface/IUsable";
import { playPlace } from "@/code/Maps/PlayParticles";
import type { BoatChunk } from "@/code/World/Boat/BoatChunk";
import {
	getBlockByWorldCoords,
	getLightByWorldCoords,
	setBlock,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { isLiquidBlockId } from "@/code/World/Liquid/LiquidRegistry";
import {
	beltBlockFor,
	beltFacingForBlock,
	facingFromYaw,
	isIronBelt,
	splitterBlockFor,
	splitterFacingForBlock,
} from "@/code/World/Machines/MachineManager";
import { FACING_DELTAS, type Facing } from "@/code/World/Machines/MachineTypes";
import {
	getShapeForBlockId,
	isRegisteredBlockId,
} from "@/code/World/Shape/BlockShapes";
import { getSliceAxis } from "@/code/World/Shape/BlockShapeTransforms";
import { BlockType } from "@/code/World/Texture/BlockType";
import { TextureDefinitions } from "@/code/World/Texture/TextureDefinitions";
import { Map1 } from "../../Maps/Map1";
import {
	getPlacementHit,
	pickBlock,
} from "../Hud/BlockHighlight/BlockRaycaster";
import type { Player } from "../Player";
import { Gamemodes } from "../State/PlayerStats";
import { drawCubeIcon, iconAtlasesReadyPromise } from "./CubeIcon";
import {
	canStackTogether,
	isDepleted,
	repairAmount,
	toolLookupId,
} from "./Durability";
import { getRegisteredItemById } from "./ItemRegistry";
import { ItemUseActions } from "./ItemUseActions";
import { getToolMaxDurability } from "./ProceduralTools";
import type { ItemDefinition } from "./Types/InventoryTypes";

const QUARTER_TURN = Math.PI * 0.5;
const TWO_PI = Math.PI * 2;
const HALF_QUARTER = QUARTER_TURN * 0.5;
const INV_QUARTER = 1 / QUARTER_TURN;
const CANVAS_SIZE = 64;

const DEPLETED_ITEM_CLASS = "inventory-item--depleted";
const SLICE_ROTATE_VERTICAL_DEFAULT = true;

interface BoatCtx {
	boatChunk: BoatChunk;
	localX: number;
	localY: number;
	localZ: number;
	localHitNx: number;
	localHitNy: number;
	localHitNz: number;
}

let _boatCtx: BoatCtx | null = null;

let _onBlockPlaced:
	| ((
			x: number,
			y: number,
			z: number,
			blockId: number,
			blockState: number,
	  ) => void)
	| null = null;

export function setOnBlockPlaced(
	callback: (
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState: number,
	) => void,
): void {
	_onBlockPlaced = callback;
}

function beltFacingForPlacement(
	x: number,
	y: number,
	z: number,
	yaw: number,
): Facing {
	const desired = facingFromYaw(yaw);
	for (let facing = 0; facing < 4; facing++) {
		const [dx, dz] = FACING_DELTAS[facing];
		const behindId = getBlockByWorldCoords(x - dx, y, z - dz);
		if (behindId === undefined || behindId === 0) continue;
		if (
			beltFacingForBlock(behindId) === facing ||
			splitterFacingForBlock(behindId) === facing
		) {
			if (desired === (((facing + 2) & 3) as Facing)) return facing as Facing;
		}
	}
	return desired;
}

function splitterFacingForPlacement(
	x: number,
	y: number,
	z: number,
	yaw: number,
): Facing {
	const desired = facingFromYaw(yaw);
	for (let facing = 0; facing < 4; facing++) {
		const [dx, dz] = FACING_DELTAS[facing];
		const [rdx, rdz] = FACING_DELTAS[(facing + 1) & 3];
		for (const behindId of [
			getBlockByWorldCoords(x - dx, y, z - dz),
			getBlockByWorldCoords(x + rdx - dx, y, z + rdz - dz),
		]) {
			if (behindId === undefined || behindId === 0) continue;
			if (
				beltFacingForBlock(behindId) === facing ||
				splitterFacingForBlock(behindId) === facing
			) {
				if (desired === (((facing + 2) & 3) as Facing)) {
					return facing as Facing;
				}
			}
		}
	}
	return desired;
}

export class Item implements IUsable {
	name: string;
	description: string;
	icon: string;
	material: ShaderMaterial | undefined;

	itemId = 1;
	blockId: number | null = null;
	blockState = 0;
	row: number;
	col: number;
	durability = 0;
	maxDurability = 0;

	private _maxStack = 64;
	private _stackSize = 1;
	private _div: HTMLDivElement | null = null;
	private _stackLabel: HTMLSpanElement | null = null;
	private _cubeCanvas: HTMLCanvasElement | null = null;
	private _useAction: ((player: Player) => void) | null = null;
	private _iconReadyDrawn = false;

	constructor(
		name: string,
		description: string,
		icon: string,
		row: number,
		col: number,
		maxStack?: number,
	) {
		this.name = name;
		this.description = description;
		this.icon = icon;
		this.row = row;
		this.col = col;
		if (maxStack !== undefined) {
			this._maxStack = maxStack > 1 ? maxStack | 0 : 1;
			if (this._stackSize > this._maxStack) this._stackSize = this._maxStack;
		}
	}

	get div(): HTMLDivElement {
		if (this._div === null) this._initDom();
		return this._div!;
	}

	private _initDom(): void {
		const div = document.createElement("div");
		div.classList.add("inventory-item");

		const canvas = document.createElement("canvas");
		canvas.width = CANVAS_SIZE;
		canvas.height = CANVAS_SIZE;
		div.appendChild(canvas);

		const label = document.createElement("span");
		label.classList.add("stack-label");
		label.innerText = String(this._stackSize);
		div.appendChild(label);

		div.draggable = true;
		div.addEventListener("dragstart", this._onDragStart, false);

		this._div = div;
		this._cubeCanvas = canvas;
		this._stackLabel = label;

		this._refreshIcon();
		this._applyDepletedStyle();
	}

	private _applyDepletedStyle(): void {
		const div = this._div;
		if (div === null) return;
		div.classList.toggle(DEPLETED_ITEM_CLASS, this.isSpent);
	}

	private _onDragStart = (e: DragEvent): void => {
		const dt = e.dataTransfer;
		if (dt) {
			dt.setData("text/plain", `inv:${this.itemId}`);
			dt.setData("inv-id", String(this.itemId));
		}
	};

	private static _fromDef(def: ItemDefinition, row: number, col: number): Item {
		const item = new Item(
			def.name,
			def.description ?? def.name,
			def.icon ?? "",
			row,
			col,
			def.maxStack,
		);
		item.itemId = def.id;
		item.blockId = def.blockId ?? def.id;
		item.blockState = def.blockState ?? 0;
		item.maxDurability = def.maxDurability ?? getToolMaxDurability(def.id);
		item.durability = item.maxDurability;

		if (def.useAction === "place_block") {
			item._useAction = Item._placeAction;
		} else if (def.useAction) {
			item._useAction = ItemUseActions[def.useAction] ?? null;
			if (!item._useAction) {
				console.warn(`Unknown item use action: ${def.useAction}`);
			}
		}

		return item;
	}

	static createById(itemId: number, row = -1, col = -1): Item {
		const def = getRegisteredItemById(itemId);
		if (def !== null && def !== undefined) return Item._fromDef(def, row, col);

		const len = TextureDefinitions.length;
		for (let i = 0; i < len; i++) {
			if (TextureDefinitions[i].id === itemId) {
				const t = TextureDefinitions[i];
				const item = new Item(t.name, "Crafted Item", "", row, col);
				item.itemId = itemId;
				item.blockId = itemId;
				item.blockState = 0;
				return item;
			}
		}
		throw new Error("Item not found");
	}

	public static clone(
		source: Item,
		stackSize: number,
		row = -1,
		col = -1,
	): Item | null {
		try {
			const copy = Item.createById(source.itemId, row, col);
			copy.blockId = source.blockId;
			copy.blockState = source.blockState;
			copy.maxDurability = source.maxDurability;
			copy.durability = source.durability;
			copy.stackSize = stackSize;
			copy.refreshIconStyle();
			return copy;
		} catch {
			return null;
		}
	}

	get hasUseAction(): boolean {
		return (
			this._useAction !== null ||
			(this.blockId !== null && isRegisteredBlockId(this.blockId))
		);
	}

	use(player: Player): void {
		const action = this._useAction;
		if (action !== null) {
			action(player);
			return;
		}

		if (this.blockId !== null && isRegisteredBlockId(this.blockId)) {
			Item._placeAction(player);
		}
	}

	private static _placeAction(player: Player): void {
		Item.place(player);
	}

	static place(player: Player): void {
		const blockNumber = pickBlock(player);
		if (blockNumber === BlockType.CraftingTable) return;

		const hit = getPlacementHit(player);
		if (!hit) return;

		const hotbar = player.playerInventory.inventory[0];
		const slot = player.playerHud.selectedHotbarSlot;
		const item = hotbar?.[slot]?.item;
		if (item === null || item === undefined) return;

		const blockId = item.blockId ?? item.itemId;
		let blockState = isLiquidBlockId(blockId) ? 0 : (item.blockState ?? 0);

		const shape = getShapeForBlockId(blockId);
		const yaw = player.playerCamera.cameraYaw;
		const hasSlice = (blockState >> 3) & 7;

		let rotation = 0;
		let slice = 0;
		let flipY = false;

		if (hasSlice > 0) {
			const sliceBits = blockState & ~7;
			const existingRotation = blockState & 7;
			const originalSliceAxis = getSliceAxis(existingRotation);

			rotation = existingRotation & 3;

			if (originalSliceAxis !== 1 && SLICE_ROTATE_VERTICAL_DEFAULT) {
				rotation = Item._wallRotFromYaw(yaw);
			}

			const sliceAxis = getSliceAxis(rotation);

			flipY = (existingRotation & 4) !== 0;

			if (sliceAxis === 1) {
				if (hit.ny === -1) {
					flipY = true;
				} else if (hit.ny === 1) {
					flipY = false;
				} else {
					flipY = hit.hitFracY > 0.5;
				}
			} else if (sliceAxis === 0) {
				flipY = hit.nx !== 0 ? hit.nx < 0 : hit.hitFracX > 0.5;
			} else {
				flipY = hit.nz !== 0 ? hit.nz < 0 : hit.hitFracZ > 0.5;
			}

			blockState = sliceBits | (flipY ? 4 : 0) | rotation;
			slice = (blockState >> 3) & 7;
		} else if (shape.rotateY) {
			rotation = Item._blockRotationFromYaw(yaw);
			flipY = (shape.allowFlipY && hit.ny === -1) || hit.hitFracY > 0.5;
			blockState = (blockState & ~7) | (flipY ? 4 : 0) | rotation;
		}

		const pos = hit.pos;
		const x = pos.x;
		const y = pos.y;
		const z = pos.z;

		if (
			player.playerVehicle.wouldBlockOverlapPlayer(
				x,
				y,
				z,
				shape,
				rotation,
				slice,
				flipY,
			)
		) {
			return;
		}

		const mobRegistry = Map1.mobRegistry;
		if (mobRegistry !== null && mobRegistry !== undefined) {
			const x1 = x + 1;
			const y1 = y + 1;
			const z1 = z + 1;

			const mobs = mobRegistry.getMobsInRegion(x, y, z, x1, y1, z1);

			for (const mob of mobs) {
				const mp = mob.position;

				if (
					mp.x >= x &&
					mp.x < x1 &&
					mp.y >= y &&
					mp.y < y1 &&
					mp.z >= z &&
					mp.z < z1
				) {
					return;
				}
			}
		}

		const boatCtx = Item._extractBoatCtx(hit.dynamicContext);
		if (boatCtx !== null) {
			const plX = boatCtx.localX + boatCtx.localHitNx;
			const plY = boatCtx.localY + boatCtx.localHitNy;
			const plZ = boatCtx.localZ + boatCtx.localHitNz;

			if (boatCtx.boatChunk.isInsideLocalBounds(plX, plY, plZ)) {
				const worldCenter = boatCtx.boatChunk.localToWorldCenter(plX, plY, plZ);
				const packedLight = getLightByWorldCoords(
					worldCenter.x,
					worldCenter.y,
					worldCenter.z,
				);
				let placedBoatBlockId = blockId;
				let placedBoatState = blockState;
				if (
					blockId === BlockType.WoodenBelt ||
					blockId === BlockType.IronBelt
				) {
					placedBoatBlockId = beltBlockFor(
						isIronBelt(blockId),
						facingFromYaw(yaw),
					);
					placedBoatState = 0;
				}
				boatCtx.boatChunk.setBlockLocal(
					plX,
					plY,
					plZ,
					placedBoatBlockId,
					placedBoatState,
				);
				playPlace(
					worldCenter.x,
					worldCenter.y,
					worldCenter.z,
					blockId,
					packedLight,
				);
				playBlockPlace(blockId);
				if (player.stats.gamemode !== Gamemodes.Creative) {
					player.playerInventory.removeItems(item.itemId, 1);
				}
				return;
			}
		}

		let placedBlockId = blockId;
		let placedState = blockState;
		let splitterPartner: { x: number; z: number } | null = null;
		if (blockId === BlockType.WoodenBelt || blockId === BlockType.IronBelt) {
			placedBlockId = beltBlockFor(
				isIronBelt(blockId),
				beltFacingForPlacement(x, y, z, yaw),
			);
			placedState = 0;
		} else if (blockId === BlockType.Splitter) {
			const facing = splitterFacingForPlacement(x, y, z, yaw);
			placedBlockId = splitterBlockFor(facing);
			placedState = 0;
			const [rdx, rdz] = FACING_DELTAS[(facing + 1) & 3];
			const partnerId = getBlockByWorldCoords(x + rdx, y, z + rdz);
			if (partnerId === undefined || partnerId !== 0) return;
			splitterPartner = { x: x + rdx, z: z + rdz };
		}

		const packedLight = getLightByWorldCoords(x + 0.5, y + 0.5, z + 0.5);
		setBlock(x, y, z, placedBlockId, placedState);
		playPlace(x + 0.5, y + 0.5, z + 0.5, blockId, packedLight);
		playBlockPlace(blockId);
		_onBlockPlaced?.(x, y, z, placedBlockId, placedState);
		if (splitterPartner !== null) {
			setBlock(splitterPartner.x, y, splitterPartner.z, placedBlockId, 0);
			_onBlockPlaced?.(
				splitterPartner.x,
				y,
				splitterPartner.z,
				placedBlockId,
				0,
			);
		}
		if (player.stats.gamemode !== Gamemodes.Creative) {
			player.playerInventory.removeItems(item.itemId, 1);
		}
	}

	private static _extractBoatCtx(context: unknown): BoatCtx | null {
		if (context === null || typeof context !== "object") return null;

		const c = context as Record<string, unknown>;
		if (
			c.kind !== "boatChunk" ||
			c.boatChunk === null ||
			c.boatChunk === undefined
		) {
			return null;
		}

		const lx = c.localX;
		const ly = c.localY;
		const lz = c.localZ;
		const hnx = c.localHitNx;
		const hny = c.localHitNy;
		const hnz = c.localHitNz;

		if (
			typeof lx !== "number" ||
			typeof ly !== "number" ||
			typeof lz !== "number" ||
			typeof hnx !== "number" ||
			typeof hny !== "number" ||
			typeof hnz !== "number"
		) {
			return null;
		}

		const boatChunk = c.boatChunk as BoatChunk;

		if (_boatCtx === null) {
			_boatCtx = {
				boatChunk,
				localX: lx,
				localY: ly,
				localZ: lz,
				localHitNx: hnx,
				localHitNy: hny,
				localHitNz: hnz,
			};
		} else {
			_boatCtx.boatChunk = boatChunk;
			_boatCtx.localX = lx;
			_boatCtx.localY = ly;
			_boatCtx.localZ = lz;
			_boatCtx.localHitNx = hnx;
			_boatCtx.localHitNy = hny;
			_boatCtx.localHitNz = hnz;
		}

		return _boatCtx;
	}
	private static _blockRotationFromYaw(yaw: number): number {
		let rotation = Item._yawQuarter(yaw);
		rotation = (rotation ^ 2) & 3;
		return (4 - rotation) & 3;
	}
	private static _wallRotFromYaw(yaw: number): number {
		const qi = Item._yawQuarter(yaw);

		return (qi & 1) !== 0 ? 1 : 2;
	}
	private static _yawQuarter(yaw: number): number {
		let normalized = yaw % TWO_PI;
		if (normalized < 0) normalized += TWO_PI;
		return (((normalized + HALF_QUARTER) * INV_QUARTER) | 0) & 3;
	}

	private _refreshIcon(): void {
		if (isRegisteredBlockId(this.blockId)) {
			if (this._cubeCanvas !== null) this._cubeCanvas.style.display = "";
			if (!this._iconReadyDrawn) {
				this._iconReadyDrawn = true;
				iconAtlasesReadyPromise.then(() => this._drawCube());
				return;
			}
			this._drawCube();
			return;
		}
		if (this._cubeCanvas !== null) this._cubeCanvas.style.display = "none";
		const div = this._div;
		if (div !== null) {
			div.style.backgroundImage = this.icon ? `url(${this.icon})` : "";
			div.style.backgroundSize = "contain";
			div.style.backgroundPosition = "center";
			div.style.backgroundRepeat = "no-repeat";
		}
	}

	public refreshIconStyle(): void {
		this._refreshIcon();
	}

	private _drawCube(): void {
		const canvas = this._cubeCanvas;
		if (canvas === null) return;
		const ctx = canvas.getContext("2d");
		if (ctx === null) return;

		drawCubeIcon(ctx, this.blockId);
	}


	public get isDurable(): boolean {
		return this.maxDurability > 0;
	}

	public get isSpent(): boolean {
		return isDepleted(this.durability, this.maxDurability);
	}

	public getToolLookupId(): number {
		return toolLookupId(this.itemId, this.durability, this.maxDurability);
	}

	public wearDurability(amount: number): boolean {
		if (amount <= 0 || this.maxDurability <= 0) return false;
		if (this.durability <= 0) return false;
		this.durability = Math.max(0, this.durability - amount);
		if (this.durability === 0) this._applyDepletedStyle();
		return true;
	}

	public repairDurability(amount: number): number {
		const restored = repairAmount(this.durability, this.maxDurability, amount);

		if (restored <= 0) return 0;

		const wasSpent = this.durability <= 0;
		this.durability += restored;

		if (wasSpent) {
			this._applyDepletedStyle();
		}

		return restored;
	}

	public repairFully(): number {
		return this.repairDurability(this.maxDurability);
	}

	public getDurabilityFraction(): number {
		if (this.maxDurability <= 0) return 1;
		return this.durability / this.maxDurability;
	}

	public static stackItemAtoB(itemA: Item, itemB: Item): number {
		if (itemA.itemId !== itemB.itemId) return itemA._stackSize;
		if (!canStackTogether(itemA, itemB)) return itemA._stackSize;
		const combined = itemA._stackSize + itemB._stackSize;
		const bMax = itemB._maxStack;
		const bNew = combined > bMax ? bMax : combined;
		itemB._stackSize = bNew;
		itemB._updateLabel();
		const aRemain = combined - bNew;
		itemA._stackSize = aRemain;
		itemA._updateLabel();
		if (aRemain <= 0) {
			const div = itemA._div;
			if (div !== null) {
				const parent = div.parentElement;
				if (parent !== null) parent.removeChild(div);
			}
			return 0;
		}
		return aRemain;
	}

	private _updateLabel(): void {
		const label = this._stackLabel;
		if (label !== null) {
			label.innerText = String(this._stackSize);
		}
	}

	public set stackSize(value: number) {
		const normalized = Number.isFinite(value) ? Math.max(0, value | 0) : 0;
		this._stackSize = normalized > this._maxStack ? this._maxStack : normalized;
		this._updateLabel();
	}

	public get stackSize(): number {
		return this._stackSize;
	}

	public get maxStack(): number {
		return this._maxStack;
	}
}
