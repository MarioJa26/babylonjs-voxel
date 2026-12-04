/**
 * Singleplayer chat — a thin adapter over the reusable `@b102/chat` widget.
 *
 * The presentation, input history, fade, and `!command` dispatch all live in the
 * package. This class owns only the game-specific wiring:
 *   - registering this game's commands (`!g`, `!tp`, `!time`, `!weather`,
 *     `!locate`, `!seed`, `!help`) against the live `Player` / `Map1` / world;
 *   - bridging the widget's open/close to the game's UI-focus state (which pauses
 *     the camera) and to pointer-lock release.
 */
import { Chat as BaseChat } from "@b102/chat/client";
import { closeUi, openUi, UiFocus } from "@/code/Lib/GameRuntimeState";
import { Map1 } from "@/code/Maps/Map1";
import {
	currentWorldSeed,
	runLocateCommand,
} from "@/code/Player/Commands/LocateCommand";
import { runWeatherCommand } from "@/code/Player/Commands/WeatherCommand";
import {
	getWorldNameFromUrl,
	worldSeedFor,
} from "@/code/World/Core/WorldContext";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import type { Player } from "../Player";
import { Gamemodes } from "../State/PlayerStats";

function gamemodeName(gm: Gamemodes): string {
	switch (gm) {
		case Gamemodes.Survival:
			return "Survival";
		case Gamemodes.Creative:
			return "Creative";
		case Gamemodes.Adventure:
			return "Adventure";
		case Gamemodes.Spectator:
			return "Spectator";
		default:
			return "Unknown";
	}
}

export class Chat {
	#chat: BaseChat;
	#player: Player;

