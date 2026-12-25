import {
	getPositionPRNG,
	getPositionPRNG3D,
} from "@/code/Generation/NoiseAndParameters/Squirrel13";
import type { PlaceBlockFn } from "@/code/Generation/Surface/SurfaceGenerator";
import type { TreeDefinition } from "../../BiomeTypes";
import { DIR_X, DIR_Z } from "../../TreeDefinition";


function heightHash(worldX: number, worldZ: number, seedAsInt: number): number {
	return getPositionPRNG(worldX, worldZ, seedAsInt);
}

function leafHash(x: number, y: number, z: number, seedAsInt: number): number {
	return getPositionPRNG3D(x, y, z, seedAsInt);
}

function placedisc(
	cx: number,
	cy: number,
	cz: number,
	r: number,
	blockId: number,
	overwrite: boolean,
	placeBlock: PlaceBlockFn,
): void {
	const rSq = r * r;
	for (let x = -r; x <= r; x++) {
		const x2 = x * x;
		for (let z = -r; z <= r; z++) {
			if (x2 + z * z <= rSq) {
				placeBlock(cx + x, cy, cz + z, blockId, overwrite);
			}
		}
	}
}

function placeDiscHoley(
	cx: number,
	cy: number,
	cz: number,
	r: number,
	blockId: number,
	skip: number,
	seedAsInt: number,
	placeBlock: PlaceBlockFn,
): void {
	const rSq = r * r;
	for (let x = -r; x <= r; x++) {
		const x2 = x * x;
		for (let z = -r; z <= r; z++) {
			if (x2 + z * z <= rSq) {
				if (Math.abs(leafHash(cx + x, cy, cz + z, seedAsInt)) % skip !== 0) {
					placeBlock(cx + x, cy, cz + z, blockId, true);
				}
			}
		}
	}
}

export const MINI_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 1,
	heightVariance: 1,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const stemHeight = 1 + (Math.abs(h) % 2);
		const woodId = this.woodId;
		const leavesId = this.leavesId;
		for (let i = 0; i < stemHeight; i++) {
			placeBlock(worldX, worldY + i, worldZ, woodId, true);
		}
		placeBlock(worldX, worldY + stemHeight, worldZ, leavesId, true);
	},
};

export const TINY_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 1,
	heightVariance: 1,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const stemHeight = 1 + (Math.abs(h) % 2);
		const woodId = this.woodId;
		const leavesId = this.leavesId;
		for (let i = 0; i < stemHeight; i++) {
			placeBlock(worldX, worldY + i, worldZ, woodId, true);
		}
		const capY = worldY + stemHeight;
		placeBlock(worldX, capY, worldZ, leavesId, true);
		if ((Math.abs(h >> 2) & 1) === 0) {
			placeBlock(worldX + 1, capY, worldZ, leavesId, true);
			placeBlock(worldX - 1, capY, worldZ, leavesId, true);
			placeBlock(worldX, capY, worldZ + 1, leavesId, true);
			placeBlock(worldX, capY, worldZ - 1, leavesId, true);
		}
	},
};

export const SMALL_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 3,
	heightVariance: 2,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const height = this.baseHeight + (Math.abs(h) % (this.heightVariance + 1));
		const woodId = this.woodId;
		const leavesId = this.leavesId;
		for (let i = 0; i < height; i++) {
			placeBlock(worldX, worldY + i, worldZ, woodId, true);
		}
		const capY = worldY + height;
		placedisc(worldX, capY, worldZ, 1, leavesId, true, placeBlock);
		placeBlock(worldX + 2, capY, worldZ, leavesId, true);
		placeBlock(worldX - 2, capY, worldZ, leavesId, true);
		placeBlock(worldX, capY, worldZ + 2, leavesId, true);
		placeBlock(worldX, capY, worldZ - 2, leavesId, true);
		placeBlock(worldX, capY + 1, worldZ, leavesId, true);
	},
};

export const MEDIUM_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 6,
	heightVariance: 4,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const height = this.baseHeight + (Math.abs(h) % (this.heightVariance + 1));
		const woodId = this.woodId;
		const leavesId = this.leavesId;

		const leanDir = Math.abs(h >> 6) % 4;
		const leanDirX = DIR_X[leanDir];
		const leanDirZ = DIR_Z[leanDir];
		const bendPoint = Math.floor(height * 0.55);

		let tx = worldX;
		let tz = worldZ;
		for (let i = 0; i < height; i++) {
			if (i === bendPoint) {
				tx += leanDirX;
				tz += leanDirZ;
			}
			placeBlock(tx, worldY + i, tz, woodId, true);
		}

		const capY = worldY + height;
		const capRadius = 3 + (Math.abs(h >> 4) % 2);

		placedisc(tx, capY, tz, capRadius, leavesId, true, placeBlock);
		placedisc(tx, capY + 1, tz, capRadius - 1, leavesId, true, placeBlock);
		placeBlock(tx, capY + 2, tz, leavesId, true);

		const fringeR = capRadius - 1;
		placedisc(tx, capY - 1, tz, fringeR, leavesId, false, placeBlock);
	},
};

