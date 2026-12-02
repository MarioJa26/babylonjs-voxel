import { type Mesh, type SceneContext, type Vec3, vec3 } from "@babylonjs/lite";
import type { Mount } from "@/code/Entities/Mount/Mount";
import { setVec3 } from "@/code/Lib/Math";
import type { PlayerCamera } from "../Camera/PlayerCamera";
import type { SimpleCharacterController } from "./SimpleCharacterController";

export class PlayerBodyControlState {
	public inputDirection = vec3(0, 0, 0);
	public wantJump = 0;
	public isSprinting = false;
	public isFlying = false;
	public isJumpHeld = false;
	public isSneaking = false;

	public reset(): void {
		// Zero in place: WalkingControls/CustomBoatControls cache this exact
		// object reference, and the motor reads it live. Replacing it would
		// orphan every cached reference and silently kill keyboard movement.
		setVec3(this.inputDirection, 0, 0, 0);
		this.wantJump = 0;
		this.isSprinting = false;
		this.isJumpHeld = false;
		this.isSneaking = false;
	}
}

export interface IPlayerBody {
	scene: SceneContext;
	camera: PlayerCamera;
	inputDirection: Vec3;
	wantJump: number;
	isSprinting: boolean;
	isFlying: boolean;
	isJumpHeld: boolean;
	isSneaking: boolean;
	isClimbing: boolean;
	isMounted: boolean;
	mount: Mount | null;

	characterController: SimpleCharacterController;
	displayCapsule: Mesh;

	toggleFlying(): void;
	update(deltaTime: number): void;
	updateCameraAndVisuals(): void;

	lockMovementAtCurrentPosition(): void;
	unlockMovement(): void;
	isMovementLocked: boolean;
	clearControlState(): void;

	getSavedPosition(): Vec3;
	restoreSavedPosition(position: unknown): boolean;
}
