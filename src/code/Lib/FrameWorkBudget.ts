import { frameClock } from "./FrameClock";

export const enum FrameWorkKind {
	Streaming = 0,
	Storage = 1,
	Decompression = 2,
	Meshing = 3,
	Lighting = 4,
}

const FRAME_WORK_KIND_COUNT = 5;

export class FrameWorkBudget {
	private uploadBytesRemaining = 0;
	private collisionChecksRemaining = 0;
	private decompressionsRemaining = 0;
	private meshBuildsRemaining = 0;

	private timeRemainingMs = 0;

	private readonly kindElapsedMs = new Float64Array(FRAME_WORK_KIND_COUNT);

	private lastKindFrameId = -1;

	beginFrame(
		uploadBytes: number,
		collisionChecks: number,
		decompressions: number,
		meshBuilds: number,
		timeBudgetMs: number = 0,
	): void {
		this.uploadBytesRemaining = Math.max(0, uploadBytes);
		this.collisionChecksRemaining = Math.max(0, collisionChecks);
		this.decompressionsRemaining = Math.max(0, decompressions);
		this.meshBuildsRemaining = Math.max(0, meshBuilds);
		this.timeRemainingMs = Math.max(0, timeBudgetMs);
		this.kindElapsedMs.fill(0);
		this.lastKindFrameId = -1;
	}

	canContinue(kind: FrameWorkKind, kindLocalBudgetMs: number = 0): boolean {
		if (kindLocalBudgetMs > 0) {
			const spent = this.kindElapsedMs[kind];
			if (spent >= kindLocalBudgetMs) return false;
			if (this.timeRemainingMs <= 0) return false;
			return spent + kindLocalBudgetMs <= this.timeRemainingMs;
		}
		return this.timeRemainingMs > 0;
	}

	record(kind: FrameWorkKind, elapsedMs: number): void {
		if (elapsedMs <= 0) return;
		this.kindElapsedMs[kind] += elapsedMs;
		this.timeRemainingMs -= elapsedMs;
	}

	remainingMs(): number {
		return this.timeRemainingMs > 0 ? this.timeRemainingMs : 0;
	}

	elapsedMs(kind: FrameWorkKind): number {
		return this.kindElapsedMs[kind];
	}

	readKindElapsed(): Readonly<Record<FrameWorkKind, number>> {
		if (this.lastKindFrameId === -1) {
			this.lastKindFrameId = frameClock.frameId;
		}
		return {
			[FrameWorkKind.Streaming]: this.kindElapsedMs[FrameWorkKind.Streaming],
			[FrameWorkKind.Storage]: this.kindElapsedMs[FrameWorkKind.Storage],
			[FrameWorkKind.Decompression]:
				this.kindElapsedMs[FrameWorkKind.Decompression],
			[FrameWorkKind.Meshing]: this.kindElapsedMs[FrameWorkKind.Meshing],
			[FrameWorkKind.Lighting]: this.kindElapsedMs[FrameWorkKind.Lighting],
		};
	}

	takeUploadBytes(bytes: number): boolean {
		if (bytes <= 0) return true;
		if (bytes > this.uploadBytesRemaining) return false;

		this.uploadBytesRemaining -= bytes;
		return true;
	}

	takeCollisionChecks(count = 1): boolean {
		if (count > this.collisionChecksRemaining) return false;

		this.collisionChecksRemaining -= count;
		return true;
	}

	takeDecompression(): boolean {
		if (this.decompressionsRemaining <= 0) return false;

		this.decompressionsRemaining--;
		return true;
	}

	takeMeshBuild(): boolean {
		if (this.meshBuildsRemaining <= 0) return false;

		this.meshBuildsRemaining--;
		return true;
	}

	readRemaining(): {
		uploadBytes: number;
		collisionChecks: number;
		decompressions: number;
		meshBuilds: number;
		timeMs: number;
	} {
		return {
			uploadBytes: this.uploadBytesRemaining,
			collisionChecks: this.collisionChecksRemaining,
			decompressions: this.decompressionsRemaining,
			meshBuilds: this.meshBuildsRemaining,
			timeMs: this.remainingMs(),
		};
	}

	isExhausted(): boolean {
		return (
			this.uploadBytesRemaining <= 0 &&
			this.collisionChecksRemaining <= 0 &&
			this.decompressionsRemaining <= 0 &&
			this.meshBuildsRemaining <= 0 &&
			this.timeRemainingMs <= 0
		);
	}

	suspend(): void {
		this.beginFrame(0, 0, 0, 0, 0);
	}
}

export const FRAME_WORK_BUDGET = new FrameWorkBudget();
