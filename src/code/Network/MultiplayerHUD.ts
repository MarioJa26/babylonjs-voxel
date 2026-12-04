/**
 * MultiplayerHUD — overlay showing connection status, player count, and chat.
 *
 * The status bar and player list are game-specific and stay here. The chat is
 * the reusable `@b102/chat` widget, used as a thin transport:
 *
 *   - `handleCommands: false` — this game's MP commands are partly local and
 *     partly server-authoritative, so the host (NetworkManager.sendChat) is the
 *     one that interprets them. The widget only forwards raw text and displays
 *     whatever the host feeds it.
 *   - `echoLocalMessages: false` — the server relays a player's message back to
 *     everyone else, and the client echoes the sender's own line, so the widget
 *     must not also render the typed line locally (that would double-echo).
 *   - `showNames: true` — messages show a bold `name:` prefix.
 */
import "@/style/MultiplayerHUD.css";
import { Chat } from "@b102/chat/client";

export class MultiplayerHUD {
	private container: HTMLElement;
	private statusEl: HTMLElement;
	private playerCountEl: HTMLElement;
	private playerListEl: HTMLElement;
	private chat: Chat;
	private _lastNamesKey = "";

	constructor(
		private onSendChat: (message: string) => void,
		private onToggleChat: (open: boolean) => void,
	) {
		this.container = document.createElement("div");
		this.container.className = "mp-hud";

		// Connection status + player count (top-left)
		const statusBar = document.createElement("div");
		statusBar.className = "mp-status-bar";

		this.statusEl = document.createElement("span");
		this.statusEl.className = "mp-status mp-status-connecting";
		this.statusEl.textContent = "● Connecting...";

		this.playerCountEl = document.createElement("span");
		this.playerCountEl.className = "mp-player-count";
		this.playerCountEl.textContent = "👤 1";

		statusBar.appendChild(this.statusEl);
		statusBar.appendChild(this.playerCountEl);

		// Player list (hidden by default, shown with Tab)
		this.playerListEl = document.createElement("div");
		this.playerListEl.className = "mp-player-list hidden";

		// Reusable chat widget (transport mode — see file header). Appended into
		// the .mp-hud container so it shares the overlay's stacking context and
		// is torn down with the HUD.
		this.chat = new Chat({
			root: this.container,
			handleCommands: false,
			echoLocalMessages: false,
			showNames: true,
			// Prefix each line with a [HH:MM:SS] clock time (stamped when the
			// line is added, i.e. when it is received or locally echoed).
			showTimestamps: true,
			onSend: (msg) => this.onSendChat(msg),
			onToggle: (open) => this.onToggleChat(open),
		});

		// In transport mode the command set is really the host's (local
		// NetworkManager + server). Register the names as completion-only so Tab
		// still autocompletes them — the widget forwards the text, it doesn't
		// dispatch locally. Keep this in sync with NetworkManager.handleCommand.
		for (const name of [
			"g",
			"gamemode",
			"tp",
			"teleport",
			"seed",
			"time",
			"weather",
			"locate",
			"find",
			"h",
			"help",
		]) {
			this.chat.addCompletionName(name);
		}

		this.container.appendChild(statusBar);
		this.container.appendChild(this.playerListEl);

		document.body.appendChild(this.container);
	}

	setConnected(connected: boolean): void {
		if (connected) {
			this.statusEl.className = "mp-status mp-status-connected";
			this.statusEl.textContent = "● Online";
		} else {
			this.statusEl.className = "mp-status mp-status-disconnected";
			this.statusEl.textContent = "● Offline";
		}
	}

	setPlayerNames(names: string[]): void {
		// names = remote players only; total = self + remotes
		const total = names.length + 1;
		// Skip DOM write if the player list hasn't changed — avoids
		// layout/paint thrash on every frame when nobody joined/left.
		const key = total <= 1 ? "1" : `${total}:${names.join(",")}`;
		if (key === this._lastNamesKey) return;
		this._lastNamesKey = key;
		if (total <= 1) {
			this.playerCountEl.textContent = "1 (solo)";
		} else {
			this.playerCountEl.textContent = `👤 ${total}: ${names.join(", ")}`;
		}
	}

	addChatMessage(name: string, message: string): void {
		this.chat.addMessage(message, "player", name);
	}

	addSystemMessage(text: string): void {
		this.chat.addSystem(text);
	}

	openChat(): void {
		this.chat.open();
	}

	closeChat(): void {
		this.chat.close();
	}

	dispose(): void {
		this.chat.dispose();
		this.container.remove();
	}
}
