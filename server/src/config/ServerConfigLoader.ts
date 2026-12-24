/**
 * ServerConfigLoader — Node-only loader for server.properties.
 *
 * Split out of ServerConfig.ts so the browser bundle (integrated in-tab
 * server) never imports node:fs. The server entry point calls
 * loadServerConfig() once at startup; tests may reloadServerConfig().
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	DEFAULT_SERVER_CONFIG,
	parseBoolean,
	parseIntSafe,
	parseProperties,
	resetServerConfigCache,
	setServerConfig,
	type ServerConfig,
} from "./ServerConfig.ts";

/**
 * Load server config from server.properties. Results are cached —
 * subsequent calls return the same object.
 */
export function loadServerConfig(
	configPath = resolve(process.cwd(), "server.properties"),
): ServerConfig {
	let props: Record<string, string> = Object.create(null);

	if (existsSync(configPath)) {
		try {
			const content = readFileSync(configPath, "utf-8");
			props = parseProperties(content);
			console.log(`[ServerConfig] Loaded from ${configPath}`);
		} catch (err) {
			console.warn(
				`[ServerConfig] Failed to read ${configPath}, using defaults:`,
				err,
			);
		}
	} else {
		console.warn(`[ServerConfig] ${configPath} not found, using defaults`);
	}

	const defaults = DEFAULT_SERVER_CONFIG;
	return setServerConfig({
		seed: props.seed ?? defaults.seed,
		serverPort: parseIntSafe(props["server-port"], defaults.serverPort),
		maxPlayers: parseIntSafe(props["max-players"], defaults.maxPlayers),
		serverName: props["server-name"] ?? defaults.serverName,
		motd: props["server-motd"] ?? defaults.motd,
		version: props["server-version"] ?? defaults.version,
		gamemode: props.gamemode ?? defaults.gamemode,
		difficulty: props.difficulty ?? defaults.difficulty,
		maxReach: parseIntSafe(props["max-reach"], defaults.maxReach),
		tickRate: parseIntSafe(props["tick-rate"], defaults.tickRate),
		dayDuration: parseIntSafe(props["day-duration"], defaults.dayDuration),
		dayCycle: parseBoolean(props["day-cycle"], defaults.dayCycle),
		wasmEnabled: parseBoolean(props["wasm-enabled"], defaults.wasmEnabled),
		worldStoragePath: props["world-storage-path"] ?? defaults.worldStoragePath,
		chunkCacheSize: Math.max(
			0,
			parseIntSafe(props["chunk-cache-size"], defaults.chunkCacheSize),
		),
		chunkWorkerThreads: Math.max(
			0,
			parseIntSafe(
				props["chunk-worker-threads"],
				defaults.chunkWorkerThreads,
			),
		),
	});
}

/**
 * Force a config reload. Used by tests or after editing server.properties.
 */
export function reloadServerConfig(
	configPath = resolve(process.cwd(), "server.properties"),
): ServerConfig {
	resetServerConfigCache();
	return loadServerConfig(configPath);
}
