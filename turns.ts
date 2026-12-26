// Whose turn it is at a computer several people control. It has one pointer and one keyboard, so one person's input goes to
// the driver at a time, whatever screen or place they see it through. Five rules:
//
// - A turn ends when the driver has done all of it, nothing is held any more and the typing rested: not when it was sent.
// - What another does meanwhile waits for a second. Then it is left out, and they are told who and why.
// - Typing goes where the last click on the computer went. So it counts only for whoever's click that was, and once anything
//   of theirs was left out not for them either, until they click again (`#lose`).
// - Whoever holds a button or a key says again and again what they hold. What is not said comes up, and all of it when
//   nothing was heard for three seconds.
// - Whoever is at the computer comes first: from when the driver says that they use it until it says that they rest.

import { type InputRecord, isModifier, records } from "./protocol.ts";
import { type Held, letGo } from "./screen-input.ts";

/**
 * Why input was left out: another holds a button or a key, or is typing; someone uses the computer itself; the computer
 * still typed what the person gave it before, or did not take it; typing needs a click first; what they held came up, as
 * nothing of it was heard.
 */
export type Why = "holds" | "types" | "computer" | "late" | "refused" | "click" | "expired";

/** One person's page that controls the computer. */
export type Seat = {
	readonly name: string;
	/** Gives the driver `input` as this person's. */
	send(input: Uint8Array): void;
	/** Whether the driver has not done all of it yet; `Turns.done` tells when it has. */
	isBusy(): boolean;
	/** Whether what they did a moment ago may still be done. */
	may(): boolean;
	/** Tells them that something was left out, for what `by` was doing where someone was. */
	dropped(why: Why, by: string): void;
};

/** How long another's input waits for its turn. */
export const WAIT_MS = 1000;

/** How long after the driver typed something the keyboard is still that person's: longer than between two letters. */
export const TYPING_MS = 600;

/** How long the pointer stays with whoever moved it last. */
export const POINTER_MS = 500;

/** How long something held counts after the last its owner did or their page said of it. */
export const HELD_MS = 3000;

/** The most inputs that wait of one person: a hand does not do more in a second. */
const WAITING_MAX = 500;

/** What is known of a person with a seat. */
type Hand = {
	readonly seat: Seat;
	readonly buttons: Set<number>;
	readonly keys: Set<number>;
	/** When they last did something or their page said what they hold, and when the driver last typed for them. */
	heard: number;
	typed: number;
	/** The driver has a text or key of theirs that is not done yet. */
	isTyping: boolean;
};

/** Input that waits for its turn, since when, and what for. */
type Waiting = { readonly hand: Hand; input: InputRecord; readonly since: number; readonly other: Other };

/** What is in the way: why, and of whom where it is someone at the table. */
type Other = { readonly why: Why; readonly by: string };

/** The turns at one computer. */
export class Turns {
	readonly #hands = new Map<Seat, Hand>();
	#waiting: Waiting[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Who has the pointer. */
	#pointer: { readonly hand: Hand; readonly at: number } | undefined;
	/** Whose typing goes where they mean it: whoever clicked last, while nothing of theirs was left out since. */
	#focus: Hand | undefined;
	/** Someone uses the computer itself. */
	#isUsed = false;

	join(seat: Seat): void {
		const never = Number.NEGATIVE_INFINITY;
		const held = { buttons: new Set<number>(), keys: new Set<number>() };
		this.#hands.set(seat, { seat, ...held, heard: never, typed: never, isTyping: false });
	}

