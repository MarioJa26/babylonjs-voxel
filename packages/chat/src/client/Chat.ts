/**
 * Chat — a reusable, transport-agnostic chat widget.
 */

import "./chat.css";
import type { ChatDisplayMessage } from "../protocol/messages";
import {
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "../shared/CommandRegistry";
import { ChatHistory } from "./ChatHistory";

export interface ChatOptions {
	root?: HTMLElement;
	onSend?: (message: string) => void;
	onOpen?: () => void;
	onClose?: () => void;
	onToggle?: (open: boolean) => void;
	handleCommands?: boolean;
	echoLocalMessages?: boolean;
	showNames?: boolean;
	ownName?: string;
	maxMessages?: number;
	maxVisible?: number;
	playerFadeMs?: number;
	systemFadeMs?: number;
	placeholder?: string;
	maxLength?: number;
	/**
	 * When true, each displayed line is prefixed with a timestamp. Off by
	 * default so the widget stays quiet for hosts that don't want them. When a
	 * host enables this, lines are stamped with `Date.now()` at the moment they
	 * are added (received) unless a message carries its own explicit timestamp.
	 */
	showTimestamps?: boolean;
	/**
	 * Formats a timestamp (epoch ms) into the text shown before a line. The
	 * widget wraps the result in `[ ... ]` automatically. Defaults to a 24-hour
	 * `HH:MM:SS` clock; override for locales / 12-hour formats.
	 */
	timestampFormat?: (timestamp: number) => string;
}

/** Default timestamp text: 24-hour `HH:MM:SS`. */
export function formatChatTimestamp(timestamp: number): string {
	const d = new Date(timestamp);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface ResolvedOptions extends Omit<Required<ChatOptions>, "root"> {
	root: HTMLElement;
}

interface CompletionRun {
	candidates: string[];
	index: number;
	suffix: string;
}

const DEFAULTS: Omit<ResolvedOptions, "root"> = {
	onSend: () => {},
	onOpen: () => {},
	onClose: () => {},
	onToggle: () => {},
	handleCommands: true,
	echoLocalMessages: true,
	showNames: false,
	ownName: "",
	maxMessages: 100,
	maxVisible: 30,
	playerFadeMs: 10_000,
	systemFadeMs: 4_000,
	placeholder: "Type a message...",
	maxLength: 256,
	showTimestamps: false,
	timestampFormat: formatChatTimestamp,
};

const MESSAGE_CLASS = "b102chat-message";
const FADE_CLASS = "b102chat-message--fade";
const SYSTEM_CLASS = "b102chat-message--system";
const HIDDEN_CLASS = "hidden";
const FADE_TRANSITION_MS = 1_000;

export class Chat {
	readonly root: HTMLElement;
	readonly messagesEl: HTMLElement;
	readonly input: HTMLInputElement;

	readonly #registry = new CommandRegistry();
	readonly #history = new ChatHistory();
	readonly #completionNames = new Set<string>();

	/*
	 * Each rendered element owns at most one fade-delay timer and one removal
	 * timer. WeakMaps do not retain detached elements.
	 */
	readonly #fadeTimers = new WeakMap<HTMLElement, number>();
	readonly #removeTimers = new WeakMap<HTMLElement, number>();

	#options: ResolvedOptions;
	#isOpen = false;
	#buffer: ChatDisplayMessage[] = [];
	#completionRun: CompletionRun | null = null;
	#disposed = false;

	constructor(options: ChatOptions = {}) {
		this.#options = {
			...DEFAULTS,
			...options,
			root: options.root ?? document.body,
		};

		this.root = document.createElement("div");
		this.root.className = "b102chat-root";

		this.messagesEl = document.createElement("div");
		this.messagesEl.className = "b102chat-messages";
		this.root.appendChild(this.messagesEl);

		this.input = document.createElement("input");
		this.input.type = "text";
		this.input.className = `b102chat-input ${HIDDEN_CLASS}`;
		this.input.placeholder = this.#options.placeholder;
		this.input.maxLength = this.#options.maxLength;
		this.input.addEventListener("keydown", this.#onKeydown);
		this.input.addEventListener("input", this.#onInput);
		this.input.addEventListener("blur", this.#onBlur);

		this.root.appendChild(this.input);
		this.#options.root.appendChild(this.root);
	}

	// ── Commands ────────────────────────────────────────────────────────────

	registerCommand(
		name: string,
		handler: ChatCommandHandler,
		help?: string,
	): void {
		this.#registry.register(name, handler, help);
	}

	registerAlias(alias: string, primary: string): void {
		this.#registry.registerAlias(alias, primary);
	}

	hasCommand(name: string): boolean {
		return this.#registry.has(name);
	}

	addCompletionName(name: string): void {
		const normalized = name.trim().toLowerCase();
		if (normalized) {
			this.#completionNames.add(normalized);
		}
	}

	completionNames(): string[] {
		const names = new Set<string>();

		for (const name of this.#registry.names()) {
			names.add(name.toLowerCase());
		}

		for (const name of this.#completionNames) {
			names.add(name);
		}

		return Array.from(names);
	}

	dispatchCommand(raw: string): boolean {
		return this.#registry.dispatch(raw, this.#emitSystem);
	}

	// ── Messages ────────────────────────────────────────────────────────────

	/**
	 * Append a message.
	 *
	 * @param timestamp optional epoch-ms time to stamp the line with. When
	 *   omitted, the widget stamps it with `Date.now()` at add time (only used
	 *   when `showTimestamps` is enabled). Stamping happens here — not at render
	 *   time — so a line keeps the time it was received even if its history is
	 *   re-rendered when the chat is opened.
	 */
	addMessage(
		text: string,
		type: ChatDisplayMessage["type"] = "player",
		name?: string,
		timestamp?: number,
	): void {
		if (this.#disposed) return;

		const message: ChatDisplayMessage = {
			text,
			type,
			name,
			timestamp:
				timestamp ?? (this.#options.showTimestamps ? Date.now() : undefined),
		};
		this.#buffer.push(message);

		const overflow = this.#buffer.length - this.#options.maxMessages;
		if (overflow > 0) {
			this.#buffer.splice(0, overflow);
		}

		const element = this.#renderMessage(message);

		/*
		 * Messages remain visible while the input is open. Closing the chat
		 * starts a fresh fade period for all currently displayed messages.
		 */
		if (!this.#isOpen) {
			this.#scheduleFade(element, type);
		}

		this.#trimVisible();
	}

	addSystem(text: string): void {
		this.addMessage(text, "system");
	}

	addCommand(text: string): void {
		this.addMessage(text, "command");
	}

	// ── Open / close ────────────────────────────────────────────────────────

	get isOpen(): boolean {
		return this.#isOpen;
	}

	open(): void {
		if (this.#isOpen || this.#disposed) return;

		this.#isOpen = true;
		this.#completionRun = null;

		this.#options.onOpen();
		this.#options.onToggle(true);

		/*
		 * Clear timers before rebuilding. Otherwise detached elements remain
		 * referenced until their old timeout callbacks execute.
		 */
		this.#clearRenderedMessages();
		this.#renderHistory();

		this.input.classList.remove(HIDDEN_CLASS);
		this.input.value = "";
		this.#history.reset();
		this.input.focus();
	}

	close(): void {
		if (!this.#isOpen || this.#disposed) return;

		this.#isOpen = false;
		this.#completionRun = null;

		this.input.classList.add(HIDDEN_CLASS);

		/*
		 * Blur after changing state. The blur handler calls close(), but the
		 * state guard makes that call a no-op.
		 */
		this.input.blur();

		this.#options.onClose();
		this.#options.onToggle(false);

		for (const child of this.messagesEl.children) {
			const element = child as HTMLElement;
			const type: ChatDisplayMessage["type"] =
				element.dataset.chatType === "system"
					? "system"
					: element.dataset.chatType === "command"
						? "command"
						: "player";

			this.#scheduleFade(element, type);
		}
	}

	toggle(): void {
		if (this.#isOpen) {
			this.close();
		} else {
			this.open();
		}
	}

	// ── Teardown ────────────────────────────────────────────────────────────

	dispose(): void {
		if (this.#disposed) return;

		this.#disposed = true;
		this.#isOpen = false;
		this.#completionRun = null;

		this.input.removeEventListener("keydown", this.#onKeydown);
		this.input.removeEventListener("input", this.#onInput);
		this.input.removeEventListener("blur", this.#onBlur);

		/*
		 * Cancel timers before removing the tree. This prevents callbacks from
		 * retaining and mutating detached DOM elements.
		 */
		this.#clearRenderedMessages();
		this.root.remove();
		this.#buffer.length = 0;
		this.#completionNames.clear();
	}

	// ── Event handlers ──────────────────────────────────────────────────────

	readonly #emitSystem = (text: string): void => {
		this.addSystem(text);
	};

	readonly #onInput = (): void => {
		this.#completionRun = null;
	};

	readonly #onBlur = (): void => {
		this.close();
	};

	readonly #onKeydown = (event: KeyboardEvent): void => {
		event.stopPropagation();

		switch (event.key) {
			case "Enter":
				event.preventDefault();
				this.#submit();
				break;

			case "Escape":
				event.preventDefault();
				this.close();
				break;

			case "Tab":
				this.#tabComplete(event);
				break;

			case "ArrowUp": {
				event.preventDefault();
				this.#completionRun = null;

				const previous = this.#history.previous();
				if (previous !== null) {
					this.input.value = previous;
					this.#moveCaretToEnd();
				}
				break;
			}

			case "ArrowDown": {
				event.preventDefault();
				this.#completionRun = null;

				this.input.value = this.#history.next() ?? "";
				this.#moveCaretToEnd();
				break;
			}
		}
	};

	// ── Completion ──────────────────────────────────────────────────────────

	#tabComplete(event: KeyboardEvent): void {
		const value = this.input.value;
		const commandPrefix = value.charAt(0);

		if (commandPrefix !== "!" && commandPrefix !== "/") {
			return;
		}

		event.preventDefault();

		if (!this.#completionRun) {
			const rest = value.slice(1);
			const whitespaceIndex = rest.search(/\s/);
			const token = whitespaceIndex < 0 ? rest : rest.slice(0, whitespaceIndex);
			const candidates = this.#completionMatches(token.toLowerCase());

			if (candidates.length === 0) {
				return;
			}

			this.#completionRun = {
				candidates,
				index: event.shiftKey ? 0 : -1,
				suffix: whitespaceIndex < 0 ? "" : rest.slice(whitespaceIndex),
			};
		}

		const run = this.#completionRun;
		const count = run.candidates.length;
		const step = event.shiftKey ? -1 : 1;

		run.index = (run.index + step + count) % count;

		const chosen = run.candidates[run.index];
		this.input.value = commandPrefix + chosen + run.suffix;

		const caret = 1 + chosen.length;
		this.input.setSelectionRange(caret, caret);
	}

	#completionMatches(token: string): string[] {
		const matches: string[] = [];
		const seen = new Set<string>();

		for (const name of this.#registry.names()) {
			const normalized = name.toLowerCase();

			if (
				!seen.has(normalized) &&
				(token === "" || normalized.startsWith(token))
			) {
				seen.add(normalized);
				matches.push(normalized);
			}
		}

		for (const name of this.#completionNames) {
			if (!seen.has(name) && (token === "" || name.startsWith(token))) {
				seen.add(name);
				matches.push(name);
			}
		}

		matches.sort();
		return matches;
	}

	// ── Submission ──────────────────────────────────────────────────────────

	#submit(): void {
		const text = this.input.value.trim();

		if (!text) {
			this.close();
			return;
		}

		this.#history.add(text);
		this.input.value = "";
		this.#completionRun = null;

		const isCommand =
			text.charCodeAt(0) === 33 || // !
			text.charCodeAt(0) === 47; // /

		if (this.#options.handleCommands && isCommand) {
			const raw = text.slice(1).trim();

			if (!this.#registry.dispatch(raw, this.#emitSystem)) {
				const { name } = parseCommand(raw);
				this.addSystem(`Unknown command: ${name}`);
			}
		} else {
			if (this.#options.echoLocalMessages) {
				this.addMessage(text, "player", this.#options.ownName || undefined);
			}

			this.#options.onSend(text);
		}

		this.close();
	}

	// ── Rendering ───────────────────────────────────────────────────────────

	/**
	 * Build the DOM content for a single line: an optional `[HH:MM:SS]`
	 * timestamp prefix (when enabled and present), an optional bold `name:`
	 * prefix (when enabled and present), then the text. Shared by both the
	 * live-render and history-render paths.
	 */
	#buildMessageContent(message: ChatDisplayMessage): Node[] {
		const nodes: Node[] = [];

		if (this.#options.showTimestamps && message.timestamp !== undefined) {
			const timeElement = document.createElement("span");
			timeElement.className = "b102chat-time";
			timeElement.textContent = `[${this.#options.timestampFormat(message.timestamp)}]`;
			nodes.push(timeElement, document.createTextNode(" "));
		}

		if (this.#options.showNames && message.name) {
			const nameElement = document.createElement("span");
			nameElement.className = "b102chat-name";
			nameElement.textContent = `${message.name}:`;
			nodes.push(nameElement, document.createTextNode(" "));
		}

		nodes.push(document.createTextNode(message.text));
		return nodes;
	}

	#renderMessage(message: ChatDisplayMessage): HTMLElement {
		const element = document.createElement("div");
		element.className = `${MESSAGE_CLASS} ${MESSAGE_CLASS}--${message.type}`;
		element.dataset.chatType = message.type;
		element.append(...this.#buildMessageContent(message));

		this.messagesEl.appendChild(element);
		return element;
	}

	#renderHistory(): void {
		const start = Math.max(0, this.#buffer.length - this.#options.maxVisible);

		/*
		 * Build off-DOM and append once to reduce style recalculation and
		 * layout work when opening a chat with many buffered messages.
		 */
		const fragment = document.createDocumentFragment();

		for (let index = start; index < this.#buffer.length; index++) {
			const message = this.#buffer[index];
			const element = document.createElement("div");

			element.className = `${MESSAGE_CLASS} ${MESSAGE_CLASS}--${message.type}`;
			element.dataset.chatType = message.type;
			element.append(...this.#buildMessageContent(message));

			fragment.appendChild(element);
		}

		this.messagesEl.appendChild(fragment);
		this.#scrollToBottom();
	}

	#trimVisible(): void {
		const limit = this.#isOpen
			? this.#options.maxVisible
			: this.#options.maxMessages;

		while (this.messagesEl.childElementCount > limit) {
			const first = this.messagesEl.firstElementChild as HTMLElement | null;
			if (!first) break;

			this.#cancelFade(first);
			first.remove();
		}

		this.#scrollToBottom();
	}

	#scrollToBottom(): void {
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}

	#moveCaretToEnd(): void {
		const end = this.input.value.length;
		this.input.setSelectionRange(end, end);
	}

	// ── Fade lifecycle ──────────────────────────────────────────────────────

	#scheduleFade(
		element: HTMLElement,
		type: ChatDisplayMessage["type"] = "player",
	): void {
		if (this.#disposed || !element.isConnected) return;

		this.#cancelFade(element);
		element.classList.remove(FADE_CLASS);

		const delay =
			type === "system"
				? this.#options.systemFadeMs
				: this.#options.playerFadeMs;

		const fadeTimer = window.setTimeout(
			() => {
				this.#fadeTimers.delete(element);

				if (this.#disposed || this.#isOpen || !element.isConnected) {
					return;
				}

				element.classList.add(FADE_CLASS);

				const removeTimer = window.setTimeout(() => {
					this.#removeTimers.delete(element);

					if (!this.#isOpen) {
						element.remove();
					}
				}, FADE_TRANSITION_MS);

				this.#removeTimers.set(element, removeTimer);
			},
			Math.max(0, delay),
		);

		this.#fadeTimers.set(element, fadeTimer);
	}

	#cancelFade(element: HTMLElement): void {
		const fadeTimer = this.#fadeTimers.get(element);
		if (fadeTimer !== undefined) {
			window.clearTimeout(fadeTimer);
			this.#fadeTimers.delete(element);
		}

		const removeTimer = this.#removeTimers.get(element);
		if (removeTimer !== undefined) {
			window.clearTimeout(removeTimer);
			this.#removeTimers.delete(element);
		}

		element.classList.remove(FADE_CLASS);
	}

	#clearRenderedMessages(): void {
		for (const child of this.messagesEl.children) {
			this.#cancelFade(child as HTMLElement);
		}

		this.messagesEl.replaceChildren();
	}
}
