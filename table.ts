// Several people at one computer. It has one pointer and one keyboard, so what they do goes in turns, kept here for each
// computer whatever screen or place they see it through: a drag or a held key is one person's until they let go, and so is
// the keyboard while someone types. What another does meanwhile waits for a moment and is then dropped, and they are told.
// The pointer follows whoever moved or clicked last. Each person's input goes to their own view, whose hands in the
// driver hold only what is theirs.

import type { Point } from "./own.ts";
import { type InputRecord, records } from "./protocol.ts";

/** Why someone's input has to wait: another holds a button or a key, is typing, or someone uses the computer itself. */
export type Busy = "holds" | "types" | "computer";

/** One person's page at a computer. */
export type Seat = {
	readonly name: string;
	/** Gives the computer `input` as this person's. */
	send(input: Uint8Array): void;
	/** Whether what they did a moment ago may still be done. */
	may(): boolean;
	/** Tells them that what they did was dropped, for what `by` was doing. */
	dropped(by: string, why: Busy): void;
};

/** How long another's input waits for its turn before it is dropped. */
export const WAIT_MS = 1000;

/** How long after a key or a text the keyboard is still that person's: longer than between two letters. */
export const TYPING_MS = 600;

/** How long the pointer stays with whoever moved it last. */
export const POINTER_MS = 500;

/** How long a held key counts without anything else from its owner, and a held button without any sign of their page. */
export const HELD_MS = 3000;

/** The most inputs that wait of one person: a hand does not do more in a second. */
const WAITING_MAX = 500;

/** What is known of a person at the table. */
type Hand = {
	readonly seat: Seat;
	readonly buttons: Set<number>;
	readonly keys: Set<number>;
	/** When they last did something, typed, and were heard of at all. */
	acted: number;
	typed: number;
	heard: number;
};

/** An input that waits for its turn. */
type Waiting = { readonly hand: Hand; input: InputRecord; readonly since: number };

/** Lets go of everything the person holds. */
const LET_GO = Uint8Array.of(7);

/** The turns at one computer. */
export class Table {
	readonly #hands = new Map<Seat, Hand>();
	#waiting: Waiting[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Who has the pointer. */
	#pointer: { readonly hand: Hand; at: number } | undefined;

	/** Whether anyone sits here. */
	get isEmpty(): boolean {
		return this.#hands.size === 0;
	}

