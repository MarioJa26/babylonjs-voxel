import { SETTING_PARAMS } from "../../Settings/SETTINGS_PARAMS";
import { UNDERGROUND_SKIP_LOD } from "./LODUtilities";

export const MAX_CHUNK_LOD = 5;
export const DISTANT_LOD_LEVEL = MAX_CHUNK_LOD + 1;

export type ChunkLodCoordinates = {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
};

export type ChunkLodRadii = {
	lod0HorizontalRadius: number;
	lod1HorizontalRadius: number;
	lod2HorizontalRadius: number;
	lod3HorizontalRadius: number;
	lod4HorizontalRadius: number;
	lod5HorizontalRadius: number;
	lod0VerticalRadius: number;
	lod1VerticalRadius: number;
	lod2VerticalRadius: number;
	lod3VerticalRadius: number;
	lod4VerticalRadius: number;
	lod5VerticalRadius: number;
};

export type ChunkLodDistance = {
	horizontalDist: number;
	verticalDist: number;
};

export type ChunkLodDecision = ChunkLodDistance & {
	lodLevel: number;
	allowsChunkCreation: boolean;
};

export interface ChunkLodCreationRule {
	readonly lodLevel: number;
	readonly allowsChunkCreation: boolean;
	matches(distance: ChunkLodDistance): boolean;
}


export class Lod0ChunkCreationRule implements ChunkLodCreationRule {
	public readonly lodLevel = 0;
	public readonly allowsChunkCreation = true;

	public constructor(
		private readonly horizontalRadius: number,
		private readonly verticalRadius: number,
	) {}

	public matches(distance: ChunkLodDistance): boolean {
		return (
			distance.horizontalDist <= this.horizontalRadius &&
			distance.verticalDist <= this.verticalRadius
		);
	}
}

export class BandChunkCreationRule implements ChunkLodCreationRule {
	public readonly allowsChunkCreation = true;

	public constructor(
		public readonly lodLevel: number,
		private readonly horizontalRadius: number,
		private readonly verticalRadius: number,
	) {}

	public matches(distance: ChunkLodDistance): boolean {
		return (
			distance.horizontalDist <= this.horizontalRadius &&
			distance.verticalDist <= this.verticalRadius
		);
	}
}

export class DistantOnlyChunkCreationRule implements ChunkLodCreationRule {
	public readonly allowsChunkCreation = false;

	public constructor(public readonly lodLevel = DISTANT_LOD_LEVEL) {}

	public matches(_distance: ChunkLodDistance): boolean {
		return true;
	}
}

export class ChunkLodRuleSet {
	public static fromRenderRadii(
		renderDistance: number,
		verticalRadius: number,
		revision: number = 0,
	): ChunkLodRuleSet {
		const horizontalOffsets = [
			SETTING_PARAMS.LOD_0_OFFSET,
			SETTING_PARAMS.LOD_1_OFFSET,
			SETTING_PARAMS.LOD_2_OFFSET,
			SETTING_PARAMS.LOD_3_OFFSET,
			SETTING_PARAMS.LOD_4_OFFSET,
			SETTING_PARAMS.LOD_5_OFFSET,
		];

		const verticalOffsets = [
			SETTING_PARAMS.LOD_VERTICAL_0_OFFSET,
			SETTING_PARAMS.LOD_VERTICAL_1_OFFSET,
			SETTING_PARAMS.LOD_VERTICAL_2_OFFSET,
			SETTING_PARAMS.LOD_VERTICAL_3_OFFSET,
			SETTING_PARAMS.LOD_VERTICAL_4_OFFSET,
			SETTING_PARAMS.LOD_VERTICAL_5_OFFSET,
		];

		const horizontalRadii = horizontalOffsets.map(
			(offset) => renderDistance + offset,
		);

		const verticalRadii = verticalOffsets.map(
			(offset) => verticalRadius + offset,
		);

		const radii: ChunkLodRadii = {
			lod0HorizontalRadius: horizontalRadii[0],
			lod1HorizontalRadius: horizontalRadii[1],
			lod2HorizontalRadius: horizontalRadii[2],
			lod3HorizontalRadius: horizontalRadii[3],
			lod4HorizontalRadius: horizontalRadii[4],
			lod5HorizontalRadius: horizontalRadii[5],
			lod0VerticalRadius: verticalRadii[0],
			lod1VerticalRadius: verticalRadii[1],
			lod2VerticalRadius: verticalRadii[2],
			lod3VerticalRadius: verticalRadii[3],
			lod4VerticalRadius: verticalRadii[4],
			lod5VerticalRadius: verticalRadii[5],
		};

		const rules: ChunkLodCreationRule[] = [
			new Lod0ChunkCreationRule(horizontalRadii[0], verticalRadii[0]),
		];

		for (let lod = 1; lod <= MAX_CHUNK_LOD; lod++) {
			rules.push(
				new BandChunkCreationRule(
					lod,
					horizontalRadii[lod],
					verticalRadii[lod],
				),
			);
		}

		rules.push(new DistantOnlyChunkCreationRule(DISTANT_LOD_LEVEL));

		return new ChunkLodRuleSet(
			radii,
			rules,
			horizontalRadii,
			verticalRadii,
			revision,
			SETTING_PARAMS.CAVE_VERTICAL_RENDER_DISTANCE,
		);
	}

