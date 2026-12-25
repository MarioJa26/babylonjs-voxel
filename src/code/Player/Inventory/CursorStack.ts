import type { Item } from "./Item";

class CursorStackState {
	#item: Item | null = null;
	#overlay: HTMLDivElement | null = null;
	#listening = false;
	#x = 0;
	#y = 0;

	public onChange: (() => void) | null = null;

	public get item(): Item | null {
		return this.#item;
	}

	public set item(value: Item | null) {
		if (value === this.#item) {
			this.#render();
			return;
		}

		this.#item = value;
		this.#render();
	}

	public commit(): void {
		this.#render();
		this.onChange?.();
	}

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
