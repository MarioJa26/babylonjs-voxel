import { getPRNGBySeed } from "../NoiseAndParameters/Squirrel13";


export const MAYA_TEMPLE_HALF_EXTENT = 48;

export const MAYA_SEAL_HALF_EXTENT = MAYA_TEMPLE_HALF_EXTENT + 2;

export const MAYA_LEVEL_COUNT = 4;

export const MAYA_LEVEL_DROP = 11;

export const MAYA_FIRST_LEVEL_DROP = 14;

export const MAYA_ROOM_HEIGHT = 5;

export const MAYA_SURFACE_ROOM_HEIGHT = 7;

export const MAYA_MIN_DUNGEON_Y = -48;

export const MAYA_TOTAL_DUNGEON_DEPTH =
	MAYA_FIRST_LEVEL_DROP + (MAYA_LEVEL_COUNT - 1) * MAYA_LEVEL_DROP;

export const MAYA_MIN_PLAZA_Y = MAYA_MIN_DUNGEON_Y + MAYA_TOTAL_DUNGEON_DEPTH;

const GRID = 3;
const CELL = 26;
const GRID_SPAN = GRID * CELL;

const RAMP_CELL = 2;

const CENTRE_CELL = 1;

const MAX_PLAZA_RELIEF = 14;

const BOSS_GATE_CLEARANCE = 6;

export type MayaRect = {
	x0: number;
	x1: number;
	z0: number;
	z1: number;
};

export type MayaLootTier = "alcove" | "vault" | "treasury" | "boss";

export type MayaRoomKind =
	| "hall"
	| "gallery"
	| "cistern"
	| "armory"
	| "sanctum"
	| "treasury"
	| "boss";

export type MayaGuardKind = "zombie" | "skeleton";

export type MayaChamber = {
	level: number;
	floorY: number;
	rect: MayaRect;
	kind: MayaRoomKind;
	torches: readonly (readonly [number, number])[];
	caches: readonly (readonly [number, number])[];
	cacheTiers: readonly MayaLootTier[];
	guards: readonly (readonly [number, number, MayaGuardKind])[];
};

export type MayaRamp = {
	axis: "x" | "z";
	fixed: number;
	from: number;
	to: number;
	y0: number;
	dir: 1 | -1 | 0;
	width: number;
};

export type MayaCorridor = {
	level: number;
	floorY: number;
	width: number;
	points: readonly number[];
};

export type MayaGuardianPost = {
	x: number;
	y: number;
	z: number;
	mobType: MayaGuardKind;
	boss: boolean;
};

export type MayaLootCache = {
	x: number;
	y: number;
	z: number;
	tier: MayaLootTier;
};

export type MayaGlyph = {
	x: number;
	y: number;
	z: number;
	ring: readonly (readonly [number, number, number])[];
	gate?: {
		wall: readonly (readonly [number, number, number])[];
		across: "x" | "z";
	};
};

export type MayaPyramidTier = {
	half: number;
	y0: number;
	y1: number;
};

export type MayaTempleLayout = {
	templeId: number;
	seed: number;
	centerX: number;
	centerZ: number;

	plazaY: number;

	pyramid: readonly MayaPyramidTier[];
	pyramidTopY: number;

	summit: MayaRect;

	surfaceRooms: readonly MayaChamber[];

	cenote: MayaRect;
	cenoteTopY: number;

	rooms: readonly MayaChamber[];
	ramps: readonly MayaRamp[];
	corridors: readonly MayaCorridor[];

	bossRoom: MayaChamber;

	glyphs: readonly MayaGlyph[];

	guards: readonly MayaGuardianPost[];
	caches: readonly MayaLootCache[];

	seal: MayaSealBox;
};

export type MayaSealBox = {
	minX: number;
	maxX: number;
	minZ: number;
	maxZ: number;
	minY: number;
	maxY: number;
};

const PYRAMID_TIER_HALVES = [23, 19, 15, 11, 7] as const;

const PYRAMID_TIER_HEIGHT = 5;

