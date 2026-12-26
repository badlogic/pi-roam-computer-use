// Whose turn it is at a computer several people control. It has one pointer and one keyboard, so one person's input goes to
// the driver at a time, whatever screen or place they see it through. Five rules:
//
// - A turn ends when the driver has done all of it, nothing is held any more and the typing rested: not when it was sent.
// - What another does meanwhile waits for a second. Then it is left out, and they are told who and why.
// - Someone whose click or key was left out would type into the wrong place: their typing is left out too, until they click
//   or press that key again and it gets through.
// - Whoever holds a button or a key says so again and again. Without that it comes up by itself after three seconds.
// - Whoever is at the computer comes first: from when the driver says that they use it until it says that they rest.

import { type InputRecord, isModifier, records } from "./protocol.ts";
import { letGo } from "./screen-input.ts";

/**
 * Why input was left out: another holds a button or a key, or is typing; someone uses the computer itself; what the person
 * did right before was left out; what they held came up, as nothing of it was heard.
 */
export type Why = "holds" | "types" | "computer" | "before" | "expired";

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

/** How long something held counts after the last input of its owner: a page repeats its last move meanwhile. */
export const HELD_MS = 3000;

/** The most inputs that wait of one person: a hand does not do more in a second. */
const WAITING_MAX = 500;

/** What is known of a person with a seat. */
type Hand = {
	readonly seat: Seat;
	readonly buttons: Set<number>;
	readonly keys: Set<number>;
	/** When they last did something at all, when they last tried to type, and when the driver last typed for them. */
	acted: number;
	tried: number;
	typed: number;
	isTyping: boolean;
	/** What was left out and their typing depends on. */
	lost: InputRecord | undefined;
};

type Waiting = { readonly hand: Hand; input: InputRecord; readonly since: number };

/** The turns at one computer. */
export class Turns {
	readonly #hands = new Map<Seat, Hand>();
	#waiting: Waiting[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Who has the pointer. */
	#pointer: { readonly hand: Hand; readonly at: number } | undefined;
	/** Someone uses the computer itself. */
	#isUsed = false;

	join(seat: Seat): void {
		const never = Number.NEGATIVE_INFINITY;
		const times = { acted: never, tried: never, typed: never };
		this.#hands.set(seat, { seat, buttons: new Set(), keys: new Set(), ...times, isTyping: false, lost: undefined });
	}

