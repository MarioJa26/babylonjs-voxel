/**
 * `@b102/chat` — a standalone, reusable chat.
 *
 * Three concerns, each with its own sub-path so consumers pull only what they
 * need:
 *
 *   - `@b102/chat/protocol` — the self-contained binary wire format (no DOM,
 *     no Node deps). Used by both the client and the server.
 *   - `@b102/chat/client`   — the transport-agnostic chat UI (DOM).
 *   - `@b102/chat/server`   — the transport-agnostic server relay.
 *
 * This root re-exports the protocol (the shared contract) plus the command
 * registry. Prefer importing the specific sub-paths so a client bundle never
 * pulls in the Node-only relay and vice-versa.
 */
export * from "./protocol";
export {
	type ChatCommand,
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "./shared/CommandRegistry";
