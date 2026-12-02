import type { NoiseInstance } from "../NoiseAndParameters/FastNoise/FastNoiseFactory";
import type { GenerationParamsType } from "../NoiseAndParameters/GenerationParams";
import {
	type NoiseCellParams,
	NoiseSampler,
} from "../NoiseAndParameters/NoiseSampler";
import { cellCannotCarve } from "./CaveCarver";

/**
 * Pre-samples 3 cave noise functions at a coarse grid (default sampleRate=4)
 * and provides trilinear interpolation for fast per-voxel lookups.
 *
 * Reduces simplex evaluations from ~295K to ~2K per chunk while maintaining
 * visual quality through trilinear interpolation.
 *
 * The grid is designed to be SHARED between SurfaceGenerator and
 * UndergroundGenerator (both sample the same three noise instances for the
 * same chunk). reset() is a no-op when the chunk coordinates match the
 * currently sampled chunk, so only the first consumer of a chunk pays the
 * 3x729 sample cost.
 */
export class CaveNoiseGrid {
	private readonly cheese: NoiseSampler;
	private readonly tunnel: NoiseSampler;
	private readonly detail: NoiseSampler;
	private readonly _cellScratch: NoiseCellParams = {
		cellX: 0,
		cellY: 0,
		cellZ: 0,
		fx: 0,
		fy: 0,
		fz: 0,
	};

	private readonly cheeseFn: (x: number, y: number, z: number) => number;
	private readonly tunnelFn: (x: number, y: number, z: number) => number;
	private readonly detailFn: (x: number, y: number, z: number) => number;

	/**
	 * Chunk currently sampled by the grid (set by reset). Start at NaN so the
	 * first reset always re-samples, even when the constructor arguments were
	 * (0,0,0) — the grid must never be trusted to have been sampled yet.
	 */
	private _chunkX = Number.NaN;
	private _chunkY = Number.NaN;
	private _chunkZ = Number.NaN;
	private readonly _chunkSize: number;

	/**
	 * PERF: 4x4x4 cell rejection flags (512 entries for a 32-chunk with
	 * sampleRate=4). Index layout matches the voxel layout:
	 *   cellX + cellY * cpa + cellZ * cpa * cpa
	 * A set flag means cellCannotCarve proved no voxel in that cell can carve,
	 * so the per-voxel get3 + evaluateCaveCarve work is skipped entirely.
	 * Valid for the chunk stored in the _cellRejectFlags* keys; rebuilt on
	 * demand by ensureCellRejectFlags.
	 */
	private readonly _cellRejectFlags: Uint8Array;
	private _cellRejectFlagsChunkX = Number.NaN;
	private _cellRejectFlagsChunkY = Number.NaN;
	private _cellRejectFlagsChunkZ = Number.NaN;

	/** 4x4x4 cells per axis (chunkSize / sampleRate). */
	public readonly cellsPerAxis: number;
	private readonly sampleRate: number;
	private readonly sampleRateShift: number;

	constructor(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		chunkSize: number,
		sampleRate: number,
		cheeseFn: (x: number, y: number, z: number) => number,
		tunnelFn: (x: number, y: number, z: number) => number,
		detailFn: (x: number, y: number, z: number) => number,
		cheeseInstance?: NoiseInstance,
		tunnelInstance?: NoiseInstance,
		detailInstance?: NoiseInstance,
	) {
		// scale=1, xzFactor=1 → raw world coordinates, no internal rescaling.
		const s = 1;
		const xz = 1;
		this.cheeseFn = cheeseFn;
		this.tunnelFn = tunnelFn;
		this.detailFn = detailFn;
		this._chunkSize = chunkSize;
		this.sampleRate = sampleRate;
		this.sampleRateShift = Math.log2(sampleRate) | 0;
		this.cellsPerAxis = chunkSize / sampleRate;
		this._cellRejectFlags = new Uint8Array(this.cellsPerAxis ** 3);
		this.cheese = new NoiseSampler(
			chunkX,
			chunkY,
			chunkZ,
			chunkSize,
			sampleRate,
			s,
			xz,
			cheeseFn,
			cheeseInstance,
		);
		this.tunnel = new NoiseSampler(
			chunkX,
			chunkY,
			chunkZ,
			chunkSize,
			sampleRate,
			s,
			xz,
			tunnelFn,
			tunnelInstance,
		);
		this.detail = new NoiseSampler(
			chunkX,
			chunkY,
			chunkZ,
			chunkSize,
			sampleRate,
			s,
			xz,
			detailFn,
			detailInstance,
		);
	}

