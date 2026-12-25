import { encodeChatMessage } from "../protocol/codec";
import type { ChatMessageData } from "../protocol/messages";
import {
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "../shared/CommandRegistry";

export interface ChatRelayTransport<C = unknown> {
	sendTo(client: C, bytes: Uint8Array): void;
	broadcastExcept(client: C, bytes: Uint8Array): void;
}

export interface IncomingChat<C = unknown> {
	client: C;
	sessionId: string;
	name: string;
	message: string;
}

export class ChatRelay<C = unknown> {
	readonly commands = new CommandRegistry();

	constructor(private readonly transport: ChatRelayTransport<C>) {}

	registerCommand(
		name: string,
		handler: ChatCommandHandler,
		help?: string,
	): void {
		this.commands.register(name, handler, help);
	}

	registerAlias(alias: string, primary: string): void {
		this.commands.registerAlias(alias, primary);
	}

	handleIncoming(input: IncomingChat<C>): ChatMessageData | null {
		const { client, sessionId, name, message } = input;
		const trimmed = message.trim();
		if (trimmed.length === 0) return null;

		const firstChar = trimmed.charCodeAt(0);
		if (firstChar === 0x21 || firstChar === 0x2f) {
			const raw = trimmed.slice(1).trim();
			const reply = (text: string): void => {
				this.transport.sendTo(
					client,
					encodeChatMessage({
						sessionId: "",
						name: "Server",
						message: text,
					}),
				);
			};
			if (this.commands.dispatch(raw, reply)) return null;
		}

		const relayed: ChatMessageData = { sessionId, name, message };
		this.transport.broadcastExcept(client, encodeChatMessage(relayed));
		return relayed;
	}
}

export { parseCommand };
