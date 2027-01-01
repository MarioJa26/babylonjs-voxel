import { MAX_SHAPE_VARIANT_SOURCE_ID } from "./BlockMaterial";
import { BlockType } from "./BlockType";
import { FaceName } from "./FaceName";

export type BlockTextureDef = ([number, number] | undefined)[];

const MAX_BLOCK_TEXTURES = 1024;
const VIRTUAL_BLOCK_ID_START = 500;

const MASON_SHAPES = ["slab", "stairs", "half_wall", "pane", "fence"] as const;
type MasonShape = (typeof MASON_SHAPES)[number];

const MASON_SHAPE_COUNT = MASON_SHAPES.length;
const MAX_BLOCK_TYPE_ID = getMaxBlockTypeId();
const TEXTURE_CAPACITY = getTextureCapacity(MAX_BLOCK_TYPE_ID);

export const BlockFaceTileX = new Uint8Array(TEXTURE_CAPACITY * FaceName.Count);
export const BlockFaceTileY = new Uint8Array(TEXTURE_CAPACITY * FaceName.Count);

const CAULDRON_TOP_TILE_INDEX = 253;
const CAULDRON_BOTTOM_TILE_INDEX = 254;

const ANVIL_END_WEST_TILE_INDEX = 248;
const ANVIL_END_EAST_TILE_INDEX = 249;
const ANVIL_TOP_TILE_INDEX = 250;
const ANVIL_BOTTOM_TILE_INDEX = 251;

const TORCH_TOP_TILE_INDEX = 245;
const TORCH_BOTTOM_TILE_INDEX = 244;

export const BlockTextures: (BlockTextureDef | null)[] = buildBlockTextures(
	MAX_BLOCK_TYPE_ID,
	TEXTURE_CAPACITY,
);

function writeDirect(blockId: number, col: number, row: number): void {
	const baseIdx = blockId * FaceName.Count;
	if (baseIdx < 0 || baseIdx + FaceName.Count > BlockFaceTileX.length) return;
	for (let face = 0; face < FaceName.Count; face++) {
		const idx = baseIdx + face;
		BlockFaceTileX[idx] = col;
		BlockFaceTileY[idx] = row;
	}
}

function writeFaceDirect(
	blockId: number,
	face: FaceName,
	col: number,
	row: number,
): void {
	const idx = blockId * FaceName.Count + face;
	if (idx < 0 || idx >= BlockFaceTileX.length) return;
	BlockFaceTileX[idx] = col;
	BlockFaceTileY[idx] = row;
}

function buildBlockTextures(
	maxId: number,
	size: number,
): (BlockTextureDef | null)[] {
	const result: (BlockTextureDef | null)[] = new Array(size).fill(null);

	for (let id = 1; id <= maxId; id++) {
		const atlasIndex = id - 1;
		writeDirect(id, atlasIndex & 15, atlasIndex >> 4);
	}

	writeDirect(90, 34 & 15, 34 >> 4);

	for (let id = 1; id <= Math.min(maxId, MAX_SHAPE_VARIANT_SOURCE_ID); id++) {
		const atlasIndex = id - 1;
		const col = atlasIndex & 15;
		const row = atlasIndex >> 4;
		const virtualBase = VIRTUAL_BLOCK_ID_START + (id - 1) * MASON_SHAPE_COUNT;
		for (let shapeIdx = 0; shapeIdx < MASON_SHAPE_COUNT; shapeIdx++) {
			writeDirect(virtualBase + shapeIdx, col, row);
		}
	}
	writeDirect(90, 34 & 15, 34 >> 4);

	writeFaceDirect(
		BlockType.Cauldron,
		FaceName.Top,
		CAULDRON_TOP_TILE_INDEX & 15,
		CAULDRON_TOP_TILE_INDEX >> 4,
	);
	writeFaceDirect(
		BlockType.Cauldron,
		FaceName.Bottom,
		CAULDRON_BOTTOM_TILE_INDEX & 15,
		CAULDRON_BOTTOM_TILE_INDEX >> 4,
	);

	writeFaceDirect(
		BlockType.Anvil,
		FaceName.West,
		ANVIL_END_WEST_TILE_INDEX & 15,
		ANVIL_END_WEST_TILE_INDEX >> 4,
	);
	writeFaceDirect(
		BlockType.Anvil,
		FaceName.East,
		ANVIL_END_EAST_TILE_INDEX & 15,
		ANVIL_END_EAST_TILE_INDEX >> 4,
	);
	writeFaceDirect(
		BlockType.Anvil,
		FaceName.Top,
		ANVIL_TOP_TILE_INDEX & 15,
		ANVIL_TOP_TILE_INDEX >> 4,
	);
	writeFaceDirect(
		BlockType.Anvil,
		FaceName.Bottom,
		ANVIL_BOTTOM_TILE_INDEX & 15,
		ANVIL_BOTTOM_TILE_INDEX >> 4,
	);

	writeFaceDirect(
		BlockType.Torch,
		FaceName.Top,
		TORCH_TOP_TILE_INDEX & 15,
		TORCH_TOP_TILE_INDEX >> 4,
	);
	writeFaceDirect(
		BlockType.Torch,
		FaceName.Bottom,
		TORCH_BOTTOM_TILE_INDEX & 15,
		TORCH_BOTTOM_TILE_INDEX >> 4,
	);

	const BELT_ARROW_TILE_START = 182;
	for (const firstBelt of [
		BlockType.WoodenBeltNorth,
		BlockType.IronBeltNorth,
	]) {
		for (let facingIndex = 0; facingIndex < 4; facingIndex++) {
			const tile = BELT_ARROW_TILE_START + facingIndex;
			writeFaceDirect(
				firstBelt + facingIndex,
				FaceName.Top,
				tile & 15,
				tile >> 4,
			);
		}
	}

	for (const universalBelt of [BlockType.WoodenBelt, BlockType.IronBelt]) {
		writeFaceDirect(
			universalBelt,
			FaceName.Top,
			BELT_ARROW_TILE_START & 15,
			BELT_ARROW_TILE_START >> 4,
		);
	}

	const woodenBeltTile = BlockType.WoodenBelt - 1;
	for (let id = BlockType.Splitter; id <= BlockType.SplitterWest; id++) {
		writeDirect(id, woodenBeltTile & 15, woodenBeltTile >> 4);
	}
	for (let facingIndex = 0; facingIndex < 4; facingIndex++) {
		const tile = BELT_ARROW_TILE_START + facingIndex;
		writeFaceDirect(
			BlockType.SplitterNorth + facingIndex,
			FaceName.Top,
			tile & 15,
			tile >> 4,
		);
	}
	writeFaceDirect(
		BlockType.Splitter,
		FaceName.Top,
		BELT_ARROW_TILE_START & 15,
		BELT_ARROW_TILE_START >> 4,
	);

	return result;
}

