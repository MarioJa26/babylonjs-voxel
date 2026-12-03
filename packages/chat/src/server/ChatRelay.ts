/**
 * ChatRelay — a reusable, transport-agnostic server-side chat relay.
 *
 * It owns two things and nothing more:
 *
 *   - the **command routing decision** — does an incoming `!`/`/` message name
 *     a registered command, and what should the relay do afterwards;
 *   - the **pluggable `!command` registry** — the host registers its
 *     authoritative commands (`!time`, `!weather`, ...) as handlers.
 *
 * It does *not* own the network. The host supplies a {@link ChatRelayTransport}
 * that knows how to reach a client and broadcast. Commands are the host's to
 * implement (they touch world state), so the relay stays free of any game
 * knowledge — the command logic that previously lived inline in a room now
 * lives in the room, and the relay just dispatches to it.
 *
 * A command handler is the same {@link ChatCommandHandler} shape as the client
 * widget: `(args, reply) => boolean | void`. The relay binds `reply` to a
 * private server→client chat frame for the sender, so a handler can answer
 * without knowing who asked. If no handler claims the command, the `!`-text is
 * relayed as an ordinary message (so it is never silently dropped).
 */
import { encodeChatMessage } from "../protocol/codec";
import type { ChatMessageData } from "../protocol/messages";
import {
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "../shared/CommandRegistry";

/** The network half of the relay. `C` is an opaque client handle. */
export interface ChatRelayTransport<C = unknown> {
	/** Send an encoded chat frame to a single client. */
	sendTo(client: C, bytes: Uint8Array): void;
	/** Broadcast an encoded chat frame to every client except `client`. */
	broadcastExcept(client: C, bytes: Uint8Array): void;
}

/** A decoded incoming chat message. */
export interface IncomingChat<C = unknown> {
	client: C;
	/** The sender's session id (echoed back on the relayed frame). */
	sessionId: string;
	/** The sender's authoritative display name. */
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

	/**
	 * Handle one decoded incoming chat message.
	 *
	 * @returns the relayed {@link ChatMessageData} (for logging/tests), or
	 *          `null` when the message was empty or a command handled it.
	 */
	handleIncoming(input: IncomingChat<C>): ChatMessageData | null {
		const { client, sessionId, name, message } = input;
		const trimmed = message.trim();
		if (trimmed.length === 0) return null;

		const firstChar = trimmed.charCodeAt(0);
		if (firstChar === 0x21 /* ! */ || firstChar === 0x2f /* / */) {
			const raw = trimmed.slice(1).trim();
			const reply = (text: string): void => {
				this.transport.sendTo(
					client,
					encodeChatMessage({
						// A server command reply carries no real session id; the
						// sender is identified by name ("Server").
						sessionId: "",
						name: "Server",
						message: text,
					}),
				);
			};
			if (this.commands.dispatch(raw, reply)) return null;
			// Unrecognised command: fall through and relay it as plain text.
		}

		// Relay the message as sent (the original message, not the trimmed
		// copy) so spacing is preserved, matching the previous behaviour.
		const relayed: ChatMessageData = { sessionId, name, message };
		this.transport.broadcastExcept(client, encodeChatMessage(relayed));
		return relayed;
	}
}

// Re-export for hosts that build their own raw-string dispatch.
export { parseCommand };
