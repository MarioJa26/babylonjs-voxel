
import { BlockType } from "@/code/World/Texture/BlockType";
import {
	beltFacingForBlock,
	isIronBelt,
	isSplitterBlock,
	splitterFacingForBlock,
} from "./MachineManager";
import { type Facing, facingDelta } from "./MachineTypes";

export const WOODEN_BELT_CARRY_SPEED = 1.2;
export const IRON_BELT_CARRY_SPEED = 2.4;

export type BlockProbe = (x: number, y: number, z: number) => number;

function isCarryBlock(blockId: number): boolean {
	return (
		isIronBelt(blockId) ||
		blockId === BlockType.WoodenBelt ||
		(blockId >= BlockType.WoodenBeltNorth &&
			blockId <= BlockType.WoodenBeltWest) ||
		isSplitterBlock(blockId)
	);
}

export function beltCarrySpeed(blockId: number): number {
	if (!isCarryBlock(blockId)) return 0;
	return isIronBelt(blockId) ? IRON_BELT_CARRY_SPEED : WOODEN_BELT_CARRY_SPEED;
}

function carryFacing(blockId: number): Facing | null {
	if (isSplitterBlock(blockId)) return splitterFacingForBlock(blockId);
	return beltFacingForBlock(blockId);
}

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
