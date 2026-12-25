import { addVec3ToRef, type Mesh, type Quat, type Vec3 } from "@/code/Engine";
import type { IControls } from "@/code/Interface/IControls";
import type { IMountable } from "@/code/Interface/IMountable";
import { Quaternion, vec3Zero } from "@/code/Lib/Math";
import type { IPlayerBody } from "@/code/Player/Body/PlayerBody";
import type MountOptions from "./MountOptions";

export interface IMountableUser {
	readonly playerVehicle: IPlayerBody;
	readonly playerCamera: { zoomIn(): void; zoomOut(): void };
	keyboardControls: IControls<unknown>;
	readonly defaultKeyboardControls: IControls<unknown>;
}

export class Mount implements IMountable {
	public user: IMountableUser | null = null;
	public vehicle: Mesh;
	#keyBoardControls: IControls<unknown>;

	#mountOffset: Vec3;
	#mountRotationOffset: Quat;

	#physicsDisabled = false;
	#scratchPos = vec3Zero();
	#scratchRot = new Quaternion(0, 0, 0, 1);
	#scratchVehicleRot = new Quaternion(0, 0, 0, 1);

	static isMountableUser: (value: unknown) => value is IMountableUser = ((
		v: unknown,
	): v is IMountableUser => false) as (
		value: unknown,
	) => value is IMountableUser;

	constructor(
		vehicle: Mesh,
		keyBoardControls: IControls<unknown>,
		options: MountOptions = {},
	) {
		this.vehicle = vehicle;
		this.#keyBoardControls = keyBoardControls;
		this.#mountOffset = options.mountOffset ?? { x: 0, y: 0.9, z: 0 };
		this.#mountRotationOffset = options.mountRotationOffset ?? {
			x: 0,
			y: 0,
			z: 0,
			w: 1,
		};
	}

	isMounted(): boolean {
		return this.user !== null;
	}

	mount(user: unknown): boolean {
		if (Mount.isMountableUser(user)) {
			return this.#mountVehicle(user);
		}
		return false;
	}

	dismount(): boolean {
		if (!this.user) return false;

		const player = this.user;
		const vehicle = player.playerVehicle;

		player.keyboardControls.pressedKeys.clear();
		player.keyboardControls = player.defaultKeyboardControls;
		player.keyboardControls.pressedKeys.clear();
		vehicle.clearControlState();

		if (this.#physicsDisabled && vehicle.characterController) {
			this.enablePlayerPhysics(vehicle);
		}

		vehicle.displayCapsule.parent = null;

		this.user = null;
		this.#physicsDisabled = false;

		return true;
	}

	getMountedUser(): IMountableUser | null {
		return this.user;
	}

	getKeyBoardControls(): IControls<unknown> {
		return this.#keyBoardControls;
	}

	setMountOffset(offset: Vec3): void {
		this.#mountOffset = offset;

		if (this.user) {
			this.updateMountedPosition();
		}
	}

	setMountRotationOffset(rotationOffset: Quat): void {
		this.#mountRotationOffset = rotationOffset;

		if (this.user) {
			this.updateMountedPosition();
		}
	}

	update(): void {
		if (this.user && this.#physicsDisabled) {
			this.updateMountedPosition();
		}
	}

	#mountVehicle(player: IMountableUser): boolean {
		if (this.user) {
			if (this.user === player) this.dismount();
			return false;
		}

		player.keyboardControls.pressedKeys.clear();
		this.#keyBoardControls.pressedKeys.clear();

		this.user = player;
		this.user.keyboardControls = this.#keyBoardControls;
		player.playerVehicle.mount = this;

		this.disablePlayerPhysics(player.playerVehicle);
		this.updateMountedPosition();

		return true;
	}

	private updateMountedPosition(): void {
		if (!this.user) return;
		const playerBody = this.user.playerVehicle;
		addVec3ToRef(this.vehicle.position, this.#mountOffset, this.#scratchPos);

		playerBody.characterController.setPosition(this.#scratchPos);
		const rp = this.vehicle.rotationQuaternion;
		if (rp) {
			this.#scratchVehicleRot.copyFromFloats(rp.x, rp.y, rp.z, rp.w);
		} else {
			this.#scratchVehicleRot.copyFromFloats(0, 0, 0, 1);
		}
		this.#scratchVehicleRot.multiplyToRef(
			this.#mountRotationOffset as unknown as Quaternion,
			this.#scratchRot,
		);
		playerBody.displayCapsule.rotationQuaternion.copyFrom(this.#scratchRot);
	}

	private disablePlayerPhysics(player: IPlayerBody): void {
		player.characterController.setVelocity(vec3Zero());
		player.clearControlState();
		player.isMounted = true;
		this.#physicsDisabled = true;
	}

	private enablePlayerPhysics(playerVehicle: IPlayerBody): void {
		playerVehicle.isMounted = false;
		playerVehicle.mount = null;
		playerVehicle.clearControlState();
		this.#physicsDisabled = false;
	}
}
