import { isUiOpen } from "@/code/Lib/GameRuntimeState";
import { PlayerHud } from "../Hud/PlayerHud";
import { CursorStack } from "./CursorStack";
import { Item } from "./Item";
import { PlayerInventory } from "./PlayerInventory";

/**
 * The source slot of the current native HTML drag operation.
 *
 * Only one native drag can be active at a time, so module-level state avoids
 * attaching additional metadata to the DataTransfer payload.
 */
let draggedItem: ItemSlot | null = null;

/**
 * One press-drag-release gesture with the cursor stack.
 *
 * `slots` collects every slot the pointer entered while the button was held,
 * so a drag can distribute the stack across all of them on release. `pickedUp`
 * is the slot the stack came from, if the gesture started with an empty cursor.
 */
interface CursorSession {
	button: number;
	slots: ItemSlot[];
	/**
	 * Slot the carried stack was picked up from (null when the gesture
	 * started with a stack already on the cursor). The move hit-test skips
	 * it: a tap always jitters a few pixels, and re-entering the origin would
	 * put the stack straight back on release.
	 */
	origin: ItemSlot | null;
}

export class ItemSlot implements EventListenerObject {
	static #session: CursorSession | null = null;

	/**
	 * Element → slot lookup used while a gesture is active.
	 *
	 * A touch pointer is implicitly captured by the element it started on, so
	 * pointerover never fires on the slots the finger crosses. The session's
	 * pointermove handler resolves the slot under the finger geometrically via
	 * document.elementFromPoint instead.
	 */
	static #slotsByElement = new Map<HTMLElement, ItemSlot>();

	#item: Item | null = null;
	#divItemSlot: HTMLDivElement;
	#destroysDroppedItems = false;
	#initialized = false;

	/**
	 * Called after a drop where this slot was the drag source.
	 *
	 * The creative palette uses this callback to refill its infinite source
	 * item after the drop operation.
	 */
	onDraggedOut?: (slot: ItemSlot) => void;

	/**
	 * Called whenever this slot's contents change through a set, clear, swap,
	 * or in-place stack merge.
	 *
	 * The crate UI uses this callback to publish live inventory deltas.
	 */
	onChanged?: (slot: ItemSlot) => void;

	row: number;
	col: number;

	/**
	 * Equipment slots live outside the normal inventory-grid address space.
	 *
	 * They also must not become PlayerInventory.currentlyHoveredSlot because
	 * that static value is used by shift-move and Q-drop handling.
	 */
	isEquipmentSlot = false;

	/**
	 * Optional constraint controlling which items this slot accepts.
	 *
	 * Null means every item is accepted.
	 */
	acceptsItem: ((item: Item) => boolean) | null = null;

	/**
	 * Stable identifier for equipment slots such as "head" or "ring7".
	 *
	 * Normal inventory-grid slots leave this as null.
	 */
	equipmentSlotId: string | null = null;

	constructor(row: number, col: number) {
		this.row = row;
		this.col = col;

		const div = document.createElement("div");
		div.classList.add("inventory-slot");

		this.#divItemSlot = div;
		this.initialize();
	}

	/**
	 * Returns whether the supplied item may be placed in this slot.
	 */
	public canAccept(item: Item | null): boolean {
		return item === null || this.acceptsItem === null || this.acceptsItem(item);
	}

	/**
	 * Swaps or merges this slot with another slot.
	 *
	 * The operation is atomic with respect to slot constraints. If either
	 * slot rejects the item it would receive, neither slot is modified.
	 */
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

			/*
			 * stackItemAtoB mutates Item instances in place. Re-render both
			 * slots even when their Item references remain unchanged so stack
			 * counts cannot remain visually stale.
			 */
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

	/**
	 * When true, an item dropped onto this slot is destroyed.
	 */
	public get destroysDroppedItems(): boolean {
		return this.#destroysDroppedItems;
	}

	public set destroysDroppedItems(value: boolean) {
		this.#destroysDroppedItems = value;
	}

	/**
	 * Replaces the slot's DOM container while preserving its contents and
	 * event behavior.
	 */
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

	/**
	 * Replaces this slot's item and publishes the change.
	 *
	 * Assigning the same Item reference still refreshes the slot because the
	 * Item may have been mutated in place.
	 */
	public set item(item: Item | null) {
		this.#item = item;

		this.#syncItemCoordinates();
		this.#render();
		this.#notifyChanged();
	}

	public get item(): Item | null {
		return this.#item;
	}

	/**
	 * Clears the slot and publishes the change.
	 */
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

