/**
 * `@b102/chat/server` — the reusable server-side chat relay.
 *
 * Import this (plus `/protocol`) from a Node room/server. It is transport-
 * agnostic: supply a {@link ChatRelayTransport} and register your
 * authoritative `!` commands. It has no DOM dependencies.
 */

export type { ChatCommandHandler } from "../shared/CommandRegistry";
export {
	ChatRelay,
	type ChatRelayTransport,
	type IncomingChat,
	parseCommand,
} from "./ChatRelay";