	public static fromCaveRenderRadii(
		renderDistance: number,
		verticalRadius: number,
		revision: number = 0,
	): ChunkLodRuleSet {
		const lod0HorizontalRadius = renderDistance + 2;
		const lod0VerticalRadius = verticalRadius + 2;

		return new ChunkLodRuleSet(
			{
				lod0HorizontalRadius,
				lod0VerticalRadius,
				lod1HorizontalRadius: 0,
				lod1VerticalRadius: 0,
				lod2HorizontalRadius: 0,
				lod2VerticalRadius: 0,
				lod3HorizontalRadius: 0,
				lod3VerticalRadius: 0,
				lod4HorizontalRadius: 0,
				lod4VerticalRadius: 0,
				lod5HorizontalRadius: 0,
				lod5VerticalRadius: 0,
			},
			[
				new Lod0ChunkCreationRule(lod0HorizontalRadius, lod0VerticalRadius),
				new DistantOnlyChunkCreationRule(),
			],
			[lod0HorizontalRadius, 0, 0, 0, 0, 0],
			[lod0VerticalRadius, 0, 0, 0, 0, 0],
			revision,
			lod0VerticalRadius,
		);
	}

	public constructor(
		public readonly radii: ChunkLodRadii,
		private readonly rules: ChunkLodCreationRule[],
		private readonly horizontalRadiiArr: number[],
		private readonly verticalRadiiArr: number[],
		public readonly revision: number = 0,
		public readonly undergroundVerticalCap?: number,
	) {
		this._scratchDistance = {
			horizontalDist: 0,
			verticalDist: 0,
		};
		this._scratchDecision = {
			horizontalDist: 0,
			verticalDist: 0,
			lodLevel: 0,
			allowsChunkCreation: false,
		};
	}

	public maxHorizontalRadius(): number {
		let m = this.horizontalRadiiArr[0] ?? 0;
		for (let i = 1; i < this.horizontalRadiiArr.length; i++) {
			const v = this.horizontalRadiiArr[i];
			if (v > m) m = v;
		}
		return m;
	}

	public maxVerticalRadius(): number {
		let m = this.verticalRadiiArr[0] ?? 0;
		for (let i = 1; i < this.verticalRadiiArr.length; i++) {
			const v = this.verticalRadiiArr[i];
			if (v > m) m = v;
		}
		return m;
	}

	public horizontalRadiusFor(lod: number): number {
		return this.horizontalRadiiArr[lod] ?? Number.MAX_SAFE_INTEGER;
	}

	public verticalRadiusFor(lod: number): number {
		return this.verticalRadiiArr[lod] ?? Number.MAX_SAFE_INTEGER;
	}

	public undergroundHorizontalRadius(): number {
		let widest = 0;

		for (let lod = 0; lod < UNDERGROUND_SKIP_LOD; lod++) {
			const radius = this.horizontalRadiiArr[lod] ?? 0;

			if (radius > widest) {
				widest = radius;
			}
		}

		return widest;
	}

