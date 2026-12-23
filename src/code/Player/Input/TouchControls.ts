import type { IControls } from "@/code/Interface/IControls";
import type { PlayerCamera } from "@/code/Player/Camera/PlayerCamera";
import type { WalkingControls } from "./Controls/WalkingControls";
import "./TouchControls.css";

type KeyEventHandler = (key: string, isKeyDown: boolean) => void;

/** Fraction of the stick radius that starts moving. */
const JOYSTICK_DEADZONE = 0.3;
/** Knob travel as a fraction of the stick radius. */
const JOYSTICK_KNOB_TRAVEL = 0.45;

/**
 * Rudimentary on-screen controls for phones/tablets:
 *
 * - left thumb stick → walk (w/a/s/d key events)
 * - drag anywhere on the canvas → look
 * - buttons → jump, mine (hold), use, inventory, pause
 *
 * It feeds the exact same event paths as the desktop input (key events plus
 * WalkingControls button events), so UI state, item use and multiplayer keep
 * working unchanged.
 */
export class TouchControls {
	#canvas: HTMLCanvasElement;
	#playerCamera: PlayerCamera;
	#onKeyEvent: KeyEventHandler;
	#getKeyboardControls: () => IControls<unknown>;
	#onPauseRequested: () => void;

	#root: HTMLDivElement;
	#joystick: HTMLDivElement;
	#joystickKnob: HTMLDivElement;

	// Movement stick state
	#joystickPointerId: number | null = null;
	#joystickKeys = new Set<string>();

	// Look-drag state
	#lookPointerId: number | null = null;
	#lookLastX = 0;
	#lookLastY = 0;

	#disposers: Array<() => void> = [];