export const SPHERE_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 6,
	heightVariance: 4,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const height = this.baseHeight + (Math.abs(h) % (this.heightVariance + 1));
		const woodId = this.woodId;
		const leavesId = this.leavesId;

		const leanDir = Math.abs(h >> 6) % 4;
		const leanDirX = DIR_X[leanDir];
		const leanDirZ = DIR_Z[leanDir];

		let tx = worldX;
		let tz = worldZ;
		const maxWobble = 3;
		let wobbleStepsDone = 0;

		for (let i = 0; i < height; i++) {
			if (i > 1 && i % 3 === 0 && wobbleStepsDone < maxWobble) {
				const wHash = getPositionPRNG(worldX, worldZ, seedAsInt, i + 1);
				if (Math.abs(wHash) % 3 === 0) {
					tx += leanDirX;
					tz += leanDirZ;
					wobbleStepsDone++;
				}
			}
			placeBlock(tx, worldY + i, tz, woodId, true);
		}

		const sphereCX = tx + leanDirX;
		const sphereCZ = tz + leanDirZ;
		const sphereCY = worldY + height + 1;
		const sphereR = 3 + (Math.abs(h >> 5) % 2);
		const sphereRSq = sphereR * sphereR;
		const cutoff = -Math.floor(sphereR * 0.4);

		for (let dy = cutoff; dy <= sphereR; dy++) {
			const dy2 = dy * dy;
			const ly = sphereCY + dy;
			for (let x = -sphereR; x <= sphereR; x++) {
				const x2 = x * x;
				if (x2 + dy2 > sphereRSq) continue;
				for (let z = -sphereR; z <= sphereR; z++) {
					if (x2 + z * z + dy2 <= sphereRSq) {
						if (
							Math.abs(leafHash(sphereCX + x, ly, sphereCZ + z, seedAsInt)) %
								10 !==
							0
						) {
							placeBlock(sphereCX + x, ly, sphereCZ + z, leavesId, false);
						}
					}
				}
			}
		}
	},
};

export const GIANT_MUSHROOM: TreeDefinition = {
	woodId: 76,
	leavesId: 77,
	baseHeight: 6,
	heightVariance: 4,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const height = this.baseHeight + this.heightVariance + (Math.abs(h) % 5);
		const woodId = this.woodId;
		const leavesId = this.leavesId;

		const leanDir = Math.abs(h >> 8) % 4;
		const leanDirX = DIR_X[leanDir];
		const leanDirZ = DIR_Z[leanDir];
		const maxLean = 3 + (Math.abs(h >> 8) % 2);
		const heightM1 = Math.max(1, height - 1);

		let tx = worldX;
		let tz = worldZ;
		let leanStepsDone = 0;

		for (let i = 0; i < height; i++) {
			const target = Math.round((i / heightM1) * maxLean);
			const prevTarget = Math.round(((i - 1) / heightM1) * maxLean);

			if (target > prevTarget && leanStepsDone < maxLean) {
				tx += leanDirX;
				tz += leanDirZ;
				leanStepsDone++;
			}

			if (i < Math.floor(height * 0.3)) {
				placedisc(tx, worldY + i, tz, 1, woodId, true, placeBlock);
			} else {
				placeBlock(tx, worldY + i, tz, woodId, true);
			}
		}

		const capRadius = 5 + (Math.abs(h >> 4) % 2);
		const capY = worldY + height;

		placeDiscHoley(tx, capY, tz, capRadius, leavesId, 9, seedAsInt, placeBlock);
		placeDiscHoley(
			tx,
			capY + 1,
			tz,
			capRadius - 1,
			leavesId,
			9,
			seedAsInt,
			placeBlock,
		);
		placeDiscHoley(
			tx,
			capY + 2,
			tz,
			capRadius - 2,
			leavesId,
			9,
			seedAsInt,
			placeBlock,
		);

		for (let drop = 1; drop <= 2; drop++) {
			const fringeR = capRadius - drop - 1;
			if (fringeR > 0) {
				placedisc(tx, capY - drop, tz, fringeR, leavesId, false, placeBlock);
			}
		}

		placedisc(tx, capY - 1, tz, 1, leavesId, false, placeBlock);
	},
};

export const CRYSTAL_SPIRE: TreeDefinition = {
	woodId: 111,
	leavesId: 119,
	baseHeight: 5,
	heightVariance: 8,
	generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
		const h = heightHash(worldX, worldZ, seedAsInt);
		const spireCount = 2 + (Math.abs(h) % 2);
		const crystalId = this.woodId;
		const tipId = this.leavesId;

		for (let s = 0; s < spireCount; s++) {
			const sHash = getPositionPRNG(worldX, worldZ, seedAsInt, s + 1);
			const spireHeight =
				this.baseHeight + (Math.abs(sHash) % (this.heightVariance + 1));
			const cx = worldX + (s === 0 ? 0 : (Math.abs(sHash >> 2) % 3) - 1);
			const cz = worldZ + (s === 0 ? 0 : (Math.abs(sHash >> 4) % 3) - 1);
			const heightM1 = Math.max(1, spireHeight - 1);

			for (let i = 0; i < spireHeight; i++) {
				const t = i / heightM1;
				if (t < 0.3) {
					placedisc(cx, worldY + i, cz, 1, crystalId, true, placeBlock);
				} else {
					placeBlock(cx, worldY + i, cz, crystalId, true);
				}
			}
			placeBlock(cx, worldY + spireHeight - 1, cz, tipId, true);
			placeBlock(cx, worldY + spireHeight, cz, tipId, true);
		}
	},
};
