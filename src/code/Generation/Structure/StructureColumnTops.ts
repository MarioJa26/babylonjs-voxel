
import { createWorldFeatures } from "../WorldFeatures";
import type { IWorldFeature } from "./IWorldFeature";

const features: IWorldFeature[] = createWorldFeatures();

type HeightFeature = IWorldFeature &
	Required<Pick<IWorldFeature, "columnTopHeight">>;

const heightFeatures: HeightFeature[] = features.filter(
	(feature): feature is HeightFeature => feature.columnTopHeight !== undefined,
);

export function structureColumnTopY(
	worldX: number,
	worldZ: number,
	seed: number,
): number {
	let top = -1;

	for (let i = 0; i < heightFeatures.length; i++) {
		const feature = heightFeatures[i];
		const height = feature.columnTopHeight(worldX, worldZ, seed);
		if (height > top) {
			top = height;
		}
	}

	return top;
}
