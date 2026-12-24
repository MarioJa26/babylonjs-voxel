/**
 * Message protocol between BrowserChunkPool (main thread) and
 * serverChunk.worker. Mirrors the Node pool's task kinds and result
 * shaping (compressBlocks output), but self-contained so neither side
 * imports Node worker modules. Kind values match
 * server/src/workers/workerProtocol.ts PendingTaskKindType.
 */

export const IntegratedTaskKind = {
	Single: 0,
	Batch: 1,
	Relight: 2,
} as const;

export type IntegratedTaskKind =
	(typeof IntegratedTaskKind)[keyof typeof IntegratedTaskKind];

export interface IntegratedChunkResult {
	blocks: Uint8Array | Uint16Array;
	light: Uint8Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
}

export type ServerChunkRequest =
	| { type: "init"; seed: string; wasmEnabled: boolean }
	| {
			type: "task";
			id: number;
			kind: typeof IntegratedTaskKind.Single;
			chunkX: number;
			chunkY: number;
			chunkZ: number;
	  }
	| {
			type: "task";
			id: number;
			kind: typeof IntegratedTaskKind.Batch;
			items: { chunkX: number; chunkY: number; chunkZ: number }[];
	  }
	| {
			type: "task";
			id: number;
			kind: typeof IntegratedTaskKind.Relight;
			chunkX: number;
			chunkY: number;
			chunkZ: number;
			blocks: Uint8Array | Uint16Array;
			topSunlightMask?: Uint8Array;
			neighborLight?: (Uint8Array | null)[];
	  };

export type ServerChunkResponse =
	| { type: "init-done" }
	| {
			type: "result";
			id: number;
			kind: typeof IntegratedTaskKind.Single;
			result: IntegratedChunkResult;
	  }
	| {
			type: "result";
			id: number;
			kind: typeof IntegratedTaskKind.Batch;
			items: IntegratedChunkResult[];
	  }
	| {
			type: "result";
			id: number;
			kind: typeof IntegratedTaskKind.Relight;
			light: Uint8Array;
	  }
	| { type: "error"; id: number; error: string };
