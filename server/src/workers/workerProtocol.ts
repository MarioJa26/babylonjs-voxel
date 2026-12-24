/**
 * workerProtocol.ts — shared constants for the chunk worker message
 * protocol, used by both ChunkWorkerPool and chunkWorker.
 */
export const enum PendingTaskKindType {
	SINGLE,
	BATCH,
	RELIGHT,
}

/**
 * Worker queue priority tiers. Lives here (not in ChunkWorkerPool) so the
 * browser bundle can reference the tiers without pulling in the Node
 * worker pool — the integrated in-tab server needs the same values.
 * Interactive work is served before background work; within a tier, FIFO.
 */
export const TaskPriority = {
	/** A player is waiting for this chunk or relight operation. */
	Interactive: 0,

	/** Background warming, such as spawn-area pre-generation. */
	Background: 1,

	/** Speculative work that should only consume otherwise-idle capacity. */
	Speculative: 2,
} as const;

export type TaskPriority = (typeof TaskPriority)[keyof typeof TaskPriority];