	/** Takes `seat` away: what they hold comes up, what waits of theirs is nobody's. */
	leave(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		this.#letGo(hand);
		this.#waiting = this.#waiting.filter((one) => one.hand !== hand);
		this.#hands.delete(seat);
		if (this.#pointer?.hand === hand) this.#pointer = undefined;
		if (this.#focus === hand) this.#focus = undefined;
		// The driver tells whoever takes control next how it stands then.
		if (this.#hands.size === 0) this.#isUsed = false;
		this.#next();
	}

	/** Takes message `body` of the person's input; throws on one that is none. */
	input(seat: Seat, body: Uint8Array): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		// What is over is over, however late this is looked at.
		this.#next();
		for (const input of records(body)) this.#take(hand, input);
		this.#next();
	}

	/** The person's page says what they hold now. */
	holding(seat: Seat, held: Held): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		this.#next();
		hand.heard = Date.now();
		const isAll =
			[...hand.buttons].every((one) => held.buttons.has(one)) && [...hand.keys].every((one) => held.keys.has(one));
		if (!isAll) this.#expire(hand);
		this.#next();
	}

	/**
	 * The driver has done something of `seat`'s, or left it out: `late`, as it came to it only after more than a second, or
	 * `refused` by the computer.
	 */
	done(seat: Seat, lost?: "late" | "refused"): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		if (hand.isTyping) {
			hand.typed = Date.now();
			hand.isTyping = seat.isBusy();
		}
		if (lost !== undefined) {
			// The driver takes nothing more of theirs until it hears this.
			hand.buttons.clear();
			hand.keys.clear();
			hand.seat.send(letGo());
			this.#lose(hand, { why: lost, by: "" });
		}
		this.#next();
	}

	/** The driver says that someone uses the computer itself, or that they rest. */
	used(isUsed: boolean): void {
		if (this.#isUsed === isUsed) return;
		this.#isUsed = isUsed;
		if (isUsed) {
			// The driver drops what it has of theirs. And the last click may be one there by now.
			this.#focus = undefined;
			for (const hand of this.#hands.values()) {
				const isCut = this.#letGo(hand);
				if (isCut || this.#waits(hand)) this.#lose(hand, { why: "computer", by: "" });
			}
		}
		this.#next();
	}

	#take(hand: Hand, input: InputRecord): void {
		const waiting = this.#waiting.find((one) => one.hand === hand);
		if (input.type === "release") {
			const isCut = this.#letGo(hand);
			if (waiting !== undefined) this.#lose(hand, waiting.other);
			else if (isCut && this.#focus === hand) this.#focus = undefined;
		} else {
			const other = waiting?.other ?? this.#blocker(hand, input);
			if (other === undefined) this.#do(hand, input);
			// A pointer that only moves is no loss: the others see where it points all the same.
			else if (waiting === undefined && (input.type === "move" || isUp(input))) return;
			else if (other.why === "types" || other.why === "holds") this.#wait(hand, input, other);
			else this.#lose(hand, other);
		}
	}

	#wait(hand: Hand, input: InputRecord, other: Other): void {
		const theirs = this.#waiting.filter((one) => one.hand === hand);
		const last = theirs.at(-1);
		// Of a move after a move only the last counts.
		if (last?.input.type === "move" && input.type === "move") last.input = input;
		else if (theirs.length < WAITING_MAX) this.#waiting.push({ hand, input, since: Date.now(), other });
		else this.#lose(hand, other);
	}

	#do(hand: Hand, input: InputRecord): void {
		const now = Date.now();
		hand.heard = now;
		// The pointer is another's for the moment: nothing is lost by it.
		if (input.type === "move" && hand.buttons.size === 0 && !this.#hasPointer(hand, now)) return;
		if (input.type === "button" || input.type === "key") {
			const held = input.type === "button" ? hand.buttons : hand.keys;
			if (input.down) held.add(input.code);
			else if (!held.delete(input.code)) return;
		}
		if (input.type === "button" && input.down) this.#focus = hand;
		if (isTyping(input)) {
			hand.typed = now;
			hand.isTyping = true;
		}
		if (["move", "button", "scroll"].includes(input.type)) this.#pointer = { hand, at: now };
		hand.seat.send(input.bytes);
	}

	#hasPointer(hand: Hand, now: number): boolean {
		return this.#pointer === undefined || this.#pointer.hand === hand || now - this.#pointer.at > POINTER_MS;
	}

