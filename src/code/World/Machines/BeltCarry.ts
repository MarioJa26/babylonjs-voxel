/**
 * Belt carry: the displacement a belt applies to whatever stands on it.
 *
 * Players are carried (this module is wired into the player motor); mobs are
 * intentionally NOT affected yet - this is the shared home for the rule so a
 * mob motor can pick it up later by importing the same function.
 *
 * Pure and allocation-free: the world probe is injected so the function is
 * unit-testable, and the displacement is written into the caller's scratch.
 */

import { BlockType } from "@/code/World/Texture/BlockType";
import {
	beltFacingForBlock,
	isIronBelt,
	isSplitterBlock,
	splitterFacingForBlock,
} from "./MachineManager";
import { type Facing, facingDelta } from "./MachineTypes";

/** Blocks per second each belt tier carries an entity (matches item tier). */
export const WOODEN_BELT_CARRY_SPEED = 1.2;
export const IRON_BELT_CARRY_SPEED = 2.4;

/** Read the block at a world cell (the player motor passes the live world). */
export type BlockProbe = (x: number, y: number, z: number) => number;

/** True when the block is any belt or splitter form (universal or directional). */
function isCarryBlock(blockId: number): boolean {
	return (
		isIronBelt(blockId) ||
		blockId === BlockType.WoodenBelt ||
		(blockId >= BlockType.WoodenBeltNorth &&
			blockId <= BlockType.WoodenBeltWest) ||
		isSplitterBlock(blockId)
	);
}

/**
 * Carry speed (blocks/second) of the belt/splitter block at `blockId`, or 0
 * when the block does not carry. Splitters run at the wooden tier speed,
 * like their item hops.
 */
export function beltCarrySpeed(blockId: number): number {
	if (!isCarryBlock(blockId)) return 0;
	return isIronBelt(blockId) ? IRON_BELT_CARRY_SPEED : WOODEN_BELT_CARRY_SPEED;
}

/**
 * Facing of a carrying block, or null for non-belts (universal belts/splitters
 * read as facing 0).
 */
function carryFacing(blockId: number): Facing | null {
	if (isSplitterBlock(blockId)) return splitterFacingForBlock(blockId);
	return beltFacingForBlock(blockId);
}

/**
 * Write the belt displacement for `dtSec` under an entity whose feet are at
 * (x, feetY, z) into `out` and return true when a belt was found. `feetY` is
 * the bottom of the collider (body center minus its half-height); the probe
 * lands a touch below the feet so an entity resting exactly on a belt's top
 * face still hits the belt, not the air above it.
 */
export function beltDisplacementAtWorld(
	x: number,
	feetY: number,
	z: number,
	dtSec: number,
	probe: BlockProbe,
	out: { x: number; z: number },
): boolean {
	const cellY = Math.floor(feetY - 0.05);
	const cellX = Math.floor(x);
	const cellZ = Math.floor(z);
	const blockId = probe(cellX, cellY, cellZ);
	const speed = beltCarrySpeed(blockId);
	if (speed === 0) return false;
	const facing = carryFacing(blockId);
	if (facing === null) return false;
	const [dx, dz] = facingDelta(facing);
	out.x = dx * speed * dtSec;
	out.z = dz * speed * dtSec;
	return true;
}
