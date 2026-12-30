import { isUiOpen } from "@/code/Lib/GameRuntimeState";
import { PlayerHud } from "../Hud/PlayerHud";
import { CursorStack } from "./CursorStack";
import { InventoryScrollState } from "./InventoryScrollState";
import { Item } from "./Item";
import { PlayerInventory } from "./PlayerInventory";

let draggedItem: ItemSlot | null = null;

interface CursorSession {
	button: number;
	slots: ItemSlot[];
	origin: ItemSlot | null;
}

export class ItemSlot implements EventListenerObject {
	static #session: CursorSession | null = null;

	static #slotsByElement = new Map<HTMLElement, ItemSlot>();

	static #modifierWheelActive = false;

	#item: Item | null = null;
	#divItemSlot: HTMLDivElement;
	#destroysDroppedItems = false;
	#initialized = false;

	onDraggedOut?: (slot: ItemSlot) => void;

	onChanged?: (slot: ItemSlot) => void;

	row: number;
	col: number;

	isEquipmentSlot = false;

	acceptsItem: ((item: Item) => boolean) | null = null;

	equipmentSlotId: string | null = null;

	constructor(row: number, col: number) {
		this.row = row;
		this.col = col;

		const div = document.createElement("div");
		div.classList.add("inventory-slot");

		this.#divItemSlot = div;
		this.initialize();
	}

	public canAccept(item: Item | null): boolean {
		return item === null || this.acceptsItem === null || this.acceptsItem(item);
	}

	public swapSlots(slot: ItemSlot): void {
		if (slot === this) return;

		const targetItem = this.#item;
		const sourceItem = slot.#item;

		if (!this.canAccept(sourceItem) || !slot.canAccept(targetItem)) {
			return;
		}

		if (
			targetItem !== null &&
			sourceItem !== null &&
			targetItem.itemId === sourceItem.itemId
		) {
			const remainder = Item.stackItemAtoB(sourceItem, targetItem);

			if (remainder <= 0) {
				slot.#item = null;
			}

			this.#render();
			slot.#render();

			this.#notifyChanged();
			slot.#notifyChanged();

			return;
		}

		this.#item = sourceItem;
		slot.#item = targetItem;

		this.#syncItemCoordinates();
		slot.#syncItemCoordinates();

		this.#render();
		slot.#render();

		this.#notifyChanged();
		slot.#notifyChanged();
	}

	public get divItemSlot(): HTMLDivElement {
		return this.#divItemSlot;
	}

	public get destroysDroppedItems(): boolean {
		return this.#destroysDroppedItems;
	}

	public set destroysDroppedItems(value: boolean) {
		this.#destroysDroppedItems = value;
	}

	public set divItemSlot(div: HTMLDivElement) {
		if (div === this.#divItemSlot) {
			return;
		}

		this.#removeEventListeners();

		div.classList.add("inventory-slot");
		this.#divItemSlot = div;

		this.initialize();
		this.#render();
	}

	public set item(item: Item | null) {
		this.#item = item;

		this.#syncItemCoordinates();
		this.#render();
		this.#notifyChanged();
	}

	public get item(): Item | null {
		return this.#item;
	}

	public clearItemSlots(): void {
		this.#item = null;

		this.#render();
		this.#notifyChanged();

		if (draggedItem === this) {
			draggedItem = null;
		}

		if (PlayerInventory.currentlyHoveredSlot === this) {
			PlayerInventory.currentlyHoveredSlot = null;
			PlayerHud.hideItemTooltip();
		}
	}

