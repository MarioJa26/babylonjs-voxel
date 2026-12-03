/**
 * CommandRegistry — a tiny, dependency-free registry of `!command`s.
 *
 * Both sides of chat dispatch commands out of the message stream:
 *   - the client widget parses `!foo bar` and routes to a registered handler
 *     (singleplayer commands like !tp, !g, !locate);
 *   - the server relay does the same for server-authoritative commands
 *     (!time, !weather).
 *
 * Keeping the parsing + dispatch shape in one place means the two can never
 * drift. The registry holds no game state — a handler is an opaque callback the
 * host provides, so the package stays game-agnostic.
 */

/**
 * Handles one invocation of a command.
 *
 * @param args  the whitespace-separated arguments after the command name
 * @param reply where the command's output goes (a chat system message on the
 *              client, a chat frame on the server)
 * @returns `true` if the command was recognised and handled, `false` to let the
 *          caller treat it as ordinary chat text. Most handlers return `true`.
 */
export type ChatCommandHandler = (
	args: string[],
	reply: (text: string) => void,
) => boolean | void;

export interface ChatCommand {
	handler: ChatCommandHandler;
	/** One-line description, used by the auto-generated `help` command. */
	help?: string;
}

/** Split a raw `cmd arg1 arg2 ...` string into its name and arguments. */
export function parseCommand(raw: string): {
	name: string;
	args: string[];
} {
	const parts = raw.trim().split(/\s+/);
	const name = parts[0]?.toLowerCase() ?? "";
	return { name, args: parts.slice(1) };
}

export class CommandRegistry {
	#commands = new Map<string, ChatCommand>();

	/**
	 * Register a command. Names are normalised to lowercase; pass several calls
	 * (or {@link registerAlias}) to bind multiple names to one handler, e.g.
	 * `!g` and `!gamemode`.
	 */
	register(name: string, handler: ChatCommandHandler, help?: string): void {
		this.#commands.set(name.toLowerCase(), { handler, help });
	}

	/** Bind an extra name to an already-registered command's handler. */
	registerAlias(alias: string, primaryName: string): void {
		const primary = this.#commands.get(primaryName.toLowerCase());
		if (primary) {
			this.#commands.set(alias.toLowerCase(), primary);
		}
	}

	unregister(name: string): boolean {
		return this.#commands.delete(name.toLowerCase());
	}

	clear(): void {
		this.#commands.clear();
	}

	has(name: string): boolean {
		return this.#commands.has(name.toLowerCase());
	}

	/** Look up a command by name (case-insensitive). */
	resolve(name: string): ChatCommand | undefined {
		return this.#commands.get(name.toLowerCase());
	}

	/**
	 * Dispatch a raw command string (without the leading `!`/`/`).
	 *
	 * @returns `true` if a registered command handled it, `false` otherwise.
	 */
	dispatch(raw: string, reply: (text: string) => void): boolean {
		const { name, args } = parseCommand(raw);
		const cmd = this.#commands.get(name);
		if (!cmd) return false;
		const result = cmd.handler(args, reply);
		return result !== false;
	}

	/** Registered command names, in insertion order (for auto-help). */
	names(): string[] {
		return [...this.#commands.keys()];
	}

	/**
	 * Build a default `help` listing from registered commands. Commands without
	 * a `help` description are still listed, just without a trailing note.
	 */
	helpLines(): string[] {
		const lines = ["Commands:"];
		for (const [name, cmd] of this.#commands) {
			lines.push(
				cmd.help
					? `  !${name} - ${cmd.help}`
					: `  !${name}`,
			);
		}
		return lines;
	}
}