export function computeMayaSealBox(
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): MayaSealBox {
	const plazaY = plazaSurfaceY(ground, centerX, centerZ);
	const levelY = makeLevelY(plazaY);
	const pyramidTopY =
		plazaY + PYRAMID_TIER_HALVES.length * PYRAMID_TIER_HEIGHT - 1;

	return {
		minX: centerX - MAYA_SEAL_HALF_EXTENT,
		maxX: centerX + MAYA_SEAL_HALF_EXTENT,
		minZ: centerZ - MAYA_SEAL_HALF_EXTENT,
		maxZ: centerZ + MAYA_SEAL_HALF_EXTENT,
		minY: levelY(MAYA_LEVEL_COUNT - 1) - 3,
		maxY: pyramidTopY + 4,
	};
}

export type GroundSampler = (worldX: number, worldZ: number) => number;


class TempleRandom {
	private cursor: number;

	constructor(
		templeId: number,
		private readonly seed: number,
		salt: number,
	) {
		this.cursor = getPRNGBySeed(templeId + salt * 2654435761, seed) | 0 || 1;
	}

	private advance(): number {
		this.cursor = (this.cursor + 0x9e3779b9) | 0;
		return this.cursor;
	}

	int(maxExclusive: number): number {
		if (maxExclusive <= 1) return 0;
		return Math.abs(getPRNGBySeed(this.advance(), this.seed)) % maxExclusive;
	}

	range(min: number, maxInclusive: number): number {
		return min + this.int(maxInclusive - min + 1);
	}

	unit(): number {
		return Math.abs(getPRNGBySeed(this.advance(), this.seed)) / 2147483648;
	}

	chance(probability: number): boolean {
		return this.unit() < probability;
	}
}


function rectCentre(rect: MayaRect): { x: number; z: number } {
	return {
		x: Math.floor((rect.x0 + rect.x1) / 2),
		z: Math.floor((rect.z0 + rect.z1) / 2),
	};
}

function rectWidth(rect: MayaRect): number {
	return rect.x1 - rect.x0 + 1;
}

function rectDepth(rect: MayaRect): number {
	return rect.z1 - rect.z0 + 1;
}

function cellRect(
	gridX0: number,
	gridZ0: number,
	cx: number,
	cz: number,
): MayaRect {
	const x0 = gridX0 + cx * CELL;
	const z0 = gridZ0 + cz * CELL;
	return { x0, x1: x0 + CELL - 1, z0, z1: z0 + CELL - 1 };
}

function cellOfRect(
	gridX0: number,
	gridZ0: number,
	rect: MayaRect,
): { cx: number; cz: number } {
	const c = rectCentre(rect);
	return {
		cx: Math.max(0, Math.min(GRID - 1, Math.floor((c.x - gridX0) / CELL))),
		cz: Math.max(0, Math.min(GRID - 1, Math.floor((c.z - gridZ0) / CELL))),
	};
}

function rectDistSq(a: MayaRect, b: MayaRect): number {
	const ca = rectCentre(a);
	const cb = rectCentre(b);
	const dx = ca.x - cb.x;
	const dz = ca.z - cb.z;
	return dx * dx + dz * dz;
}

function rectContains(rect: MayaRect, x: number, z: number): boolean {
	return x >= rect.x0 && x <= rect.x1 && z >= rect.z0 && z <= rect.z1;
}


function makeLevelY(plazaY: number): (level: number) => number {
	const raw = (level: number) =>
		plazaY - MAYA_FIRST_LEVEL_DROP - level * MAYA_LEVEL_DROP;

	const deepest = raw(MAYA_LEVEL_COUNT - 1);
	const shift = deepest < MAYA_MIN_DUNGEON_Y ? MAYA_MIN_DUNGEON_Y - deepest : 0;

	return (level: number) => raw(level) + shift;
}

function buildRooms(
	rng: TempleRandom,
	gridX0: number,
	gridZ0: number,
	levelY: (level: number) => number,
	level: number,
): MayaChamber[] {
	const rooms: MayaChamber[] = [];

	for (let cz = 0; cz < GRID; cz++) {
		for (let cx = 0; cx < GRID; cx++) {
			const forced =
				(cx === RAMP_CELL && cz === RAMP_CELL) ||
				(level === 0 && cx === CENTRE_CELL && cz === CENTRE_CELL);
			if (!forced && !rng.chance(0.72)) continue;

			const cell = cellRect(gridX0, gridZ0, cx, cz);
			const w = rng.range(13, 19);
			const d = rng.range(13, 19);
			const x0 = cell.x0 + rng.range(3, CELL - w - 3);
			const z0 = cell.z0 + rng.range(3, CELL - d - 3);

			rooms.push({
				level,
				floorY: levelY(level),
				rect: { x0, x1: x0 + w - 1, z0, z1: z0 + d - 1 },
				kind: "gallery",
				torches: scatterTorches(rng, w, d),
				caches: [],
				cacheTiers: [],
				guards: scatterGuards(rng, w, d, level),
			});
		}
	}

	return rooms;
}

