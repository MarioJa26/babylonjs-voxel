/**
 * b102 Multiplayer Server
 *
 * Colyseus + ws-transport for shared voxel worlds, plus a small HTTP API
 * used by the client's multiplayer server list to retrieve the live MOTD,
 * player count, version, and client-measured ping without joining a room.
 *
 * Run with: npm run dev
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Room, Server } from "colyseus";
import express from "express";
import { getServerConfig } from "./config/ServerConfig.ts";
import { loadServerConfig } from "./config/ServerConfigLoader.ts";
import {
	createVoxelRoomClass,
	getOnlinePlayers,
	type VoxelRoomBaseCtor,
} from "./rooms/VoxelRoom.ts";

const STATUS_ROUTE = "/api/status";
const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

const WS_MAX_PAYLOAD = 64 * 1024;

// Load server.properties once during startup.
const config = loadServerConfig();

const environmentPort = Number(process.env.PORT);
const PORT =
	Number.isInteger(environmentPort) &&
	environmentPort > 0 &&
	environmentPort <= 65_535
		? environmentPort
		: config.serverPort;

/**
 * Built client directory to serve alongside the game server, if present.
 * Lets one process be the whole app (`npm run launch` / `start.bat`):
 * the page and the WebSocket come from the same origin/port, so no Vite
 * dev server is needed to play. Resolution order: the B102_CLIENT_DIST
 * override, then the usual repo layouts (cwd at the repo root or in
 * server/, and relative to this source file). Null when no build exists —
 * the server then runs headless exactly as before.
 */
function resolveClientDist(): string | null {
	const candidates: string[] = [];
	if (process.env.B102_CLIENT_DIST) {
		candidates.push(process.env.B102_CLIENT_DIST);
	}
	candidates.push(join(process.cwd(), "dist"));
	candidates.push(join(process.cwd(), "..", "dist"));
	candidates.push(
		join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist"),
	);
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "index.html"))) return candidate;
	}
	return null;
}

const CLIENT_DIST = resolveClientDist();

function setCors(res: express.Response): void {
	res.setHeader("Access-Control-Allow-Origin", "*");
	res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
	res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function handleStatusOptions(
	_req: express.Request,
	res: express.Response,
): void {
	setCors(res);
	res.sendStatus(204);
}

function handleStatus(_req: express.Request, res: express.Response): void {
	setCors(res);
	res.setHeader("Cache-Control", "no-store");

	const currentConfig = getServerConfig();

	res.json({
		name: currentConfig.serverName,
		motd: currentConfig.motd,
		version: currentConfig.version,
		maxPlayers: currentConfig.maxPlayers,
		players: getOnlinePlayers(),
	});
}

const gameServer = new Server({
	/*
	 * ws-transport defaults to a 4 KB incoming-frame limit. Avatar skin
	 * uploads can reach 16 KB, so use a bounded 64 KB limit.
	 *
	 * maxPayload applies only to frames received by the server. It does not
	 * constrain outgoing chunk batches.
	 */
	transport: new WebSocketTransport({
		maxPayload: WS_MAX_PAYLOAD,
	}),

	express: (app) => {
		app.options(STATUS_ROUTE, handleStatusOptions);
		app.get(STATUS_ROUTE, handleStatus);

		if (CLIENT_DIST !== null) {
			// crossOriginIsolated is required for SharedArrayBuffer (distant
			// terrain); Vite's dev/preview servers set the same headers.
			app.use((_req, res, next) => {
				res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
				res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
				res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
				next();
			});
			app.use(express.static(CLIENT_DIST));
			// SPA fallback for the extensionless client routes
			// (/world/<name>, /server/<name>). File-like paths, the status
			// API and Colyseus matchmaking are left to their own handlers.
			app.use((req, res, next) => {
				if (
					req.method !== "GET" ||
					req.path.includes(".") ||
					req.path.startsWith("/api/") ||
					req.path.startsWith("/matchmake/")
				) {
					next();
					return;
				}
				res.sendFile(join(CLIENT_DIST, "index.html"));
			});
		}
	},
});

gameServer.define(
	"voxel",
	createVoxelRoomClass(Room as unknown as VoxelRoomBaseCtor) as never,
);

let isShuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
	if (isShuttingDown) return;

	isShuttingDown = true;
	console.log(`\n[b102-server] Received ${signal}. Shutting down...`);

	try {
		await gameServer.gracefullyShutdown();
		console.log("[b102-server] Shutdown complete");
		process.exitCode = 0;
	} catch (error) {
		console.error("[b102-server] Shutdown failed:", error);
		process.exitCode = 1;
	}
}

for (const signal of SHUTDOWN_SIGNALS) {
	process.once(signal, () => {
		void shutdown(signal);
	});
}

async function startServer(): Promise<void> {
	try {
		await gameServer.listen(PORT);

		const host = "localhost";
		const statusUrl = `http://${host}:${PORT}${STATUS_ROUTE}`;

		console.log(`[b102-server] Listening on ws://${host}:${PORT}`);
		console.log(`[b102-server] Status API: ${statusUrl}`);
		if (CLIENT_DIST !== null) {
			console.log(`[b102-server] Serving client from ${CLIENT_DIST}`);
		}
	} catch (error) {
		console.error("[b102-server] Failed to start:", error);
		process.exitCode = 1;
	}
}

void startServer();
