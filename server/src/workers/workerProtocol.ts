export const enum PendingTaskKindType {
	SINGLE,
	BATCH,
	RELIGHT,
}

export const TaskPriority = {
	Interactive: 0,

	Background: 1,

	Speculative: 2,
} as const;

export type TaskPriority = (typeof TaskPriority)[keyof typeof TaskPriority];
