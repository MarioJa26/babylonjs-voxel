export const enum ChunkPipelineStage {
	Requested = 0,

	Received = 1,

	Validated = 2,

	Meshing = 3,

	UploadQueued = 4,

	Renderable = 5,

	Persisted = 6,

	Abandoned = 7,
}

const STAGE_COUNT = 8;

const STAGE_NAMES = [
	"Requested",
	"Received",
	"Validated",
	"Meshing",
	"UploadQueued",
	"Renderable",
	"Persisted",
	"Abandoned",
] as const;

export interface ChunkPipelineStats {
	counts: readonly number[];

	inFlight: number;

	latencySamples: number[];
}

export interface ChunkLatencyPercentiles {
	p50: number;
	p90: number;
	p99: number;
	max: number;
}

const LATENCY_CAPACITY = 256;
const MAX_TRACKED_AGE_MS = 60_000;

const counts = new Int32Array(STAGE_COUNT);
const latencyRing = new Float64Array(LATENCY_CAPACITY);

const percentileScratch = new Float64Array(LATENCY_CAPACITY);

let latencyCount = 0;
let latencyHead = 0;

let inFlight = 0;

const requestedAt = new Map<bigint, number>();

export function noteChunkStage(stage: ChunkPipelineStage, count = 1): void {
	if (
		count <= 0 ||
		!Number.isFinite(count) ||
		stage < 0 ||
		stage >= STAGE_COUNT
	) {
		return;
	}

	count = Math.trunc(count);

	if (count <= 0) {
		return;
	}

	counts[stage] += count;

	switch (stage) {
		case ChunkPipelineStage.Validated:
			inFlight += count;
			break;

		case ChunkPipelineStage.Renderable:
		case ChunkPipelineStage.Abandoned:
			inFlight = Math.max(0, inFlight - count);
			break;
	}
}

export function noteChunkRequested(key: bigint, nowMs: number): void {
	if (!Number.isFinite(nowMs)) {
		return;
	}

	requestedAt.delete(key);
	requestedAt.set(key, nowMs);
}

export function noteChunkRendered(ms: number): void {
	if (!Number.isFinite(ms) || ms < 0) {
		return;
	}

	latencyRing[latencyHead] = ms;

	latencyHead++;

	if (latencyHead === LATENCY_CAPACITY) {
		latencyHead = 0;
	}

	if (latencyCount < LATENCY_CAPACITY) {
		latencyCount++;
	}
}

export function completeChunkLatency(key: bigint, nowMs: number): number {
	if (!Number.isFinite(nowMs)) {
		requestedAt.delete(key);
		return -1;
	}

	const startedAt = requestedAt.get(key);

	if (startedAt === undefined) {
		return -1;
	}

	requestedAt.delete(key);

	const elapsedMs = nowMs - startedAt;

	if (
		elapsedMs < 0 ||
		elapsedMs > MAX_TRACKED_AGE_MS ||
		!Number.isFinite(elapsedMs)
	) {
		return -1;
	}

	return elapsedMs;
}

export function forgetChunkRequest(key: bigint): void {
	requestedAt.delete(key);
}

export function reapStaleLatencyTracks(nowMs: number): number {
	if (!Number.isFinite(nowMs) || requestedAt.size === 0) {
		return 0;
	}

	const staleBefore = nowMs - MAX_TRACKED_AGE_MS;
	let reaped = 0;

	for (const [key, startedAt] of requestedAt) {
		if (startedAt >= staleBefore) {
			break;
		}

		requestedAt.delete(key);
		reaped++;
	}

	return reaped;
}

function copyLatencyRingTo(destination: Float64Array | number[]): number {
	const count = latencyCount;

	if (count === 0) {
		return 0;
	}

	let sourceIndex = latencyHead - count;

	if (sourceIndex < 0) {
		sourceIndex += LATENCY_CAPACITY;
	}

	const firstLength = Math.min(count, LATENCY_CAPACITY - sourceIndex);

	let destinationIndex = 0;
	const firstEnd = sourceIndex + firstLength;

	while (sourceIndex < firstEnd) {
		destination[destinationIndex++] = latencyRing[sourceIndex++];
	}

	sourceIndex = 0;

	while (destinationIndex < count) {
		destination[destinationIndex++] = latencyRing[sourceIndex++];
	}

	return count;
}

function copyLatencySamples(): number[] {
	const samples = new Array<number>(latencyCount);
	copyLatencyRingTo(samples);
	return samples;
}

export function getChunkPipelineStats(): ChunkPipelineStats {
	const countSnapshot = new Array<number>(STAGE_COUNT);

	for (let i = 0; i < STAGE_COUNT; i++) {
		countSnapshot[i] = counts[i];
	}

	return {
		counts: countSnapshot,
		inFlight,
		latencySamples: copyLatencySamples(),
	};
}

export function getChunkStageCountsInto(out: Int32Array | number[]): void {
	for (let i = 0; i < STAGE_COUNT; i++) out[i] = counts[i];
}

export function getChunkInFlight(): number {
	return inFlight;
}

export function getChunkLatencyPercentilesInto(
	out: ChunkLatencyPercentiles,
): void {
	const count = latencyCount;
	if (count === 0) {
		out.p50 = 0;
		out.p90 = 0;
		out.p99 = 0;
		out.max = 0;
		return;
	}
	copyLatencyRingTo(percentileScratch);
	percentileScratch.subarray(0, count).sort();
	const last = count - 1;
	out.p50 = percentileScratch[Math.min(last, Math.floor(count * 0.5))];
	out.p90 = percentileScratch[Math.min(last, Math.floor(count * 0.9))];
	out.p99 = percentileScratch[Math.min(last, Math.floor(count * 0.99))];
	out.max = percentileScratch[last];
}

export function resetChunkPipelineStats(): void {
	counts.fill(0);

	latencyCount = 0;
	latencyHead = 0;
	inFlight = 0;

	requestedAt.clear();
}

export function getChunkLatencyPercentiles(): ChunkLatencyPercentiles {
	const count = latencyCount;

	if (count === 0) {
		return {
			p50: 0,
			p90: 0,
			p99: 0,
			max: 0,
		};
	}

	copyLatencyRingTo(percentileScratch);

	percentileScratch.subarray(0, count).sort();

	const lastIndex = count - 1;

	const p50Index = Math.min(lastIndex, Math.floor(count * 0.5));

	const p90Index = Math.min(lastIndex, Math.floor(count * 0.9));

	const p99Index = Math.min(lastIndex, Math.floor(count * 0.99));

	return {
		p50: percentileScratch[p50Index],
		p90: percentileScratch[p90Index],
		p99: percentileScratch[p99Index],
		max: percentileScratch[lastIndex],
	};
}

export { STAGE_NAMES as CHUNK_PIPELINE_STAGE_NAMES };
