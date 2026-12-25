import type { NoiseInstance } from "../NoiseAndParameters/FastNoise/FastNoiseFactory";
import type { GenerationParamsType } from "../NoiseAndParameters/GenerationParams";
import {
	type NoiseCellParams,
	NoiseSampler,
} from "../NoiseAndParameters/NoiseSampler";
import { cellCannotCarve } from "./CaveCarver";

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

	private _chunkX = Number.NaN;
	private _chunkY = Number.NaN;
	private _chunkZ = Number.NaN;
	private readonly _chunkSize: number;

	private readonly _cellRejectFlags: Uint8Array;
	private _cellRejectFlagsChunkX = Number.NaN;
	private _cellRejectFlagsChunkY = Number.NaN;
	private _cellRejectFlagsChunkZ = Number.NaN;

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

			const y0 = cy * this.sampleRate;
			const y1 = (cy + 1) * this.sampleRate - 1;
			let cdMax = caveDensityByY[y0]!;
			for (let ly = y0 + 1; ly <= y1; ly++) {
				if (caveDensityByY[ly]! > cdMax) cdMax = caveDensityByY[ly]!;
			}

			for (let cz = 0; cz < cpa; cz++) {
				const cellBase = cellYBase + cz * cpa * cpa;

				for (let cx = 0; cx < cpa; cx++) {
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