	public horizontalLodForDistance(hDist: number): number {
		for (let lod = 0; lod <= MAX_CHUNK_LOD; lod++) {
			if (hDist <= this.horizontalRadiiArr[lod]) return lod;
		}
		return DISTANT_LOD_LEVEL;
	}

	private readonly _scratchDistance: ChunkLodDistance;
	private readonly _scratchDecision: ChunkLodDecision;

	private resolveWithDistance(
		horizontalDist: number,
		verticalDist: number,
	): ChunkLodDecision {
		const scratchDistance = this._scratchDistance;
		scratchDistance.horizontalDist = horizontalDist;
		scratchDistance.verticalDist = verticalDist;
		for (const rule of this.rules) {
			if (rule.matches(scratchDistance)) {
				const scratchDecision = this._scratchDecision;
				scratchDecision.horizontalDist = horizontalDist;
				scratchDecision.verticalDist = verticalDist;
				scratchDecision.lodLevel = rule.lodLevel;
				scratchDecision.allowsChunkCreation = rule.allowsChunkCreation;
				return scratchDecision;
			}
		}

		const fallback = this.rules[this.rules.length - 1];
		const scratchDecision = this._scratchDecision;
		scratchDecision.horizontalDist = horizontalDist;
		scratchDecision.verticalDist = verticalDist;
		scratchDecision.lodLevel = fallback?.lodLevel ?? DISTANT_LOD_LEVEL;
		scratchDecision.allowsChunkCreation =
			fallback?.allowsChunkCreation ?? false;
		return scratchDecision;
	}

	public resolve(
		target: ChunkLodCoordinates,
		player: ChunkLodCoordinates,
	): ChunkLodDecision {
		const horizontalDist = Math.max(
			Math.abs(target.chunkX - player.chunkX),
			Math.abs(target.chunkZ - player.chunkZ),
		);
		const verticalDist = Math.abs(target.chunkY - player.chunkY);
		const d = this.resolveWithDistance(horizontalDist, verticalDist);
		return {
			horizontalDist: d.horizontalDist,
			verticalDist: d.verticalDist,
			lodLevel: d.lodLevel,
			allowsChunkCreation: d.allowsChunkCreation,
		};
	}

	public resolveWithHysteresis(
		targetX: number,
		targetY: number,
		targetZ: number,
		playerX: number,
		playerY: number,
		playerZ: number,
		previousLod: number | null | undefined,
	): ChunkLodDecision {
		return this._resolveWithHysteresis(
			Math.max(Math.abs(targetX - playerX), Math.abs(targetZ - playerZ)),
			Math.abs(targetY - playerY),
			previousLod,
		);
	}

	public resolveWithHysteresisFromDistance(
		horizontalDist: number,
		verticalDist: number,
		previousLod: number | null | undefined,
	): ChunkLodDecision {
		return this._resolveWithHysteresis(
			horizontalDist,
			verticalDist,
			previousLod,
		);
	}

	private _resolveWithHysteresis(
		horizontalDist: number,
		verticalDist: number,
		previousLod: number | null | undefined,
	): ChunkLodDecision {
		const baseDecision = this.resolveWithDistance(horizontalDist, verticalDist);

		if (previousLod === null || previousLod === undefined) {
			return baseDecision;
		}

		if (previousLod >= 2 && baseDecision.lodLevel >= 2) {
			return baseDecision;
		}

		if (
			previousLod < 0 ||
			previousLod > MAX_CHUNK_LOD ||
			!Number.isInteger(previousLod)
		) {
			return baseDecision;
		}

		const horizontalLeaveBuffer = 1;
		const verticalLeaveBuffer = 1;

		const withinPreviousBandWithBuffer =
			horizontalDist <=
				this.horizontalRadiiArr[previousLod] + horizontalLeaveBuffer &&
			verticalDist <= this.verticalRadiiArr[previousLod] + verticalLeaveBuffer;

		if (withinPreviousBandWithBuffer && previousLod < baseDecision.lodLevel) {
			baseDecision.lodLevel = previousLod;
			baseDecision.allowsChunkCreation = true;
			return baseDecision;
		}

		return baseDecision;
	}
}
