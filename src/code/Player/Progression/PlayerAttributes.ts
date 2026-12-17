/**
 * Player attribute-modifier layer.
 *
 * A single place where systems (mods today, runes and buffs later) push
 * multiplicative modifiers onto player attributes, and consumers (the
 * movement motor, ...) read the combined value. Modifiers are keyed by
 * source, so re-applying from the same source replaces instead of stacking,
 * and removing a source (unequipping a mod) drops exactly its contribution.
 *
 * Only attributes that are actually consumed belong here - add a key when a
 * system starts reading it.
 */
export type AttributeKey = "moveSpeed" | "jumpHeight";

type AttributeModifier = {
	source: string;
	key: AttributeKey;
	multiplier: number;
};

export class PlayerAttributes {
	#modifiers = new Map<string, AttributeModifier>();

	/**
	 * Set (or replace) the modifier a source contributes to one attribute.
	 * A multiplier of 1 is equivalent to no modifier.
	 */
	public set(source: string, key: AttributeKey, multiplier: number): void {
		if (!Number.isFinite(multiplier) || multiplier <= 0) {
			this.#modifiers.delete(source);
			return;
		}
		this.#modifiers.set(source, { source, key, multiplier });
	}

	/** Drop everything a source contributed (e.g. a mod was unequipped). */
	public remove(source: string): void {
		this.#modifiers.delete(source);
	}

	/** Product of every multiplier on an attribute; 1 when unmodified. */
	public getMultiplier(key: AttributeKey): number {
		let result = 1;
		for (const modifier of this.#modifiers.values()) {
			if (modifier.key === key) result *= modifier.multiplier;
		}
		return result;
	}

	/** Apply the layer to a base value. */
	public apply(key: AttributeKey, base: number): number {
		return base * this.getMultiplier(key);
	}
}
