/**
 * Shared tabbed settings shell used by the main-menu Options screen and the
 * in-game pause Settings panel. Categories become tabs across the top with a
 * single scrollable panel below, like a typical game options menu.
 */

import "@/style/settings-tabs.css";

export interface SettingsTabDefinition {
	readonly id: string;
	readonly label: string;
}

export interface SettingsTabs {
	/** Wrapper containing the tab bar and the panel body. */
	readonly element: HTMLElement;
	readonly tabBar: HTMLElement;
	readonly body: HTMLElement;
	/** Panel element for a tab id (falls back to the first tab). */
	readonly panel: (id: string) => HTMLElement;
	/** Activate a tab by id. */
	readonly select: (id: string) => void;
}

let nextTabsId = 0;

export function createSettingsTabs(
	definitions: readonly SettingsTabDefinition[],
): SettingsTabs {
	const first = definitions[0];
	if (first === undefined) {
		throw new Error("createSettingsTabs needs at least one tab");
	}

	const instanceId = `settings-tabs-${nextTabsId++}`;

	const element = document.createElement("div");
	element.className = "settings-tabs";

	const tabBar = document.createElement("div");
	tabBar.className = "settings-tab-bar";
	tabBar.setAttribute("role", "tablist");

	const body = document.createElement("div");
	body.className = "settings-tabs-body";

	const buttons = new Map<string, HTMLButtonElement>();
	const panels = new Map<string, HTMLElement>();

	for (const definition of definitions) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "settings-tab";
		button.id = `${instanceId}-tab-${definition.id}`;
		button.setAttribute("role", "tab");
		button.setAttribute(
			"aria-controls",
			`${instanceId}-panel-${definition.id}`,
		);
		button.setAttribute("aria-selected", "false");
		button.tabIndex = -1;
		button.textContent = definition.label;

		const panel = document.createElement("div");
		panel.className = "settings-tab-panel";
		panel.id = `${instanceId}-panel-${definition.id}`;
		panel.setAttribute("role", "tabpanel");
		panel.setAttribute("aria-labelledby", button.id);
		panel.hidden = true;

		button.addEventListener("click", () => select(definition.id));

		buttons.set(definition.id, button);
		panels.set(definition.id, panel);
		tabBar.appendChild(button);
		body.appendChild(panel);
	}

	function select(id: string): void {
		const target = buttons.has(id) ? id : first.id;
		for (const [tabId, button] of buttons) {
			const active = tabId === target;
			button.classList.toggle("active", active);
			button.setAttribute("aria-selected", String(active));
			button.tabIndex = active ? 0 : -1;
			const panel = panels.get(tabId);
			if (panel) {
				panel.hidden = !active;
				panel.classList.toggle("active", active);
			}
		}
	}

	tabBar.addEventListener("keydown", (event) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const ids = definitions.map((definition) => definition.id);
		const current = ids.findIndex((id) =>
			buttons.get(id)?.classList.contains("active"),
		);
		const delta = event.key === "ArrowRight" ? 1 : -1;
		const next = ids[(current + delta + ids.length) % ids.length];
		if (next === undefined) return;
		select(next);
		buttons.get(next)?.focus();
	});

	element.append(tabBar, body);
	select(first.id);

	return {
		element,
		tabBar,
		body,
		panel: (id) => panels.get(id) ?? panels.get(first.id) ?? body,
		select,
	};
}
