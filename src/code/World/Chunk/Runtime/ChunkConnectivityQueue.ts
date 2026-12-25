import type { Chunk } from "../Chunk";

export const pendingConnectivity: Chunk[] = [];

export function queueConnectivityRecompute(chunk: Chunk): void {
	if (chunk.bfsQueuedForConnectivity) return;
	chunk.bfsQueuedForConnectivity = true;
	pendingConnectivity.push(chunk);
}
