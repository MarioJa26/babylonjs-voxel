
export type ChatCommandHandler = (
	args: string[],
	reply: (text: string) => void,
) => boolean | void;

export interface ChatCommand {
	handler: ChatCommandHandler;
	help?: string;
}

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

	register(name: string, handler: ChatCommandHandler, help?: string): void {
		this.#commands.set(name.toLowerCase(), { handler, help });
	}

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

	resolve(name: string): ChatCommand | undefined {
		return this.#commands.get(name.toLowerCase());
	}

	dispatch(raw: string, reply: (text: string) => void): boolean {
		const { name, args } = parseCommand(raw);
		const cmd = this.#commands.get(name);
		if (!cmd) return false;
		const result = cmd.handler(args, reply);
		return result !== false;
	}

	names(): string[] {
		return [...this.#commands.keys()];
	}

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
