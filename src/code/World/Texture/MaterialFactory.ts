import type { SceneContext } from "@/code/Engine";

interface RawMaterial {
	uScale?: number;
	vScale?: number;
	diffuseTexture?: RawTexture;
	bumpTexture?: RawTexture;
	ambientTexture?: RawTexture;
	specularTexture?: RawTexture;
	freeze?(): void;
	dispose?(): void;
}

interface RawTexture {
	uScale?: number;
	vScale?: number;
}

export namespace MaterialFactory {
	const materialCache = new Map<string, RawMaterial>();

	function createTexture(
		_scene: SceneContext,
		_path: string,
		uvScale: number,
	): RawTexture {
		const tex: RawTexture = {};
		tex.uScale = uvScale;
		tex.vScale = uvScale;
		return tex;
	}

	export function createMaterialByFolder(
		scene: SceneContext,
		folder: string,
		uvScale = 1,
		extension = ".png",
		diff = true,
		nor = false,
		ao = false,
		spec = false,
	): RawMaterial {
		const cacheKey = `${folder},${uvScale},${extension},${diff},${nor},${ao},${spec}`;

		if (materialCache.has(cacheKey)) {
			return materialCache.get(cacheKey)!;
		}

		const mat: RawMaterial = {};

		const baseNameWithRes = folder.split("/").pop();
		if (!baseNameWithRes) {
			console.error("Could not parse folder name:", folder);
			return mat;
		}

		const parts = baseNameWithRes.split("_");
		if (parts.length < 2) {
			console.error("Invalid folder name:", folder);
			return mat;
		}

		const resolution = `_${parts.pop()}`;
		const baseName = parts.join("_");
		return buildMaterial(
			scene,
			mat,
			folder,
			baseName,
			resolution,
			extension,
			uvScale,
			diff,
			nor,
			ao,
			spec,
			cacheKey,
		);
	}

	function buildMaterial(
		scene: SceneContext,
		mat: RawMaterial,
		directory: string,
		baseName: string,
		resolution: string,
		extension: string,
		uvScale: number,
		diff: boolean,
		nor: boolean,
		ao: boolean,
		spec: boolean,
		cacheKey: string,
	): RawMaterial {
		if (diff) {
			const path = `${directory}/${baseName}_diff${resolution}${extension}`;
			mat.diffuseTexture = createTexture(scene, path, uvScale);
		}

		if (nor) {
			const path = `${directory}/${baseName}_nor${resolution}${extension}`;
			mat.bumpTexture = createTexture(scene, path, uvScale);
		}

		if (ao) {
			const path = `${directory}/${baseName}_ao${resolution}${extension}`;
			mat.ambientTexture = createTexture(scene, path, uvScale);
		}

		if (spec) {
			const path = `${directory}/${baseName}_spec${resolution}${extension}`;
			mat.specularTexture = createTexture(scene, path, uvScale);
		}

		mat.freeze?.();
		materialCache.set(cacheKey, mat);
		return mat;
	}

	export function getTexturePathFromFolder(
		folder: string,
		type = "diff",
		extension = ".png",
	): string | null {
		const baseNameWithRes = folder.split("/").pop();
		if (!baseNameWithRes) {
			console.error("Could not parse folder name:", folder);
			return null;
		}

		const parts = baseNameWithRes.split("_");

		let baseName: string;
		let resolution: string;

		if (parts.length < 2) {
			baseName = parts.join("_");
			resolution = "";
		} else {
			resolution = `_${parts.pop()!}`;
			baseName = parts.join("_");
		}
		return `${folder}/${baseName}_${type}${resolution}${extension}`;
	}

	export function disposeAll(): void {
		for (const mat of materialCache.values()) {
			mat.dispose?.();
		}
		materialCache.clear();
	}
}
