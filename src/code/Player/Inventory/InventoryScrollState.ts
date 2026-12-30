const SCROLL_IDLE_MS = 120;
const SCROLL_CLASS = "is-scrolling";

const observedPanes = new Set<HTMLElement>();
const activePanes = new Set<HTMLElement>();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let scrollStartHandler: (() => void) | null = null;
let modifierHeld = false;

function onModifierKey(event: KeyboardEvent): void {
	modifierHeld = event.shiftKey || event.getModifierState("CapsLock");
	if (modifierHeld) endScroll();
}

function onWindowBlur(): void {
	modifierHeld = false;
}

function clearIdleTimer(): void {
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function endScroll(targets?: Iterable<HTMLElement>): void {
	for (const pane of targets ?? activePanes) {
		if (activePanes.delete(pane)) {
			pane.classList.remove(SCROLL_CLASS);
		}
	}

	if (activePanes.size === 0) clearIdleTimer();
}

function scheduleEnd(): void {
	clearIdleTimer();
	idleTimer = setTimeout(() => endScroll(), SCROLL_IDLE_MS);
}

function beginScroll(pane: HTMLElement): void {
	if (modifierHeld || !observedPanes.has(pane)) return;

	if (!activePanes.has(pane)) {
		activePanes.add(pane);
		pane.classList.add(SCROLL_CLASS);
		scrollStartHandler?.();
	}

	scheduleEnd();
}

function onWheel(event: Event): void {
	const pane = event.currentTarget;
	if (pane instanceof HTMLElement) beginScroll(pane);
}

function onScroll(event: Event): void {
	const pane = event.currentTarget;
	if (pane instanceof HTMLElement) beginScroll(pane);
}

export function setInventoryScrollStartHandler(
	handler: (() => void) | null,
): void {
	scrollStartHandler = handler;
}

export class InventoryScrollState {
	public static observe(pane: HTMLElement): () => void {
		if (observedPanes.has(pane)) return () => {};

		if (observedPanes.size === 0) {
			window.addEventListener("keydown", onModifierKey, true);
			window.addEventListener("keyup", onModifierKey, true);
			window.addEventListener("blur", onWindowBlur);
		}

		observedPanes.add(pane);
		pane.addEventListener("wheel", onWheel, { passive: true });
		pane.addEventListener("scroll", onScroll, { passive: true });

		return () => {
			pane.removeEventListener("wheel", onWheel);
			pane.removeEventListener("scroll", onScroll);
			observedPanes.delete(pane);
			endScroll([pane]);

			if (observedPanes.size === 0) {
				window.removeEventListener("keydown", onModifierKey, true);
				window.removeEventListener("keyup", onModifierKey, true);
				window.removeEventListener("blur", onWindowBlur);
				modifierHeld = false;
			}
		};
	}

	public static isActive(): boolean {
		return activePanes.size > 0;
	}

	public static isScrolling(node?: Node | null): boolean {
		if (activePanes.size === 0) return false;
		if (node == null) return true;

		for (const pane of activePanes) {
			if (pane === node || pane.contains(node)) return true;
		}

		return false;
	}
}