	/**
	 * Attaches this slot's event listeners.
	 *
	 * The initialization guard prevents duplicate listener registration when
	 * initialize() is called repeatedly for the same element.
	 */
	public initialize(): void {
		if (this.#initialized) return;

		const div = this.#divItemSlot;

		div.addEventListener("dragstart", this);
		div.addEventListener("dragend", this);
		div.addEventListener("dragover", this);
		div.addEventListener("drop", this);
		div.addEventListener("mouseover", this);
		div.addEventListener("mouseout", this);
		// Pointer (not mouse) events so the same press-drag-release gesture
		// works for a finger: touch clicks are synthesized compat events and
		// arrive too late / too coarsely for dragging across slots.
		div.addEventListener("pointerdown", this);
		div.addEventListener("contextmenu", this);
		// Non-passive: with Shift/CapsLock held the wheel moves one item
		// instead of scrolling the inventory pane.
		div.addEventListener("wheel", this, { passive: false });

		ItemSlot.#slotsByElement.set(div, this);

		this.#initialized = true;
	}

	/**
	 * Removes this slot's DOM listeners and releases global references to it.
	 */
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

			case "wheel":
				this.#handleWheel(event as WheelEvent);
				return;
		}
	}

	#handleDragStart(event: DragEvent): void {
		/*
		 * While a cursor gesture is active the press-drag-release logic owns
		 * the interaction. Cancelling here stops the browser's native drag
		 * from taking over mid-gesture.
		 */
		if (ItemSlot.#session !== null) {
			event.preventDefault();
			return;
		}

		/*
		 * Empty slots cannot be meaningful drag sources. Preventing the drag
		 * also clears any stale source reference left by an interrupted native
		 * drag operation.
		 */
		if (this.#item === null) {
			draggedItem = null;
			event.preventDefault();
			return;
		}

		draggedItem = this;

		const dataTransfer = event.dataTransfer;

		if (dataTransfer !== null) {
			/*
			 * Firefox may require data to be present before it starts a native
			 * drag operation. The value is not used for inventory transfer.
			 */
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

		/*
		 * Trash slots accept any active source item. Normal slots advertise a
		 * valid drop only when both sides satisfy their slot constraints.
		 */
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

		/*
		 * Clear global drag state before performing mutations or callbacks.
		 * Callbacks may synchronously clear, replace, or dispose either slot.
		 */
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
		/*
		 * mouseover bubbles when the pointer moves between descendants. Ignore
		 * those events so entering an item's child elements does not repeatedly
		 * recreate the tooltip.
		 */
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
		/*
		 * Ignore movement between the slot and its descendants. The pointer is
		 * still inside the same logical slot, so the tooltip should remain.
		 */
		if (this.#isInternalPointerTransition(event.relatedTarget)) {
			return;
		}

		if (PlayerInventory.currentlyHoveredSlot === this) {
			PlayerInventory.currentlyHoveredSlot = null;
		}

		PlayerHud.hideItemTooltip();
	}

	// ─── Mouse-driven item movement (Minecraft-style cursor stack) ──────────

	/**
	 * Starts a press-drag-release gesture.
	 *
	 * With an empty cursor the stack under the pointer is picked up (whole on
	 * left, half on right). With a carried stack the pressed slot becomes the
	 * first destination. Everything is resolved on mouse-up so a single click
	 * and a drag across many slots share one code path.
	 */
	#beginCursorSession(event: MouseEvent): void {
		if (ItemSlot.#session !== null) return;
		if (!isUiOpen()) return;
		if (event.shiftKey) return;
		if (event.button !== 0 && event.button !== 2) return;
		// The creative palette keeps its own infinite-source drag/double-click
		// behavior; putting it on the cursor would duplicate stacks.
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

	/** Moves `amount` items from this slot onto the cursor. */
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
				// Could not split: restore the remainder rather than lose it.
				item.stackSize += take;
				this.item = item;
				return;
			}
			CursorStack.item = copy;
		}

		this.onDraggedOut?.(this);
	}

	/**
	 * Shift/CapsLock + wheel moves exactly one item.
	 *
	 * Scroll up takes one item from the slot onto the cursor; scroll down puts
	 * one item from the cursor into the slot. Without the modifier the wheel
	 * keeps its normal scrolling behavior for the inventory pane.
	 */
	#handleWheel(event: WheelEvent): void {
		if (!isUiOpen()) return;
		if (this.#destroysDroppedItems) return;

		const withModifier = event.shiftKey || event.getModifierState("CapsLock");
		if (!withModifier || event.deltaY === 0) return;

		event.preventDefault();
		event.stopPropagation();

		const changed =
			event.deltaY < 0 ? this.#takeOneFromSlot() : this.#placeFromCursor(1) > 0;

		if (changed) CursorStack.commit();
	}

	/** Takes a single item from this slot onto the cursor. */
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

	/** Adds this slot to the active drag once the pointer enters it. */
	#registerSessionSlot(): void {
		const session = ItemSlot.#session;
		if (session === null) return;
		if (session.slots.includes(this)) return;
		session.slots.push(this);
	}

	/**
	 * Moves up to `amount` items from the cursor into this slot.
	 *
	 * Returns how many items were actually placed. Handles empty slots (move or
	 * split) and same-item stacks (merge up to the slot's max stack).
	 */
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

	/** Single-slot left click: place, merge, or swap. */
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

	/** Exchanges the cursor stack with this slot's contents. */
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

		// Touch has no hover-out, so the tooltip a tap opened would stick.
		if (event.pointerType !== "mouse") PlayerHud.hideItemTooltip();

		CursorStack.commit();
	};

	/**
	 * Keeps the carried stack under the finger and registers every slot the
	 * gesture crosses. On touch the pointer is captured by the origin element,
	 * so this hit-test is the only way to know what the finger is over.
	 */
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

	/**
	 * Left release: one slot behaves like a click (place / merge / swap);
	 * several slots split the carried stack as evenly as their capacity allows.
	 */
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

	/** Right release: place exactly one item into every entered slot. */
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

	/**
	 * Returns true when a pointer transition remains inside this slot.
	 */
	#isInternalPointerTransition(relatedTarget: EventTarget | null): boolean {
		return (
			relatedTarget instanceof Node && this.#divItemSlot.contains(relatedTarget)
		);
	}

	/**
	 * Updates the contained item's inventory coordinates.
	 */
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
		div.removeEventListener("wheel", this);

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

		/*
		 * Avoid detaching and reattaching the same Item element. Item is
		 * responsible for updating the presentation inside its own element
		 * when its stack quantity changes.
		 */
		if (div.childNodes.length === 1 && div.firstChild === item.div) {
			return;
		}

		div.replaceChildren(item.div);
	}
}
