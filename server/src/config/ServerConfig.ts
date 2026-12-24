/**
 * ServerConfig — loads and parses server.properties (Minecraft-style).
 *
 * All server-wide settings live in server.properties at the project root.
 * Values here are authoritative for new rooms — the seed in particular
 * overrides any seed a client sends on join.
 */

import { REACH_DISTANCE } from "@/code/Player/State/PlayerStats";

// NOTE: this module is bundle-safe for the browser (the integrated in-tab
// server imports it). The server.properties file loader lives in
// ServerConfigLoader.ts (Node-only, node:fs) and feeds the parsed result
// in through setServerConfig below.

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
	/**
	 * Number of CPU-bound chunk-generation worker threads.
	 *
	 * 0 = auto: sized from DETECTED PHYSICAL CORES, not logical threads (see
	 * workers/PhysicalCores.ts). Sizing from `cpus().length` oversubscribes every
	 * SMT machine, and this server very often shares a box with the game client.
	 *
	 * Override when co-locating with a client: leave roughly half the physical
	 * cores for the client plus the server's main thread.
	 */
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
	dayDuration: 1_200_000, // 20 minutes for a full day (matches client DAY_DURATION_MS)
	dayCycle: true,
	wasmEnabled: true,
	worldStoragePath: "server-data",
	chunkCacheSize: 16384,
	// 0 = auto from physical cores.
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

/**
 * Parse a server.properties file (key=value, # comments).
 */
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

/**
 * Install a fully-resolved config (the Node properties loader feeds its
 * result through here). Results are cached — subsequent calls return the
 * same object, matching the previous loadServerConfig caching behaviour.
 */
/** Clear the cache so the Node loader can install a freshly read file. */
export function resetServerConfigCache(): void {
	cachedConfig = null;
}

export function setServerConfig(config: ServerConfig): ServerConfig {
	if (cachedConfig) return cachedConfig;
	cachedConfig = config;
	return cachedConfig;
}

/**
 * Initialize from defaults plus overrides — the integrated in-tab server's
 * entry point (no properties file exists in a browser). Calling it before
 * the first getServerConfig is what makes VoxelRoom's field-initializer
 * config read work in-tab.
 */
export function initServerConfig(
	overrides: Partial<ServerConfig> = {},
): ServerConfig {
	if (cachedConfig) return cachedConfig;
	cachedConfig = { ...DEFAULT_SERVER_CONFIG, ...overrides };
	return cachedConfig;
}

/**
 * Get the already-loaded config. Throws if neither the Node loader nor
 * initServerConfig has run yet.
 */
export function getServerConfig(): ServerConfig {
	if (!cachedConfig) {
		throw new Error(
			"ServerConfig not initialized — call loadServerConfig() (Node) or initServerConfig() first",
		);
	}
	return cachedConfig;
}
