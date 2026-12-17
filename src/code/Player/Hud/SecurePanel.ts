import type { ItemSlot } from "../Inventory/ItemSlot";
import type { SecureContainer } from "../Inventory/SecureContainer";
import { SECURE_SLOT_COUNT } from "../Inventory/SecureContainerLayout";

/**
 * The secure-container row under the armour panel in the inventory screen.
 *
 * Purely presentational, like `ArmorPanel`: it places the slot nodes and
 * marks locked ones; the contents live in `SecureContainer`.
 */
export class SecurePanel {
	readonly container: HTMLDivElement;

	readonly #slotDivs: HTMLDivElement[] = [];

	constructor(private readonly secure: SecureContainer) {
		this.container = document.createElement("div");
		this.container.className = "secure-panel";

		const label = document.createElement("div");
		label.className = "secure-label";
		label.textContent = "Secure";
		this.container.appendChild(label);

		const row = document.createElement("div");
		row.className = "secure-slots";
		for (let i = 0; i < SECURE_SLOT_COUNT; i++) {
			const div = document.createElement("div");
			div.className = "inventory-slot secure-slot";
			row.appendChild(div);
			this.#slotDivs.push(div);
		}
		this.container.appendChild(row);

		secure.onUnlockedChanged = () => this.refreshLockState();
		this.refreshLockState();
	}

	public refreshLockState(): void {
		this.#slotDivs.forEach((div, i) => {
			const unlocked = this.secure.isSlotUnlocked(i);
			div.classList.toggle("is-locked", !unlocked);
			div.title = unlocked
				? "Secure container - contents survive death"
				: `Locked - unlocks at level ${i === 2 ? 15 : 30}`;
		});
	}

	/** Point each ItemSlot at its own DOM node. */
	public adoptSlots(slots: readonly ItemSlot[]): void {
		slots.forEach((slot, i) => {
			const host = this.#slotDivs[i];
			if (host !== undefined) slot.divItemSlot = host;
		});
	}

	public dispose(): void {
		this.container.remove();
	}
}
