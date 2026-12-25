import { BlockType } from "../../World/Texture/BlockType";
import type { Biome } from "../Biome/BiomeTypes";
import type { PlaceBlockFn } from "../Surface/SurfaceGenerator";
import type { IWorldFeature } from "./IWorldFeature";
import {
	MINESHAFT_CELL_HEIGHT,
	MINESHAFT_GRID_SPAN,
	MINESHAFT_MIN_FLOOR_Y,
	type MineshaftLayout,
	type MineshaftRect,
} from "./MineshaftLayout";
import {
	buildMineshaftLayoutAt,
	MINESHAFT_REGION,
	resolveMineshaftInRegion,
} from "./MineshaftSeal";
import { chunkWorldBounds } from "./RegionFeature";


export const MINESHAFT_LIGHT_EMITTERS: ReadonlySet<number> = new Set([
	10, 11, 24, 94,
]);

const AIR = BlockType.Air;
const FLOOR = BlockType.Cobblestone03;
const WALL = BlockType.StoneTileWall;
const PLANK = BlockType.WoodPlanks;
const TIMBER = BlockType.WoodPlankWall;
const POST = BlockType.BarkBrown02;
const CRATE = BlockType.WoodCrate;

const STAIR_HEADROOM = 3;

const CORRIDOR_HEADROOM = MINESHAFT_CELL_HEIGHT;

let _memoKey = "";
let _memoLayout: MineshaftLayout | null = null;

function buildMemoised(
	shaftId: number,
	centerX: number,
	centerZ: number,
	seed: number,
): MineshaftLayout | null {
	const key = `${shaftId}:${centerX}:${centerZ}:${seed}`;
	if (key !== _memoKey) {
		_memoKey = key;
		_memoLayout = buildMineshaftLayoutAt({ shaftId, centerX, centerZ }, seed);
	}
	return _memoLayout;
}

export { MINESHAFT_REGION };

export class MineshaftFeature implements IWorldFeature {
	public readonly verticalBounds = {
		minWorldY: MINESHAFT_MIN_FLOOR_Y - 2,
		maxWorldY: 420,
	};

	public generate(
		chunkX: number,
		_chunkY: number,
		chunkZ: number,
		_biome: Biome,
		placeBlock: PlaceBlockFn,
		seed: number,
		chunkSize: number,
		generatingChunkX: number,
		generatingChunkZ: number,
	): void {
		const resolved = resolveMineshaftInRegion(chunkX, chunkZ, chunkSize, seed);
		if (!resolved) return;

		const bounds = chunkWorldBounds(
			generatingChunkX,
			generatingChunkZ,
			chunkSize,
		);
		const reach = MINESHAFT_GRID_SPAN / 2 + 2;
		if (
			resolved.centerX + reach < bounds.minX ||
			resolved.centerX - reach >= bounds.maxX ||
			resolved.centerZ + reach < bounds.minZ ||
			resolved.centerZ - reach >= bounds.maxZ
		) {
			return;
		}

		const layout = buildMemoised(
			resolved.shaftId,
			resolved.centerX,
			resolved.centerZ,
			seed,
		);
		if (!layout) return;

		this.#write(layout, placeBlock);
	}


	#write(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		this.#writeCells(layout, placeBlock);
		this.#writeCorridors(layout, placeBlock);
		this.#writeStairs(layout, placeBlock);
		this.#writeEntrance(layout, placeBlock);
		this.#writeCrates(layout, placeBlock);
	}

	#writeCells(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		for (const cell of layout.cells) {
			const { rect, interior, floorY, ceilingY } = cell;

			fill(placeBlock, rect, floorY, FLOOR);
			fill(placeBlock, rect, ceilingY, WALL);

			for (let y = floorY + 1; y < ceilingY; y++) {
				for (let x = rect.x0; x <= rect.x1; x++) {
					place(placeBlock, x, y, rect.z0, WALL);
					place(placeBlock, x, y, rect.z1, WALL);
				}
				for (let z = rect.z0 + 1; z < rect.z1; z++) {
					place(placeBlock, rect.x0, y, z, WALL);
					place(placeBlock, rect.x1, y, z, WALL);
				}
				place(placeBlock, rect.x0, y, rect.z0, TIMBER);
			}

			for (let y = floorY + 1; y < ceilingY; y++) {
				fill(placeBlock, interior, y, AIR);
			}
		}
	}

	#writeCorridors(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		for (const corridor of layout.corridors) {
			const lo = Math.min(corridor.from, corridor.to);
			const hi = Math.max(corridor.from, corridor.to);

			for (let p = lo; p <= hi; p++) {
				for (let w = 0; w < corridor.width; w++) {
					const x = corridor.axis === "x" ? p : corridor.center + w;
					const z = corridor.axis === "x" ? corridor.center + w : p;

					place(placeBlock, x, corridor.floorY, z, FLOOR);
					place(
						placeBlock,
						x,
						corridor.floorY + CORRIDOR_HEADROOM + 1,
						z,
						WALL,
					);
					for (let h = 1; h <= CORRIDOR_HEADROOM; h++) {
						place(placeBlock, x, corridor.floorY + h, z, AIR);
					}
				}
			}
		}
	}

	#writeStairs(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		for (const stair of layout.stairs) {
			const lo = Math.min(stair.from, stair.to);
			const hi = Math.max(stair.from, stair.to);

			for (let p = lo; p <= hi; p++) {
				const surface = stair.topY - stair.dir * (p - stair.from);

				for (let w = 0; w < stair.width; w++) {
					const x = stair.axis === "x" ? p : stair.center + w;
					const z = stair.axis === "x" ? stair.center + w : p;

					place(placeBlock, x, surface - 1, z, FLOOR);
					for (let h = 0; h < STAIR_HEADROOM; h++) {
						place(placeBlock, x, surface + h, z, AIR);
					}
				}
			}
		}
	}

	#writeEntrance(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		const { deck, deckY, roofY, hatch, posts } = layout.entrance;

		for (let y = deckY + 1; y < roofY; y++) {
			fill(placeBlock, deck, y, AIR);
		}

		for (let x = deck.x0; x <= deck.x1; x++) {
			for (let z = deck.z0; z <= deck.z1; z++) {
				if (x >= hatch.x0 && x <= hatch.x1) continue;
				if (z >= hatch.z0 && z <= hatch.z1) continue;
				place(placeBlock, x, deckY, z, PLANK);
			}
		}

		for (const [px, pz] of posts) {
			for (let y = deckY + 1; y < roofY; y++) {
				place(placeBlock, px, y, pz, POST);
			}
		}

		fill(placeBlock, deck, roofY, PLANK);
		fill(placeBlock, deck, roofY + 1, WALL);
	}

	#writeCrates(layout: MineshaftLayout, placeBlock: PlaceBlockFn): void {
		for (const crate of layout.crates) {
			place(placeBlock, crate.x, crate.y, crate.z, CRATE);
		}
	}
}


function place(
	placeBlock: PlaceBlockFn,
	x: number,
	y: number,
	z: number,
	blockId: number,
): void {
	placeBlock(x, y, z, blockId, true);
}

function fill(
	placeBlock: PlaceBlockFn,
	rect: MineshaftRect,
	y: number,
	blockId: number,
): void {
	for (let x = rect.x0; x <= rect.x1; x++) {
		for (let z = rect.z0; z <= rect.z1; z++) {
			placeBlock(x, y, z, blockId, true);
		}
	}
}