function scatterTorches(
	rng: TempleRandom,
	w: number,
	d: number,
): (readonly [number, number])[] {
	const inset = 2;
	const spots: [number, number][] = [];

	const alongX = Math.max(2, Math.min(4, Math.floor(w / 4)));
	for (let i = 0; i < alongX; i++) {
		const lx =
			inset + Math.floor(((i + 1) * (w - 1 - inset * 2)) / (alongX + 1));
		spots.push([lx, 0]);
		spots.push([lx, d - 1]);
	}

	const alongZ = Math.max(2, Math.min(4, Math.floor(d / 4)));
	for (let i = 0; i < alongZ; i++) {
		const lz =
			inset + Math.floor(((i + 1) * (d - 1 - inset * 2)) / (alongZ + 1));
		spots.push([0, lz]);
		spots.push([w - 1, lz]);
	}

	for (let i = spots.length - 1; i > 0; i--) {
		const j = rng.int(i + 1);
		const tmp = spots[i];
		spots[i] = spots[j];
		spots[j] = tmp;
	}

	return spots;
}

function scatterGuards(
	rng: TempleRandom,
	w: number,
	d: number,
	level: number,
): (readonly [number, number, MayaGuardKind])[] {
	const count = rng.range(1, 3);
	const guards: [number, number, MayaGuardKind][] = [];

	const skeletonOdds = 0.2 + level * 0.18;

	for (let i = 0; i < count; i++) {
		guards.push([
			rng.range(2, w - 3),
			rng.range(2, d - 3),
			rng.chance(skeletonOdds) ? "skeleton" : "zombie",
		]);
	}

	return guards;
}

function buildCorridors(
	rooms: readonly MayaChamber[],
	gridX0: number,
	gridZ0: number,
): MayaCorridor[] {
	const corridors: MayaCorridor[] = [];
	const byCell = new Map<string, MayaChamber>();

	for (const room of rooms) {
		const { cx, cz } = cellOfRect(gridX0, gridZ0, room.rect);
		const key = `${cx},${cz}`;
		if (!byCell.has(key)) byCell.set(key, room);
	}

	for (const room of rooms) {
		const { cx, cz } = cellOfRect(gridX0, gridZ0, room.rect);
		const from = rectCentre(room.rect);

		const east = byCell.get(`${cx + 1},${cz}`);
		if (east) {
			const bx = gridX0 + (cx + 1) * CELL;
			const to = rectCentre(east.rect);
			corridors.push({
				level: room.level,
				floorY: room.floorY,
				width: 3,
				points: [from.x, from.z, bx, from.z, bx, to.z, to.x, to.z],
			});
		}

		const south = byCell.get(`${cx},${cz + 1}`);
		if (south) {
			const bz = gridZ0 + (cz + 1) * CELL;
			const to = rectCentre(south.rect);
			corridors.push({
				level: room.level,
				floorY: room.floorY,
				width: 3,
				points: [from.x, from.z, from.x, bz, to.x, bz, to.x, to.z],
			});
		}
	}

	return corridors;
}

function roomInCell(
	rooms: readonly MayaChamber[],
	gridX0: number,
	gridZ0: number,
	level: number,
	cx: number,
	cz: number,
): MayaChamber | undefined {
	return rooms.find((room) => {
		if (room.level !== level) return false;
		const cell = cellOfRect(gridX0, gridZ0, room.rect);
		return cell.cx === cx && cell.cz === cz;
	});
}

const RAMP_WIDTH = 3;