	#holds(hand: Hand): boolean {
		return hand.buttons.size + hand.keys.size > 0;
	}

	#waits(hand: Hand): boolean {
		return this.#waiting.some((one) => one.hand === hand);
	}

	/** What keeps `hand` from doing `input` now. */
	#blocker(hand: Hand, input: InputRecord): Other | undefined {
		if (this.#isUsed) return { why: "computer", by: "" };
		if (isTyping(input) && this.#focus !== hand) return { why: "click", by: "" };
		const others = [...this.#hands.values()].filter((other) => other !== hand);
		const holder = others.find((other) => this.#holds(other));
		if (holder !== undefined) return { why: "holds", by: holder.seat.name };
		// A wheel or a moving pointer changes nothing of where text goes: only while some is being typed they would be late.
		const rest = input.type === "move" || input.type === "scroll" ? 0 : TYPING_MS;
		const now = Date.now();
		const typist = others.find(({ seat, isTyping, typed }) => (isTyping && seat.isBusy()) || now - typed < rest);
		return typist && { why: "types", by: typist.seat.name };
	}

	/** Lets go of what `hand` holds, also of a text the driver still types for it; whether there was anything. */
	#letGo(hand: Hand): boolean {
		if (!this.#holds(hand) && !hand.seat.isBusy()) return false;
		hand.buttons.clear();
		hand.keys.clear();
		hand.seat.send(letGo());
		return true;
	}

	/** What `hand` holds comes up without its doing. */
	#expire(hand: Hand): void {
		this.#letGo(hand);
		this.#lose(hand, { why: "expired", by: "" });
	}

	/** The one way in which something is left out: with it goes all that waits, and typing until the next click. */
	#lose(hand: Hand, { why, by }: Other): void {
		this.#waiting = this.#waiting.filter((one) => one.hand !== hand);
		if (this.#focus === hand) this.#focus = undefined;
		hand.seat.dropped(why, by);
	}

	/** Ends what is over, does what can be done now of what waits, in the order it came, and looks again when it must. */
	#next(): void {
		clearTimeout(this.#timer);
		for (const hand of this.#hands.values()) {
			if (this.#holds(hand) && Date.now() - hand.heard >= HELD_MS) this.#expire(hand);
		}
		const stuck = new Set<Hand>();
		for (const waiting of [...this.#waiting]) {
			const { hand, input, since, other } = waiting;
			if (stuck.has(hand) || !this.#waiting.includes(waiting)) continue;
			if (Date.now() - since >= WAIT_MS || !hand.seat.may()) this.#lose(hand, other);
			else if (this.#blocker(hand, input)?.why === "click") this.#lose(hand, { why: "click", by: "" });
			else if (this.#blocker(hand, input) !== undefined) stuck.add(hand);
			else {
				this.#waiting.splice(this.#waiting.indexOf(waiting), 1);
				this.#do(hand, input);
			}
		}
		const look = this.#look();
		if (look !== undefined) this.#timer = setTimeout(() => this.#next(), Math.max(1, look - Date.now()));
	}

	/** When something is over by itself next: a wait, a hold, or the typing someone waits for. */
	#look(): number | undefined {
		const hands = [...this.#hands.values()];
		const times = [
			...this.#waiting.map(({ since }) => since + WAIT_MS),
			...hands.filter((hand) => this.#holds(hand)).map(({ heard }) => heard + HELD_MS),
			...(this.#waiting.length === 0 ? [] : hands.map(({ typed }) => typed + TYPING_MS)),
		];
		const now = Date.now();
		const ahead = times.filter((time) => time > now);
		return ahead.length === 0 ? undefined : Math.min(...ahead);
	}
}

function isUp(input: InputRecord): boolean {
	return (input.type === "button" || input.type === "key") && !input.down;
}

/** Whether `input` goes to where the focus is: a modifier alone goes nowhere. */
function isTyping(input: InputRecord): boolean {
	if (input.type === "key") return input.down && !isModifier(input.code);
	return input.type === "text" || input.type === "shortcut";
}
