import { playExplosionSound } from "@/code/Audio/TntAudio";
import type { Mob } from "@/code/Entities/Mobs/Mob";
import { Map1 } from "@/code/Maps/Map1";
import {
	playExplosion,
	playExplosionDebris,
	playLandingDust,
	playMobDeath,
} from "@/code/Maps/PlayParticles";
import { getOnExplosion } from "@/code/Player/Hud/BlockHighlight/BreakingBlockHandler";
import type { Player } from "@/code/Player/Player";
import { Gamemodes } from "@/code/Player/State/PlayerStats";
import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	deleteBlock,
	getBlockByWorldCoords,
	getLightByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	blastMobDamages,
	collectExplosionTargets,
	explosionFalloff,
	TNT_BLAST_RADIUS,
	TNT_MAX_DAMAGE,
} from "@/code/World/Explosion/ExplosionSim";

export type ChainIgniter = (x: number, y: number, z: number) => void;

const SCREEN_FLASH_HALF_RANGE = 16;

export interface ExplodeOptions {
	radius?: number;
	maxDamage?: number;
	player?: Player | null;
	chainIgniter?: ChainIgniter | null;
	maxBurstBlocks?: number;
	syncExplosion?: boolean;
}

export interface ExplosionResult {
	destroyed: number;
	chained: number;
}

let flashOverlay: HTMLDivElement | null = null;
let flashTimer: number | null = null;

const SCREEN_FLASH_HALF_RANGE_SQUARED =
	SCREEN_FLASH_HALF_RANGE * SCREEN_FLASH_HALF_RANGE;

function fadeFlashOverlay(): void {
	flashTimer = null;

	if (!flashOverlay) {
		return;
	}

	flashOverlay.style.transition = "opacity 220ms ease-out";
	flashOverlay.style.opacity = "0";
}

function flashScreen(strength: number): void {
	try {
		if (!flashOverlay) {
			const overlay = document.createElement("div");

			overlay.style.position = "fixed";
			overlay.style.inset = "0";
			overlay.style.pointerEvents = "none";
			overlay.style.zIndex = "60";
			overlay.style.opacity = "0";
			overlay.style.background =
				"radial-gradient(ellipse at center, rgba(255,240,200,0.9) 0%, rgba(255,160,60,0.45) 55%, rgba(255,120,20,0.15) 100%)";

			document.body.appendChild(overlay);
			flashOverlay = overlay;
		}

		if (flashTimer !== null) {
			window.clearTimeout(flashTimer);
		}

		flashOverlay.style.transition = "none";
		flashOverlay.style.opacity = String(
			0.55 * Math.min(1, Math.max(0, strength)),
		);

		flashTimer = window.setTimeout(fadeFlashOverlay, 40);
	} catch {
	}
}

