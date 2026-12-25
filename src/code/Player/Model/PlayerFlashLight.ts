import {
	createSpotLight,
	type FreeCamera,
	type SceneContext,
	type SpotLight,
} from "@/code/Engine";

export class PlayerFlashLight {
	#flashlight: SpotLight;
	#enabled = false;

	constructor(scene: SceneContext, playerCamera: FreeCamera) {
		const pos: [number, number, number] = [
			playerCamera.position.x,
			playerCamera.position.y,
			playerCamera.position.z,
		];
		this.#flashlight = createSpotLight(
			pos,
			[0, 0, 1],
			Math.PI / 4,
			1.2,
			1.5,
		);
		this.#flashlight.diffuse = [1, 1, 0.5];
		this.#flashlight.specular = [1, 1, 1];
		this.#flashlight.range = 210;
		const flAny = this.#flashlight as unknown as {
			setEnabled?(v: boolean): void;
			dispose?(): void;
		};
		flAny.setEnabled?.(false);
		this.#flashlight.parent = playerCamera;
		void scene;
	}

	public toggle() {
		this.#enabled = !this.#enabled;
		(
			this.#flashlight as unknown as { setEnabled?(v: boolean): void }
		).setEnabled?.(this.#enabled);
	}

	public dispose(): void {
		(this.#flashlight as unknown as { dispose?(): void }).dispose?.();
	}
}
