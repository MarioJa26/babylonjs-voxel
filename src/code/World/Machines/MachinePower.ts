/**
 * Power networks: cable components, their supply and demand, and the
 * per-machine power factor used for brownouts.
 */

import type { TrackedMachine } from "./MachineState";
import {
	activeMachines,
	clearPowerStructureDirty,
	isPowerStructureDirty,
	key,
	tracked,
} from "./MachineState";
import {
	GENERATOR_POWER,
	MACHINE_POWER_DEMAND,
	MachineKind,
	powerFactor,
} from "./MachineTypes";

const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
	[0, 0, 1],
	[1, 0, 0],
	[0, 0, -1],
	[-1, 0, 0],
	[0, 1, 0],
	[0, -1, 0],
];

type PowerComponent = {
	consumers: TrackedMachine[];
	generators: TrackedMachine[];
	/** Sum of the demand of everything on the component; constant per layout. */
	demand: number;
};

let powerComponents: PowerComponent[] = [];

/**
 * Group tracked machines into the cable networks they touch.
 *
 * Cables form connected components; a component's supply is the output of
 * burning generators adjacent to it, its demand the draw of adjacent machines.
 * The flood fill depends only on WHICH machines are tracked, so it runs when
 * the tracked set changes; updatePower then only re-reads burn state.
 */
export function rebuildPowerStructure(): void {
	clearPowerStructureDirty();
	powerComponents = [];

	const cablePositions = new Map<number, TrackedMachine>();
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) {
			cablePositions.set(machine.key, machine);
		}
	}
	if (cablePositions.size === 0) return;

	const visited = new Set<number>();

	for (const [startKey, start] of cablePositions) {
		if (visited.has(startKey)) continue;

		// Flood the cable component.
		const component: TrackedMachine[] = [];
		const queue = [start];
		visited.add(startKey);
		while (queue.length > 0) {
			const cable = queue.pop() as TrackedMachine;
			component.push(cable);
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const next = cablePositions.get(nk);
				if (next === undefined || visited.has(nk)) continue;
				visited.add(nk);
				queue.push(next);
			}
		}

		// Machines and generators touching this component.
		const members = new Map<number, TrackedMachine>();
		for (const cable of component) {
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const machine = tracked.get(nk);
				if (machine !== undefined) members.set(nk, machine);
			}
		}

		const consumers: TrackedMachine[] = [];
		const generators: TrackedMachine[] = [];
		let demand = 0;
		for (const machine of members.values()) {
			if (machine.kind === MachineKind.Generator) {
				generators.push(machine);
				continue;
			}
			demand += MACHINE_POWER_DEMAND[machine.kind];
			if (machine.kind !== MachineKind.Cable) consumers.push(machine);
		}

		powerComponents.push({ consumers, generators, demand });
	}
}

/**
 * Refresh each machine's power factor from the cached component layout.
 * Machines not touching a cable get 0 and fall back to their own fuel.
 */
export function updatePower(): void {
	// Power may have changed for anyone: wake every sleeping machine so it
	// re-evaluates against the new factor (once a second, so this is cheap).
	for (let i = 0; i < activeMachines.length; i++) {
		activeMachines[i].power = 0;
		activeMachines[i].sleep = 0;
	}

	for (const component of powerComponents) {
		let supply = 0;
		for (const generator of component.generators) {
			if (generator.record.burnRemaining > 0) supply += GENERATOR_POWER;
		}
		const factor = powerFactor(supply, component.demand);
		for (const consumer of component.consumers) consumer.power = factor;
	}
}

/** Rebuild when the tracked set changed, then refresh factors. */
export function refreshPower(): void {
	if (isPowerStructureDirty()) rebuildPowerStructure();
	updatePower();
}

/** Drop the cached components (teardown; the next refresh rebuilds). */
export function clearPowerState(): void {
	powerComponents = [];
}
