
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