function buildCenoteRamp(
	centerX: number,
	centerZ: number,
	plazaY: number,
	entryFloorY: number,
	entryRoom: MayaChamber | undefined,
): MayaRamp[] {
	const lane = centerX + CENOTE_LATERAL_OFFSET_X;
	const drop = plazaY - entryFloorY;
	const flightStartZ = centerZ + CENOTE_FLIGHT_START_Z;
	const flightEndZ = flightStartZ - drop;

	if (drop <= 0) return [];

	const ramps: MayaRamp[] = [
		{
			axis: "z",
			fixed: lane,
			from: flightStartZ,
			to: flightEndZ,
			y0: plazaY,
			dir: -1,
			width: RAMP_WIDTH,
		},
	];

	if (entryRoom) {
		const target = rectCentre(entryRoom.rect);
		ramps.push({
			axis: "z",
			fixed: lane,
			from: flightEndZ,
			to: target.z,
			y0: entryFloorY,
			dir: 0,
			width: RAMP_WIDTH,
		});
		ramps.push({
			axis: "x",
			fixed: target.z,
			from: lane,
			to: target.x,
			y0: entryFloorY,
			dir: 0,
			width: RAMP_WIDTH,
		});
	}

	return ramps;
}

export const CENOTE_FLIGHT_START_Z = 30;

export const CENOTE_LATERAL_OFFSET_X = 14;

function buildDescentRamp(
	gridX0: number,
	gridZ0: number,
	levelY: (level: number) => number,
	level: number,
	roomAbove: MayaChamber | undefined,
	roomBelow: MayaChamber | undefined,
): MayaRamp[] {
	const cell = cellRect(gridX0, gridZ0, RAMP_CELL, RAMP_CELL);

	const topY = levelY(level);
	const bottomY = levelY(level + 1);
	const drop = topY - bottomY;

	const lane = cell.x0 + 24;

	const headZ = roomAbove ? rectCentre(roomAbove.rect).z : cell.z0 + 6;
	const footZ = headZ + drop;

	const aboveX = roomAbove ? rectCentre(roomAbove.rect).x : lane;
	const belowX = roomBelow ? rectCentre(roomBelow.rect).x : lane;
	const belowZ = roomBelow ? rectCentre(roomBelow.rect).z : footZ;

	return [
		{
			axis: "x",
			fixed: headZ,
			from: aboveX,
			to: lane,
			y0: topY,
			dir: 0,
			width: RAMP_WIDTH,
		},
		{
			axis: "z",
			fixed: lane,
			from: headZ,
			to: footZ,
			y0: topY,
			dir: -1,
			width: RAMP_WIDTH,
		},
		{
			axis: "z",
			fixed: lane,
			from: footZ,
			to: belowZ,
			y0: bottomY,
			dir: 0,
			width: RAMP_WIDTH,
		},
		{
			axis: "x",
			fixed: belowZ,
			from: lane,
			to: belowX,
			y0: bottomY,
			dir: 0,
			width: RAMP_WIDTH,
		},
	];
}


