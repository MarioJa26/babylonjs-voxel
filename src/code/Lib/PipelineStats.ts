export interface FramePipelineStats {
	networkBytesReceived: number;
	chunkResponses: number;
	inflateBytes: number;
	inflateMs: number;
	inflatePaced: number;

	cacheReadBytes: number;
	cacheWriteBytes: number;
	cacheWriteMs: number;

	chunksMeshed: number;
	facesGenerated: number;
	meshBuildDeferred: number;

	faceUploadBytes: number;
	faceUploadCalls: number;
	gpuResourcesRetired: number;

	particleCount: number;
	collidingParticleCount: number;
	collisionQueries: number;
	particlesEmitted: number;

	remotePlayersRendered: number;
	remotePlayersCulled: number;

	chunksRequested: number;
	chunksAbandoned: number;
}

function zero(): FramePipelineStats {
	return {
		networkBytesReceived: 0,
		chunkResponses: 0,
		inflateBytes: 0,
		inflateMs: 0,
		inflatePaced: 0,
		cacheReadBytes: 0,
		cacheWriteBytes: 0,
		cacheWriteMs: 0,
		chunksMeshed: 0,
		facesGenerated: 0,
		meshBuildDeferred: 0,
		faceUploadBytes: 0,
		faceUploadCalls: 0,
		gpuResourcesRetired: 0,
		particleCount: 0,
		collidingParticleCount: 0,
		collisionQueries: 0,
		particlesEmitted: 0,
		remotePlayersRendered: 0,
		remotePlayersCulled: 0,
		chunksRequested: 0,
		chunksAbandoned: 0,
	};
}

const stats = zero();

export function notePipelineWork(update: Partial<FramePipelineStats>): void {
	const s = stats;

	if (update.networkBytesReceived !== undefined)
		s.networkBytesReceived += update.networkBytesReceived;
	if (update.chunkResponses !== undefined)
		s.chunkResponses += update.chunkResponses;
	if (update.inflateBytes !== undefined) s.inflateBytes += update.inflateBytes;
	if (update.inflateMs !== undefined) s.inflateMs += update.inflateMs;
	if (update.inflatePaced !== undefined) s.inflatePaced += update.inflatePaced;
	if (update.cacheReadBytes !== undefined)
		s.cacheReadBytes += update.cacheReadBytes;
	if (update.cacheWriteBytes !== undefined)
		s.cacheWriteBytes += update.cacheWriteBytes;
	if (update.cacheWriteMs !== undefined) s.cacheWriteMs += update.cacheWriteMs;
	if (update.chunksMeshed !== undefined) s.chunksMeshed += update.chunksMeshed;
	if (update.facesGenerated !== undefined)
		s.facesGenerated += update.facesGenerated;
	if (update.meshBuildDeferred !== undefined)
		s.meshBuildDeferred += update.meshBuildDeferred;
	if (update.faceUploadBytes !== undefined)
		s.faceUploadBytes += update.faceUploadBytes;
	if (update.faceUploadCalls !== undefined)
		s.faceUploadCalls += update.faceUploadCalls;
	if (update.gpuResourcesRetired !== undefined)
		s.gpuResourcesRetired += update.gpuResourcesRetired;
	if (update.particleCount !== undefined)
		s.particleCount += update.particleCount;
	if (update.collidingParticleCount !== undefined)
		s.collidingParticleCount += update.collidingParticleCount;
	if (update.collisionQueries !== undefined)
		s.collisionQueries += update.collisionQueries;
	if (update.particlesEmitted !== undefined)
		s.particlesEmitted += update.particlesEmitted;
	if (update.remotePlayersRendered !== undefined)
		s.remotePlayersRendered += update.remotePlayersRendered;
	if (update.remotePlayersCulled !== undefined)
		s.remotePlayersCulled += update.remotePlayersCulled;
	if (update.chunksRequested !== undefined)
		s.chunksRequested += update.chunksRequested;
	if (update.chunksAbandoned !== undefined)
		s.chunksAbandoned += update.chunksAbandoned;
}

export function noteRemotePlayers(rendered: number, culled: number): void {
	stats.remotePlayersRendered += rendered;
	stats.remotePlayersCulled += culled;
}

export function noteFaceUpload(bytes: number, calls: number): void {
	stats.faceUploadBytes += bytes;
	stats.faceUploadCalls += calls;
}

export function getPipelineStats(): Readonly<FramePipelineStats> {
	return stats;
}

export function resetPipelineStats(): void {
	Object.assign(stats, zero());
}
