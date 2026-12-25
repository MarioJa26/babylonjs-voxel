import { getPRNGBySeed } from "../NoiseAndParameters/Squirrel13";


export const MINESHAFT_GRID = 3;

export const MINESHAFT_LEVELS = 3;

export const MINESHAFT_CELL_INTERIOR = 11;

export const MINESHAFT_CELL_BLOCK = MINESHAFT_CELL_INTERIOR + 2;

export const MINESHAFT_CELL_HEIGHT = 5;

export const MINESHAFT_CORRIDOR_WIDTH = 3;

export const MINESHAFT_STAIR_WIDTH = 2;

export const MINESHAFT_CELL_PITCH =
	MINESHAFT_CELL_BLOCK + MINESHAFT_CORRIDOR_WIDTH;

export const MINESHAFT_HALF_SPAN = MINESHAFT_CELL_PITCH;

export const MINESHAFT_GRID_SPAN =
	MINESHAFT_HALF_SPAN * 2 + MINESHAFT_CELL_BLOCK;

export const MINESHAFT_LEVEL_DROP = 10;

export const MINESHAFT_FIRST_DROP = 8;

export const MINESHAFT_MIN_FLOOR_Y = -40;

export const MINESHAFT_ENTRANCE_HEIGHT = 5;

export const MINESHAFT_SEAL_HALF_EXTENT = MINESHAFT_HALF_SPAN + 4;

const MAX_SITE_RELIEF = 4;

const SITE_PROBE_RADIUS = 6;

const SITE_PROBES: readonly (readonly [number, number])[] = [
	[0, 0],
	[-1, -1],
	[1, -1],
	[-1, 1],
	[1, 1],
	[-2, 0],
	[2, 0],
];

const CELL_OCCUPANCY = 62;

const CRATE_DENSITY = 60;

const MIN_CRATES = 4;

const CENTER_CELL = 1 * MINESHAFT_GRID + 1;

export type MineshaftRect = {
	x0: number;
	x1: number;
	z0: number;
	z1: number;
};

export type MineshaftLootTier = "supply" | "stores" | "hoard";

export type MineshaftCell = {
	level: number;
	gx: number;
	gz: number;
	rect: MineshaftRect;
	interior: MineshaftRect;
	floorY: number;
	ceilingY: number;
	centerX: number;
	centerZ: number;
};

export type MineshaftStair = {
	fromLevel: number;
	toLevel: number;
	axis: "x" | "z";
	from: number;
	to: number;
	center: number;
	width: number;
	topY: number;
	dir: 1 | -1;
};

export type MineshaftCorridor = {
	level: number;
	axis: "x" | "z";
	from: number;
	to: number;
	center: number;
	width: number;
	floorY: number;
	height: number;
};

export type MineshaftCrate = {
	x: number;
	y: number;
	z: number;
	tier: MineshaftLootTier;
	level: number;
	index: number;
};

export type MineshaftEntrance = {
	deck: MineshaftRect;
	deckY: number;
	roofY: number;
	posts: readonly (readonly [number, number])[];
	hatch: MineshaftRect;
	adit: MineshaftStair;
	approach: MineshaftStair;
	approachFloorY: number;
};

export type MineshaftSealBox = {
	minX: number;
	maxX: number;
	minZ: number;
	maxZ: number;
	minY: number;
	maxY: number;
};

export type MineshaftSite = {
	surfaceY: number;
	minGroundY: number;
	maxGroundY: number;
	levelFloors: readonly number[];
	deepest: number;
};

export type MineshaftLayout = {
	shaftId: number;
	seed: number;
	centerX: number;
	centerZ: number;
	site: MineshaftSite;

	entrance: MineshaftEntrance;
	cells: readonly MineshaftCell[];
	corridors: readonly MineshaftCorridor[];
	stairs: readonly MineshaftStair[];
	crates: readonly MineshaftCrate[];

	seal: MineshaftSealBox;
};

export type GroundSampler = (worldX: number, worldZ: number) => number;


function hash(shaftId: number, salt: number, seed: number): number {
	return Math.abs(getPRNGBySeed(shaftId + salt, seed));
}


export function mineshaftCellCenterX(centerX: number, gx: number): number {
	return centerX + (gx - 1) * MINESHAFT_CELL_PITCH;
}

