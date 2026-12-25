import { getVirtualBlockId } from "@/code/World/Texture/BlockTextures";
import { BlockType } from "@/code/World/Texture/BlockType";


export const TNT_BLAST_RADIUS = 4;

export const TNT_HALF_BLAST_RADIUS = TNT_BLAST_RADIUS / 2;

export const TNT_MAX_DAMAGE = 40;

export const TNT_MAX_CHAIN = 20;

export const BLAST_RESISTANT_BLOCKS: ReadonlySet<number> = new Set([
	BlockType.Obsidian,
]);

export type ExplosionTarget = {
	x: number;
	y: number;
	z: number;
	blockId: number;
};

export type ExplosionTargets = {
	destroy: ExplosionTarget[];

	chain: ExplosionTarget[];
};

const TNT_SLAB_BLOCK_ID = getVirtualBlockId(BlockType.Tnt, "slab");

const TNT_HALF_WALL_BLOCK_ID = getVirtualBlockId(BlockType.Tnt, "half_wall");

export function tntBlastRadius(blockId: number): number | null {
	if (blockId === BlockType.Tnt) {
		return TNT_BLAST_RADIUS;
	}

	if (blockId === TNT_SLAB_BLOCK_ID || blockId === TNT_HALF_WALL_BLOCK_ID) {
		return TNT_HALF_BLAST_RADIUS;
	}

	return null;
}

export function explosionFalloff(distance: number, radius: number): number {
	if (radius <= 0 || distance >= radius) {
		return 0;
	}

	if (distance <= 0) {
		return 1;
	}

	return 1 - distance / radius;
}

export function explosionDamage(
	distance: number,
	radius: number,
	maxDamage: number = TNT_MAX_DAMAGE,
): number {
	if (radius <= 0 || distance >= radius) {
		return 0;
	}

	if (distance <= 0) {
		return Math.floor(maxDamage);
	}

	return Math.floor(maxDamage - distance * (maxDamage / radius));
}

export function blastMobDamages(
	mobs: ReadonlyArray<{
		x: number;
		y: number;
		z: number;
	}>,
	cx: number,
	cy: number,
	cz: number,
	radius: number,
	maxDamage: number = TNT_MAX_DAMAGE,
): number[] {
	const mobCount = mobs.length;
	const damages = new Array<number>(mobCount);

	if (mobCount === 0) {
		return damages;
	}

	if (!(radius > 0)) {
		damages.fill(0);
		return damages;
	}

	const radiusSquared = radius * radius;
	const damageScale = maxDamage / radius;
	const centerDamage = Math.floor(maxDamage);

	for (let i = 0; i < mobCount; i++) {
		const mob = mobs[i];

		const deltaX = mob.x - cx;
		const deltaY = mob.y - cy;
		const deltaZ = mob.z - cz;

		const distanceSquared = deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ;

		if (distanceSquared >= radiusSquared) {
			damages[i] = 0;
			continue;
		}

		if (distanceSquared <= 0) {
			damages[i] = centerDamage;
			continue;
		}

		const distance = Math.sqrt(distanceSquared);

		damages[i] = Math.floor(maxDamage - distance * damageScale);
	}

	return damages;
}

export function collectExplosionTargets(
	cx: number,
	cy: number,
	cz: number,
	radius: number,
	getBlock: (x: number, y: number, z: number) => number,
): ExplosionTargets {
	const destroy: ExplosionTarget[] = [];
	const chain: ExplosionTarget[] = [];

	if (!Number.isFinite(radius) || radius < 0) {
		return { destroy, chain };
	}

	const radiusSquared = radius * radius;
	const range = Math.ceil(radius);

	const centerBlockX = Math.floor(cx);
	const centerBlockY = Math.floor(cy);
	const centerBlockZ = Math.floor(cz);

	const baseOffsetX = centerBlockX + 0.5 - cx;

	const baseOffsetY = centerBlockY + 0.5 - cy;

	const baseOffsetZ = centerBlockZ + 0.5 - cz;

	let chainCount = 0;

	for (let deltaX = -range; deltaX <= range; deltaX++) {
		const offsetX = baseOffsetX + deltaX;

		const offsetXSquared = offsetX * offsetX;

		if (offsetXSquared > radiusSquared) {
			continue;
		}

		const x = centerBlockX + deltaX;

		for (let deltaY = -range; deltaY <= range; deltaY++) {
			const offsetY = baseOffsetY + deltaY;

			const xyDistanceSquared = offsetXSquared + offsetY * offsetY;

			if (xyDistanceSquared > radiusSquared) {
				continue;
			}

			const y = centerBlockY + deltaY;

			const maximumZDistance = Math.sqrt(radiusSquared - xyDistanceSquared);

			let minimumDeltaZ = Math.ceil(-maximumZDistance - baseOffsetZ);

			let maximumDeltaZ = Math.floor(maximumZDistance - baseOffsetZ);

			if (minimumDeltaZ < -range) {
				minimumDeltaZ = -range;
			}

			if (maximumDeltaZ > range) {
				maximumDeltaZ = range;
			}

			for (let deltaZ = minimumDeltaZ; deltaZ <= maximumDeltaZ; deltaZ++) {
				const offsetZ = baseOffsetZ + deltaZ;

				const distanceSquared = xyDistanceSquared + offsetZ * offsetZ;

				if (distanceSquared > radiusSquared) {
					continue;
				}

				const z = centerBlockZ + deltaZ;
				const blockId = getBlock(x, y, z);

				if (
					blockId === BlockType.Air ||
					blockId === BlockType.Water ||
					BLAST_RESISTANT_BLOCKS.has(blockId)
				) {
					continue;
				}

				const target: ExplosionTarget = {
					x,
					y,
					z,
					blockId,
				};

				const isIgnitableTnt =
					blockId === BlockType.Tnt ||
					blockId === TNT_SLAB_BLOCK_ID ||
					blockId === TNT_HALF_WALL_BLOCK_ID;

				if (isIgnitableTnt && chainCount < TNT_MAX_CHAIN) {
					chain.push(target);
					chainCount++;
				} else {
					destroy.push(target);
				}
			}
		}
	}

	return {
		destroy,
		chain,
	};
}
