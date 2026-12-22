import type { Item } from "./Item";

/**
 * The stack the player is currently carrying on the mouse pointer.
 *
 * This is the equivalent of Minecraft's "carried item": left-clicking a slot
 * picks a stack up here, right-clicking picks up half, and clicking another
 * slot puts it back down. The stack is rendered in a fixed overlay that follows
 * the pointer, so it is never part of any container's DOM tree.
 */
class CursorStackState {
	#item: Item | null = null;
	#overlay: HTMLDivElement | null = null;
	#listening = false;
	#x = 0;
	#y = 0;

	/**
	 * Called whenever the carried stack changes (including in-place stack
	 * size updates). PlayerInventory uses this to publish its change event.
	 */
	public onChange: (() => void) | null = null;

	public get item(): Item | null {
		return this.#item;
	}

	public set item(value: Item | null) {
		if (value === this.#item) {
			this.#render();
			return;
		}

		// Deliberately no onChange here: a cursor move touches both the source
		// and the destination slot, and subscribers must never observe the
		// half-applied state. Sessions publish once through commit().
		this.#item = value;
		this.#render();
	}

	/** Re-render and publish after the carried stack was mutated in place. */
	public commit(): void {
		this.#render();
		this.onChange?.();
	}

	/** Remember the latest pointer position so a picked-up stack appears there. */
	public trackPointer(x: number, y: number): void {
		this.#x = x;
		this.#y = y;
		this.#applyPosition();
	}

	#ensureOverlay(): HTMLDivElement {
		if (this.#overlay !== null) return this.#overlay;

		const overlay = document.createElement("div");
		overlay.className = "inventory-cursor";
		overlay.style.display = "none";
		document.body.appendChild(overlay);

		this.#overlay = overlay;

		if (!this.#listening) {
			this.#listening = true;
			window.addEventListener("mousemove", this.#onMouseMove, true);
		}

		return overlay;
	}

	#onMouseMove = (event: MouseEvent): void => {
		this.#x = event.clientX;
		this.#y = event.clientY;

		if (this.#item !== null) {
			this.#applyPosition();
		}
	};

	#applyPosition(): void {
		const overlay = this.#overlay;
		if (overlay === null) return;

		// The second translate centres the slot-sized overlay on the pointer.
		overlay.style.transform = `translate3d(${this.#x}px, ${this.#y}px, 0) translate(-50%, -50%)`;
	}

	#render(): void {
		const overlay = this.#ensureOverlay();
		const item = this.#item;

		if (item === null) {
			overlay.style.display = "none";
			overlay.replaceChildren();
			return;
		}

		overlay.style.display = "";
		if (overlay.firstChild !== item.div) {
			overlay.replaceChildren(item.div);
		}
		this.#applyPosition();
	}
}

export const CursorStack = new CursorStackState();