export function mineshaftCellCenterZ(centerZ: number, gz: number): number {
	return centerZ + (gz - 1) * MINESHAFT_CELL_PITCH;
}

function cellIndex(gx: number, gz: number): number {
	return gz * MINESHAFT_GRID + gx;
}

function cellRect(
	centerX: number,
	centerZ: number,
	gx: number,
	gz: number,
): MineshaftRect {
	const half = (MINESHAFT_CELL_BLOCK - 1) / 2;
	const cx = mineshaftCellCenterX(centerX, gx);
	const cz = mineshaftCellCenterZ(centerZ, gz);
	return { x0: cx - half, x1: cx + half, z0: cz - half, z1: cz + half };
}

function interiorOf(rect: MineshaftRect): MineshaftRect {
	return {
		x0: rect.x0 + 1,
		x1: rect.x1 - 1,
		z0: rect.z0 + 1,
		z1: rect.z1 - 1,
	};
}

function levelFloorY(surfaceY: number, level: number): number {
	return surfaceY - MINESHAFT_FIRST_DROP - level * MINESHAFT_LEVEL_DROP;
}


export function resolveMineshaftSite(
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): MineshaftSite | null {
	const surfaceY = ground(centerX, centerZ);

	let minGroundY = surfaceY;
	let maxGroundY = surfaceY;
	for (const [dx, dz] of SITE_PROBES) {
		const g = ground(
			centerX + dx * SITE_PROBE_RADIUS,
			centerZ + dz * SITE_PROBE_RADIUS,
		);
		if (g < minGroundY) minGroundY = g;
		if (g > maxGroundY) maxGroundY = g;
	}

	if (maxGroundY - minGroundY > MAX_SITE_RELIEF) return null;

	const levelFloors: number[] = [];
	for (let level = 0; level < MINESHAFT_LEVELS; level++) {
		levelFloors.push(levelFloorY(surfaceY, level));
	}

	const deepest = levelFloors[MINESHAFT_LEVELS - 1];
	if (deepest < MINESHAFT_MIN_FLOOR_Y) return null;

	return { surfaceY, minGroundY, maxGroundY, levelFloors, deepest };
}


function buildOccupancy(shaftId: number, seed: number): boolean[][] {
	const mask: boolean[][] = [];

	for (let level = 0; level < MINESHAFT_LEVELS; level++) {
		const row: boolean[] = [];
		for (let gz = 0; gz < MINESHAFT_GRID; gz++) {
			for (let gx = 0; gx < MINESHAFT_GRID; gx++) {
				if (cellIndex(gx, gz) === CENTER_CELL) {
					row.push(true);
					continue;
				}
				const salt = level * 37 + cellIndex(gx, gz);
				row.push(hash(shaftId, salt, seed) % 100 < CELL_OCCUPANCY);
			}
		}
		mask.push(row);
	}

	return mask;
}

const NEIGHBOURS: readonly (readonly [number, number])[] = [
	[0, -1],
	[1, 0],
	[0, 1],
	[-1, 0],
];

function buildLevelCorridors(
	level: number,
	mask: readonly boolean[],
	floorY: number,
	centerX: number,
	centerZ: number,
): MineshaftCorridor[] {
	const corridors: MineshaftCorridor[] = [];
	const seen = new Array<boolean>(MINESHAFT_GRID * MINESHAFT_GRID).fill(false);

	seen[CENTER_CELL] = true;
	const queue: number[] = [CENTER_CELL];

	for (let head = 0; head < queue.length; head++) {
		const current = queue[head];
		const gx = current % MINESHAFT_GRID;
		const gz = (current - gx) / MINESHAFT_GRID;

		for (const [dx, dz] of NEIGHBOURS) {
			const nx = gx + dx;
			const nz = gz + dz;
			if (nx < 0 || nz < 0 || nx >= MINESHAFT_GRID || nz >= MINESHAFT_GRID) {
				continue;
			}
			const next = cellIndex(nx, nz);
			if (seen[next] || !mask[next]) continue;
			seen[next] = true;
			queue.push(next);

			corridors.push(
				buildCorridor(
					level,
					dx !== 0 ? "x" : "z",
					gx,
					gz,
					centerX,
					centerZ,
					floorY,
				),
			);
		}
	}

	return corridors;
}