	constructor(
		canvas: HTMLCanvasElement,
		playerCamera: PlayerCamera,
		onKeyEvent: KeyEventHandler,
		getKeyboardControls: () => IControls<unknown>,
		onPauseRequested: () => void,
	) {
		this.#canvas = canvas;
		this.#playerCamera = playerCamera;
		this.#onKeyEvent = onKeyEvent;
		this.#getKeyboardControls = getKeyboardControls;
		this.#onPauseRequested = onPauseRequested;

		this.#root = document.createElement("div");
		this.#root.className = "touch-controls";

		this.#joystick = document.createElement("div");
		this.#joystick.className = "touch-joystick";
		this.#joystickKnob = document.createElement("div");
		this.#joystickKnob.className = "touch-joystick-knob";
		this.#joystick.appendChild(this.#joystickKnob);
		this.#root.appendChild(this.#joystick);

		const buttons = document.createElement("div");
		buttons.className = "touch-buttons";
		buttons.appendChild(
			this.#makeHoldButton("Jump", "touch-btn-jump", (down) =>
				this.#onKeyEvent(" ", down),
			),
		);
		buttons.appendChild(
			this.#makeHoldButton("Mine", "", (down) =>
				this.#walkingButton(0, down),
			),
		);
		buttons.appendChild(
			this.#makeHoldButton("Use", "", (down) =>
				this.#walkingButton(2, down),
			),
		);
		buttons.appendChild(
			this.#makeHoldButton("Inv", "", (down) => {
				// toggleInventory() runs on key release, like the keyboard.
				this.#onKeyEvent("tab", down);
			}),
		);
		this.#root.appendChild(buttons);

		const pause = document.createElement("button");
		pause.type = "button";
		pause.className = "touch-btn touch-btn-pause";
		pause.innerText = "II";
		pause.title = "Pause";
		this.#on<PointerEvent>(pause, "pointerdown", (event) => {
			event.preventDefault();
			this.#onPauseRequested();
		});
		this.#root.appendChild(pause);

		// iPhone Safari has no element Fullscreen API (fullscreenEnabled is
		// false): the button is omitted and "Add to Home Screen" is the way
		// to lose the browser UI there.
		if (document.fullscreenEnabled) {
			const fullscreen = document.createElement("button");
			fullscreen.type = "button";
			fullscreen.className = "touch-btn touch-btn-fullscreen";
			fullscreen.innerText = "Full";
			fullscreen.title = "Toggle fullscreen";
			this.#on<PointerEvent>(fullscreen, "pointerdown", (event) => {
				event.preventDefault();
				void this.#toggleFullscreen();
			});
			this.#on<Event>(document, "fullscreenchange", () => {
				fullscreen.classList.toggle(
					"pressed",
					Boolean(document.fullscreenElement),
				);
			});
			this.#root.appendChild(fullscreen);
		}

		this.#bindJoystick();
		this.#bindLook();

		document.body.appendChild(this.#root);
		document.body.classList.add("touch-mode");
	}

	dispose(): void {
		for (const dispose of this.#disposers) dispose();
		this.#disposers = [];
		this.#setJoystickKeys(new Set());
		this.#root.remove();
		document.body.classList.remove("touch-mode");
	}

	// ─── Movement stick ──────────────────────────────────────

	#bindJoystick(): void {
		this.#on<PointerEvent>(this.#joystick, "pointerdown", (event) => {
			if (this.#joystickPointerId !== null) return;
			event.preventDefault();
			this.#joystickPointerId = event.pointerId;
			this.#joystick.setPointerCapture(event.pointerId);
			this.#updateJoystick(event);
		});
		this.#on<PointerEvent>(this.#joystick, "pointermove", (event) => {
			if (event.pointerId !== this.#joystickPointerId) return;
			this.#updateJoystick(event);
		});
		const release = (event: PointerEvent) => {
			if (event.pointerId !== this.#joystickPointerId) return;
			this.#joystickPointerId = null;
			this.#joystickKnob.style.transform = "";
			this.#setJoystickKeys(new Set());
		};
		this.#on<PointerEvent>(this.#joystick, "pointerup", release);
		this.#on<PointerEvent>(this.#joystick, "pointercancel", release);
	}

	#updateJoystick(event: PointerEvent): void {
		const rect = this.#joystick.getBoundingClientRect();
		const radius = rect.width / 2;
		let dx = (event.clientX - (rect.left + radius)) / radius;
		let dy = (event.clientY - (rect.top + radius)) / radius;

		const length = Math.hypot(dx, dy);
		if (length > 1) {
			dx /= length;
			dy /= length;
		}

		this.#joystickKnob.style.transform = `translate(${dx * radius * JOYSTICK_KNOB_TRAVEL}px, ${dy * radius * JOYSTICK_KNOB_TRAVEL}px)`;

		const next = new Set<string>();
		if (dy < -JOYSTICK_DEADZONE) next.add("w");
		if (dy > JOYSTICK_DEADZONE) next.add("s");
		if (dx < -JOYSTICK_DEADZONE) next.add("a");
		if (dx > JOYSTICK_DEADZONE) next.add("d");
		this.#setJoystickKeys(next);
	}

	/** Diff the held direction keys and forward the changes as key events. */
	#setJoystickKeys(next: Set<string>): void {
		for (const key of this.#joystickKeys) {
			if (!next.has(key)) this.#onKeyEvent(key, false);
		}
		for (const key of next) {
			if (!this.#joystickKeys.has(key)) this.#onKeyEvent(key, true);
		}
		this.#joystickKeys = next;
	}

	// ─── Look drag ──────────────────────────────────────────

	#bindLook(): void {
		this.#on<PointerEvent>(this.#canvas, "pointerdown", (event) => {
			if (event.pointerType === "mouse") return;
			if (this.#lookPointerId !== null) return;
			this.#lookPointerId = event.pointerId;
			this.#lookLastX = event.clientX;
			this.#lookLastY = event.clientY;
			this.#canvas.setPointerCapture(event.pointerId);
		});
		this.#on<PointerEvent>(this.#canvas, "pointermove", (event) => {
			if (event.pointerId !== this.#lookPointerId) return;
			this.#playerCamera.handleMouseMovement(
				event.clientX - this.#lookLastX,
				event.clientY - this.#lookLastY,
			);
			this.#lookLastX = event.clientX;
			this.#lookLastY = event.clientY;
		});
		const release = (event: PointerEvent) => {
			if (event.pointerId === this.#lookPointerId) this.#lookPointerId = null;
		};
		this.#on<PointerEvent>(this.#canvas, "pointerup", release);
		this.#on<PointerEvent>(this.#canvas, "pointercancel", release);
	}

	// ─── Helpers ────────────────────────────────────────────

	/** Fullscreen hides the browser chrome on phones. */
	async #toggleFullscreen(): Promise<void> {
		try {
			if (document.fullscreenElement) {
				await document.exitFullscreen();
			} else {
				await document.documentElement.requestFullscreen();
			}
		} catch {
			// Refused (no user gesture / unsupported) - nothing to do.
		}
	}

	/** Forward a primary/secondary action to the walking controls. */
	#walkingButton(button: number, down: boolean): void {
		const controls = this.#getKeyboardControls();
		if (controls.controlType !== "walking") return;
		(controls as WalkingControls).handleButtonEvent(button, down);
	}

	#makeHoldButton(
		label: string,
		extraClass: string,
		onChange: (down: boolean) => void,
	): HTMLButtonElement {
		const button = document.createElement("button");
		button.type = "button";
		button.className = `touch-btn ${extraClass}`.trim();
		button.innerText = label;

		this.#on<PointerEvent>(button, "pointerdown", (event) => {
			event.preventDefault();
			button.setPointerCapture(event.pointerId);
			button.classList.add("pressed");
			onChange(true);
		});
		const release = () => {
			if (!button.classList.contains("pressed")) return;
			button.classList.remove("pressed");
			onChange(false);
		};
		this.#on<PointerEvent>(button, "pointerup", release);
		this.#on<PointerEvent>(button, "pointercancel", release);

		return button;
	}

	#on<T extends Event>(
		target: EventTarget,
		type: string,
		handler: (event: T) => void,
		options?: AddEventListenerOptions,
	): void {
		target.addEventListener(type, handler as EventListener, options);
		this.#disposers.push(() =>
			target.removeEventListener(type, handler as EventListener, options),
		);
	}
}
