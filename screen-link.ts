// A page's connection to a screen: a WebSocket with the driver's own frames, opened with a fresh address each time and
// kept open by Chord's connection loop. It ends for good only when the person may no longer see the screen or it is gone.

import {
	type ChordErrorCode,
	type ConnectionState,
	type Context,
	isChordError,
	keepConnected,
	type LoopEnvironment,
	type LoopLink,
	type MessageData,
	type SocketEvents,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { Action } from "@earendil-works/pi-roam/v1/web";
import { CLOSE_CLOSED, CLOSE_FORBIDDEN, CLOSE_GONE, type Point, parsePoint, type ScreenRequest } from "./own.ts";
import type { Person } from "./people.ts";
import { Decoder, encode, KIND, type Message } from "./protocol.ts";
import type { Why } from "./turns.ts";

/** How a connection stands. */
export type LinkState = "connecting" | "open" | "lost" | "forbidden" | "gone" | "closed";

/** What the link tells its screen. */
export type LinkEvents = {
	onState(state: LinkState): void;
	/** A picture of view `view`. */
	onVideo(view: number, body: Uint8Array<ArrayBuffer>): void;
	onStill(view: number, body: Uint8Array<ArrayBuffer>): void;
	/** Where person `person` points now; nowhere: `undefined`. */
	onPoint(person: number, at: Point | undefined): void;
	/** News of view `view`; 0: of whichever is shown. */
	onEvent(
		view: number,
		event: {
			readonly stopped?: string;
			readonly byPerson?: boolean;
			readonly locked?: boolean;
			readonly controls?: boolean;
			readonly caret?: readonly [number, number];
			readonly pointer?: readonly [number, number];
			readonly shape?: string;
			readonly people?: readonly Person[];
			readonly dropped?: { readonly why: Why; readonly by: string };
		},
	): void;
};

/** Why the computer refused a request: the driver's failure as it is. */
export class Refused extends Error {
	readonly code: string;
	/** Why, in words for a person: where the server had some. */
	readonly said: MessageData | undefined;
	constructor(fields: { readonly code?: string; readonly message?: string; readonly said?: MessageData }) {
		super(fields.message ?? "");
		this.code = fields.code ?? "failed";
		this.said = fields.said;
	}
}

/** Asks the server for the socket's address: a call of the page's own, which may end before its answer. */
export type Attach = (context: Context) => Promise<{ readonly url: string }>;

/** Runs a call of the page's own, through the view's latest action. */
export type Run = Action["overlap"];

/** How often a sign of life is asked for, and how long a socket that brings nothing counts as alive. */
const PING_MS = 10_000;
const SILENCE_MS = 25_000;

/** What ends the connection for good: a close, or a refused address that no new try changes. */
const FINAL_CLOSES: ReadonlyMap<number, LinkState> = new Map([
	[CLOSE_FORBIDDEN, "forbidden"],
	[CLOSE_GONE, "gone"],
	[CLOSE_CLOSED, "closed"],
]);
const FINAL_REFUSALS: ReadonlyMap<ChordErrorCode, LinkState> = new Map([
	["forbidden", "forbidden"],
	["invalid", "forbidden"],
	["gone", "gone"],
]);

/** Chord's states of a connection, as the screen says them. */
const STATES: Readonly<Record<ConnectionState, LinkState>> = {
	connecting: "connecting",
	connected: "open",
	waiting: "lost",
};

type Waiting = { resolve(fields: Record<string, unknown>): void; reject(error: Error): void };

/** One screen's connection, from `start` until `stop`. */
export class ScreenLink {
	readonly #attach: Attach;
	readonly #runOf: () => Run;
	readonly #events: LinkEvents;
	readonly #waiting = new Map<number, Waiting>();
	#loop: { stop(): void } | undefined;
	#socket: WebSocket | undefined;
	#decoder: Decoder | undefined;
	#last = 0;
	/** How it ended for good, once it did. */
	#final: LinkState | undefined;
	/** A connection was there before: trying again says so. */
	#lost = false;

	/** `attach` is asked through the view's latest run, `runOf()`, at each try. */
	constructor(attach: Attach, runOf: () => Run, events: LinkEvents) {
		this.#attach = attach;
		this.#runOf = runOf;
		this.#events = events;
	}

	start(): void {
		this.#loop = keepConnected({
			open: (events) => this.#open(events),
			onState: (state) => this.#changed(state),
			canRetry: async () => this.#final === undefined,
			environment: pageEnvironment(),
		});
	}

	stop(): void {
		this.#final ??= "lost";
		this.#loop?.stop();
	}

	/** Asks the server `request`; rejects with `Refused`, or when the connection goes. */
	ask(request: ScreenRequest): Promise<Record<string, unknown>> {
		const id = ++this.#last;
		return new Promise((resolve, reject) => {
			this.#waiting.set(id, { resolve, reject });
			if (!this.send(KIND.request, new TextEncoder().encode(JSON.stringify(request)), id)) {
				this.#waiting.delete(id);
				reject(new Error("not connected"));
			}
		});
	}

	/** Sends message `kind` of `id`; answers whether there was a connection to send it on. */
	send(kind: number, body: Uint8Array, id: number): boolean {
		if (this.#socket?.readyState !== WebSocket.OPEN) return false;
		this.#socket.send(encode(kind, id, body));
		return true;
	}

	/** View `view` is shown from now on: what is unfinished of those before is nobody's. */
	shows(view: number): void {
		this.#decoder?.forgetBefore(view);
	}

	#changed(state: ConnectionState): void {
		if (state === "connected") this.#lost = false;
		if (state === "waiting") this.#lost = true;
		// Trying again is still "lost" for the person, until it is there.
		this.#events.onState(this.#final ?? (this.#lost ? "lost" : STATES[state]));
	}

	/** One try: an address, then the socket. Closing it ends it at once; what an abandoned socket brings is nobody's. */
	#open(events: SocketEvents): LoopLink {
		const listeners: (() => void)[] = [];
		const abort = new AbortController();
		let socket: WebSocket | undefined;
		let silence: ReturnType<typeof setTimeout> | undefined;
		let ping: ReturnType<typeof setInterval> | undefined;
		const end = () => {
			if (abort.signal.aborted) return;
			abort.abort();
			clearTimeout(silence);
			clearInterval(ping);
			socket?.close();
			if (this.#socket === socket) this.#left();
			for (const listener of listeners) listener();
		};
		const heard = () => {
			events.received();
			clearTimeout(silence);
			silence = setTimeout(end, SILENCE_MS);
		};
		const opened = (address: string) => {
			const decoder = new Decoder((message) => this.#take(message));
			socket = new WebSocket(new URL(address, location.href.replace(/^http/, "ws")));
			socket.binaryType = "arraybuffer";
			socket.onopen = () => {
				if (abort.signal.aborted) return;
				this.#socket = socket;
				this.#decoder = decoder;
				ping = setInterval(() => void this.ask({ do: "ping" }).catch(() => {}), PING_MS);
				heard();
				events.opened();
			};
			socket.onmessage = ({ data }) => {
				if (abort.signal.aborted) return;
				heard();
				try {
					// `binaryType` says what comes.
					decoder.push(new Uint8Array(data as ArrayBuffer));
				} catch {
					end();
				}
			};
			socket.onclose = ({ code }) => {
				if (!abort.signal.aborted) this.#final = FINAL_CLOSES.get(code);
				end();
			};
		};
		void this.#address(abort.signal).then((address) => {
			if (abort.signal.aborted) return;
			if (address === undefined) end();
			else opened(address);
		});
		return {
			onClose: (listener) => {
				if (abort.signal.aborted) listener();
				else listeners.push(listener);
			},
			close: end,
		};
	}

	/** A fresh address; none when there is none now, or never again (`#final`). */
	async #address(signal: AbortSignal): Promise<string | undefined> {
		const answer = await this.#runOf()(async (context) => {
			try {
				return (await this.#attach(withAbortSignal(signal, context))).url;
			} catch (error) {
				this.#final = isChordError(error) ? FINAL_REFUSALS.get(error.code) : undefined;
				if (this.#final === undefined) throw error;
				return undefined;
			}
		});
		return answer.kind === "done" ? answer.value : undefined;
	}

	/** Leaves the socket: what was asked over it is not answered any more. */
	#left(): void {
		this.#socket = undefined;
		this.#decoder = undefined;
		for (const { reject } of this.#waiting.values()) reject(new Error("the connection was lost"));
		this.#waiting.clear();
	}

	#take({ kind, id, body }: Message): void {
		if (kind === KIND.video) this.#events.onVideo(id, body);
		else if (kind === KIND.still) this.#events.onStill(id, body);
		else if (kind === KIND.point) this.#events.onPoint(id, parsePoint(body));
		else this.#said(kind, id, JSON.parse(new TextDecoder().decode(body)));
	}

	/** An answer or an event: the server's own JSON. */
	#said(kind: number, id: number, fields: Record<string, unknown>): void {
		if (kind === KIND.event) this.#events.onEvent(id, fields);
		const waiting = this.#waiting.get(id);
		if (kind === KIND.answer) waiting?.resolve(fields);
		else if (kind === KIND.failure) waiting?.reject(new Refused(fields));
		if (kind !== KIND.event) this.#waiting.delete(id);
	}
}

/** The page for the connection loop: its clock, and what says that it may have been away. */
function pageEnvironment(): LoopEnvironment {
	return {
		now: () => Date.now(),
		after: (ms, callback) => {
			const timer = setTimeout(callback, ms);
			return () => clearTimeout(timer);
		},
		online: () => navigator.onLine,
		onWake: (listener) => {
			const restored = (event: PageTransitionEvent) => {
				if (event.persisted) listener();
			};
			const seen = () => {
				if (!document.hidden) listener();
			};
			window.addEventListener("online", listener);
			window.addEventListener("pageshow", restored);
			document.addEventListener("visibilitychange", seen);
			return () => {
				window.removeEventListener("online", listener);
				window.removeEventListener("pageshow", restored);
				document.removeEventListener("visibilitychange", seen);
			};
		},
	};
}
