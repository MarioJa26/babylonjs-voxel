import type { NoiseInstance } from "./FastNoise/FastNoiseFactory";

export type NoiseCellParams = {
	cellX: number;
	cellY: number;
	cellZ: number;
	fx: number;
	fy: number;
	fz: number;
};

const _cellScratch: NoiseCellParams = {
	cellX: 0,
	cellY: 0,
	cellZ: 0,
	fx: 0,
	fy: 0,
	fz: 0,
};

export class NoiseSampler {
	readonly noiseSamples: Float32Array;
	private sampleRate: number;
	readonly pointsPerDim: number;
	private noiseFunction: (x: number, y: number, z: number) => number;
	private instance?: NoiseInstance;
	private scale: number;
	private xzFactor: number;

	private readonly isPow2: boolean;
	private readonly rateShift: number;
	private readonly rateMask: number;
	private readonly invSampleRate: number;
	readonly pointsPerDimSq: number;

	constructor(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		chunkSize: number,
		sampleRate: number,
		scale: number,
		xzFactor: number,
		noiseFunction: (x: number, y: number, z: number) => number,
		instance?: NoiseInstance,
	) {
		this.sampleRate = sampleRate;
		this.noiseFunction = noiseFunction;
		this.instance = instance;
		this.scale = scale;
		this.xzFactor = xzFactor;
		this.isPow2 = sampleRate > 0 && (sampleRate & (sampleRate - 1)) === 0;
		this.rateShift = Math.log2(sampleRate) | 0;
		this.rateMask = sampleRate - 1;
		this.invSampleRate = 1 / sampleRate;
		const sampleCount = chunkSize / sampleRate;
		this.pointsPerDim = sampleCount + 1;
		this.pointsPerDimSq = this.pointsPerDim * this.pointsPerDim;
		this.noiseSamples = new Float32Array(this.pointsPerDim ** 3);

		this.sampleNoise(chunkX, chunkY, chunkZ, chunkSize);
	}

	public reset(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		chunkSize: number,
	): void {
		this.sampleNoise(chunkX, chunkY, chunkZ, chunkSize);
	}

	private sampleNoise(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		chunkSize: number,
	): void {
		const sampleRate = this.sampleRate;
		const pointsPerDim = this.pointsPerDim;
		const noiseSamples = this.noiseSamples;
		const scale = this.scale;
		const xzFactor = this.xzFactor;

		const chunkWorldX = chunkX * chunkSize;
		const chunkWorldY = chunkY * chunkSize;
		const chunkWorldZ = chunkZ * chunkSize;

		const instance = this.instance;
		if (instance) {
			instance.FillNoise3DAffine(
				noiseSamples,
				pointsPerDim,
				pointsPerDim,
				pointsPerDim,
				chunkWorldX * scale * xzFactor,
				chunkWorldY * scale,
				chunkWorldZ * scale * xzFactor,
				sampleRate * scale * xzFactor,
				0,
				sampleRate * scale,
				sampleRate * scale * xzFactor,
				0,
			);
			return;
		}

		const noiseFunction = this.noiseFunction;

		for (let y = 0; y < pointsPerDim; y++) {
			const wy = chunkWorldY + y * sampleRate;
			for (let z = 0; z < pointsPerDim; z++) {
				const wz = chunkWorldZ + z * sampleRate;
				for (let x = 0; x < pointsPerDim; x++) {
					const wx = chunkWorldX + x * sampleRate;
					const val = noiseFunction(
						wx * scale * xzFactor,
						wy * scale,
						wz * scale * xzFactor,
					);
					noiseSamples[x + y * pointsPerDim + z * pointsPerDim * pointsPerDim] =
						val;
				}
			}
		}
	}

	public get(localX: number, localY: number, localZ: number): number {
		this.getCellParams(localX, localY, localZ, _cellScratch);
		return this.getFrom(_cellScratch);
	}

	public getCellParams(
		localX: number,
		localY: number,
		localZ: number,
		out: NoiseCellParams,
	): void {
		const inv = this.invSampleRate;
		if (this.isPow2) {
			const shift = this.rateShift;
			const mask = this.rateMask;
			out.cellX = localX >> shift;
			out.cellY = localY >> shift;
			out.cellZ = localZ >> shift;
			out.fx = (localX & mask) * inv;
			out.fy = (localY & mask) * inv;
			out.fz = (localZ & mask) * inv;
		} else {
			const rate = this.sampleRate;
			out.cellX = (localX / rate) | 0;
			out.cellY = (localY / rate) | 0;
			out.cellZ = (localZ / rate) | 0;
			out.fx = (localX % rate) * inv;
			out.fy = (localY % rate) * inv;
			out.fz = (localZ % rate) * inv;
		}
	}

	public getFrom(p: NoiseCellParams): number {
		return NoiseSampler.trilinear(
			this.noiseSamples,
			p.cellX + p.cellY * this.pointsPerDim + p.cellZ * this.pointsPerDimSq,
			this.pointsPerDim,
			this.pointsPerDimSq,
			p.fx,
			p.fy,
			p.fz,
		);
	}

	public static trilinear(
		s: Float32Array,
		idx: number,
		ppd: number,
		ppd2: number,
		fx: number,
		fy: number,
		fz: number,
	): number {
		const n000 = s[idx]!;
		const n100 = s[idx + 1]!;
		const n010 = s[idx + ppd]!;
		const n110 = s[idx + ppd + 1]!;
		const n001 = s[idx + ppd2]!;
		const n101 = s[idx + ppd2 + 1]!;
		const n011 = s[idx + ppd2 + ppd]!;
		const n111 = s[idx + ppd2 + ppd + 1]!;

		const n00 = n000 + (n010 - n000) * fy;
		const n10 = n100 + (n110 - n100) * fy;
		const n01 = n001 + (n011 - n001) * fy;
		const n11 = n101 + (n111 - n101) * fy;

		const n0 = n00 + (n01 - n00) * fz;
		const n1 = n10 + (n11 - n10) * fz;

		return n0 + (n1 - n0) * fx;
	}

	public getCellParamsAndIndex(
		localX: number,
		localY: number,
		localZ: number,
		out: NoiseCellParams,
	): number {
		this.getCellParams(localX, localY, localZ, out);
		return (
			out.cellX +
			out.cellY * this.pointsPerDim +
			out.cellZ * this.pointsPerDimSq
		);
	}
}
