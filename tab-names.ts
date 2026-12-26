// The names of the remote desktops' tabs as this browser saw them last, by the tab's id: a tab has its computer's name from
// the first moment after a reload, before the session's tabs and machines are there.

import type { TabId } from "./own.ts";

const KEY = "badlogic.mac-cu.tab-names";

/** The most remembered: the oldest go first. */
const NAMES_MAX = 60;

function read(): Record<string, string> {
	try {
		const names: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
		return typeof names === "object" && names !== null ? (names as Record<string, string>) : {};
	} catch {
		return {};
	}
}

/** The name of tab `tab` when it was seen last. */
export function nameOfTab(tab: TabId | undefined): string | undefined {
	const name = tab === undefined ? undefined : read()[tab];
	return typeof name === "string" && name !== "" ? name : undefined;
}

export function rememberTab(tab: TabId, name: string): void {
	const { [tab]: before, ...others } = read();
	if (before === name) return;
	const names = Object.fromEntries([...Object.entries(others), [tab, name]].slice(-NAMES_MAX));
	try {
		localStorage.setItem(KEY, JSON.stringify(names));
	} catch {
		// A browser that keeps nothing: the name comes a moment later.
	}
}
