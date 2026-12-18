/**
 * The belt panel: what a belt block is carrying, plus rotate / insert / take.
 *
 * Opened by using a belt block. A narrow overlay like the mod panel: the
 * world keeps running, the mouse is freed, Escape closes.
 */
import {
	closeUi,
	isUiOpen,
	openUi,
	UiFocus,
} from "@/code/Lib/GameRuntimeState";
import { getRegisteredItemById } from "@/code/Player/Inventory/ItemRegistry";
import { Item } from "@/code/Player/Inventory/Item";
import { ItemSlot } from "@/code/Player/Inventory/ItemSlot";
import { setBlock } from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	beltBlockFor,
	beltFacingForBlock,
	getMachineRecord,
	isIronBelt,
	saveMachineRecord,
} from "@/code/World/Machines/MachineManager";
import { refreshTrackedMachine } from "@/code/World/Machines/MachineRuntime";
import { FACING_DELTAS } from "@/code/World/Machines/MachineTypes";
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
	#blockId = 0;
	readonly #content: HTMLDivElement;
	/** Single chest-like slot showing the belt's carried stack. */
	readonly #slot: ItemSlot;
	readonly #slotHost: HTMLDivElement;
	#syncingSlot = false;

	readonly #keyHandler = (event: KeyboardEvent): void => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		this.hide();
	};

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
		const close = document.createElement("button");
		close.className = "belt-close";
		close.textContent = "\u00d7";
		close.title = "Close (Esc)";
		close.onclick = () => this.hide();
		header.append(title, close);

		this.#content = document.createElement("div");
		this.#content.className = "belt-content";

		// One real item slot, addressed outside the grid, so it renders (and
		// accepts) items exactly like a chest slot.
		this.#slotHost = document.createElement("div");
		this.#slotHost.className = "belt-slot";
		this.#slot = new ItemSlot(300, 0);
		this.#slot.isEquipmentSlot = true;
		this.#slot.divItemSlot = this.#slotHost;
		player.playerInventory.registerEquipmentSlots([this.#slot]);

		this.#slot.onChanged = () => {
			if (this.#syncingSlot) return;
			const item = this.#slot.item;
			const record = getMachineRecord(this.#x, this.#y, this.#z, "belt");
			record.carried =
				item === null
					? null
					: { itemId: item.itemId, stackSize: item.stackSize };
			saveMachineRecord(this.#x, this.#y, this.#z, record);
			refreshTrackedMachine(this.#x, this.#y, this.#z, this.#blockId);
		};

		windowEl.append(header, this.#content);
		this.container.appendChild(windowEl);
		document.body.appendChild(this.container);
	}

	public get isOpen(): boolean {
		return this.#open;
	}

	public show(x: number, y: number, z: number, blockId: number): void {
		this.#x = x;
		this.#y = y;
		this.#z = z;
		this.#blockId = blockId;

		if (!this.#open) {
			this.#open = true;
			openUi(UiFocus.belt);
			window.addEventListener("keydown", this.#keyHandler, true);
			document.exitPointerLock();
			this.container.style.display = "flex";
		}
		this.#render();
	}

	public hide(): void {
		if (!this.#open) return;
		this.#open = false;
		closeUi(UiFocus.belt);
		window.removeEventListener("keydown", this.#keyHandler, true);
		this.container.style.display = "none";
		if (!isUiOpen()) {
			document.querySelector("canvas")?.requestPointerLock();
		}
	}

	#heldItem() {
		const inventory = this.player.playerInventory.inventory;
		return inventory[0][this.player.playerHud.selectedHotbarSlot]?.item ?? null;
	}

	#render(): void {
		const record = getMachineRecord(this.#x, this.#y, this.#z, "belt");

		const facing = document.createElement("div");
		facing.className = "belt-row";
		const facingIndex = beltFacingForBlock(this.#blockId) ?? record.facing;
		const [dx, dz] = FACING_DELTAS[facingIndex];
		facing.textContent = `Facing: ${FACING_NAMES[facingIndex]} (\u0394x ${dx}, \u0394z ${dz})`;

		const carried = document.createElement("div");
		carried.className = "belt-row belt-carried";
		carried.textContent =
			record.carried === null
				? "Empty"
				: `Carrying: ${itemLabel(record.carried.itemId, record.carried.stackSize)}`;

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
			const current = beltFacingForBlock(this.#blockId) ?? record.facing;
			const facingIndex = ((current + 1) & 3) as typeof record.facing;
			record.facing = facingIndex;
			saveMachineRecord(this.#x, this.#y, this.#z, record);
			this.#blockId = beltBlockFor(isIronBelt(this.#blockId), facingIndex);
			setBlock(this.#x, this.#y, this.#z, this.#blockId, 0);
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
			saveMachineRecord(this.#x, this.#y, this.#z, record);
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
			saveMachineRecord(this.#x, this.#y, this.#z, record);
			refreshTrackedMachine(this.#x, this.#y, this.#z);
			this.#render();
		};

		actions.append(rotate, insert, take);
		this.#content.replaceChildren(facing, carried, this.#slotHost, actions);
	}
}
