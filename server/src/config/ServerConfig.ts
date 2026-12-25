
import { REACH_DISTANCE } from "@/code/Player/State/PlayerStats";


export interface ServerConfig {
	seed: string;
	serverPort: number;
	maxPlayers: number;
	serverName: string;
	motd: string;
	version: string;
	gamemode: string;
	difficulty: string;
	maxReach: number;
	tickRate: number;
	dayDuration: number;
	dayCycle: boolean;
	wasmEnabled: boolean;
	worldStoragePath: string;
	chunkCacheSize: number;
	chunkWorkerThreads: number;
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
	seed: "b102:overworld",
	serverPort: 2567,
	maxPlayers: 24,
	serverName: "b102 Server",
	motd: "A Server",
	version: "1.0.0",
	gamemode: "creative",
	difficulty: "normal",
	maxReach: REACH_DISTANCE,
	tickRate: 20,
	dayDuration: 1_200_000,
	dayCycle: true,
	wasmEnabled: true,
	worldStoragePath: "server-data",
	chunkCacheSize: 16384,
	chunkWorkerThreads: 0,
};

export function parseBoolean(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback;
	const normalized = value.toLowerCase();
	return normalized === "true" || value === "1" || normalized === "yes";
}

export function parseIntSafe(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const n = Number.parseInt(value, 10);
	return Number.isNaN(n) ? fallback : n;
}

export function parseProperties(content: string): Record<string, string> {
	const props: Record<string, string> = Object.create(null);
	for (const rawLine of content.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1).trim();
		props[key] = value;
	}
	return props;
}

let cachedConfig: ServerConfig | null = null;

export function resetServerConfigCache(): void {
	cachedConfig = null;
}

export function setServerConfig(config: ServerConfig): ServerConfig {
	if (cachedConfig) return cachedConfig;
	cachedConfig = config;
	return cachedConfig;
}

export function initServerConfig(
	overrides: Partial<ServerConfig> = {},
): ServerConfig {
	if (cachedConfig) return cachedConfig;
	cachedConfig = { ...DEFAULT_SERVER_CONFIG, ...overrides };
	return cachedConfig;
}

export function getServerConfig(): ServerConfig {
	if (!cachedConfig) {
		throw new Error(
			"ServerConfig not initialized — call loadServerConfig() (Node) or initServerConfig() first",
		);
	}
	return cachedConfig;
}
