export interface ChatMessageData {
	sessionId: string;
	name: string;
	message: string;
}

export type ChatMessageType = "player" | "system" | "command";

export interface ChatDisplayMessage {
	name?: string;
	text: string;
	type?: ChatMessageType;
	timestamp?: number;
}
