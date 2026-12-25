export function estimatePhysicalCores(logicalThreads: number): number {
	const logical = Math.max(1, Math.floor(logicalThreads) || 1);

	if (logical >= 8) {
		return Math.max(1, Math.round(logical / 2));
	}

	return logical;
}
