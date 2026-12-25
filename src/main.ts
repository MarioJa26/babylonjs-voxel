import { enableWasmNoise } from "./code/Lib/WasmNoise";
import { MainMenu } from "./code/UI/MainMenu";
import {
	getServerNameFromUrl,
	getWorldNameFromUrl,
} from "./code/World/Core/WorldContext";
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

async function main(): Promise<void> {
	if (typeof self !== "undefined" && self.crossOriginIsolated !== true) {
		throw new Error(
			"b102 requires crossOriginIsolated. The host must send " +
				"Cross-Origin-Opener-Policy: same-origin and " +
				"Cross-Origin-Embedder-Policy: require-corp.",
		);
	}

	const serverName = getServerNameFromUrl();
	const worldName = getWorldNameFromUrl();
	const bootName = serverName ?? worldName;

	if (!bootName) {
		const menu = new MainMenu();
		menu.mount(document.body);
		return;
	}

	void enableWasmNoise();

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
