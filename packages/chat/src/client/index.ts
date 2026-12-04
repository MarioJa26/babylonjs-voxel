/**
 * `@b102/chat/client` — the reusable chat UI (DOM).
 *
 * Import only this (plus `/protocol`) from a browser bundle. The server relay
 * and the wire codec are separate sub-paths so a client build never pulls in
 * Node-only code.
 */

export {
	type ChatCommand,
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "../shared/CommandRegistry";
export { Chat, type ChatOptions, formatChatTimestamp } from "./Chat";
export { ChatHistory } from "./ChatHistory";
