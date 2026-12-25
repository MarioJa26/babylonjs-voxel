import { Item } from "@/code/Player/Inventory/Item";
import { getRegisteredItemById } from "@/code/Player/Inventory/ItemRegistry";
import { ItemSlot } from "@/code/Player/Inventory/ItemSlot";
import {
	deleteBlock,
	getBlockByWorldCoords,
	setBlock,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import type { MachineHost } from "@/code/World/Machines/MachineHost";
import {
	beltBlockFor,
	beltFacingForBlock,
	isIronBelt,
	isSplitterBlock,
	saveMachineRecord,
	splitterBlockFor,
	splitterFacingForBlock,
} from "@/code/World/Machines/MachineManager";
import {
	getLiveMachineRecord,
	invalidateMachineChunkAt,
	refreshTrackedMachine,
} from "@/code/World/Machines/MachineRuntime";
import type { MachineRecord } from "@/code/World/Machines/MachineTypes";
import { FACING_DELTAS, MachineKind } from "@/code/World/Machines/MachineTypes";
import type { Player } from "../Player";

const FACING_NAMES = ["East", "North", "West", "South"] as const;

function itemLabel(itemId: number, count: number): string {
	const name = getRegisteredItemById(itemId)?.name ?? `Item ${itemId}`;
	return count > 1 ? `${name} x${count}` : name;
}

export class BeltUi {
	readonly container: HTMLDivElement;

	#open = false;
	#x = 0;
	#y = 0;
	#z = 0;
	#host: MachineHost | null = null;
	#localY = 0;
	#blockId = 0;
	readonly #content: HTMLDivElement;
	readonly #slot: ItemSlot;
	readonly #slotHost: HTMLDivElement;
	#syncingSlot = false;
	#refreshTimer: ReturnType<typeof setInterval> | null = null;
	#lastSignature = "";

	constructor(private readonly player: Player) {
		this.container = document.createElement("div");
		this.container.className = "belt-panel";
		this.container.style.display = "none";

		const windowEl = document.createElement("div");
		windowEl.className = "belt-window";

		const header = document.createElement("div");
		header.className = "belt-header";
		const title = document.createElement("span");
		title.textContent = "BELT";
		header.append(title);

		this.#content = document.createElement("div");
		this.#content.className = "belt-content";

		this.#slotHost = document.createElement("div");
		this.#slotHost.className = "belt-slot";
		this.#slot = new ItemSlot(300, 0);
		this.#slot.isEquipmentSlot = true;
		this.#slot.acceptsItem = () => this.#slot.item === null;
		this.#slot.divItemSlot = this.#slotHost;
		player.playerInventory.registerEquipmentSlots([this.#slot]);

		this.#slotHost.addEventListener(
			"mousedown",
			(event) => {
				if (event.button !== 0 || !event.shiftKey) return;
				event.preventDefault();
				event.stopPropagation();
				this.#shiftMove();
			},
			true,
		);

		this.#slot.onChanged = () => {
			if (this.#syncingSlot) return;
			const item = this.#slot.item;
			const record = getLiveMachineRecord(
				this.#x,
				this.#y,
				this.#z,
				MachineKind.Belt,
			);
			record.carried =
				item === null
					? null
					: { itemId: item.itemId, stackSize: item.stackSize };
			this.#saveRecordAt(this.#x, this.#z, record);
			refreshTrackedMachine(this.#x, this.#y, this.#z, this.#blockId);
		};

		windowEl.append(header, this.#content);
		this.container.appendChild(windowEl);
	}

	public get isOpen(): boolean {
		return this.#open;
	}

	public show(
		x: number,
		y: number,
		z: number,
		blockId: number,
		host: MachineHost | null = null,
		localY = y,
	): void {
		this.#x = x;
		this.#y = y;
		this.#z = z;
		this.#host = host;
		this.#localY = host !== null ? localY : y;
		this.#blockId = blockId;

		if (host === null) {
			invalidateMachineChunkAt(x, y, z);
		}

		this.#open = true;
		this.container.style.display = "flex";
		this.#startRefresh();
		this.#render();
	}

	public hide(): void {
		if (!this.#open) return;
		this.#open = false;
		this.#stopRefresh();
		this.container.style.display = "none";
	}

	#heldItem() {
		const inventory = this.player.playerInventory.inventory;
		return inventory[0][this.player.playerHud.selectedHotbarSlot]?.item ?? null;
	}


	#blockAt(x: number, z: number): number {
		return this.#host !== null
			? this.#host.getBlockLocal(x, this.#localY, z)
			: getBlockByWorldCoords(x, this.#y, z);
	}

	#setBlockAt(x: number, z: number, blockId: number): void {
		if (this.#host !== null) {
			this.#host.setBlockLocal(x, this.#localY, z, blockId, 0);
			return;
		}
		setBlock(x, this.#y, z, blockId, 0);
	}

	#deleteBlockAt(x: number, z: number): void {
		if (this.#host !== null) {
			this.#host.setBlockLocal(x, this.#localY, z, 0, 0);
			return;
		}
		deleteBlock(x, this.#y, z);
	}

	#saveRecordAt(x: number, z: number, record: MachineRecord): void {
		if (this.#host !== null) {
			this.#host.saveHostMachineRecord(x, this.#localY, z, record);
			return;
		}
		saveMachineRecord(x, this.#y, z, record);
	}

	#shiftMove(): void {
		const record = getLiveMachineRecord(
			this.#x,
			this.#y,
			this.#z,
			MachineKind.Belt,
		);

		if (record.carried !== null) {
			this.player.playerInventory.createAndAddItem(
				record.carried.itemId,
				record.carried.stackSize,
			);
			record.carried = null;
		} else {
			const held = this.#heldItem();
			if (held === null) return;
			record.carried = { itemId: held.itemId, stackSize: 1 };
			held.stackSize--;
			if (held.stackSize <= 0) this.player.playerInventory.deleteItem(held);
		}

		saveMachineRecord(this.#x, this.#y, this.#z, record);
		refreshTrackedMachine(this.#x, this.#y, this.#z, this.#blockId);
		this.#render();
	}

	#startRefresh(): void {
		if (this.#refreshTimer !== null) return;
		this.#refreshTimer = setInterval(() => {
			const record = getLiveMachineRecord(
				this.#x,
				this.#y,
				this.#z,
				MachineKind.Belt,
			);
			if (this.#signatureOf(record) === this.#lastSignature) return;
			this.#render();
		}, 250);
	}

	#stopRefresh(): void {
		if (this.#refreshTimer === null) return;
		clearInterval(this.#refreshTimer);
		this.#refreshTimer = null;
	}

	#signatureOf(record: {
		facing: number;
		carried: { itemId: number; stackSize: number } | null;
	}): string {
		return `${record.facing}:${record.carried?.itemId ?? 0}x${record.carried?.stackSize ?? 0}`;
	}

	#render(): void {
		const record = getLiveMachineRecord(
			this.#x,
			this.#y,
			this.#z,
			MachineKind.Belt,
		);
		this.#lastSignature = this.#signatureOf(record);

		const facing = document.createElement("div");
		facing.className = "belt-row";
		const facingIndex =
			beltFacingForBlock(this.#blockId) ??
			splitterFacingForBlock(this.#blockId) ??
			record.facing;
		const [dx, dz] = FACING_DELTAS[facingIndex];
		facing.textContent = `Facing: ${FACING_NAMES[facingIndex]} (\u0394x ${dx}, \u0394z ${dz})`;

		const carried = document.createElement("div");
		carried.className = "belt-row belt-carried";
		carried.textContent =
			record.carried === null
				? "None"
				: itemLabel(record.carried.itemId, record.carried.stackSize);

		this.#syncingSlot = true;
		try {
			if (record.carried === null) {
				this.#slot.item = null;
			} else {
				const item = Item.createById(record.carried.itemId);
				item.stackSize = record.carried.stackSize;
				this.#slot.item = item;
			}
		} catch {
			this.#slot.item = null;
		} finally {
			this.#syncingSlot = false;
		}

		const actions = document.createElement("div");
		actions.className = "belt-actions";

		const rotate = document.createElement("button");
		rotate.className = "belt-button";
		rotate.textContent = "Rotate";
		rotate.onclick = () => {
			if (isSplitterBlock(this.#blockId)) {
				const current = splitterFacingForBlock(this.#blockId) ?? record.facing;
				const facingIndex = ((current + 1) & 3) as typeof record.facing;
				const [rdx, rdz] = FACING_DELTAS[(current + 1) & 3];
				const leftId = this.#blockAt(this.#x - rdx, this.#z - rdz);
				const anchor =
					leftId !== undefined && splitterFacingForBlock(leftId) === current
						? { x: this.#x - rdx, z: this.#z - rdz }
						: { x: this.#x, z: this.#z };
				const oldPartner = { x: anchor.x + rdx, z: anchor.z + rdz };
				const [nrdx, nrdz] = FACING_DELTAS[(facingIndex + 1) & 3];
				const newPartner = { x: anchor.x + nrdx, z: anchor.z + nrdz };
				const partnerMoved =
					newPartner.x !== oldPartner.x || newPartner.z !== oldPartner.z;
				if (partnerMoved) {
					const occupied = this.#blockAt(newPartner.x, newPartner.z);
					if (occupied === undefined || occupied !== 0) return;
				}
				record.facing = facingIndex;
				this.#saveRecordAt(anchor.x, anchor.z, record);
				this.#blockId = splitterBlockFor(facingIndex);
				if (partnerMoved) this.#deleteBlockAt(oldPartner.x, oldPartner.z);
				this.#setBlockAt(anchor.x, anchor.z, this.#blockId);
				this.#setBlockAt(newPartner.x, newPartner.z, this.#blockId);
				refreshTrackedMachine(anchor.x, this.#y, anchor.z, this.#blockId);
				refreshTrackedMachine(
					newPartner.x,
					this.#y,
					newPartner.z,
					this.#blockId,
				);
				this.#x = anchor.x;
				this.#z = anchor.z;
				this.#render();
				return;
			}
			const current = beltFacingForBlock(this.#blockId) ?? record.facing;
			const facingIndex = ((current + 1) & 3) as typeof record.facing;
			record.facing = facingIndex;
			this.#saveRecordAt(this.#x, this.#z, record);
			this.#blockId = beltBlockFor(isIronBelt(this.#blockId), facingIndex);
			this.#setBlockAt(this.#x, this.#z, this.#blockId);
			refreshTrackedMachine(this.#x, this.#y, this.#z, this.#blockId);
			this.#render();
		};

		const insert = document.createElement("button");
		insert.className = "belt-button";
		insert.textContent = "Insert held";
		insert.disabled = record.carried !== null || this.#heldItem() === null;
		insert.onclick = () => {
			const item = this.#heldItem();
			if (item === null || record.carried !== null) return;
			record.carried = { itemId: item.itemId, stackSize: 1 };
			this.#saveRecordAt(this.#x, this.#z, record);
			refreshTrackedMachine(this.#x, this.#y, this.#z);
			item.stackSize--;
			if (item.stackSize <= 0) this.player.playerInventory.deleteItem(item);
			this.#render();
		};

		const take = document.createElement("button");
		take.className = "belt-button";
		take.textContent = "Take";
		take.disabled = record.carried === null;
		take.onclick = () => {
			if (record.carried === null) return;
			this.player.playerInventory.createAndAddItem(
				record.carried.itemId,
				record.carried.stackSize,
			);
			record.carried = null;
			this.#saveRecordAt(this.#x, this.#z, record);
			refreshTrackedMachine(this.#x, this.#y, this.#z);
			this.#render();
		};

		actions.append(rotate, insert, take);
		this.#content.replaceChildren(facing, this.#slotHost, carried, actions);
	}
}