export function buildMayaTempleLayout(
	templeId: number,
	seed: number,
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): MayaTempleLayout {
	const rng = new TempleRandom(templeId, seed, 1);
	const plazaY = plazaSurfaceY(ground, centerX, centerZ);
	const levelY = makeLevelY(plazaY);

	const gridX0 = centerX - Math.floor(GRID_SPAN / 2);
	const gridZ0 = centerZ - Math.floor(GRID_SPAN / 2);

	const rawRooms: MayaChamber[] = [];
	const corridors: MayaCorridor[] = [];

	for (let level = 0; level < MAYA_LEVEL_COUNT; level++) {
		const levelRooms = buildRooms(rng, gridX0, gridZ0, levelY, level);
		rawRooms.push(...levelRooms);
		corridors.push(...buildCorridors(levelRooms, gridX0, gridZ0));
	}

	const ramps: MayaRamp[] = [];

	const centreRoom = roomInCell(
		rawRooms,
		gridX0,
		gridZ0,
		0,
		CENTRE_CELL,
		CENTRE_CELL,
	);

	ramps.push(
		...buildCenoteRamp(centerX, centerZ, plazaY, levelY(0), centreRoom),
	);

	for (let level = 0; level < MAYA_LEVEL_COUNT - 1; level++) {
		ramps.push(
			...buildDescentRamp(
				gridX0,
				gridZ0,
				levelY,
				level,
				roomInCell(rawRooms, gridX0, gridZ0, level, RAMP_CELL, RAMP_CELL),
				roomInCell(rawRooms, gridX0, gridZ0, level + 1, RAMP_CELL, RAMP_CELL),
			),
		);
	}

	const rampCell = cellRect(gridX0, gridZ0, RAMP_CELL, RAMP_CELL);

	const deepest = rawRooms.filter(
		(room) => room.level === MAYA_LEVEL_COUNT - 1,
	);
	let bossRoom = deepest[0];
	for (const room of deepest) {
		if (rectDistSq(room.rect, rampCell) > rectDistSq(bossRoom.rect, rampCell)) {
			bossRoom = room;
		}
	}
	if (!bossRoom) bossRoom = rawRooms[rawRooms.length - 1];

	const sanctumRooms: MayaChamber[] = [];
	for (let level = 1; level < MAYA_LEVEL_COUNT; level++) {
		const candidates = rawRooms.filter(
			(room) =>
				room.level === level &&
				room !== bossRoom &&
				rectDistSq(room.rect, rampCell) > CELL * CELL,
		);
		if (candidates.length === 0) continue;
		let best = candidates[0];
		let bestDist = rectDistSq(best.rect, rampCell);
		for (const candidate of candidates) {
			const d = rectDistSq(candidate.rect, rampCell);
			if (d > bestDist) {
				bestDist = d;
				best = candidate;
			}
		}
		sanctumRooms.push(best);
	}

	const rooms: MayaChamber[] = rawRooms.map((room) => {
		let kind: MayaRoomKind = "gallery";
		if (room === centreRoom) kind = "hall";
		else if (room === bossRoom) kind = "boss";
		else if (sanctumRooms.includes(room)) kind = "sanctum";
		else if (rng.chance(0.14)) kind = "armory";
		else if (rng.chance(0.1)) kind = "treasury";
		else if (rng.chance(0.12)) kind = "cistern";

		return populate(rng, room, kind);
	});

	const resolvedBoss = rooms.find((room) => room.kind === "boss") ?? bossRoom;

	const glyphs: MayaGlyph[] = rooms
		.filter((room) => room.kind === "sanctum")
		.map((room) => makeGlyph(room));

	ensureBossApproach(rooms, corridors, resolvedBoss, rampCell);

	const gate = makeBossGate(rooms, corridors, rampCell);
	if (gate) glyphs.push(gate);
	const guards: MayaGuardianPost[] = [];
	const caches: MayaLootCache[] = [];

	for (const room of rooms) {
		for (const [lx, lz, mobType] of room.guards) {
			guards.push({
				x: room.rect.x0 + lx,
				y: room.floorY,
				z: room.rect.z0 + lz,
				mobType,
				boss: false,
			});
		}
		for (let i = 0; i < room.caches.length; i++) {
			caches.push({
				x: room.rect.x0 + room.caches[i][0],
				y: room.floorY,
				z: room.rect.z0 + room.caches[i][1],
				tier: room.cacheTiers[i],
			});
		}
	}

	{
		const centre = rectCentre(resolvedBoss.rect);
		guards.push({
			x: centre.x,
			y: resolvedBoss.floorY,
			z: centre.z,
			mobType: "skeleton",
			boss: true,
		});
	}

	const tiers: MayaPyramidTier[] = [];
	let tierY = plazaY;
	for (const half of PYRAMID_TIER_HALVES) {
		tiers.push({ half, y0: tierY, y1: tierY + PYRAMID_TIER_HEIGHT - 1 });
		tierY += PYRAMID_TIER_HEIGHT;
	}
	const pyramidTopY = tiers[tiers.length - 1].y1;

	const summit: MayaRect = {
		x0: centerX - 5,
		x1: centerX + 5,
		z0: centerZ - 5,
		z1: centerZ + 5,
	};

	const surfaceRooms: MayaChamber[] = (
		[
			[-30, -30],
			[30, -30],
			[30, 30],
			[-30, 30],
		] as const
	).map(([dx, dz]) => ({
		level: -1,
		floorY: plazaY,
		rect: {
			x0: centerX + dx - 6,
			x1: centerX + dx + 6,
			z0: centerZ + dz - 4,
			z1: centerZ + dz + 4,
		},
		kind: "hall" as const,
		torches: [
			[-4, 0],
			[4, 0],
			[-4, 8],
			[4, 8],
		] as const,
		caches: [] as const,
		cacheTiers: [] as const,
		guards: [] as const,
	}));

	const cenoteTopZ = centerZ + CENOTE_FLIGHT_START_Z;
	const cenoteBottomZ = cenoteTopZ - MAYA_FIRST_LEVEL_DROP;
	const cenoteLaneX = centerX + CENOTE_LATERAL_OFFSET_X;
	const cenote: MayaRect = {
		x0: cenoteLaneX - 1,
		x1: cenoteLaneX + 1,
		z0: cenoteBottomZ,
		z1: cenoteTopZ,
	};

	const deepestFloorY = levelY(MAYA_LEVEL_COUNT - 1);

	return {
		templeId,
		seed,
		centerX,
		centerZ,
		plazaY,
		pyramid: tiers,
		pyramidTopY,
		summit,
		surfaceRooms,
		cenote,
		cenoteTopY: plazaY + 1,
		rooms,
		ramps,
		corridors,
		bossRoom: resolvedBoss,
		glyphs,
		guards,
		caches,
		seal: {
			minX: centerX - MAYA_SEAL_HALF_EXTENT,
			maxX: centerX + MAYA_SEAL_HALF_EXTENT,
			minZ: centerZ - MAYA_SEAL_HALF_EXTENT,
			maxZ: centerZ + MAYA_SEAL_HALF_EXTENT,
			minY: deepestFloorY - 3,
			maxY: pyramidTopY + 4,
		},
	};
}