function createTileDef(col: number, row: number): BlockTextureDef {
	const def = new Array<[number, number] | undefined>(FaceName.Count);
	def[FaceName.All] = [col, row];
	return def;
}

function writePackedTiles(blockId: number, def: BlockTextureDef): void {
	const baseIdx = blockId * FaceName.Count;

	if (baseIdx < 0 || baseIdx + FaceName.Count > BlockFaceTileX.length) {
		return;
	}

	const allTile = def[FaceName.All];

	for (let face = 0; face < FaceName.Count; face++) {
		const tile = def[face] ?? allTile;
		if (!tile) continue;

		const idx = baseIdx + face;
		BlockFaceTileX[idx] = tile[0];
		BlockFaceTileY[idx] = tile[1];
	}
}

function getTileFromResult(
	result: (BlockTextureDef | null)[],
	blockId: number,
): [number, number] | null {
	const def = result[blockId];
	if (!def) return null;

	const uv = def[FaceName.All];
	if (!uv || uv.length < 2) return null;

	return [uv[0], uv[1]];
}

function getMaxBlockTypeId(): number {
	let maxId = 0;

	for (const key in BlockType) {
		const value = BlockType[key as keyof typeof BlockType];
		if (value > maxId) {
			maxId = value;
		}
	}

	return maxId;
}

function getTextureCapacity(maxBlockTypeId: number): number {
	if (maxBlockTypeId <= 0) return MAX_BLOCK_TEXTURES;

	const variantSourceMax = Math.min(
		maxBlockTypeId,
		MAX_SHAPE_VARIANT_SOURCE_ID,
	);
	const maxVirtualId =
		VIRTUAL_BLOCK_ID_START +
		(variantSourceMax - 1) * MASON_SHAPE_COUNT +
		(MASON_SHAPE_COUNT - 1);

	return Math.max(MAX_BLOCK_TEXTURES, maxBlockTypeId + 1, maxVirtualId + 1);
}

export function getVirtualBlockId(
	sourceBlockId: number,
	shape: string,
): number | null {
	const shapeIdx = MASON_SHAPES.indexOf(shape as MasonShape);
	if (shapeIdx < 0) return null;

	return (
		VIRTUAL_BLOCK_ID_START + (sourceBlockId - 1) * MASON_SHAPE_COUNT + shapeIdx
	);
}

export function setBlockAtlasTile(
	blockId: number,
	col: number,
	row: number,
): void {
	while (BlockTextures.length <= blockId) {
		BlockTextures.push(null);
	}

	const def = createTileDef(col, row);
	BlockTextures[blockId] = def;
	writePackedTiles(blockId, def);
}

export function getAtlasTile(blockId: number | null): [number, number] | null {
	if (blockId === null) return null;
	const blockTexture = BlockTextures[blockId];
	if (blockTexture) {
		const uv =
			blockTexture[FaceName.All] ??
			blockTexture[FaceName.Side] ??
			blockTexture[FaceName.Top] ??
			blockTexture[FaceName.Bottom];
		if (uv && uv.length >= 2) return [uv[0], uv[1]];
	}
	if (blockId < 0 || blockId >= TEXTURE_CAPACITY) return null;
	const base = blockId * FaceName.Count + FaceName.All;
	if (base < 0 || base >= BlockFaceTileX.length) return null;
	return [BlockFaceTileX[base], BlockFaceTileY[base]];
}

export function getFaceAtlasTile(
	blockId: number | null,
	face: FaceName,
): [number, number] | null {
	if (blockId === null) return null;
	const blockTexture = BlockTextures[blockId];
	if (blockTexture) {
		const uv = blockTexture[face] ?? blockTexture[FaceName.All];
		if (uv && uv.length >= 2) return [uv[0], uv[1]];
	}
	if (blockId < 0 || blockId >= TEXTURE_CAPACITY) return null;
	const base = blockId * FaceName.Count;
	if (base < 0 || base + face >= BlockFaceTileX.length) return null;
	return [BlockFaceTileX[base + face], BlockFaceTileY[base + face]];
}
