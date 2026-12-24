import { enableWasmNoise } from "./code/Lib/WasmNoise";
import { MainMenu } from "./code/UI/MainMenu";
import {
	getIntegratedWorldFromUrl,
	getServerNameFromUrl,
	getWorldNameFromUrl,
} from "./code/World/Core/WorldContext";
// PERF: only theme.css is needed for the main menu. HUD stylesheets ship
// with the game chunk via dynamic import below so `/` doesn't pay for
// hud/crosshair/item/multiplayer CSS + full TestScene graph upfront.
import "@/style/theme.css";

function showErrorOverlay(error: unknown): void {
	console.error("Application startup failed:", error);

	const pre = document.createElement("pre");
	pre.style.cssText = [
		"position:fixed",
		"inset:0",
		"margin:0",
		"padding:20px",
		"overflow:auto",
		"color:#ffb4b4",
		"background:#181818",
		"font:14px/1.5 monospace",
		"white-space:pre-wrap",
	].join(";");

	pre.textContent =
		error instanceof Error
			? `${error.name}: ${error.message}\n\n${error.stack ?? ""}`
			: String(error);

	document.body.appendChild(pre);
}

/**
 * URL routing:
 *   /             → main menu (no engine created)
 *   /world/<name> → boot the game in that world
 */
async function main(): Promise<void> {
	// The game allocates every chunk buffer in SharedArrayBuffers, which
	// require an isolated context. Fail fast with a clear message instead of
	// erroring later in the middle of chunk loading.
	if (typeof self !== "undefined" && self.crossOriginIsolated !== true) {
		throw new Error(
			"b102 requires crossOriginIsolated. The host must send " +
				"Cross-Origin-Opener-Policy: same-origin and " +
				"Cross-Origin-Embedder-Policy: require-corp.",
		);
	}

	const serverName = getServerNameFromUrl();
	const worldName = getWorldNameFromUrl();
	const integratedName = getIntegratedWorldFromUrl();
	const bootName = serverName ?? integratedName ?? worldName;

	// /server/<nick> (multiplayer), /integrated/<name> (in-tab server) or
	// /world/<name> (singleplayer) all boot the game; everything else shows
	// the main menu. TestScene re-parses the URL and picks the mode.
	if (!bootName) {
		const menu = new MainMenu();
		menu.mount(document.body);
		return;
	}

	// Install the SIMD wasm noise backend (chunk generation itself runs in
	// the terrain workers, which load it independently). Fire-and-forget:
	// chunk generation never waits on this; failure keeps the JS backend.
	void enableWasmNoise();

	// PERF: route-split the game bundle — `/` (menu) never downloads
	// TestScene → Player → NetworkManager → @colyseus/sdk + @babylonjs/lite.
	// HUD styles ride along with the game chunk.
	await Promise.all([
		import("@/style/hud.css"),
		import("@/style/crosshair-options.css"),
		import("@/style/Item.css"),
		import("@/style/MultiplayerHUD.css"),
	]);
	const { TestScene } = await import("./code/TestScene");

	const canvas = document.createElement("canvas");

	canvas.style.cssText = [
		"width:100%",
		"height:100%",
		"display:block",
		"position:fixed",
		"top:0",
		"left:0",
		"outline:none",
		"background:rgb(30,38,36)",
	].join(";");

	document.body.appendChild(canvas);

	const testScene = new TestScene(document, canvas, bootName);
	await testScene.initPromise;

	window.addEventListener("beforeunload", () => testScene.dispose(), {
		once: true,
	});
}

main().catch(showErrorOverlay);