	public initialize(): void {
		if (this.#initialized) return;

		const div = this.#divItemSlot;

		div.addEventListener("dragstart", this);
		div.addEventListener("dragend", this);
		div.addEventListener("dragover", this);
		div.addEventListener("drop", this);
		div.addEventListener("mouseover", this);
		div.addEventListener("mouseout", this);
		div.addEventListener("pointerdown", this);
		div.addEventListener("contextmenu", this);

		ItemSlot.#slotsByElement.set(div, this);

		this.#initialized = true;
	}

	public dispose(): void {
		this.#removeEventListeners();

		if (draggedItem === this) {
			draggedItem = null;
		}

		if (PlayerInventory.currentlyHoveredSlot === this) {
			PlayerInventory.currentlyHoveredSlot = null;
			PlayerHud.hideItemTooltip();
		}
	}

	public handleEvent(event: Event): void {
		switch (event.type) {
			case "dragstart":
				this.#handleDragStart(event as DragEvent);
				return;

			case "dragend":
				this.#handleDragEnd();
				return;

			case "dragover":
				this.#handleDragOver(event as DragEvent);
				return;

			case "drop":
				this.#handleDrop(event as DragEvent);
				return;

			case "mouseover":
				this.#handleMouseOver(event as MouseEvent);
				return;

			case "mouseout":
				this.#handleMouseOut(event as MouseEvent);
				return;

			case "pointerdown":
				this.#beginCursorSession(event as PointerEvent);
				return;

			case "contextmenu":
				if (isUiOpen()) event.preventDefault();
				return;
		}
	}

	#handleDragStart(event: DragEvent): void {
		if (ItemSlot.#session !== null) {
			event.preventDefault();
			return;
		}

		if (this.#item === null) {
			draggedItem = null;
			event.preventDefault();
			return;
		}

		draggedItem = this;

		const dataTransfer = event.dataTransfer;

		if (dataTransfer !== null) {
			dataTransfer.setData("text/plain", "inventory-item");

			dataTransfer.effectAllowed = "move";
		}
	}