function plazaSurfaceY(
	ground: GroundSampler,
	centerX: number,
	centerZ: number,
): number {
	const inset = MAYA_TEMPLE_HALF_EXTENT - 4;
	const samples = [
		ground(centerX, centerZ),
		ground(centerX - inset, centerZ - inset),
		ground(centerX + inset, centerZ - inset),
		ground(centerX - inset, centerZ + inset),
		ground(centerX + inset, centerZ + inset),
	];

	let lo = Infinity;
	let hi = -Infinity;
	let sum = 0;
	for (const value of samples) {
		if (value < lo) lo = value;
		if (value > hi) hi = value;
		sum += value;
	}

	return hi - lo > MAX_PLAZA_RELIEF ? Math.round(sum / samples.length) : hi;
}

export function isMayaTempleSiteValid(
	centerX: number,
	centerZ: number,
	ground: GroundSampler,
): boolean {
	return plazaSurfaceY(ground, centerX, centerZ) >= MAYA_MIN_PLAZA_Y;
}

function populate(
	rng: TempleRandom,
	room: MayaChamber,
	kind: MayaRoomKind,
): MayaChamber {
	const w = rectWidth(room.rect);
	const d = rectDepth(room.rect);

	let wantCaches: number;
	let tier: MayaLootTier;
	switch (kind) {
		case "boss":
			wantCaches = 2;
			tier = "boss";
			break;
		case "treasury":
		case "armory":
			wantCaches = 2;
			tier = "treasury";
			break;
		case "sanctum":
			wantCaches = 1;
			tier = "vault";
			break;
		case "hall":
			wantCaches = 0;
			tier = "alcove";
			break;
		default:
			wantCaches = rng.chance(0.28) ? 1 : 0;
			tier = "alcove";
			break;
	}

	const caches: [number, number][] = [];
	const cacheTiers: MayaLootTier[] = [];
	for (let i = 0; i < wantCaches; i++) {
		caches.push([rng.range(2, w - 3), rng.range(2, d - 3)]);
		cacheTiers.push(tier);
	}

	return {
		...room,
		kind,
		caches,
		cacheTiers,
		guards: kind === "boss" || kind === "cistern" ? [] : room.guards,
	};
}

