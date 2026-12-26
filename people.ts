// Everyone who has a computer's screen open, together whatever place they see it through: who they are, which display they
// see and where they point.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { Point } from "./own.ts";

/** Someone else at the computer, as a page shows them; `id` tells them from the others there. */
export type Person = { readonly id: number; readonly name: string; readonly controls: boolean };

/** Someone with a screen open, as the others' pages need them. */
export type Member = {
	readonly name: string;
	readonly controls: boolean;
	readonly session: SessionId;
	/** Whether they have pictures of it now: a page behind another is nobody there. */
	readonly shows: boolean;
	/** Whether they are told of someone in `session`, who they are and where they point. */
	hears(session: SessionId): boolean;
	readonly display: number | undefined;
	people(others: readonly Person[]): void;
	pointed(id: number, at: Point | undefined): void;
};

/** The people at one computer. */
export class People {
	readonly #members = new Map<number, Member>();
	/** Those who point somewhere now. */
	readonly #pointing = new Set<number>();
	#last = 0;

	get isEmpty(): boolean {
		return this.#members.size === 0;
	}

	/** Adds `member`; its id. Each of the others hears of them. */
	join(member: Member): number {
		const id = ++this.#last;
		this.#members.set(id, member);
		this.changed();
		return id;
	}

	leave(id: number): void {
		if (this.#members.delete(id)) this.changed();
	}

	/** Tells everyone who else is there now. */
	changed(): void {
		for (const [id, member] of this.#members) {
			const others = [...this.#members].filter(
				([other, { session, shows }]) => other !== id && shows && member.hears(session),
			);
			member.people(others.map(([other, { name, controls }]) => ({ id: other, name, controls })));
		}
	}

	/** Passes on where person `id` points, to whoever sees the same display; `undefined`: nowhere any more. */
	points(id: number, at: Point | undefined): void {
		const from = this.#members.get(id);
		if (from === undefined || (at === undefined && !this.#pointing.delete(id))) return;
		if (at !== undefined) this.#pointing.add(id);
		for (const [other, member] of this.#members) {
			if (other !== id && member.hears(from.session) && (at === undefined || member.display === from.display))
				member.pointed(id, at);
		}
	}
}
