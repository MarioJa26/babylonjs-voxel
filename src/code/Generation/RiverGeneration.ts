import Alea from "alea";
import type { NoiseInstance } from "./NoiseAndParameters/FastNoise/FastNoiseFactory";
import {
	createFastNoise2DWithInstance,
	createFastNoise3D,
} from "./NoiseAndParameters/FastNoise/FastNoiseFactory";
import {
	GenerationParams,
	type GenerationParamsType,
} from "./NoiseAndParameters/GenerationParams";
import { Spline } from "./NoiseAndParameters/Spline";

export class RiverGenerator {
	private params: GenerationParamsType;
	private readonly TUNNEL_RADIUS = 4;
	private readonly TUNNEL_CENTER_Y: number;

	// Instance state: the terrain-height module and SurfaceGenerator each own
	// a RiverGenerator, and static fields used to let the last constructor
	// silently overwrite the other's seed.
	private readonly riverNoise: (x: number, z: number) => number;
	private readonly riverNoiseInst: NoiseInstance;
	private readonly wallSeed: number;
	private wallNoiseFn: ((x: number, y: number, z: number) => number) | null =
		null;

	private riverSpline: Spline;
	private riverDepthSpline: Spline;

	constructor(params: GenerationParamsType) {
		this.params = params;
		this.TUNNEL_CENTER_Y = this.params.SEA_LEVEL;
		const prng = Alea(this.params.SEED + "_river_walls");
		const seed = (prng() * 0xffffffff) | 0;

		this.wallSeed = seed;
		const r = createFastNoise2DWithInstance({
			seed,
			frequency: GenerationParams.RIVER_SCALE,
		});
		this.riverNoise = r.fn;
		this.riverNoiseInst = r.instance;

		this.riverSpline = new Spline([
			{ t: 0, v: this.TUNNEL_RADIUS },
			{ t: 0.02, v: this.TUNNEL_RADIUS * 0.9 },
			{ t: 0.04, v: this.TUNNEL_RADIUS * 0.3 },
			{ t: 0.045, v: 0 },
		]);
		this.riverDepthSpline = new Spline([
			{ t: 0, v: -7 },
			{ t: 0.02, v: -5 },
			{ t: 0.05, v: 0 },
		]);
	}

	/**
	 * False while `isRiver` is the stubbed-out `return false` below. Callers on
	 * the per-voxel surface path check this once outside their loops instead of
	 * paying a property load + call + guaranteed-false branch per voxel.
	 */
	public readonly isEnabled = false;

	/** Allocated only if the (currently stubbed-out) river-wall path runs. */
	private getWallNoise(): (x: number, y: number, z: number) => number {
		if (this.wallNoiseFn === null) {
			this.wallNoiseFn = createFastNoise3D({
				seed: this.wallSeed,
				frequency: 0.1,
			});
		}
		return this.wallNoiseFn;
	}

	public isRiver(
		worldX: number,
		worldY: number,
		worldZ: number,
		riverNoise: number,
	): boolean {
		//TODO
		/*
    const radiusAtLocation = this.riverSpline.getValue(Math.abs(riverNoise));

    if (radiusAtLocation <= 0) return false;
    const dy = worldY - this.TUNNEL_CENTER_Y;

    // Optimization: Early exit if outside max possible radius (radius + max noise margin)
    if (Math.abs(dy) > radiusAtLocation + 2) return false;

    const noise = this.getWallNoise()(worldX, worldY, worldZ);

    if (Math.abs(dy) <= radiusAtLocation + noise) {
      return true;
    }*/
		return false;
	}

	public getRiverNoise(x: number, z: number): number {
		return this.riverNoise(x, z);
	}

	public getRiverDepth(riverValue: number): number {
		return this.riverDepthSpline.getValue(riverValue);
	}

	public fillRiverNoise2D(
		out: Float32Array,
		width: number,
		height: number,
		offsetX: number,
		offsetY: number,
	): void {
		this.riverNoiseInst.FillNoise2D(
			out,
			width,
			height,
			offsetX,
			offsetY,
		);
	}
}