	/** Takes `seat` away: what they hold comes up, what waits of theirs is nobody's. */
	leave(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		this.#letGo(hand);
		this.#hands.delete(seat);
		if (this.#pointer?.hand === hand) this.#pointer = undefined;
		// The driver tells whoever takes control next how it stands then.
		if (this.#hands.size === 0) this.#isUsed = false;
		this.#next();
	}

	/** Takes message `body` of the person's input; throws on one that is none. */
	input(seat: Seat, body: Uint8Array): void {
		const hand = this.#hands.get(seat);
		if (hand === undefined) return;
		for (const input of records(body)) this.#take(hand, input);
		this.#next();
	}

	/** The driver has done something of `seat`'s. */
	done(seat: Seat): void {
		const hand = this.#hands.get(seat);
		if (hand?.isTyping === true) hand.typed = Date.now();
		this.#next();
	}

	/** The driver says that someone uses the computer itself, or that they rest. */
	used(isUsed: boolean): void {
		if (this.#isUsed === isUsed) return;
		this.#isUsed = isUsed;
		if (isUsed) {
			for (const hand of this.#hands.values()) {
				const isAffected = this.#holds(hand) || hand.seat.isBusy() || this.#waits(hand);
				// The driver drops what it has of theirs, whatever it was.
				if (isAffected) this.#drop(hand, "computer", "", ANY_CLICK);
				this.#letGo(hand);
			}
		}
		this.#next();
	}

	#take(hand: Hand, input: InputRecord): void {
		if (input.type === "release") this.#letGo(hand);
		else if (this.#followsLost(hand, input)) hand.seat.dropped("before", "");
		else if (this.#waits(hand)) this.#wait(hand, input);
		else {
			const other = this.#blocker(hand, input);
			if (other === undefined) this.#do(hand, input);
			// A pointer that only moves is no loss: the others see where it points all the same.
			else if (input.type === "move" || isUp(input)) return;
			else if (other.why === "computer") this.#drop(hand, other.why, other.by, input);
			else this.#wait(hand, input);
		}
	}

	/** Whether `input` is typing that needs something which was left out, and does not make up for it. */
	#followsLost(hand: Hand, input: InputRecord): boolean {
		if (!isTyping(input)) return false;
		const now = Date.now();
		const rested = now - hand.tried > WAIT_MS;
		hand.tried = now;
		return hand.lost !== undefined && !makesUpFor(input, hand.lost, rested);
	}

	#wait(hand: Hand, input: InputRecord): void {
		const theirs = this.#waiting.filter((one) => one.hand === hand);
		const last = theirs.at(-1);
		// Of a move after a move only the last counts.
		if (last?.input.type === "move" && input.type === "move") last.input = input;
		else this.#waiting.push({ hand, input, since: Date.now() });
		const other = this.#blocker(hand, input);
		if (theirs.length >= WAITING_MAX) this.#drop(hand, other?.why ?? "holds", other?.by ?? "", input);
	}

	#do(hand: Hand, input: InputRecord): void {
		const now = Date.now();
		hand.acted = now;
		// The pointer is another's for the moment: nothing is lost by it.
		if (input.type === "move" && hand.buttons.size === 0 && !this.#hasPointer(hand, now)) return;
		if (input.type === "button" || input.type === "key") {
			const held = input.type === "button" ? hand.buttons : hand.keys;
			if (input.down) held.add(input.code);
			else if (!held.delete(input.code)) return;
		}
		if (isTyping(input) || (input.type === "button" && input.down)) hand.lost = undefined;
		if (isTyping(input)) hand.typed = now;
		if (input.type !== "move") hand.isTyping = isTyping(input);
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

	/** Who keeps `hand` from doing `input` now, and why. */
	#blocker(hand: Hand, input: InputRecord): { readonly why: Why; readonly by: string } | undefined {
		if (this.#isUsed) return { why: "computer", by: "" };
		const others = [...this.#hands.values()].filter((other) => other !== hand);
		const holder = others.find((other) => this.#holds(other));
		if (holder !== undefined) return { why: "holds", by: holder.seat.name };
		// A wheel or a moving pointer changes nothing of where text goes.
		if (input.type === "move" || input.type === "scroll") return undefined;
		const now = Date.now();
		const typist = others.find(({ seat, typed }) => seat.isBusy() || now - typed < TYPING_MS);
		return typist && { why: "types", by: typist.seat.name };
	}

	/** Lets go of what `hand` holds, also of a text the driver still types for it, and forgets what waits of it. */
	#letGo(hand: Hand): void {
		this.#forget(hand);
		if (!this.#holds(hand) && !hand.seat.isBusy()) return;
		hand.buttons.clear();
		hand.keys.clear();
		hand.seat.send(letGo());
	}

	#forget(hand: Hand): void {
		this.#waiting = this.#waiting.filter((one) => one.hand !== hand);
	}

	/** Leaves out `input` and all that waits of `hand`, and tells its person. */
	#drop(hand: Hand, why: Why, by: string, input: InputRecord): void {
		const all = [...this.#waiting.filter((one) => one.hand === hand).map((one) => one.input), input];
		hand.lost = mostLost(hand.lost === undefined ? all : [hand.lost, ...all]);
		this.#forget(hand);
		hand.seat.dropped(why, by);
	}

	/** Does what can be done now of what waits, in the order it came, and ends what is over; looks again when it must. */
	#next(): void {
		clearTimeout(this.#timer);
		const now = Date.now();
		for (const hand of this.#hands.values()) {
			if (!this.#holds(hand) || now - hand.acted < HELD_MS) continue;
			this.#letGo(hand);
			hand.seat.dropped("expired", "");
		}
		const stuck = new Set<Hand>();
		for (const waiting of [...this.#waiting]) {
			const { hand, input, since } = waiting;
			if (stuck.has(hand) || !this.#waiting.includes(waiting)) continue;
			const other = this.#blocker(hand, input);
			if (!hand.seat.may()) this.#forget(hand);
			else if (now - since >= WAIT_MS) this.#drop(hand, other?.why ?? "types", other?.by ?? "", input);
			else if (other !== undefined) stuck.add(hand);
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
			...hands.filter((hand) => this.#holds(hand)).map(({ acted }) => acted + HELD_MS),
			...(this.#waiting.length === 0 ? [] : hands.map(({ typed }) => typed + TYPING_MS)),
		];
		const now = Date.now();
		const ahead = times.filter((time) => time > now);
		return ahead.length === 0 ? undefined : Math.min(...ahead);
	}
}

/** What stands for something unknown that was left out: only a click makes up for it. */
const ANY_CLICK: InputRecord = { type: "button", code: 0, down: true, bytes: new Uint8Array(0) };

function isUp(input: InputRecord): boolean {
	return (input.type === "button" || input.type === "key") && !input.down;
}

/** Whether `input` goes to where the focus is: a modifier alone goes nowhere. */
function isTyping(input: InputRecord): boolean {
	if (input.type === "key") return input.down && !isModifier(input.code);
	return input.type === "text" || input.type === "shortcut";
}

/** Of what was left out, what typing depends on most: a click before a key or shortcut before text. */
function mostLost(all: readonly InputRecord[]): InputRecord | undefined {
	return (
		all.find((input) => input.type === "button" && input.down) ??
		all.find((input) => isTyping(input) && input.type !== "text") ??
		all.find((input) => input.type === "text")
	);
}

/** Whether typing `input` makes up for `lost`: the same key or shortcut again; for lost text a new start after a rest. */
function makesUpFor(input: InputRecord, lost: InputRecord, rested: boolean): boolean {
	if (lost.type === "text") return rested;
	return lost.type !== "button" && rested && Buffer.compare(input.bytes, lost.bytes) === 0;
}
