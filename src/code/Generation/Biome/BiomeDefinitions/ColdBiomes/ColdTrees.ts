import { getPositionPRNG } from "@/code/Generation/NoiseAndParameters/Squirrel13";
import type { TreeDefinition } from "../../BiomeTypes";

export const ICE_SPIKE_COLUMN: TreeDefinition = {
	woodId: 22,
	leavesId: 0,
	baseHeight: 10,
	heightVariance: 15,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = getPositionPRNG(worldX, worldZ, seedAsInt);
		const height = this.baseHeight + (Math.abs(h) % (this.heightVariance + 1));
		const woodId = this.woodId;
		const iceId = 75;

		const heightM1 = Math.max(1, height - 1);
		const rootHeight = height >> 1;
		const rootHeightM1 = Math.max(1, rootHeight - 1);

		for (let i = 1; i <= rootHeight; i++) {
			const t = i / rootHeightM1;
			const radius = Math.round((1 - t) * 2);
			const radiusSq = radius * radius;
			const y = worldY - i;

			if (radius === 0) {
				placeBlock(worldX, y, worldZ, iceId, true);
			} else {
				for (let x = -radius; x <= radius; x++) {
					const x2 = x * x;
					for (let z = -radius; z <= radius; z++) {
						if (x2 + z * z <= radiusSq) {
							placeBlock(worldX + x, y, worldZ + z, iceId, true);
						}
					}
				}
			}
		}

		for (let i = 0; i < height; i++) {
			const t = i / heightM1;
			const radius = Math.round((1 - t) * 2);
			const radiusSq = radius * radius;
			const y = worldY + i;

			if (radius === 0) {
				placeBlock(worldX, y, worldZ, iceId, true);
			} else {
				for (let x = -radius; x <= radius; x++) {
					const x2 = x * x;
					for (let z = -radius; z <= radius; z++) {
						if (x2 + z * z <= radiusSq) {
							const isCore = x === 0 && z === 0;
							placeBlock(
								worldX + x,
								y,
								worldZ + z,
								isCore ? woodId : iceId,
								true,
							);
						}
					}
				}
			}
		}
	},
};
