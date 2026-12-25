
import type { Vec3 } from "@/code/Engine";
import type { IControls } from "./IControls";

export interface IPlayerContext {
	readonly position: Vec3;
	keyboardControls: IControls<unknown>;
	readonly defaultKeyboardControls: IControls<unknown>;
}
