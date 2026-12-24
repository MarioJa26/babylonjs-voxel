import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import glsl from "vite-plugin-glsl"; // npm install vite-plugin-glsl --save-dev

export default defineConfig({
	plugins: [
		glsl(), // This replaces your old 'raw-loader' for .glsl files
	],
	resolve: {
		alias: [
			{
				find: "@",
				replacement: fileURLToPath(new URL("./src", import.meta.url)),
			},
		],
	},
	// Optimize Worker loading

	worker: {
		format: "es",
		plugins: () => [glsl()],
	},

	server: {
		// Reachable from other devices (phone testing) without --host.
		host: true,
		hmr: false,
		port: 8080,

		// Local HTTPS for testing from a phone on the LAN: phones only allow
		// SharedArrayBuffer (crossOriginIsolated) on secure origins, and a
		// plain-HTTP LAN IP is not one. Certs come from mkcert and are
		// gitignored; without them the dev server stays on plain HTTP.
		https: existsSync(fileURLToPath(new URL("./.certs/cert.pem", import.meta.url)))
			? {
					cert: readFileSync(fileURLToPath(new URL("./.certs/cert.pem", import.meta.url))),
					key: readFileSync(fileURLToPath(new URL("./.certs/key.pem", import.meta.url))),
				}
			: undefined,

		// A phone on an https:// page cannot open a plain ws:// connection
		// (mixed content), so multiplayer is proxied through the dev server:
		// use wss://<host>:8080/colyseus as the server address on the phone.
		proxy: {
			"/colyseus": {
				target: "ws://localhost:2567",
				ws: true,
				rewrite: (path: string) => path.replace(/^\/colyseus/, ""),
			},
		},

		// These enable SharedArrayBuffer (Fastest chunk loading)
		headers: {
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
		},
	},
	preview: {
		port: 8080,

		// Mirror server.headers so `vite preview` (serving dist/) also sets
		// crossOriginIsolated = true, which DistantTerrain requires
		// (SharedArrayBuffer gate in DistantTerrain.ts). Production hosts must
		// send the same three headers or distant terrain stays disabled.
		headers: {
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
		},
	},
	build: {
		target: "esnext",
		minify: "oxc",
		sourcemap: false,
		assetsInlineLimit: 0,
		cssCodeSplit: true,
		// PERF: keep the ~400-file Babylon shard + colyseus out of the
		// entry chunk. Menu route loads a small entry; the game chunk
		// (via main.ts dynamic import) pulls these vendors on demand.
		// Vite 8 is rolldown-based; use the native rolldownOptions API.
		rolldownOptions: {
			// Node-only entry points. The browser only ever reaches them through
			// dynamic imports that are guarded at runtime (LevelDbChunkStore
			// openNode, BlobCompression getNodeCodec), so externalizing them to
			// stubs is safe: the capability probes in those modules fail cleanly
			// on the stub and fall back to the browser path. Explicit externals
			// also silence the "externalized for browser compatibility" warnings
			// and keep `level`'s dependency graph (abstract-level, events, ...)
			// out of the module graph entirely.
			external: [/^node:/, "level"],

			// WaterSimulation.ts imports ChunkLoadingSystem dynamically on
			// purpose: CLS statically imports WaterSimulation back, so a
			// static import would close a module-evaluation cycle that
			// crashes the Node server at startup (TDZ hit in ChunkWorkerPool).
			// The dynamic import cannot move CLS into its own chunk (many
			// other modules import it statically), so rolldown flags it as
			// ineffective. Suppress that one, expected warning; all others
			// still print.
			onLog(level, log, defaultHandler) {
				if (
					level === "warn" &&
					typeof log === "object" &&
					log.code === "INEFFECTIVE_DYNAMIC_IMPORT" &&
					log.id?.includes("ChunkLoadingSystem.ts") &&
					log.ids?.some((id) => id.includes("WaterSimulation.ts"))
				) {
					return;
				}
				defaultHandler(level, log);
			},
			output: {
				manualChunks: (id: string) => {
					if (id.includes("node_modules/@babylonjs/lite")) {
						return "vendor-lite";
					}
					if (id.includes("node_modules/@colyseus")) {
						return "vendor-colyseus";
					}
					if (id.includes("node_modules/alea")) {
						return "vendor-alea";
					}
					return undefined;
				},
			},
		},
	},
	define: {
		global: "globalThis",
	},
	json: {
		stringify: true,
	},
});
