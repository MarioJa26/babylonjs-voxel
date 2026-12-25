import {
	MAYA_SEAL_HALF_EXTENT,
	type MayaGlyph,
	type MayaTempleLayout,
} from "@/code/Generation/Structure/MayaTempleLayout";
import {
	buildTempleLayout,
	resolveTempleInRegion,
} from "@/code/Generation/Structure/StructureSeal";
import { CHUNK_SIZE } from "@/code/Lib/VoxelMath";
import {
	getBlockByWorldCoords,
	setBlock,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { BlockType } from "@/code/World/Texture/BlockType";


const RING_SEARCH_RADIUS = 3;

export type GlyphInteraction =
	| { kind: "toggled"; charged: boolean }
	| { kind: "gate-open" }
	| { kind: "gate-locked"; chargedCount: number; requiredCount: number }
	| { kind: "none" };

export function findGlyphAt(
	worldX: number,
	worldY: number,
	worldZ: number,
	seedAsInt: number,
): { layout: MayaTempleLayout; glyph: MayaGlyph } | null {
	const chunkX = Math.floor(worldX / CHUNK_SIZE);
	const chunkZ = Math.floor(worldZ / CHUNK_SIZE);

	for (let dx = -2; dx <= 2; dx++) {
		for (let dz = -2; dz <= 2; dz++) {
			const resolved = resolveTempleInRegion(
				chunkX + dx,
				chunkZ + dz,
				CHUNK_SIZE,
				seedAsInt,
			);
			if (!resolved) continue;

			if (
				Math.abs(resolved.centerX - worldX) > MAYA_SEAL_HALF_EXTENT ||
				Math.abs(resolved.centerZ - worldZ) > MAYA_SEAL_HALF_EXTENT
			) {
				continue;
			}

			const layout = buildTempleLayout(resolved, seedAsInt);
			for (const glyph of layout.glyphs) {
				if (glyph.x === worldX && glyph.y === worldY && glyph.z === worldZ) {
					return { layout, glyph };
				}
			}
		}
	}

	return null;
}

export function isGlyphCharged(glyph: MayaGlyph, seedAsInt: number): boolean {
	if (glyph.ring.length === 0) return false;
	for (const [x, y, z] of glyph.ring) {
		if (getBlockByWorldCoords(x, y, z) !== BlockType.ExposedCrystalBlock) {
			return false;
		}
	}
	void seedAsInt;
	return true;
}

export function countChargedSanctums(
	layout: MayaTempleLayout,
	seedAsInt: number,
): number {
	let charged = 0;
	for (const glyph of layout.glyphs) {
		if (glyph.gate) continue;
		if (isGlyphCharged(glyph, seedAsInt)) charged++;
	}
	return charged;
}

export function sanctumCount(layout: MayaTempleLayout): number {
	let total = 0;
	for (const glyph of layout.glyphs) {
		if (!glyph.gate) total++;
	}
	return total;
}

type BlockWriteSink = (
	x: number,
	y: number,
	z: number,
	blockId: number,
) => void;

function makeBlockWriter(
	onNetworkPlace:
		| ((
				x: number,
				y: number,
				z: number,
				blockId: number,
				state: number,
		  ) => void)
		| undefined,
): BlockWriteSink {
	return (x, y, z, blockId) => {
		setBlock(x, y, z, blockId, 0);
		onNetworkPlace?.(x, y, z, blockId, 0);
	};
}

export function interactWithGlyph(
	worldX: number,
	worldY: number,
	worldZ: number,
	seedAsInt: number,
	onNetworkPlace?:
		| ((
				x: number,
				y: number,
				z: number,
				blockId: number,
				state: number,
		  ) => void)
		| undefined,
): GlyphInteraction {
	const found = findGlyphAt(worldX, worldY, worldZ, seedAsInt);
	if (!found) return { kind: "none" };

	const { layout, glyph } = found;
	const write = makeBlockWriter(onNetworkPlace);

	if (glyph.gate) {
		const charged = countChargedSanctums(layout, seedAsInt);
		const required = sanctumCount(layout);
		if (charged < required) {
			return {
				kind: "gate-locked",
				chargedCount: charged,
				requiredCount: required,
			};
		}
		for (const [x, y, z] of glyph.gate.wall) {
			write(x, y, z, BlockType.Air);
		}
		return { kind: "gate-open" };
	}

	const charged = !isGlyphCharged(glyph, seedAsInt);
	const ringBlock = charged
		? BlockType.ExposedCrystalBlock
		: BlockType.CrystalBlock;
	for (const [x, y, z] of glyph.ring) {
		write(x, y, z, ringBlock);
	}

	if (
		charged &&
		countChargedSanctums(layout, seedAsInt) === sanctumCount(layout)
	) {
		for (const candidate of layout.glyphs) {
			if (!candidate.gate) continue;
			for (const [x, y, z] of candidate.gate.wall) {
				write(x, y, z, BlockType.Air);
			}
		}
	}

	return { kind: "toggled", charged };
}

export function hasGlyphRing(glyph: MayaGlyph): boolean {
	if (glyph.ring.length === 0) return false;
	const [rx, , rz] = glyph.ring[0];
	return (
		Math.abs(rx - glyph.x) <= RING_SEARCH_RADIUS &&
		Math.abs(rz - glyph.z) <= RING_SEARCH_RADIUS
	);
}
