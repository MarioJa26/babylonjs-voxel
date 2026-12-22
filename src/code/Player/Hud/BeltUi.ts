/**
 * The belt section: what a belt block is carrying, plus rotate / insert / take.
 *
 * Embedded in the inventory screen (it swaps in for the necklace row and the
 * secure panel while open), so the inventory's own drag & drop can move items
 * into and out of the belt slot.
 */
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

// Game compass: North = +X, East = -Z, South = -X, West = +Z (the HUD's own
// convention). Indexed by facing: 0 = -Z, 1 = +X, 2 = +Z, 3 = -X.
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
	/**
	 * Movable base owning the opened belt (null = world). For a host, `#x/#z`
	 * are already host-local block coordinates; `#localY` is the local Y.
	 */
	#host: MachineHost | null = null;
	#localY = 0;
	#blockId = 0;
	readonly #content: HTMLDivElement;
	/** Single chest-like slot showing the belt's carried stack. */
	readonly #slot: ItemSlot;
	readonly #slotHost: HTMLDivElement;
	#syncingSlot = false;
	/** Polls the live belt record while open so the panel follows item moves. */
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

		// One real item slot, addressed outside the grid, so it renders (and
		// accepts) items exactly like a chest slot.
		this.#slotHost = document.createElement("div");
		this.#slotHost.className = "belt-slot";
		this.#slot = new ItemSlot(300, 0);
		this.#slot.isEquipmentSlot = true;
		// One item per belt block: a drop must never overwrite (destroy) the
		// carried stack.
		this.#slot.acceptsItem = () => this.#slot.item === null;
		this.#slot.divItemSlot = this.#slotHost;
		player.playerInventory.registerEquipmentSlots([this.#slot]);

		// Shift-click moves between the belt and the player: carried stack to
		// the inventory when full, one held item in when empty. The slot is an
		// equipment-style slot, so the native shift-move never reaches it.
		// mousedown (not click): the slot is draggable, so a click can be
		// swallowed by the drag gesture.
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
			// Make sure this belt is tracked: its chunk may have been scanned
			// before it was placed (typical on a server, where the placement
			// hook does not run on this client). Interacting is the reliable
			// moment to rediscover it, so it simulates and its markers show.
			invalidateMachineChunkAt(x, y, z);
		}

		// The inventory screen owns the overlay, pointer lock and Escape key;
		// this section just fills its place.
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

	// World blocks and boat blocks differ only in where they live: on a host,
	// x/z are already local block coordinates and y comes from #localY.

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

	/** Save a belt record wherever it lives: host record map or world store. */
	#saveRecordAt(x: number, z: number, record: MachineRecord): void {
		if (this.#host !== null) {
			this.#host.saveHostMachineRecord(x, this.#localY, z, record);
			return;
		}
		saveMachineRecord(x, this.#y, z, record);
	}

	/** Shift-click: belt -> inventory, or held item -> empty belt. */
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

	/**
	 * While open, poll the live belt record so item moves (this belt emptied,
	 * a new item arrived) show up without any user action.
	 */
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

		// Mirror the record into the slot (guarded: the slot's onChanged
		// writes back to the record).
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
				// The opened cell may be the partner; rotate around the anchor.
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
