import { SETTING_PARAMS } from "../Settings/SETTINGS_PARAMS.js";

export interface FarTileLevelDef {
	lod: number;

	tileSizeChunks: number;

	voxelStep: number;

	ringInnerChunks: number;

	ringOuterChunks: number;
}

export const BASE_CHUNK_SIZE = 32;

interface LadderDefinition {
	readonly size: number;
	readonly step: number;
}

const FIRST_FAR_TILE_LOD = 6;

const LADDER_DEFINITIONS: readonly LadderDefinition[] = [
	{ size: 2, step: 8 },
	{ size: 4, step: 16 },
	{ size: 8, step: 32 },
	{ size: 16, step: 64 },
];

function normalizeChunkDistance(value: number): number {
	if (!Number.isFinite(value) || value <= 0) {
		return 0;
	}

	return Math.floor(value);
}

function getFarTileInnerRadius(): number {
	let maximumOffset = SETTING_PARAMS.LOD_1_OFFSET;

	const offset2 = SETTING_PARAMS.LOD_2_OFFSET;
	if (offset2 > maximumOffset) {
		maximumOffset = offset2;
	}

	const offset3 = SETTING_PARAMS.LOD_3_OFFSET;
	if (offset3 > maximumOffset) {
		maximumOffset = offset3;
	}

	const offset4 = SETTING_PARAMS.LOD_4_OFFSET;
	if (offset4 > maximumOffset) {
		maximumOffset = offset4;
	}

	const offset5 = SETTING_PARAMS.LOD_5_OFFSET;
	if (offset5 > maximumOffset) {
		maximumOffset = offset5;
	}

	return normalizeChunkDistance(SETTING_PARAMS.RENDER_DISTANCE + maximumOffset);
}

function isStructurallyValid(definition: LadderDefinition): boolean {
	const size = definition.size;
	const step = definition.step;

	if (
		!Number.isInteger(size) ||
		!Number.isInteger(step) ||
		size <= 0 ||
		step <= 0
	) {
		return false;
	}

	const tileSizeBlocks = size * BASE_CHUNK_SIZE;

	return tileSizeBlocks % step === 0;
}

export function buildValidatedLadderLevels(
	definitions: readonly LadderDefinition[],
	rawFarDistance: number,
	rawInitialInnerRadius: number,
): FarTileLevelDef[] {
	const farDistance = normalizeChunkDistance(rawFarDistance);
	const initialInnerRadius = normalizeChunkDistance(rawInitialInnerRadius);

	if (
		farDistance === 0 ||
		farDistance <= initialInnerRadius ||
		definitions.length === 0
	) {
		return [];
	}

	const levels: FarTileLevelDef[] = [];

	let inner = initialInnerRadius;

	for (let i = 0; i < definitions.length; i++) {
		const definition = definitions[i];
		const lod = FIRST_FAR_TILE_LOD + i;

		if (!isStructurallyValid(definition)) {
			console.warn(
				"[FarTileLadder] skipping structurally invalid ladder " +
					`definition {size: ${definition.size}, ` +
					`step: ${definition.step}}`,
			);

			continue;
		}

		const isLastDefinition = i === definitions.length - 1;

		const outer = isLastDefinition
			? farDistance
			: Math.min(farDistance, inner * 2 + 1 + definition.size);

		if (outer <= inner) {
			break;
		}

		levels.push({
			lod,
			tileSizeChunks: definition.size,
			voxelStep: definition.step,
			ringInnerChunks: inner,
			ringOuterChunks: outer,
		});

		inner = outer;

		if (inner >= farDistance) {
			break;
		}
	}

	return levels;
}

export function getLadderSignature(levels: readonly FarTileLevelDef[]): string {
	const levelCount = levels.length;

	if (levelCount === 0) {
		return "";
	}

	const parts = new Array<string>(levelCount);

	for (let i = 0; i < levelCount; i++) {
		const level = levels[i];

		parts[i] =
			`${level.lod}:` +
			`${level.tileSizeChunks}:` +
			`${level.voxelStep}:` +
			`${level.ringInnerChunks}:` +
			`${level.ringOuterChunks};`;
	}

	return parts.join("");
}


let cachedFarDistance = Number.NaN;
let cachedInnerRadius = Number.NaN;

let cachedLevels: FarTileLevelDef[] = [];
let cachedSignature = "";

export function getFarTileLevels(): FarTileLevelDef[] {
	const farDistance = normalizeChunkDistance(SETTING_PARAMS.FAR_TILE_DISTANCE);

	const innerRadius = getFarTileInnerRadius();

	if (cachedFarDistance === farDistance && cachedInnerRadius === innerRadius) {
		return cachedLevels;
	}

	const levels = buildValidatedLadderLevels(
		LADDER_DEFINITIONS,
		farDistance,
		innerRadius,
	);

	cachedFarDistance = farDistance;
	cachedInnerRadius = innerRadius;
	cachedLevels = levels;
	cachedSignature = getLadderSignature(levels);

	return levels;
}

export function getFarTileLadderSignature(): string {
	getFarTileLevels();

	return cachedSignature;
}

export function isFarTilesEnabled(): boolean {
	return getFarTileLevels().length !== 0;
}

export function farTileReachBlocks(): number {
	return farTileOutermostRingChunks() * BASE_CHUNK_SIZE;
}

export function farTileOutermostRingChunks(): number {
	const levels = getFarTileLevels();
	const levelCount = levels.length;

	return levelCount === 0 ? 0 : levels[levelCount - 1].ringOuterChunks;
}

export function levelForChunkDistance(chunkDist: number): number {
	const levels = getFarTileLevels();
	const levelCount = levels.length;

	if (levelCount === 0 || !Number.isFinite(chunkDist)) {
		return -1;
	}

	if (chunkDist < levels[0].ringInnerChunks) {
		return -1;
	}

	for (let i = 0; i < levelCount; i++) {
		if (chunkDist < levels[i].ringOuterChunks) {
			return i;
		}
	}

	return -1;
}

export function worldToTileCoord(
	worldBlock: number,
	tileSizeBlocks: number,
): number {
	return Math.floor(worldBlock / tileSizeBlocks);
}
