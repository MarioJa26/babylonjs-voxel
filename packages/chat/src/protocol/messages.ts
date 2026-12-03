/**
 * Wire model for a chat message.
 *
 * Shared by client and server. A single shape travels in both directions:
 * C→S (a player speaks) and S→C (a relayed message or a server command reply).
 *
 * `sessionId` is the sender's room session id; `name` is the sender's display
 * name (the server overwrites it with its authoritative name when relaying, so
 * a client cannot impersonate another player); `message` is the text.
 */
export interface ChatMessageData {
	sessionId: string;
	name: string;
	message: string;
}

/** A chat message type, for the UI. */
export type ChatMessageType = "player" | "system" | "command";

/** The shape a UI consumes for a single displayed line. */
export interface ChatDisplayMessage {
	/** Sender display name. Shown as a "name:" prefix when `showName` is set. */
	name?: string;
	text: string;
	type?: ChatMessageType;
}