	/**
	 * Re-samples the grid for a chunk. No-op when the grid already holds the
	 * requested chunk — the Surface/Underground generators share this grid and
	 * both call reset for the same chunk.
	 */
	public reset(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		chunkSize: number,
	): void {
		if (
			chunkX === this._chunkX &&
			chunkY === this._chunkY &&
			chunkZ === this._chunkZ &&
			chunkSize === this._chunkSize
		) {
			return;
		}

		this._chunkX = chunkX;
		this._chunkY = chunkY;
		this._chunkZ = chunkZ;
		this.cheese.reset(chunkX, chunkY, chunkZ, chunkSize);
		this.tunnel.reset(chunkX, chunkY, chunkZ, chunkSize);
		this.detail.reset(chunkX, chunkY, chunkZ, chunkSize);
	}

	/**
	 * Flat cellRejectFlags index for a local voxel coordinate.
	 *
	 * The cell axis is derived from the voxel coordinate with the same
	 * shift the NoiseSampler uses for sampleRate=4 (the only rate the cave
	 * grids are built with): local >> 2.
	 */
	public cellRejectFlagIndex(
		localX: number,
		localY: number,
		localZ: number,
	): number {
		const cpa = this.cellsPerAxis;
		const shift = this.sampleRateShift;
		return (
			(localX >> shift) +
			(localY >> shift) * cpa +
			(localZ >> shift) * cpa * cpa
		);
	}

	/**
	 * PERF: builds the 4x4x4 cell rejection flags for the currently sampled
	 * chunk, once per chunk. Uses only the corner extremes of each cell
	 * (trilinear values are bounded by their corners) plus the max cave
	 * density over the cell's Y span, so a cell is rejected exactly when no
	 * voxel in it can ever carve — see cellCannotCarve.
	 *
	 * @param caveDensityByY per-localY caveDensity for this chunk (length
	 *   chunkSize); only values in [0, chunkSize) are read.
	 */
	public ensureCellRejectFlags(
		params: GenerationParamsType,
		caveDensityByY: ArrayLike<number>,
	): Uint8Array {
		if (
			this._cellRejectFlagsChunkX === this._chunkX &&
			this._cellRejectFlagsChunkY === this._chunkY &&
			this._cellRejectFlagsChunkZ === this._chunkZ
		) {
			return this._cellRejectFlags;
		}

		const ppd = this.cheese.pointsPerDim;
		const ppd2 = this.cheese.pointsPerDimSq;
		const cheeseSamples = this.cheese.noiseSamples;
		const tunnelSamples = this.tunnel.noiseSamples;
		const detailSamples = this.detail.noiseSamples;
		const cpa = this.cellsPerAxis;
		const flags = this._cellRejectFlags;
		flags.fill(0);

		for (let cy = 0; cy < cpa; cy++) {
			const cellYBase = cy * cpa;

			// Max caveDensity over the cell's Y span (density is
			// non-decreasing in worldY, but take the max explicitly to stay
			// correct if the density params are ever retuned the other way).
			const y0 = cy * this.sampleRate;
			const y1 = (cy + 1) * this.sampleRate - 1;
			let cdMax = caveDensityByY[y0]!;
			for (let ly = y0 + 1; ly <= y1; ly++) {
				if (caveDensityByY[ly]! > cdMax) cdMax = caveDensityByY[ly]!;
			}

			for (let cz = 0; cz < cpa; cz++) {
				const cellBase = cellYBase + cz * cpa * cpa;

				for (let cx = 0; cx < cpa; cx++) {
					// Corner extremes over grid points {cx,cx+1} x
					// {cy,cy+1} x {cz,cz+1} — the 8 corners the cell's
					// trilinear interpolations are built from.
					let tMax = -1;
					let cMax = -1;
					let dMin = 2;
					let dMax = -1;

					for (let k = 0; k < 2; k++) {
						const zIdx = (cz + k) * ppd2;
						for (let j = 0; j < 2; j++) {
							const yIdx = (cy + j) * ppd;
							for (let i = 0; i < 2; i++) {
								const idx = cx + i + yIdx + zIdx;
								const t = tunnelSamples[idx]!;
								if (t > tMax) tMax = t;
								const c = cheeseSamples[idx]!;
								if (c > cMax) cMax = c;
								const d = detailSamples[idx]!;
								if (d < dMin) dMin = d;
								if (d > dMax) dMax = d;
							}
						}
					}

					if (cellCannotCarve(params, tMax, cMax, dMin, dMax, cdMax)) {
						flags[cellBase + cx] = 1;
					}
				}
			}
		}

		this._cellRejectFlagsChunkX = this._chunkX;
		this._cellRejectFlagsChunkY = this._chunkY;
		this._cellRejectFlagsChunkZ = this._chunkZ;
		return flags;
	}

