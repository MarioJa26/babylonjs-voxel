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

		this.playerListEl = document.createElement("div");
		this.playerListEl.className = "mp-player-list hidden";

		this.chat = new Chat({
			root: this.container,
			handleCommands: false,
			echoLocalMessages: false,
			showNames: true,
			showTimestamps: true,
			onSend: (msg) => this.onSendChat(msg),
			onToggle: (open) => this.onToggleChat(open),
		});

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
		const total = names.length + 1;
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