function buildCorridor(
	level: number,
	axis: "x" | "z",
	gx: number,
	gz: number,
	centerX: number,
	centerZ: number,
	floorY: number,
): MineshaftCorridor {
	const half = (MINESHAFT_CELL_BLOCK - 1) / 2;
	const strip = (MINESHAFT_CORRIDOR_WIDTH - 1) / 2;

	if (axis === "x") {
		const wall = mineshaftCellCenterX(centerX, gx) + half;
		return {
			level,
			axis,
			from: wall + 1,
			to: wall + MINESHAFT_CORRIDOR_WIDTH,
			center: mineshaftCellCenterZ(centerZ, gz) - strip,
			width: MINESHAFT_CORRIDOR_WIDTH,
			floorY,
			height: MINESHAFT_CELL_HEIGHT,
		};
	}

	const wall = mineshaftCellCenterZ(centerZ, gz) + half;
	return {
		level,
		axis,
		from: wall + 1,
		to: wall + MINESHAFT_CORRIDOR_WIDTH,
		center: mineshaftCellCenterX(centerX, gx) - strip,
		width: MINESHAFT_CORRIDOR_WIDTH,
		floorY,
		height: MINESHAFT_CELL_HEIGHT,
	};
}


function buildDescentStair(
	level: number,
	centerX: number,
	centerZ: number,
	floorY: number,
): MineshaftStair {
	const interior = interiorOf(cellRect(centerX, centerZ, 1, 1));

	if (level % 2 === 0) {
		return {
			fromLevel: level,
			toLevel: level + 1,
			axis: "z",
			from: interior.z0,
			to: interior.z0 + MINESHAFT_LEVEL_DROP,
			center: interior.x0,
			width: MINESHAFT_STAIR_WIDTH,
			topY: floorY,
			dir: 1,
		};
	}

	return {
		fromLevel: level,
		toLevel: level + 1,
		axis: "x",
		from: interior.x0,
		to: interior.x0 + MINESHAFT_LEVEL_DROP,
		center: interior.z1 - MINESHAFT_STAIR_WIDTH + 1,
		width: MINESHAFT_STAIR_WIDTH,
		topY: floorY,
		dir: 1,
	};
}


function buildEntrance(
	centerX: number,
	centerZ: number,
	site: MineshaftSite,
): MineshaftEntrance {
	const interior = interiorOf(cellRect(centerX, centerZ, 1, 1));
	const aditZ = interior.z0;

	const adit: MineshaftStair = {
		fromLevel: -1,
		toLevel: 0,
		axis: "x",
		from: interior.x0,
		to: interior.x0 + MINESHAFT_FIRST_DROP,
		center: aditZ,
		width: MINESHAFT_STAIR_WIDTH,
		topY: site.surfaceY,
		dir: 1,
	};

	const hatch: MineshaftRect = {
		x0: adit.from,
		x1: adit.to,
		z0: aditZ,
		z1: aditZ + MINESHAFT_STAIR_WIDTH - 1,
	};

	const deck: MineshaftRect = {
		x0: hatch.x0 - 1,
		x1: hatch.x1 + 1,
		z0: hatch.z0 - 2,
		z1: hatch.z1 + 2,
	};

	const drop = site.surfaceY - site.minGroundY;
	const approach: MineshaftStair = {
		fromLevel: -1,
		toLevel: -1,
		axis: "x",
		from: deck.x0 - 1,
		to: deck.x0 - 1 - drop,
		center: aditZ,
		width: MINESHAFT_STAIR_WIDTH,
		topY: site.surfaceY,
		dir: 1,
	};

	return {
		deck,
		deckY: site.surfaceY,
		roofY: site.surfaceY + MINESHAFT_ENTRANCE_HEIGHT,
		posts: [
			[deck.x0, deck.z0],
			[deck.x1, deck.z0],
			[deck.x0, deck.z1],
			[deck.x1, deck.z1],
		],
		hatch,
		adit,
		approach,
		approachFloorY: site.minGroundY,
	};
}


function tierForLevel(level: number): MineshaftLootTier {
	if (level <= 0) return "supply";
	if (level === 1) return "stores";
	return "hoard";
}

