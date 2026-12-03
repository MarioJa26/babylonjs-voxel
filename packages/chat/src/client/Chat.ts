/**
 * Chat — a reusable, transport-agnostic chat widget.
 *
 * It renders a fading message list plus a single-line input, owns input
 * history (arrow-key navigation), and dispatches `!command`s through a
 * pluggable registry. It knows nothing about the game: how messages are
 * delivered and what commands do is supplied by the host via options and the
 * `registerCommand` API.
 *
 * Two usage modes are supported by configuration:
 *
 *   - Singleplayer / local authority (`handleCommands` + `echoLocalMessages`
 *     both true, the defaults): the widget parses commands itself and displays
 *     the messages you type.
 *   - Multiplayer / remote authority (`handleCommands` and
 *     `echoLocalMessages` false): the widget is a thin transport — it forwards
 *     raw text (including `!commands`) through `onSend` and only displays what
 *     the host feeds it via `addMessage` / `addSystem` (e.g. server echoes).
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
	/** Parent the widget is appended into. Defaults to `document.body`. */
	root?: HTMLElement;

	/**
	 * Called with the raw submitted text (player messages in remote mode, or
	 * non-command text). In local mode this is typically a no-op hook.
	 */
	onSend?: (message: string) => void;

	/** Fired when the input is shown (chat opened). */
	onOpen?: () => void;
	/** Fired when the input is hidden (chat closed). */
	onClose?: () => void;
	/** Fired on every open/close with the new state. */
	onToggle?: (open: boolean) => void;

	/**
	 * When true (default) the widget parses `!`/`/`-prefixed submissions and
	 * routes them to the command registry. When false the raw text (commands
	 * included) is passed to `onSend` for a remote host to interpret.
	 */
	handleCommands?: boolean;

	/**
	 * When true (default) a submitted player message is displayed locally. Set
	 * false in remote mode so the host's echo (via `addMessage`) is the single
	 * source of truth and the line is not shown twice.
	 */
	echoLocalMessages?: boolean;

	/** When true, messages are prefixed with a bold `name:` (multiplayer). */
	showNames?: boolean;
	/** Display name used for locally echoed messages (singleplayer). */
	ownName?: string;

	maxMessages?: number;
	maxVisible?: number;
	playerFadeMs?: number;
	systemFadeMs?: number;
	placeholder?: string;
	maxLength?: number;
}

interface ResolvedOptions extends Omit<Required<ChatOptions>, "root"> {
	root: HTMLElement;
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
	playerFadeMs: 10000,
	systemFadeMs: 4000,
	placeholder: "Type a message...",
	maxLength: 256,
};

export class Chat {
	readonly root: HTMLElement;
	readonly messagesEl: HTMLElement;
	readonly input: HTMLInputElement;

