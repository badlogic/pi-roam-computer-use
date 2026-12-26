// The screens open now: in which session, of which machine, by whom. Nothing of it is stored: a screen is open in a session
// for as long as someone who may use the machine there has it open, as a terminal is there for whoever may read the session
// once someone opened it. Who may only read sees it that long.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";

/** One page with a machine's screen open in a session. */
export type Shower = {
	readonly session: SessionId;
	readonly machine: MachineId;
	/** What it is told when the screen is closed for everyone there. */
	closed(): void;
	/** What it is told when the screen is open there, or no longer. */
	look(): void;
};

/** Every page with a screen open, on this server. */
export class OpenScreens {
	/** Each page, and whether its person may use the machine. */
	readonly #pages = new Map<Shower, boolean>();
	readonly #watchers = new Set<() => void>();

	/** Notes `page`, whose person may use the machine or only read. */
	note(page: Shower, uses: boolean): void {
		if (this.#pages.get(page) === uses) return;
		const before = this.isOpen(page.session, page.machine);
		this.#pages.set(page, uses);
		this.#changed(page, before);
	}

	leave(page: Shower): void {
		const before = this.isOpen(page.session, page.machine);
		if (this.#pages.delete(page)) this.#changed(page, before);
	}

	/** Whether someone who may use `machine` in `session` has its screen open there. */
	isOpen(session: SessionId, machine: MachineId): boolean {
		return this.openIn(session).includes(machine);
	}

	/** The machines whose screens are open in `session`. */
	openIn(session: SessionId): MachineId[] {
		const open = [...this.#pages].filter(([page, uses]) => uses && page.session === session);
		return [...new Set(open.map(([{ machine }]) => machine))].sort();
	}

	/** Closes `machine`'s screen in `session` for everyone. */
	close(session: SessionId, machine: MachineId): void {
		for (const page of [...this.#pages.keys()])
			if (page.session === session && page.machine === machine) page.closed();
	}

	/** Calls `changed` whenever a screen is opened or closed anywhere; answers how to end it. */
	watch(changed: () => void): () => void {
		this.#watchers.add(changed);
		return () => this.#watchers.delete(changed);
	}

	#changed({ session, machine }: Shower, before: boolean): void {
		if (this.isOpen(session, machine) === before) return;
		for (const page of [...this.#pages.keys()]) if (page.session === session && page.machine === machine) page.look();
		for (const changed of this.#watchers) changed();
	}
}
