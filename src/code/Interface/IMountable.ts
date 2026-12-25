export interface IMountable {
	mount(user: unknown): void;
	dismount(user: unknown): void;
	isMounted(): boolean;
	getMountedUser?(): unknown;
}
