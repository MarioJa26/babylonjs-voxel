import {
	findLocatableStructure,
	formatLocateResult,
	locateAll,
	locateStructure,
	suggestLocatableStructures,
} from "@/code/Generation/StructureLocator";
import { computeSeedAsInt } from "@/code/Generation/WorldSeed";
import {
	getWorldNameFromUrl,
	worldSeedFor,
} from "@/code/World/Core/WorldContext";


export const LOCATE_MAX_DISTANCE = 12_000;

const TELEPORT_ARG = "tp";
const ALL_ARG = "all";

export type LocateCommandDeps = {
	originX: number;
	originZ: number;

	seed: string;

	maxDistance?: number;

	onTeleport?: (x: number, z: number) => void;

	reply: (text: string) => void;
};

export function currentWorldSeed(serverSeed: string | null = null): string {
	if (serverSeed !== null) {
		return serverSeed;
	}

	const worldName = getWorldNameFromUrl();
	return worldName === null ? "" : worldSeedFor(worldName);
}

export function runLocateCommand(
	args: string[],
	deps: LocateCommandDeps,
): void {
	const { originX, originZ, reply, onTeleport } = deps;
	const maxDistance = deps.maxDistance ?? LOCATE_MAX_DISTANCE;

	if (args.length === 0) {
		reply("Usage: !locate <name> [tp] | !locate all");
		return;
	}

	if (deps.seed === "") {
		reply("No world seed available");
		return;
	}

	const seed = computeSeedAsInt(deps.seed);
	const firstArg = args[0].toLowerCase();

	if (firstArg === ALL_ARG) {
		const matches = locateAll({
			originX,
			originZ,
			seed,
			maxDistance,
		});

		if (matches.length === 0) {
			reply("No structures found nearby");
			return;
		}

		reply(`Nearest of each structure (${matches.length} found):`);
		for (const match of matches) {
			reply(
				`  ${match.structure.label}: ${match.x} ${match.z} (${Math.round(match.distance)} blocks)`,
			);
		}
		return;
	}

	let wantsTeleport = false;
	let name = "";

	for (const arg of args) {
		if (arg.toLowerCase() === TELEPORT_ARG) {
			wantsTeleport = true;
		} else if (name === "") {
			name = arg;
		}
	}

	const structure = findLocatableStructure(name);
	if (!structure) {
		reply(`Unknown structure: ${name}`);

		const suggestions = suggestLocatableStructures(name);
		if (suggestions.length > 0) {
			reply(`Did you mean: ${suggestions.map(({ key }) => key).join(", ")}?`);
		} else {
			reply("Try !locate all to list every structure");
		}
		return;
	}

	const match = locateStructure(structure, {
		originX,
		originZ,
		seed,
		maxDistance,
	});

	if (!match) {
		reply(`No ${structure.label.toLowerCase()} within ${maxDistance} blocks`);
		return;
	}

	reply(formatLocateResult(match, originX, originZ));

	if (!wantsTeleport) {
		return;
	}

	if (!onTeleport) {
		reply("Teleporting is not available here");
		return;
	}

	onTeleport(match.x, match.z);
	reply(`Teleported to ${match.x} ${match.z}`);
}