function buildCrates(
	cells: readonly MineshaftCell[],
	shaftId: number,
	seed: number,
): MineshaftCrate[] {
	const candidates: MineshaftCrate[] = [];
	const inset = MINESHAFT_STAIR_WIDTH;

	for (let i = 0; i < cells.length; i++) {
		const cell = cells[i];
		const corner = hash(shaftId, 4096 + i, seed) % 3;
		const x = corner === 0 ? cell.interior.x1 : cell.interior.x0 + inset;
		const z = corner === 1 ? cell.interior.z1 : cell.interior.z0 + inset;

		candidates.push({
			x,
			y: cell.floorY + 1,
			z,
			tier: tierForLevel(cell.level),
			level: cell.level,
			index: 0,
		});
	}

	const kept: MineshaftCrate[] = [];
	for (let i = 0; i < candidates.length; i++) {
		if (hash(shaftId, 8192 + i, seed) % 100 < CRATE_DENSITY) {
			kept.push(candidates[i]);
		}
	}

	for (let i = 0; i < candidates.length && kept.length < MIN_CRATES; i++) {
		if (kept.indexOf(candidates[i]) !== -1) continue;
		kept.push(candidates[i]);
	}

	return kept.map((crate, i) => ({ ...crate, index: i }));
}


export function computeMineshaftSealBox(
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): MineshaftSealBox | null {
	const site = resolveMineshaftSite(centerX, centerZ, ground);
	if (!site) return null;

	return {
		minX: centerX - MINESHAFT_SEAL_HALF_EXTENT,
		maxX: centerX + MINESHAFT_SEAL_HALF_EXTENT,
		minZ: centerZ - MINESHAFT_SEAL_HALF_EXTENT,
		maxZ: centerZ + MINESHAFT_SEAL_HALF_EXTENT,
		minY: site.deepest - 1,
		maxY: site.surfaceY + MINESHAFT_ENTRANCE_HEIGHT,
	};
}


export function buildMineshaftLayout(
	shaftId: number,
	seed: number,
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): MineshaftLayout | null {
	const site = resolveMineshaftSite(centerX, centerZ, ground);
	if (!site) return null;

	const occupancy = buildOccupancy(shaftId, seed);
	const cells: MineshaftCell[] = [];
	const corridors: MineshaftCorridor[] = [];

	for (let level = 0; level < MINESHAFT_LEVELS; level++) {
		const floorY = site.levelFloors[level];

		for (let gz = 0; gz < MINESHAFT_GRID; gz++) {
			for (let gx = 0; gx < MINESHAFT_GRID; gx++) {
				if (!occupancy[level][cellIndex(gx, gz)]) continue;

				const rect = cellRect(centerX, centerZ, gx, gz);
				cells.push({
					level,
					gx,
					gz,
					rect,
					interior: interiorOf(rect),
					floorY,
					ceilingY: floorY + MINESHAFT_CELL_HEIGHT + 1,
					centerX: mineshaftCellCenterX(centerX, gx),
					centerZ: mineshaftCellCenterZ(centerZ, gz),
				});
			}
		}

		corridors.push(
			...buildLevelCorridors(level, occupancy[level], floorY, centerX, centerZ),
		);
	}

	const entrance = buildEntrance(centerX, centerZ, site);

	const stairs: MineshaftStair[] = [entrance.approach, entrance.adit];
	for (let level = 0; level < MINESHAFT_LEVELS - 1; level++) {
		stairs.push(
			buildDescentStair(level, centerX, centerZ, site.levelFloors[level]),
		);
	}

	return {
		shaftId,
		seed,
		centerX,
		centerZ,
		site,
		entrance,
		cells,
		corridors,
		stairs,
		crates: buildCrates(cells, shaftId, seed),
		seal: {
			minX: centerX - MINESHAFT_SEAL_HALF_EXTENT,
			maxX: centerX + MINESHAFT_SEAL_HALF_EXTENT,
			minZ: centerZ - MINESHAFT_SEAL_HALF_EXTENT,
			maxZ: centerZ + MINESHAFT_SEAL_HALF_EXTENT,
			minY: site.deepest - 1,
			maxY: site.surfaceY + MINESHAFT_ENTRANCE_HEIGHT,
		},
	};
}
