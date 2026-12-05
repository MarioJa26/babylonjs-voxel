// ---------------------------------------------------------------------------
// BlockIcon: renders a block's baked atlas tile as an HTML icon.
//
// The 3D world renders every block from the baked diffuse_atlas.png (25x25
// tiles in a 16x16 grid). Block icons for HUD/crafting used to reference the
// raw per-block source PNGs (blocks.json `path` -> /texture/<srcdir>/...),
// but those files are dev-only build inputs and are pruned from dist, so the
// icons 404'd in production. This module draws the icon straight from the
// atlas instead, so it works identically in dev and prod with no extra fetch.
//
// The atlas PNG is loaded once (module scope, fire-and-forget) and cached.
// applyBlockIcon() paints a tile onto the element when the atlas is ready;
// if it isn't loaded yet, the element shows nothing and is filled in on load.
//
// Items with no atlas tile (tools, gear) fall back to the item registry's
// own icon path via applyIconValue().
// ---------------------------------------------------------------------------

import { TILE_SIZE } from "@/code/World/Texture/AtlasPacker";
import { getAtlasTile } from "@/code/World/Texture/BlockTextures";

const ATLAS_DIFFUSE_URL = "/texture/diffuse_atlas.png";
const ATLAS_TILE_PX = TILE_SIZE;

let atlasPromise: Promise<ImageBitmap | null> | null = null;

function loadAtlas(): Promise<ImageBitmap | null> {
	atlasPromise ??= (async () => {
		try {
			const resp = await fetch(ATLAS_DIFFUSE_URL);
			if (!resp.ok) return null;
			const blob = await resp.blob();
			return await createImageBitmap(blob);
		} catch {
			return null;
		}
	})();
	return atlasPromise;
}

/**
 * Copies one atlas tile (col,row) into a detached canvas and returns it as a
 * PNG data URL. The tile is a 25x25 square, so the result is a 25x25 image
 * that CSS can scale to the icon size.
 */
function tileToDataUrl(
	bitmap: ImageBitmap,
	col: number,
	row: number,
): string | null {
	const size = ATLAS_TILE_PX;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	ctx.drawImage(bitmap, col * size, row * size, size, size, 0, 0, size, size);
	return canvas.toDataURL("image/png");
}

/**
 * Apply a block's atlas tile to an element.
 *
 * For `<img>` it sets `src` to a data URL once the atlas is ready. For other
 * elements it sets a CSS background so the tile is positioned without a fetch.
 * Resolves immediately if the atlas is already loaded, otherwise when it is.
 */
export function applyBlockIcon(
	element: Element,
	blockId: number,
): Promise<void> {
	const tile = getAtlasTile(blockId);
	if (!tile) {
		return applyIconValue(element, null);
	}
	return loadAtlas().then((bitmap) => {
		if (!bitmap) return;
		const url = tileToDataUrl(bitmap, tile[0], tile[1]);
		if (!url) return;
		applyIconValue(element, url);
	});
}

/**
 * Apply an icon that may already be a resolved value: a string (data URL or
 * an item-registry icon path) or a Promise of one. Used by the crafting icon
 * fallback for items without an atlas tile.
 */
export function applyIconValue(
	element: Element,
	source: string | null | Promise<string | null>,
): Promise<void> {
	const apply = (src: string | null): void => {
		if (element instanceof HTMLImageElement) {
			element.src = src ?? "";
		} else if (src) {
			const style = (element as HTMLElement).style;
			style.backgroundImage = `url(${src})`;
			style.backgroundSize = "contain";
			style.backgroundRepeat = "no-repeat";
			style.backgroundPosition = "center";
		}
	};

	if (source instanceof Promise) {
		return source.then(apply);
	}
	apply(source);
	return Promise.resolve();
}