	/**
	 * Raw (non-interpolated) sample of the three cave noises at arbitrary
	 * world coordinates. Used by SurfaceGenerator's single probe voxel at
	 * topWorldY+1, which lies outside the grid's valid range.
	 */
	public sampleRaw(
		worldX: number,
		worldY: number,
		worldZ: number,
		out: Float32Array,
	): void {
		out[0] = this.cheeseFn(worldX, worldY, worldZ);
		out[1] = this.tunnelFn(worldX, worldY, worldZ);
		out[2] = this.detailFn(worldX, worldY, worldZ);
	}

	public getCheese(localX: number, localY: number, localZ: number): number {
		return this.cheese.get(localX, localY, localZ);
	}

	public getTunnel(localX: number, localY: number, localZ: number): number {
		return this.tunnel.get(localX, localY, localZ);
	}

	public getDetail(localX: number, localY: number, localZ: number): number {
		return this.detail.get(localX, localY, localZ);
	}

	/**
	 * PERF: Samples all three cave noises for one voxel while computing the
	 * trilinear cell/fraction math only once (the three samplers share the
	 * same sampleRate, so cell/fraction params are identical for all three).
	 * Result is written into `out` ([cheese, tunnel, detail]).
	 *
	 * The three samplers are built with identical chunkSize/sampleRate/scale, so
	 * they also share `pointsPerDim`, `pointsPerDimSq` and therefore the flat
	 * sample index and all eight corner offsets. Deriving them once and reusing
	 * them across the three interpolations removes 2 of every 3 index
	 * derivations (2 multiplies + 11 adds + property loads) from the hottest
	 * per-voxel path in chunk generation.
	 */
	public get3(
		localX: number,
		localY: number,
		localZ: number,
		out: Float32Array,
	): void {
		const cheese = this.cheese;
		const tunnel = this.tunnel;
		const detail = this.detail;

		const p = this._cellScratch;
		const idx = cheese.getCellParamsAndIndex(localX, localY, localZ, p);
		const fx = p.fx;
		const fy = p.fy;
		const fz = p.fz;
		const ppd = cheese.pointsPerDim;
		const ppd2 = cheese.pointsPerDimSq;

		out[0] = NoiseSampler.trilinear(
			cheese.noiseSamples,
			idx,
			ppd,
			ppd2,
			fx,
			fy,
			fz,
		);
		out[1] = NoiseSampler.trilinear(
			tunnel.noiseSamples,
			idx,
			ppd,
			ppd2,
			fx,
			fy,
			fz,
		);
		out[2] = NoiseSampler.trilinear(
			detail.noiseSamples,
			idx,
			ppd,
			ppd2,
			fx,
			fy,
			fz,
		);
	}
}
