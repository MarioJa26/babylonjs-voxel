/**
 * `@b102/chat/shared` — the command registry and parsing helpers used by both
 * the client widget and the server relay. Exported separately so a consumer can
 * depend on just the parsing shape without pulling in either the DOM client or
 * the Node server.
 */
export {
	type ChatCommand,
	type ChatCommandHandler,
	CommandRegistry,
	parseCommand,
} from "./CommandRegistry";