	#handleDragEnd(): void {
		if (draggedItem === this) {
			draggedItem = null;
		}
	}

	#handleDragOver(event: DragEvent): void {
		const source = draggedItem;

		if (source === null || source === this) {
			return;
		}

		const validDrop =
			this.#destroysDroppedItems ||
			(this.canAccept(source.#item) && source.canAccept(this.#item));

		if (!validDrop) return;

		event.preventDefault();

		if (event.dataTransfer !== null) {
			event.dataTransfer.dropEffect = "move";
		}
	}

	#handleDrop(event: DragEvent): void {
		const source = draggedItem;

		draggedItem = null;

		if (source === null || source === this) {
			return;
		}

		if (this.#destroysDroppedItems) {
			event.preventDefault();

			source.clearItemSlots();
			source.onDraggedOut?.(source);

			return;
		}

		if (!this.canAccept(source.#item) || !source.canAccept(this.#item)) {
			return;
		}

		event.preventDefault();

		this.swapSlots(source);
		source.onDraggedOut?.(source);
	}

	#handleMouseOver(event: MouseEvent): void {
		if (InventoryScrollState.isScrolling(this.#divItemSlot)) return;
		if (this.#isInternalPointerTransition(event.relatedTarget)) {
			return;
		}

		this.#registerSessionSlot();

		PlayerInventory.currentlyHoveredSlot = this.isEquipmentSlot ? null : this;

		const item = this.#item;

		if (item === null) {
			PlayerHud.hideItemTooltip();
			return;
		}

		PlayerHud.showItemTooltip(item.name, event);
	}

	#handleMouseOut(event: MouseEvent): void {
		if (this.#isInternalPointerTransition(event.relatedTarget)) {
			return;
		}

		if (PlayerInventory.currentlyHoveredSlot === this) {
			PlayerInventory.currentlyHoveredSlot = null;
		}

		PlayerHud.hideItemTooltip();
	}

	#beginCursorSession(event: MouseEvent): void {
		if (ItemSlot.#session !== null) return;
		if (!isUiOpen()) return;
		if (event.shiftKey) return;
		if (event.button !== 0 && event.button !== 2) return;
		if (this.#destroysDroppedItems) return;

		const cursor = CursorStack.item;

		if (cursor === null) {
			const item = this.#item;
			if (item === null) return;

			event.preventDefault();
			CursorStack.trackPointer(event.clientX, event.clientY);

			const take =
				event.button === 2 ? Math.ceil(item.stackSize / 2) : item.stackSize;

			this.#takeIntoCursor(take);

			ItemSlot.#session = {
				button: event.button,
				slots: [],
				origin: this,
			};
		} else {
			event.preventDefault();
			CursorStack.trackPointer(event.clientX, event.clientY);
			ItemSlot.#session = {
				button: event.button,
				slots: [this],
				origin: null,
			};
		}

		window.addEventListener("pointerup", ItemSlot.#onSessionPointerUp, true);
		window.addEventListener(
			"pointermove",
			ItemSlot.#onSessionPointerMove,
			true,
		);
		window.addEventListener("pointercancel", ItemSlot.#cancelSession);
		window.addEventListener("blur", ItemSlot.#cancelSession);
	}

	#takeIntoCursor(amount: number): void {
		const item = this.#item;
		if (item === null) return;

		const take = Math.max(1, Math.min(amount, item.stackSize));

		if (take >= item.stackSize) {
			this.clearItemSlots();
			CursorStack.item = item;
		} else {
			item.stackSize -= take;
			this.item = item;

			const copy = Item.clone(item, take);
			if (copy === null) {
				item.stackSize += take;
				this.item = item;
				return;
			}
			CursorStack.item = copy;
		}

		this.onDraggedOut?.(this);
	}

	#takeOneFromSlot(): boolean {
		const item = this.#item;
		if (item === null) return false;

		const cursor = CursorStack.item;

		if (cursor !== null) {
			if (cursor.itemId !== item.itemId) return false;
			if (cursor.stackSize >= cursor.maxStack) return false;

			cursor.stackSize += 1;
			item.stackSize -= 1;

			if (item.stackSize <= 0) {
				this.clearItemSlots();
			} else {
				this.item = item;
			}

			return true;
		}

		if (item.stackSize <= 1) {
			this.clearItemSlots();
			CursorStack.item = item;
			return true;
		}

		item.stackSize -= 1;
		this.item = item;

		const copy = Item.clone(item, 1);
		if (copy === null) {
			item.stackSize += 1;
			this.item = item;
			return false;
		}

		CursorStack.item = copy;
		return true;
	}

	#registerSessionSlot(): void {
		const session = ItemSlot.#session;
		if (session === null) return;
		if (session.slots.includes(this)) return;
		session.slots.push(this);
	}

	#placeFromCursor(amount: number): number {
		const cursor = CursorStack.item;
		if (cursor === null || amount <= 0) return 0;
		if (this.#destroysDroppedItems) return 0;
		if (!this.canAccept(cursor)) return 0;

		const target = this.#item;

		if (target === null) {
			const move = Math.min(amount, cursor.stackSize);

			if (move >= cursor.stackSize) {
				CursorStack.item = null;
				this.item = cursor;
			} else {
				const copy = Item.clone(cursor, move);
				if (copy === null) return 0;
				cursor.stackSize -= move;
				this.item = copy;
			}

			return move;
		}

		if (target.itemId !== cursor.itemId) return 0;

		const space = Math.max(0, target.maxStack - target.stackSize);
		const move = Math.min(amount, cursor.stackSize, space);

		if (move <= 0) return 0;

		target.stackSize += move;
		cursor.stackSize -= move;

		if (cursor.stackSize <= 0) {
			CursorStack.item = null;
		}

		this.#notifyChanged();
		return move;
	}

	#applyLeftClick(): void {
		const cursor = CursorStack.item;
		if (cursor === null) return;
		if (this.#destroysDroppedItems) return;

		const target = this.#item;

		if (target === null || target.itemId === cursor.itemId) {
			this.#placeFromCursor(cursor.stackSize);
			return;
		}

		this.#swapWithCursor();
	}

	#swapWithCursor(): void {
		const cursor = CursorStack.item;
		if (cursor === null) return;
		if (!this.canAccept(cursor)) return;

		const target = this.#item;

		CursorStack.item = target;
		this.item = cursor;
	}

	static #onSessionPointerUp = (event: PointerEvent): void => {
		const session = ItemSlot.#session;
		if (session === null) return;
		if (event.button !== session.button) return;

		ItemSlot.#session = null;
		ItemSlot.#removeSessionListeners();

		if (isUiOpen()) {
			if (session.button === 0) {
				ItemSlot.#applyLeftDrag(session);
			} else {
				ItemSlot.#applyRightDrag(session);
			}
		}

		if (event.pointerType !== "mouse") PlayerHud.hideItemTooltip();

		CursorStack.commit();
	};

	static #onSessionPointerMove = (event: PointerEvent): void => {
		if (ItemSlot.#session === null) return;

		CursorStack.trackPointer(event.clientX, event.clientY);

		const slot = ItemSlot.#slotAtPoint(event.clientX, event.clientY);
		if (slot === null) return;

		const session = ItemSlot.#session;
		if (slot === session.origin) return;
		if (session.slots.includes(slot)) return;
		session.slots.push(slot);
	};

	static #slotAtPoint(x: number, y: number): ItemSlot | null {
		const element = document.elementFromPoint(x, y);
		if (element === null) return null;

		const slotElement = element.closest<HTMLElement>(".inventory-slot");
		if (slotElement === null) return null;

		return ItemSlot.#slotsByElement.get(slotElement) ?? null;
	}

	static #removeSessionListeners(): void {
		window.removeEventListener("pointerup", ItemSlot.#onSessionPointerUp, true);
		window.removeEventListener(
			"pointermove",
			ItemSlot.#onSessionPointerMove,
			true,
		);
		window.removeEventListener("pointercancel", ItemSlot.#cancelSession);
		window.removeEventListener("blur", ItemSlot.#cancelSession);
	}

	static #cancelSession = (): void => {
		if (ItemSlot.#session === null) return;

		ItemSlot.#session = null;
		ItemSlot.#removeSessionListeners();
		CursorStack.commit();
	};

	static #applyLeftDrag(session: CursorSession): void {
		const cursor = CursorStack.item;
		if (cursor === null) return;

		const slots = session.slots;
		if (slots.length === 0) return;

		if (slots.length === 1) {
			slots[0].#applyLeftClick();
			return;
		}

		const targets = slots.filter(
			(slot) =>
				!slot.#destroysDroppedItems &&
				slot.canAccept(cursor) &&
				(slot.#item === null || slot.#item.itemId === cursor.itemId),
		);

		let remaining = cursor.stackSize;

		for (let i = 0; i < targets.length && remaining > 0; i++) {
			const share = Math.ceil(remaining / (targets.length - i));
			remaining -= targets[i].#placeFromCursor(Math.min(share, remaining));
		}
	}

	static #applyRightDrag(session: CursorSession): void {
		for (const slot of session.slots) {
			const cursor = CursorStack.item;
			if (cursor === null) return;
			if (slot.#destroysDroppedItems) continue;

			if (slot.#item === null) {
				if (slot.canAccept(cursor)) slot.#placeFromCursor(1);
			} else if (slot.#item.itemId === cursor.itemId) {
				slot.#placeFromCursor(1);
			}
		}
	}

	#isInternalPointerTransition(relatedTarget: EventTarget | null): boolean {
		return (
			relatedTarget instanceof Node && this.#divItemSlot.contains(relatedTarget)
		);
	}

	#syncItemCoordinates(): void {
		const item = this.#item;

		if (item === null) return;

		item.row = this.row;
		item.col = this.col;
	}

	#notifyChanged(): void {
		this.onChanged?.(this);
	}

	#removeEventListeners(): void {
		if (!this.#initialized) return;

		const div = this.#divItemSlot;

		div.removeEventListener("dragstart", this);
		div.removeEventListener("dragend", this);
		div.removeEventListener("dragover", this);
		div.removeEventListener("drop", this);
		div.removeEventListener("mouseover", this);
		div.removeEventListener("mouseout", this);
		div.removeEventListener("pointerdown", this);
		div.removeEventListener("contextmenu", this);

		ItemSlot.#slotsByElement.delete(div);

		this.#initialized = false;
	}

	#render(): void {
		const item = this.#item;
		const div = this.#divItemSlot;

		if (item === null) {
			if (div.firstChild !== null) {
				div.replaceChildren();
			}

			return;
		}

		if (div.childNodes.length === 1 && div.firstChild === item.div) {
			return;
		}

		div.replaceChildren(item.div);
	}

	static #syncModifierWheel = (event: KeyboardEvent): void => {
		const active = event.shiftKey || event.getModifierState("CapsLock");
		if (active === ItemSlot.#modifierWheelActive) return;

		ItemSlot.#modifierWheelActive = active;
		if (active) {
			window.addEventListener("wheel", ItemSlot.#onModifierWheel, {
				capture: true,
				passive: false,
			});
		} else {
			window.removeEventListener("wheel", ItemSlot.#onModifierWheel, true);
		}
	};

	static #disableModifierWheel = (): void => {
		if (!ItemSlot.#modifierWheelActive) return;

		ItemSlot.#modifierWheelActive = false;
		window.removeEventListener("wheel", ItemSlot.#onModifierWheel, true);
	};

	static #onModifierWheel = (event: WheelEvent): void => {
		if (!isUiOpen() || event.deltaY === 0) return;

		const target = event.target;
		if (!(target instanceof Element)) return;

		const slotElement = target.closest<HTMLElement>(".inventory-slot");
		if (slotElement === null) return;

		const slot = ItemSlot.#slotsByElement.get(slotElement);
		if (slot === undefined || slot.#destroysDroppedItems) return;

		event.preventDefault();
		event.stopPropagation();

		const changed =
			event.deltaY < 0 ? slot.#takeOneFromSlot() : slot.#placeFromCursor(1) > 0;

		if (changed) CursorStack.commit();
	};

	static {
		window.addEventListener("keydown", ItemSlot.#syncModifierWheel, true);
		window.addEventListener("keyup", ItemSlot.#syncModifierWheel, true);
		window.addEventListener("blur", ItemSlot.#disableModifierWheel);
	}
}