	constructor(player: Player) {
		this.#player = player;

		this.#chat = new BaseChat({
			onOpen: () => openUi(UiFocus.chat),
			onClose: () => closeUi(UiFocus.chat),
			// Singleplayer: no network, so echo the typed line locally and do
			// nothing else with it.
			handleCommands: true,
			echoLocalMessages: true,
			ownName: "You",
			// Prefix each line with a [HH:MM:SS] clock time.
			showTimestamps: true,
		});

		this.#registerCommands();

		// Game-specific quick-fill shortcuts (alt+1/alt+2 → !g 0 / !g 1).
		this.#chat.input.addEventListener("keydown", (e) => {
			if (e.altKey && e.key === "1") this.#chat.input.value = "!g 0";
			else if (e.altKey && e.key === "2") this.#chat.input.value = "!g 1";
		});
	}

	get isOpen(): boolean {
		return this.#chat.isOpen;
	}

	open(): void {
		if (document.pointerLockElement) {
			document.exitPointerLock();
		}
		this.#chat.open();
	}

	close(): void {
		this.#chat.close();
	}

	toggle(): void {
		this.#chat.toggle();
	}

	addSystemMessage(text: string): void {
		this.#chat.addSystem(text);
	}

	dispose(): void {
		this.#chat.dispose();
	}

	// ── Command registrations ──────────────────────────────────────────────

	#registerCommands(): void {
		// Call through `this.#chat.` directly (no destructuring): the methods
		// need the Chat instance as `this` to reach its #registry field.
		this.#chat.registerCommand("g", (args) => {
			const gm = this.#parseGamemode(args[0]);
			if (gm !== null) {
				this.#player.stats.gamemode = gm;
				this.#player.playerHud.updateCreativePaletteVisibility();
				this.#chat.addSystem(`Gamemode set to ${gamemodeName(gm)}`);
			} else {
				this.#chat.addSystem(
					"Usage: !g <gamemode> (survival, creative, adventure, spectator)",
				);
			}
		});
		this.#chat.registerAlias("gamemode", "g");

		this.#chat.registerCommand(
			"tp",
			(args) => this.#handleTeleport(args),
			"!tp <x> <z> | <x> <y> <z> — teleport (~ for current)",
		);
		this.#chat.registerAlias("teleport", "tp");

		this.#chat.registerCommand("seed", () => {
			const worldName = getWorldNameFromUrl() ?? "default";
			const seed = worldSeedFor(worldName);
			this.#chat.addSystem(`World "${worldName}" seed: ${seed}`);
		});

		this.#chat.registerCommand(
			"time",
			(args) => this.#handleTime(args),
			"!time [<0-1000> | +<amount> | day]",
		);

		this.#chat.registerCommand(
			"weather",
			(args) => {
				const env = Map1.environment;
				if (!env) {
					this.#chat.addSystem("World environment is not ready");
					return;
				}
				runWeatherCommand(args, {
					currentIntensity: () => Map1.rainIntensity,
					force: (raining) => Map1.setWeather(raining),
					reply: (text) => this.#chat.addSystem(text),
				});
			},
			"!weather [rain | clear]",
		);

		this.#chat.registerCommand(
			"locate",
			(args) => {
				const pos = this.#player.position;
				runLocateCommand(args, {
					originX: Math.floor(pos.x),
					originZ: Math.floor(pos.z),
					seed: currentWorldSeed(),
					onTeleport: (x, z) => {
						pos.x = x;
						pos.z = z;
					},
					reply: (text) => this.#chat.addSystem(text),
				});
			},
			"!locate <name> [tp] | all",
		);
		this.#chat.registerAlias("find", "locate");

		this.#chat.registerCommand(
			"help",
			() => this.#printHelp(),
			"Show this help",
		);
		this.#chat.registerAlias("h", "help");
	}

	#parseGamemode(input: string | undefined): Gamemodes | null {
		if (!input) return null;
		const lower = input.toLowerCase();
		if (lower === "0" || lower === "survival") return Gamemodes.Survival;
		if (lower === "1" || lower === "creative") return Gamemodes.Creative;
		if (lower === "2" || lower === "adventure") return Gamemodes.Adventure;
		if (lower === "3" || lower === "spectator") return Gamemodes.Spectator;
		return null;
	}

	#handleTeleport(args: string[]): void {
		const pos = this.#player.position;
		const current = { x: pos.x, y: pos.y, z: pos.z };

		if (args.length === 2) {
			const x = this.#parseCoord(args[0], current.x);
			const z = this.#parseCoord(args[1], current.z);
			if (x === null || z === null) {
				this.#chat.addSystem("Usage: !tp <x> <z>");
				return;
			}
			pos.x = x;
			pos.z = z;
			this.#chat.addSystem(`Teleported to ${x} ${current.y} ${z}`);
		} else if (args.length === 3) {
			const x = this.#parseCoord(args[0], current.x);
			const y = this.#parseCoord(args[1], current.y);
			const z = this.#parseCoord(args[2], current.z);
			if (x === null || y === null || z === null) {
				this.#chat.addSystem("Usage: !tp <x> <y> <z>");
				return;
			}
			pos.x = x;
			pos.y = y;
			pos.z = z;
			this.#chat.addSystem(`Teleported to ${x} ${y} ${z}`);
		} else {
			this.#chat.addSystem("Usage: !tp <x> <y> <z> or !tp <x> <z>");
		}
	}

	#parseCoord(input: string, current: number): number | null {
		if (input === "~") return current;
		if (input.startsWith("~")) {
			const offset = Number.parseFloat(input.slice(1));
			if (Number.isNaN(offset)) return null;
			return current + offset;
		}
		const val = Number.parseFloat(input);
		return Number.isNaN(val) ? null : val;
	}

	#handleTime(args: string[]): void {
		const env = Map1.environment;
		if (!env) {
			this.#chat.addSystem("World environment is not ready");
			return;
		}

		const arg = args[0];

		if (!arg) {
			const fraction = env.getTimeOfDayMs() / SETTING_PARAMS.DAY_DURATION_MS;
			this.#chat.addSystem(
				`Time: ${Math.round(fraction * 1000)} (${this.#timeLabel(fraction)})`,
			);
			return;
		}

		if (arg.toLowerCase() === "day") {
			Map1.setTime(0.1);
			this.#chat.addSystem("Time set to day");
			return;
		}

		const isRelative = arg.startsWith("+") || arg.startsWith("-");
		const numeric = Number.parseFloat(arg);

		if (!Number.isFinite(numeric)) {
			this.#chat.addSystem("Usage: !time [<0-1000> | +<amount> | day]");
			return;
		}

		if (isRelative) {
			const currentFrac = env.getTimeOfDayMs() / SETTING_PARAMS.DAY_DURATION_MS;
			const frac = (currentFrac + numeric / 1000) % 1;
			Map1.setTime(frac);
			this.#chat.addSystem(
				`Time advanced to ${Math.round(frac * 1000)} (${this.#timeLabel(frac)})`,
			);
		} else {
			const frac = Math.max(0, Math.min(1000, numeric)) / 1000;
			Map1.setTime(frac);
			this.#chat.addSystem(
				`Time set to ${Math.round(frac * 1000)} (${this.#timeLabel(frac)})`,
			);
		}
	}

	#timeLabel(fraction: number): string {
		if (fraction < 0.25) return "morning";
		if (fraction < 0.5) return "day";
		if (fraction < 0.75) return "evening";
		return "night";
	}

	#printHelp(): void {
		this.#chat.addSystem("Commands:");
		this.#chat.addSystem(
			"  !g <gamemode> - Set gamemode (survival, creative, adventure, spectator)",
		);
		this.#chat.addSystem(
			"  !tp <x> <z> | <x> <y> <z> - Teleport (~ for current)",
		);
		this.#chat.addSystem(
			"  !time        - Show the current time of day (0-1000)",
		);
		this.#chat.addSystem(
			"  !time <0-1000> | +<amt> | day - Set / advance the time",
		);
		this.#chat.addSystem("  !weather       - Show the current weather");
		this.#chat.addSystem("  !weather rain  - Start raining");
		this.#chat.addSystem("  !weather clear - Stop the rain");
		this.#chat.addSystem("  !seed       - Show the current world's seed");
		this.#chat.addSystem(
			"  !locate <name> [tp] | all - Find the nearest structure",
		);
		this.#chat.addSystem("  !h / !help   - Show this help");
	}
}
