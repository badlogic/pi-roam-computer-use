// The driver's protocol as the plugin speaks it (`docs/protocol.md`; the macOS driver's side is `driver/wire.swift`):
// frames of a length, a kind, an id and a body. No text encoding of pictures anywhere: bytes stay bytes.

import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-roam/v1";

/** The protocol's version, in a driver's first message. */
export const PROTOCOL = 2;

/** The kinds of messages. */
export const KIND = {
	hello: 1,
	request: 2,
	answer: 3,
	failure: 4,
	bytes: 5,
	event: 6,
	video: 7,
	still: 8,
	input: 9,
	feedback: 10,
	/** Where someone points in the picture: between pages and the server only, no driver hears of it. */
	point: 11,
	/** What a page's person holds down, again and again while they do: likewise. */
	holding: 12,
} as const;

/** In a frame's kind: more of the message follows. */
const MORE = 0x80;

/** The most a frame says it carries. */
const FRAME_MAX = 1 << 20;

/** What a stream may have unfinished: how large one message put together may be, and how many may be under way. */
export type DecoderLimits = { readonly message: number; readonly unfinished: number };

/** What the driver may send in pieces: its pictures. */
const PICTURES: DecoderLimits = { message: 64 << 20, unfinished: 16 };

/** The size of a long message's pieces. */
const PIECE = 64 << 10;

/** The bytes before a frame's body: its length, its kind and its id. */
const HEAD = 9;

/** One message, put together from its pieces. */
export type Message = { readonly kind: number; readonly id: number; readonly body: Uint8Array<ArrayBuffer> };

/** Message `kind` of `id` as the frames that carry it, one after the other. */
export function encode(kind: number, id: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
	const pieces = Math.max(1, Math.ceil(body.length / PIECE));
	const out = new Uint8Array(body.length + pieces * HEAD);
	const view = new DataView(out.buffer);
	for (let piece = 0, at = 0; piece < pieces; piece++) {
		const part = body.subarray(piece * PIECE, (piece + 1) * PIECE);
		view.setUint32(at, part.length + HEAD - 4, true);
		out[at + 4] = piece < pieces - 1 ? kind | MORE : kind;
		view.setUint32(at + 5, id, true);
		out.set(part, at + HEAD);
		at += HEAD + part.length;
	}
	return out;
}

/** The kind and id a whole frame names, and whether it is all of its message (a later piece says so too). */
export function frameHead(frame: Uint8Array): { readonly kind: number; readonly id: number; readonly last: boolean } {
	const [, , , , kind] = frame;
	return {
		kind: kind! & ~MORE,
		id: new DataView(frame.buffer, frame.byteOffset).getUint32(5, true),
		last: (kind! & MORE) === 0,
	};
}

/** The body of a whole frame. */
export function frameBody(frame: Uint8Array): Uint8Array {
	return frame.subarray(HEAD);
}

/** Frame `frame` as one of id `id`: the same bytes, the id written over. */
export function readdressed(frame: Uint8Array, id: number): Uint8Array {
	new DataView(frame.buffer, frame.byteOffset).setUint32(5, id, true);
	return frame;
}

/** Puts a stream of bytes, chunked anyhow, back together into messages. */
export class Decoder {
	readonly #take: (message: Message) => void;
	/** Takes a frame as it is, when it answers so: what only passes through is never put together. */
	readonly #pass: (frame: Uint8Array<ArrayBuffer>) => boolean;
	/** Bytes not taken yet, in their chunks, and how many. */
	#chunks: Uint8Array[] = [];
	#length = 0;
	/** Pieces of messages that are not whole yet, by kind and id, and their bytes. */
	readonly #parts = new Map<string, { readonly pieces: Uint8Array[]; size: number }>();
	readonly #limits: DecoderLimits;

	constructor(
		take: (message: Message) => void,
		pass: (frame: Uint8Array<ArrayBuffer>) => boolean = () => false,
		limits = PICTURES,
	) {
		this.#take = take;
		this.#pass = pass;
		this.#limits = limits;
	}