	join(seat: Seat): void {
		this.#hands.set(seat, {
			seat,
			buttons: new Set(),
			keys: new Set(),
			acted: 0,
			typed: Number.NEGATIVE_INFINITY,
			heard: Date.now(),
		});
	}

	/** Takes `seat` away: what they hold comes up, what waits of theirs is nobody's. */
	leave(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		this.#letGo(hand);
		this.#hands.delete(seat);
		if (this.#pointer?.hand === hand) this.#pointer = undefined;
		this.#next();
	}

	/** The driver let go of what `seat` held by itself: someone uses the computer there. What waits of it is dropped. */
	interrupted(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		hand.buttons.clear();
		hand.keys.clear();
		this.#forget(hand);
		seat.dropped("", "computer");
		this.#next();
	}

	/** The person's page said something: whoever holds a button is still there. */
	heard(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand !== undefined) hand.heard = Date.now();
	}

	/** Takes message `body` of the person's input; throws on one that is none. */
	input(seat: Seat, body: Uint8Array): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		for (const input of records(body)) {
			if (input.type === "release") this.#letGo(hand);
			else if (this.#waiting.some((one) => one.hand === hand)) this.#wait(hand, input);
			else this.#try(hand, input);
		}
		this.#next();
	}

	#try(hand: Hand, input: InputRecord): void {
		if (this.#inTheWay(hand, input) === undefined) this.#do(hand, input);
		// A pointer that only moves is no loss: the others see where it points all the same.
		else if (input.type !== "move" && !isUp(input)) this.#wait(hand, input);
	}

	#wait(hand: Hand, input: InputRecord): void {
		const last = this.#waiting.findLast((one) => one.hand === hand);
		// Of a move after a move only the last counts.
		if (last !== undefined && last.input.type === "move" && input.type === "move") last.input = input;
		else if (this.#waiting.filter((one) => one.hand === hand).length < WAITING_MAX) {
			this.#waiting.push({ hand, input, since: Date.now() });
		} else this.#drop(hand, this.#inTheWay(hand, input));
	}

	/** Leaves out all that waits of `hand`: the rest of a click or a word without its beginning is something else. */
	#drop(hand: Hand, other: { readonly by: Hand; readonly why: Busy } | undefined): void {
		this.#forget(hand);
		if (other !== undefined) hand.seat.dropped(other.by.seat.name, other.why);
	}

	#forget(hand: Hand): void {
		this.#waiting = this.#waiting.filter((one) => one.hand !== hand);
	}

	#do(hand: Hand, input: InputRecord): void {
		const now = Date.now();
		hand.acted = now;
		switch (input.type) {
			case "move":
				// The pointer is another's for the moment: nothing is lost by it.
				if (hand.buttons.size === 0 && !this.#hasPointer(hand, now)) return;
				break;
			case "button":
				if (input.down) hand.buttons.add(input.code);
				else if (!hand.buttons.delete(input.code)) return;
				break;
			case "key":
				if (input.down) hand.keys.add(input.code);
				else if (!hand.keys.delete(input.code)) return;
				hand.typed = now;
				break;
			case "text":
				hand.typed = now;
				break;
		}
		if (["move", "button", "scroll"].includes(input.type)) this.#pointer = { hand, at: now };
		hand.seat.send(input.bytes);
	}

	#hasPointer(hand: Hand, now: number): boolean {
		return this.#pointer === undefined || this.#pointer.hand === hand || now - this.#pointer.at > POINTER_MS;
	}

	/** Who keeps `hand` from doing `input` now, and why. Whoever holds something and is gone by all signs lets go of it. */
	#inTheWay(
		hand: Hand,
		input: InputRecord,
	): { readonly by: Hand; readonly why: Busy; readonly until: number } | undefined {
		const now = Date.now();
		for (const other of this.#hands.values()) {
			if (other === hand) continue;
			if (other.buttons.size + other.keys.size > 0) {
				const until = (other.buttons.size > 0 ? other.heard : other.acted) + HELD_MS;
				if (now < until) return { by: other, why: "holds", until };
				this.#letGo(other);
			}
			// A wheel or a moving pointer changes nothing of where text goes.
			const until = other.typed + TYPING_MS;
			if (now < until && input.type !== "move" && input.type !== "scroll") return { by: other, why: "types", until };
		}
		return undefined;
	}

	/**
	 * Lets go of what `hand` holds, and forgets what waits of it. Who holds nothing sends nothing: letting go also ends a
	 * long text that is still being typed.
	 */
	#letGo(hand: Hand): void {
		this.#forget(hand);
		if (hand.buttons.size + hand.keys.size === 0) return;
		hand.buttons.clear();
		hand.keys.clear();
		hand.seat.send(LET_GO);
	}

	/** Does what can be done now of what waits, in the order it came; drops what waited too long; looks again in time. */
	#next(): void {
		clearTimeout(this.#timer);
		const now = Date.now();
		const stuck = new Set<Hand>();
		let look = Number.POSITIVE_INFINITY;
		for (const waiting of [...this.#waiting]) {
			const { hand, input, since } = waiting;
			if (stuck.has(hand) || !this.#waiting.includes(waiting)) continue;
			if (!hand.seat.may()) {
				this.#forget(hand);
				continue;
			}
			const other = this.#inTheWay(hand, input);
			if (other === undefined) {
				this.#waiting.splice(this.#waiting.indexOf(waiting), 1);
				this.#do(hand, input);
			} else if (now - since >= WAIT_MS) this.#drop(hand, other);
			else {
				stuck.add(hand);
				look = Math.min(look, other.until, since + WAIT_MS);
			}
		}
		if (look < Number.POSITIVE_INFINITY) this.#timer = setTimeout(() => this.#next(), Math.max(1, look - now));
	}
}

function isUp(input: InputRecord): boolean {
	return (input.type === "button" || input.type === "key") && !input.down;
}

/** A person at the computer besides the reader, as their page shows them: `seat` names them among the people there. */
export type Person = { readonly seat: number; readonly name: string; readonly controls: boolean };

/** Everyone who has a computer's screen open: who they are, which display they see and where they point. */
export class Company {
	readonly #members = new Map<number, Member>();
	#last = 0;

	get isEmpty(): boolean {
		return this.#members.size === 0;
	}

	/** Adds `member`; its number. Each of the others hears of them. */
	join(member: Member): number {
		const seat = ++this.#last;
		this.#members.set(seat, member);
		this.changed();
		return seat;
	}

	leave(seat: number): void {
		if (this.#members.delete(seat)) this.changed();
	}

	/** Tells everyone who else is there now. */
	changed(): void {
		for (const [seat, member] of this.#members) {
			const others = [...this.#members].filter(([other]) => other !== seat);
			member.people(others.map(([other, { name, controls }]) => ({ seat: other, name, controls })));
		}
	}

	/** Passes on where `seat` points, to whoever sees the same display; `undefined`: nowhere any more. */
	points(seat: number, at: Point | undefined): void {
		const from = this.#members.get(seat);
		if (from === undefined) return;
		for (const [other, member] of this.#members) {
			if (other !== seat && (at === undefined || member.display === from.display)) member.pointed(seat, at);
		}
	}
}

/** Someone with a screen open, as the others' pages need them. */
export type Member = {
	readonly name: string;
	readonly controls: boolean;
	readonly display: number | undefined;
	people(others: readonly Person[]): void;
	pointed(seat: number, at: Point | undefined): void;
};