	readonly #registry = new CommandRegistry();
	#history = new ChatHistory();
	#options: ResolvedOptions;
	#isOpen = false;
	#buffer: ChatDisplayMessage[] = [];
	/**
	 * Names offered for Tab-completion without a local handler. Used by hosts in
	 * transport mode (multiplayer) where commands are forwarded to the server
	 * rather than dispatched locally — the names are still worth completing.
	 */
	#completionNames = new Set<string>();
	/**
	 * The in-progress Tab-completion run. Holds the candidate list from the first
	 * Tab so that repeated Tab presses cycle through ALL matches of the original
	 * prefix, instead of re-narrowing (which would lock onto the first result).
	 * Reset whenever the user edits the input.
	 */
	#completionRun: { candidates: string[]; index: number } | null = null;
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
		this.input.className = "b102chat-input hidden";
		this.input.placeholder = this.#options.placeholder;
		this.input.maxLength = this.#options.maxLength;
		this.input.addEventListener("keydown", this.#onKeydown);
		// Any edit to the input invalidates the in-progress completion run so a
		// newly typed prefix restarts the candidate list from scratch.
		this.input.addEventListener("input", () => {
			this.#completionRun = null;
		});
		this.input.addEventListener("blur", () => this.close());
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

	/**
	 * Offer a name for Tab-completion without a local handler.
	 *
	 * Useful in transport mode (multiplayer), where the command set is really
	 * the server's — the client forwards the text, so there is no local handler
	 * to register, but the name is still worth completing for the player.
	 */
	addCompletionName(name: string): void {
		this.#completionNames.add(name.toLowerCase());
	}

	/** All command names that can currently be Tab-completed. */
	completionNames(): string[] {
		const names = new Set(this.#registry.names());
		for (const n of this.#completionNames) names.add(n);
		return [...names];
	}

	/**
	 * Dispatch a raw command string (without the leading `!`/`/`).
	 * Returns `true` if a registered command handled it.
	 */
	dispatchCommand(raw: string): boolean {
		return this.#registry.dispatch(raw, (text) => this.addSystem(text));
	}

	// ── Messages ────────────────────────────────────────────────────────────

	/**
	 * Append a message. When `name` is provided and `showNames` is enabled it
	 * is rendered as a bold `name:` prefix; otherwise only the text shows.
	 */
	addMessage(
		text: string,
		type: ChatDisplayMessage["type"] = "player",
		name?: string,
	): void {
		const msg: ChatDisplayMessage = { text, type, name };
		this.#buffer.push(msg);
		if (this.#buffer.length > this.#options.maxMessages) {
			this.#buffer.shift();
		}

		const el = this.#renderMessage(msg);
		this.#scheduleFade(el, type);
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
		this.#options.onOpen();
		this.#options.onToggle(true);
		this.#renderHistory();
		this.input.classList.remove("hidden");
		this.input.value = "";
		this.#history.reset();
		this.input.focus();
	}

	close(): void {
		if (!this.#isOpen) return;
		this.#isOpen = false;
		this.#options.onClose();
		this.#options.onToggle(false);
		this.input.classList.add("hidden");
		this.input.blur();
		// Re-apply fade timers so history rendered while typing fades out on
		// the same schedule as live messages.
		for (const el of Array.from(this.messagesEl.children) as HTMLElement[]) {
			const type = el.classList.contains("b102chat-message--system")
				? "system"
				: "player";
			this.#scheduleFade(el, type);
		}
	}

	toggle(): void {
		if (this.#isOpen) this.close();
		else this.open();
	}

	// ── Teardown ────────────────────────────────────────────────────────────

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.input.removeEventListener("keydown", this.#onKeydown);
		this.root.remove();
	}

	// ── Internals ───────────────────────────────────────────────────────────

	readonly #onKeydown = (e: KeyboardEvent): void => {
		e.stopPropagation();
		if (e.key === "Enter") {
			this.#submit();
		} else if (e.key === "Escape") {
			this.close();
		} else if (e.key === "Tab") {
			this.#tabComplete(e);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			const prev = this.#history.previous();
			if (prev !== null) this.input.value = prev;
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			const next = this.#history.next();
			this.input.value = next ?? "";
		}
	};

	/**
	 * Tab completes the current `!`/`/` command prefix against the registered
	 * commands. On the first Tab it fills in the shortest match (or the full
	 * match if unambiguous) and remembers the candidate list; further Tabs
	 * cycle through every match of that original prefix. Editing the input
	 * starts a fresh run.
	 */
	#tabComplete(e: KeyboardEvent): void {
		const value = this.input.value;
		const prefix = value[0];
		// Only complete when actually typing a command.
		if (prefix !== "!" && prefix !== "/") return;

		// The token after the prefix, up to the first space (or end of input).
		const rest = value.slice(1);
		const space = rest.search(/\s/);
		const currentToken = (space === -1 ? rest : rest.slice(0, space)).toLowerCase();

		e.preventDefault(); // never move focus out of the input

		// If a run is in progress, make sure the prefix hasn't changed; if it has,
		// the `input` event already reset the run, so this is just a guard.
		if (!this.#completionRun) {
			const candidates = this.#completionMatches(currentToken);
			if (candidates.length === 0) return;
			this.#completionRun = { candidates, index: -1 };
		}

		const { candidates } = this.#completionRun;
		// Advance (or with Shift, go back) to the next candidate, wrapping
		// around the ends.
		const step = e.shiftKey ? -1 : 1;
		this.#completionRun.index =
			((this.#completionRun.index + step) % candidates.length +
				candidates.length) %
			candidates.length;
		const chosen = candidates[this.#completionRun.index];

		// Rebuild the input: prefix + completed token + anything after it
		// (e.g. a trailing space or already-typed arguments).
		const afterToken = space === -1 ? "" : value.slice(1 + space);
		this.input.value = `${prefix}${chosen}${afterToken}`;

		// Keep the cursor at the end of the completed token (right before any
		// trailing text), so the player can keep typing arguments.
		const caret = 1 + chosen.length;
		this.input.setSelectionRange(caret, caret);
	}

	/** Command names that start with `token` (empty token → all names). */
	#completionMatches(token: string): string[] {
		const all = this.completionNames();
		if (token === "") return all;
		return all.filter((name) => name.startsWith(token)).sort();
	}

	#submit(): void {
		const text = this.input.value.trim();
		if (!text) {
			this.close();
			return;
		}

		this.#history.add(text);
		this.input.value = "";

		if (this.#options.handleCommands && (text[0] === "!" || text[0] === "/")) {
			const raw = text.slice(1).trim();
			if (!this.#registry.dispatch(raw, (t) => this.addSystem(t))) {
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

	#renderMessage(msg: ChatDisplayMessage): HTMLElement {
		const el = document.createElement("div");
		el.classList.add("b102chat-message", `b102chat-message--${msg.type}`);

		if (this.#options.showNames && msg.name) {
			const nameEl = document.createElement("span");
			nameEl.className = "b102chat-name";
			nameEl.textContent = `${msg.name}:`;
			el.appendChild(nameEl);
			el.appendChild(document.createTextNode(" "));
		}
		el.appendChild(document.createTextNode(msg.text));

		this.messagesEl.appendChild(el);
		return el;
	}

	#scheduleFade(el: HTMLElement, type?: ChatDisplayMessage["type"]): void {
		if (this.#disposed) return;
		const delay =
			type === "system"
				? this.#options.systemFadeMs
				: this.#options.playerFadeMs;
		window.setTimeout(() => {
			el.classList.add("b102chat-message--fade");
			window.setTimeout(() => {
				if (el.parentNode) el.parentNode.removeChild(el);
			}, 1000);
		}, delay);
	}

	#trimVisible(): void {
		while (this.messagesEl.children.length > this.#options.maxMessages) {
			this.messagesEl.removeChild(this.messagesEl.firstChild!);
		}
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}

	#renderHistory(): void {
		// Re-render the recent buffer so it is visible while typing.
		this.messagesEl.innerHTML = "";
		const start = Math.max(0, this.#buffer.length - this.#options.maxVisible);
		for (let i = start; i < this.#buffer.length; i++) {
			this.#renderMessage(this.#buffer[i]);
		}
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}
}