function ensureBossApproach(
	rooms: readonly MayaChamber[],
	corridors: MayaCorridor[],
	boss: MayaChamber,
	rampCell: MayaRect,
): void {
	const hasApproach = corridors.some(
		(corridor) =>
			corridor.level === boss.level &&
			rectContains(boss.rect, corridor.points[0], corridor.points[1]),
	);
	if (hasApproach) return;

	const from = rectCentre(boss.rect);

	let target: { x: number; z: number } | null = null;
	let bestDist = Infinity;
	for (const room of rooms) {
		if (room === boss || room.level !== boss.level) continue;
		const centre = rectCentre(room.rect);
		const d = (centre.x - from.x) ** 2 + (centre.z - from.z) ** 2;
		if (d < bestDist) {
			bestDist = d;
			target = centre;
		}
	}

	if (!target) {
		const rampCentre = rectCentre(rampCell);
		target = rampCentre;
	}

	let midX = target.x;
	if (midX === from.x) midX = from.x + BOSS_GATE_CLEARANCE + 2;

	corridors.push({
		level: boss.level,
		floorY: boss.floorY,
		width: 3,
		points: [from.x, from.z, midX, from.z, midX, target.z, target.x, target.z],
	});
}

function makeGlyph(room: MayaChamber): MayaGlyph {
	const centre = rectCentre(room.rect);
	const y = room.floorY;

	return {
		x: centre.x,
		y,
		z: centre.z,
		ring: [
			[centre.x - 2, y, centre.z],
			[centre.x + 2, y, centre.z],
			[centre.x, y, centre.z - 2],
			[centre.x, y, centre.z + 2],
		],
	};
}

function makeBossGate(
	rooms: readonly MayaChamber[],
	corridors: readonly MayaCorridor[],
	rampCell: MayaRect,
): MayaGlyph | null {
	const boss = rooms.find((room) => room.kind === "boss");
	if (!boss) return null;

	const leaving = corridors.filter(
		(corridor) =>
			corridor.level === boss.level &&
			rectContains(boss.rect, corridor.points[0], corridor.points[1]),
	);

	const y0 = boss.floorY + 1;
	const y1 = boss.floorY + MAYA_ROOM_HEIGHT;

	if (leaving.length > 0) {
		let chosen = leaving[0];
		let chosenDist = pointDistSq(
			chosen.points[0],
			chosen.points[1],
			rampCell.x0,
			rampCell.z0,
		);
		for (const corridor of leaving) {
			const d = pointDistSq(
				corridor.points[0],
				corridor.points[1],
				rampCell.x0,
				rampCell.z0,
			);
			if (d < chosenDist) {
				chosenDist = d;
				chosen = corridor;
			}
		}

		const sx = chosen.points[0];
		const sz = chosen.points[1];
		const ex = chosen.points[2];
		const ez = chosen.points[3];
		const across: "x" | "z" = sx === ex ? "z" : "x";

		const length = Math.max(
			1,
			across === "x" ? Math.abs(ex - sx) : Math.abs(ez - sz),
		);
		const along = Math.min(
			length,
			Math.max(BOSS_GATE_CLEARANCE, length * 0.45),
		);
		const wallX = across === "x" ? sx + Math.sign(ex - sx) * along : sx;
		const wallZ = across === "x" ? sz : sz + Math.sign(ez - sz) * along;

		return {
			x: wallX,
			y: y0,
			z: wallZ,
			ring: [],
			gate: {
				wall: buildGateWall(wallX, wallZ, across, chosen.width, y0, y1),
				across,
			},
		};
	}

	const centre = rectCentre(boss.rect);
	return {
		x: centre.x,
		y: y0,
		z: centre.z,
		ring: [],
		gate: {
			wall: buildGateWall(centre.x, centre.z, "x", 5, y0, y1),
			across: "x",
		},
	};
}

function buildGateWall(
	x: number,
	z: number,
	across: "x" | "z",
	width: number,
	y0: number,
	y1: number,
): [number, number, number][] {
	const half = Math.floor((width - 1) / 2);
	const wall: [number, number, number][] = [];
	for (let y = y0; y <= y1; y++) {
		for (let o = -half; o <= half; o++) {
			if (across === "x") wall.push([x, y, z + o]);
			else wall.push([x + o, y, z]);
		}
	}
	return wall;
}

function pointDistSq(ax: number, az: number, bx: number, bz: number): number {
	const dx = ax - bx;
	const dz = az - bz;
	return dx * dx + dz * dz;
}