	/** Takes the next bytes. Throws when they break the protocol: the stream can't be read any further. */
	push(chunk: Uint8Array): void {
		this.#chunks.push(chunk);
		this.#length += chunk.length;
		for (;;) {
			if (this.#length < 4) return;
			const head = this.#peek(4);
			const length = new DataView(head.buffer, head.byteOffset).getUint32(0, true);
			if (length < HEAD - 4 || length > FRAME_MAX) throw new Error(`a frame of ${length} bytes`);
			if (this.#length < length + 4) return;
			this.#frame(this.#read(length + 4));
		}
	}

	/** Forgets what is unfinished of the pictures of views before `view`: their rest may never come. */
	forgetBefore(view: number): void {
		for (const key of this.#parts.keys()) {
			const [kind, id] = key.split(" ").map(Number);
			if ((kind === KIND.video || kind === KIND.still) && id! < view) this.#parts.delete(key);
		}
	}

	#frame(frame: Uint8Array<ArrayBuffer>): void {
		if (this.#pass(frame)) return;
		const { kind, id, last } = frameHead(frame);
		const body = frame.subarray(HEAD);
		const key = `${kind} ${id}`;
		const parts = this.#parts.get(key) ?? { pieces: [], size: 0 };
		parts.pieces.push(body);
		parts.size += body.length;
		// An empty piece brings its message no nearer to its end.
		if (parts.size > this.#limits.message || (!last && body.length === 0)) throw new Error("a message without end");
		if (last) {
			this.#parts.delete(key);
			this.#take({ kind, id, body: parts.pieces.length === 1 ? body : joined(parts.pieces) });
			return;
		}
		this.#parts.set(key, parts);
		if (this.#parts.size > this.#limits.unfinished) throw new Error("too many messages without end");
	}

	/** The first `count` bytes, left where they are. */
	#peek(count: number): Uint8Array {
		if (this.#chunks[0]!.length >= count) return this.#chunks[0]!;
		this.#chunks = [joined(this.#chunks)];
		return this.#chunks[0]!;
	}

	/** Takes the first `count` bytes. */
	#read(count: number): Uint8Array<ArrayBuffer> {
		const out = new Uint8Array(count);
		for (let have = 0; have < count; ) {
			const chunk = this.#chunks[0]!;
			const part = chunk.subarray(0, count - have);
			out.set(part, have);
			have += part.length;
			if (part.length === chunk.length) this.#chunks.shift();
			else this.#chunks[0] = chunk.subarray(part.length);
		}
		this.#length -= count;
		return out;
	}
}

function sizeOf(parts: readonly Uint8Array[]): number {
	return parts.reduce((size, part) => size + part.length, 0);
}

/** `parts` in one piece. */
function joined(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(sizeOf(parts));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** The longest text a request takes. */
const TEXT_MAX = 100_000;

/** The farthest one request scrolls, in points: more would keep the driver from everyone else. */
export const SCROLL_MAX = 10_000;

/** A place in a window, in its points; and how far to scroll. */
export const Place = num({ min: 0, max: 100_000 });
export const Scroll = num({ min: -SCROLL_MAX, max: SCROLL_MAX });

/** What an agent asks of a driver: `do` and the fields it takes (`docs/protocol.md`, "Requests"). */
export const Command = obj({
	do: oneOf(
		"status",
		"permissions",
		"apps",
		"tree",
		"screenshot",
		"press",
		"type",
		"key",
		"click",
		"scroll",
		"close_menu",
	),
	app: opt(str({ min: 1, max: 300 })),
	window: opt(str({ min: 1, max: 300 })),
	ref: opt(str({ max: 20 })),
	label: opt(str({ max: 1000 })),
	role: opt(str({ max: 60 })),
	x: opt(Place),
	y: opt(Place),
	text: opt(str({ max: TEXT_MAX })),
	replace: opt(bool()),
	key: opt(str({ min: 1, max: 60 })),
	menu: opt(str({ min: 1, max: 300 })),
	choose: opt(str({ min: 1, max: 300 })),
	contextMenu: opt(bool()),
	button: opt(oneOf("left", "right")),
	count: opt(int({ min: 1, max: 100 })),
	dx: opt(Scroll),
	dy: opt(Scroll),
	limit: opt(int({ min: 1, max: 5000 })),
	offscreen: opt(bool()),
	see: opt(oneOf("changes", "screenshot")),
	size: opt(int({ min: 64, max: 4096 })),
	region: opt(arr(Place, { min: 4, max: 4 })),
	mayDisturb: opt(bool()),
});

/** What an agent asks of a driver (see `Command`). */
export type Command = Static<typeof Command>;

/** A permission as a driver's status says it, named as its system's settings name it. */
export const Permission = obj({ id: str(), name: str(), granted: bool() });

/** A permission (see `Permission`). */
export type Permission = Static<typeof Permission>;

/** A driver's status: what a person has to know of a computer before anything works on it. */
export type DriverStatus = {
	readonly system: string;
	readonly osVersion: string;
	readonly locked: boolean;
	readonly permissions: readonly Permission[];
	/** The program its system's settings list for the permissions. */
	readonly holder?: { readonly name: string; readonly path: string };
	/** Why nothing works there now, in words for a person: nobody is signed in at its screen. */
	readonly problem?: string;
};

/** One record of a viewer's input (`docs/protocol.md`, "Input"), its bytes as they came. */
export type InputRecord = { readonly bytes: Uint8Array } & (
	| { readonly type: "move" | "scroll" | "text" | "shortcut" | "release" }
	| { readonly type: "button" | "key"; readonly code: number; readonly down: boolean }
);

/** The records of input message `body`, one after the other; throws on what is none. */
export function records(body: Uint8Array): InputRecord[] {
	const found: InputRecord[] = [];
	const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
	for (let at = 0; at < body.length; ) {
		const length = lengthOf(view, at);
		if (length === undefined || at + length > body.length) throw new Error("input that is no record");
		const bytes = body.subarray(at, at + length);
		at += length;
		found.push(recordOf(bytes));
	}
	return found;
}

/** Record `bytes`; throws on a button or key no driver knows: it would count as held and never come up. */
function recordOf(bytes: Uint8Array): InputRecord {
	const [number, second, third, fourth] = bytes;
	if (number === 2) {
		if (second! > 2) throw new Error(`no button ${second}`);
		return { type: "button", code: second!, down: third !== 0, bytes };
	}
	if (number === 4) {
		const code = third! | (fourth! << 8);
		if (!KEYS.has(code)) throw new Error(`no key ${code}`);
		return { type: "key", code, down: second !== 0, bytes };
	}
	return { type: TYPES[number!]!, bytes };
}

/**
 * The keys a driver knows, as USB HID usages: letters to the arrows without print screen and its like, Enter of the keypad,
 * the key left of 1, and the modifiers. Not Caps Lock, which is on or off and not held: letters come as they are written.
 */
const KEYS: ReadonlySet<number> = new Set([
	...Array.from({ length: 0x46 - 0x04 }, (_, at) => 0x04 + at).filter((code) => code !== 0x32 && code !== 0x39),
	...Array.from({ length: 0x53 - 0x4a }, (_, at) => 0x4a + at),
	...[0x58, 0x64],
	...Array.from({ length: 8 }, (_, at) => 0xe0 + at),
]);

/** Whether key `code` only changes what others do: Shift, Control, Option, Command. */
export function isModifier(code: number): boolean {
	return code >= 0xe0 && code <= 0xe7;
}

/** The records that hold nothing down, by their number. */
const TYPES: Readonly<Record<number, "move" | "scroll" | "text" | "shortcut" | "release">> = {
	1: "move",
	3: "scroll",
	5: "text",
	6: "shortcut",
	7: "release",
};

/**
 * The longest text in one record. The computer takes seconds to type it, and everyone else waits meanwhile; in more than
 * one record someone else's could come in between.
 */
export const TEXT_BYTES = 20_000;

/** How long the record at `at` is; none for one that is unknown or cut off. */
function lengthOf(view: DataView, at: number): number | undefined {
	const left = view.byteLength - at;
	switch (view.getUint8(at)) {
		case 1:
		case 4:
			return 5;
		case 2:
			return 8;
		case 3:
			return 9;
		case 5:
			if (left < 3 || view.getUint16(at + 1, true) > TEXT_BYTES) return undefined;
			return 3 + view.getUint16(at + 1, true);
		case 6:
			return left < 3 ? undefined : 3 + view.getUint8(at + 2);
		case 7:
			return 1;
		default:
			return undefined;
	}
}
