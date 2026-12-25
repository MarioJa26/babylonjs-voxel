
export interface ChunkPriorityContext {
	playerX: number;
	playerY: number;
	playerZ: number;
	forwardX: number;
	forwardY: number;
	forwardZ: number;
}

const LOD_WEIGHT = 1_000_000;
const FORWARD_WEIGHT = 512;
const AGE_WEIGHT = 0.25;

const MAX_AGE_CREDIT_MS = 5000;

export function chunkPriority(
	distanceSq: number,
	forwardScore: number,
	lod: number,
	ageMs: number,
): number {
	return (
		distanceSq +
		lod * LOD_WEIGHT -
		forwardScore * FORWARD_WEIGHT -
		Math.min(ageMs, MAX_AGE_CREDIT_MS) * AGE_WEIGHT
	);
}

const currentContext: ChunkPriorityContext = {
	playerX: 0,
	playerY: 0,
	playerZ: 0,
	forwardX: 0,
	forwardY: 0,
	forwardZ: 1,
};

export function setChunkPriorityContext(
	playerX: number,
	playerY: number,
	playerZ: number,
	forwardX: number,
	forwardY: number,
	forwardZ: number,
): void {
	const ctx = currentContext;
	ctx.playerX = playerX;
	ctx.playerY = playerY;
	ctx.playerZ = playerZ;

	const lengthSq =
		forwardX * forwardX + forwardY * forwardY + forwardZ * forwardZ;

	if (lengthSq > 1e-8) {
		const inv = 1 / Math.sqrt(lengthSq);
		ctx.forwardX = forwardX * inv;
		ctx.forwardY = forwardY * inv;
		ctx.forwardZ = forwardZ * inv;
	} else {
		ctx.forwardX = 0;
		ctx.forwardY = 0;
		ctx.forwardZ = 1;
	}
}

export function getChunkPriorityContext(): ChunkPriorityContext {
	return currentContext;
}

export function chunkDistanceSq(cx: number, cy: number, cz: number): number {
	const ctx = currentContext;
	const dx = cx - ctx.playerX;
	const dy = cy - ctx.playerY;
	const dz = cz - ctx.playerZ;
	return dx * dx + dy * dy + dz * dz;
}

export function chunkForwardScore(cx: number, cy: number, cz: number): number {
	const ctx = currentContext;
	const dx = cx - ctx.playerX;
	const dy = cy - ctx.playerY;
	const dz = cz - ctx.playerZ;
	return dx * ctx.forwardX + dy * ctx.forwardY + dz * ctx.forwardZ;
}

export function chunkPriorityRelative(
	dx: number,
	dy: number,
	dz: number,
	lod: number,
	ageMs: number,
): number {
	const c = currentContext;
	return chunkPriority(
		dx * dx + dy * dy + dz * dz,
		dx * c.forwardX + dy * c.forwardY + dz * c.forwardZ,
		lod,
		ageMs,
	);
}

export function priorityForChunk(
	cx: number,
	cy: number,
	cz: number,
	lod: number,
	ageMs: number,
): number {
	return chunkPriority(
		chunkDistanceSq(cx, cy, cz),
		chunkForwardScore(cx, cy, cz),
		lod,
		ageMs,
	);
}