export function explode(
	cx: number,
	cy: number,
	cz: number,
	options: ExplodeOptions = {},
): ExplosionResult {
	const radius = options.radius ?? TNT_BLAST_RADIUS;
	const maxDamage = options.maxDamage ?? TNT_MAX_DAMAGE;
	const chainIgniter = options.chainIgniter ?? null;

	const targets = collectExplosionTargets(
		cx,
		cy,
		cz,
		radius,
		getBlockByWorldCoords,
	);

	const destroyTargets = targets.destroy;
	const chainTargets = targets.chain;

	const destroyCount = destroyTargets.length;
	const chainCount = chainTargets.length;
	const destroyChainedTnt = chainIgniter === null;

	const destroyedCount = destroyCount + (destroyChainedTnt ? chainCount : 0);

	const chainedCount = destroyChainedTnt ? 0 : chainCount;

	Chunk.beginBlockEditBatch();

	try {
		if (chainIgniter !== null) {
			for (let i = 0; i < chainCount; i++) {
				const target = chainTargets[i];

				chainIgniter(target.x, target.y, target.z);
			}
		}

		for (let i = 0; i < destroyCount; i++) {
			const target = destroyTargets[i];

			deleteBlock(target.x, target.y, target.z);
		}

		if (destroyChainedTnt) {
			for (let i = 0; i < chainCount; i++) {
				const target = chainTargets[i];

				deleteBlock(target.x, target.y, target.z);
			}
		}
	} finally {
		Chunk.endBlockEditBatch();
	}

	if (options.syncExplosion !== false) {
		const notifyExplosion = getOnExplosion();

		if (notifyExplosion !== undefined) {
			notifyExplosion(cx, cy, cz, radius);
		}
	}

	const packedLight = getLightByWorldCoords(cx, cy, cz);

	playExplosion(cx, cy, cz, radius, packedLight);

	const requestedBurstCount = Math.floor(options.maxBurstBlocks ?? 8);

	const debrisCount =
		requestedBurstCount > 0 && destroyedCount > 0
			? Math.min(requestedBurstCount, destroyedCount)
			: 0;

	if (debrisCount > 0) {
		const debrisPower = 1 + radius / TNT_BLAST_RADIUS;

		const debrisStep = destroyedCount / debrisCount;

		for (let i = 0; i < debrisCount; i++) {
			const combinedIndex = Math.floor(i * debrisStep);

			const target =
				combinedIndex < destroyCount
					? destroyTargets[combinedIndex]
					: chainTargets[combinedIndex - destroyCount];

			playExplosionDebris(
				target.x + 0.5,
				target.y + 0.5,
				target.z + 0.5,
				target.blockId,
				packedLight,
				debrisPower,
			);
		}
	}

	playLandingDust(cx, cy, cz, radius * 2);

	playExplosionSound(1);

	const player =
		options.player === undefined ? Map1.mainPlayer : options.player;

	let flashStrength = 1;

	if (player !== null) {
		const position = player.position;

		const deltaX = position.x - cx;
		const deltaY = position.y + 0.9 - cy;
		const deltaZ = position.z - cz;

		const distanceSquared = deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ;

		const distance = Math.sqrt(distanceSquared);
		const falloff = explosionFalloff(distance, radius);

		if (falloff > 0) {
			if (player.stats.gamemode !== Gamemodes.Creative) {
				const damage = Math.floor(falloff * maxDamage);

				if (damage > 0) {
					player.stats.takeDamage(damage);
				}
			}

			const force = falloff * 11;
			const inverseDistance = 1 / Math.max(distance, 0.5);

			const horizontalScale = inverseDistance * force;

			player.playerVehicle.addExplosionImpulse(
				deltaX * horizontalScale,
				(deltaY * inverseDistance * 0.6 + 0.65) * force,
				deltaZ * horizontalScale,
			);

			player.playerCamera.addTrauma(Math.min(1, falloff + 0.25));
		} else {
			const rumble = explosionFalloff(distance, radius * 2.5);

			if (rumble > 0) {
				player.playerCamera.addTrauma(rumble * 0.4);
			}
		}

		flashStrength =
			1.5 / (1 + distanceSquared / SCREEN_FLASH_HALF_RANGE_SQUARED);

		if (flashStrength < 0.05) {
			flashStrength = 0;
		}
	}

	if (flashStrength > 0) {
		flashScreen(flashStrength);
	}

	const mobRegistry = Map1.mobRegistry;

	if (mobRegistry !== null && mobRegistry !== undefined) {
		const liveMobs: Mob[] = [];
		const mobPositions: Mob["position"][] = [];

		for (const mob of mobRegistry.getAllMobs()) {
			if (mob.isDisposed) {
				continue;
			}

			liveMobs.push(mob);
			mobPositions.push(mob.position);
		}

		const mobCount = liveMobs.length;

		if (mobCount > 0) {
			const damages = blastMobDamages(
				mobPositions,
				cx,
				cy,
				cz,
				radius,
				maxDamage,
			);

			const resultCount = Math.min(mobCount, damages.length);

			for (let i = 0; i < resultCount; i++) {
				const damage = damages[i];

				if (damage <= 0) {
					continue;
				}

				const mob = liveMobs[i];

				const position = mob.position;
				const impactX = position.x;
				const impactY = position.y;
				const impactZ = position.z;

				mob.takeDamage(damage, {
					x: impactX,
					y: impactY,
					z: impactZ,
				});

				if (mob.isDisposed) {
					playMobDeath(impactX, impactY, impactZ);
				}
			}
		}
	}

	return {
		destroyed: destroyedCount,
		chained: chainedCount,
	};
}
