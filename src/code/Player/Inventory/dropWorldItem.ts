import type { Player } from "../Player";
import { DroppedItem } from "./DroppedItem";
import type { Item } from "./Item";

export function dropWorldItem(
	item: Item,
	x: number,
	y: number,
	z: number,
	vx: number,
	vy: number,
	vz: number,
	player?: Player,
): DroppedItem | null {
	const net = player?.networkManager?.netClient;
	if (net?.isConnected) {
		net.sendItemDrop(item.itemId, item.stackSize, x, y, z, vx, vy, vz);
		return null;
	}

	const dropped = new DroppedItem(item, x, y, z);
	dropped.addVelocity(vx, vy, vz);
	return dropped;
}
