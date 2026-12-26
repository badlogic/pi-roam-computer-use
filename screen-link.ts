// A page's connection to a screen: a WebSocket with the driver's own frames, opened with a fresh address each time and
// kept open. It ends for good only when the person may no longer see the screen or it is gone.

import type { Context } from "@earendil-works/pi-roam/v1";
import { CLOSE_FORBIDDEN, CLOSE_GONE, type ScreenRequest } from "./own.ts";
import { Decoder, encode, KIND } from "./protocol.ts";

/** How a connection stands. */
export type LinkState = "connecting" | "open" | "lost" | "forbidden" | "gone";

/** What the link tells its screen. */
export type LinkEvents = {
	onState(state: LinkState): void;
	onVideo(body: Uint8Array<ArrayBuffer>): void;
	onStill(body: Uint8Array<ArrayBuffer>): void;
	onEvent(event: { readonly stopped?: string; readonly byPerson?: boolean; readonly locked?: boolean }): void;
};

/** Why the computer refused a request: the driver's failure as it is. */
export class Refused extends Error {
	readonly code: string;
	constructor(fields: { readonly code?: string; readonly message?: string }) {
		super(fields.message ?? "");
		this.code = fields.code ?? "failed";
	}
}

/** Asks the server for the socket's address: a call of the page's own, its refusal thrown. */
export type Attach = () => Promise<{ readonly url: string }>;

/** How long until the next try, at first and at most; and how often a silent link is asked for a sign of life. */
const RETRY_MS = 500;
const RETRY_MAX_MS = 10_000;
const PING_MS = 10_000;

type Waiting = { resolve(fields: Record<string, unknown>): void; reject(error: Error): void };

/** One screen's connection, from `start` until `stop`. */
export class ScreenLink {
	readonly #attach: Attach;
	readonly #events: LinkEvents;
	readonly #waiting = new Map<number, Waiting>();
	#socket: WebSocket | undefined;
	#last = 0;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#ping: ReturnType<typeof setInterval> | undefined;
	#delay = RETRY_MS;
	#stopped = false;

	constructor(attach: Attach, events: LinkEvents) {
		this.#attach = attach;
		this.#events = events;
	}

	start(): void {
		window.addEventListener("online", this.#wake);
		document.addEventListener("visibilitychange", this.#wake);
		this.#events.onState("connecting");
		void this.#open();
	}

	stop(): void {
		this.#stopped = true;
		window.removeEventListener("online", this.#wake);
		document.removeEventListener("visibilitychange", this.#wake);
		clearTimeout(this.#retry);
		this.#drop();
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

	/** Sends message `kind`; answers whether there was a connection to send it on. */
	send(kind: number, body: Uint8Array, id = 0): boolean {
		if (this.#socket?.readyState !== WebSocket.OPEN) return false;
		this.#socket.send(encode(kind, id, body));
		return true;
	}

	/** The page may have been away: a wait for the next try ends, an open link shows that it lives. */
	readonly #wake = (): void => {
		if (document.hidden || this.#stopped) return;
		if (this.#socket === undefined && this.#retry !== undefined) {
			clearTimeout(this.#retry);
			this.#delay = RETRY_MS;
			void this.#open();
		} else this.#alive();
	};

	async #open(): Promise<void> {
		this.#retry = undefined;
		let url: string;
		try {
			({ url } = await this.#attach());
		} catch {
			// Refused, or the page's own link is down: its hold of the screen says which; this tries again.
			return this.#again();
		}
		if (this.#stopped) return;
		const socket = new WebSocket(new URL(url, location.href.replace(/^http/, "ws")));
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		const decoder = new Decoder((message) => this.#take(message));
		socket.onopen = () => {
			this.#delay = RETRY_MS;
			this.#ping = setInterval(() => this.#alive(), PING_MS);
			this.#events.onState("open");
		};
		socket.onmessage = ({ data }) => decoder.push(new Uint8Array(data as ArrayBuffer));
		socket.onclose = ({ code }) => {
			if (this.#socket !== socket) return;
			this.#drop();
			if (code === CLOSE_FORBIDDEN) this.#events.onState("forbidden");
			else if (code === CLOSE_GONE) this.#events.onState("gone");
			else this.#again();
		};
	}

	#again(): void {
		if (this.#stopped) return;
		this.#events.onState("lost");
		this.#retry = setTimeout(() => void this.#open(), this.#delay);
		this.#delay = Math.min(this.#delay * 2, RETRY_MAX_MS);
	}

	/** Asks for a sign of life; without one the connection is given up and opened anew. */
	#alive(): void {
		const socket = this.#socket;
		if (socket?.readyState !== WebSocket.OPEN) return;
		const timer = setTimeout(() => {
			if (this.#socket !== socket) return;
			this.#drop();
			this.#again();
		}, PING_MS);
		void this.ask({ do: "ping" }).then(
			() => clearTimeout(timer),
			() => clearTimeout(timer),
		);
	}

	/** Leaves the socket: what it still brings is nobody's. */
	#drop(): void {
		clearInterval(this.#ping);
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket !== undefined) {
			socket.onmessage = null;
			socket.close();
		}
		for (const { reject } of this.#waiting.values()) reject(new Error("the connection was lost"));
		this.#waiting.clear();
	}

	#take({ kind, id, body }: { readonly kind: number; readonly id: number; readonly body: Uint8Array<ArrayBuffer> }) {
		if (kind === KIND.video) return this.#events.onVideo(body);
		if (kind === KIND.still) return this.#events.onStill(body);
		const fields = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
		if (kind === KIND.event) return this.#events.onEvent(fields);
		const waiting = this.#waiting.get(id);
		this.#waiting.delete(id);
		if (kind === KIND.answer) waiting?.resolve(fields);
		else if (kind === KIND.failure) waiting?.reject(new Refused(fields));
	}
}

/** `call` as an `Attach`: an action's answer, its failure thrown. */
export function attachOf(
	overlap: <T>(
		call: (context: Context) => Promise<T>,
	) => Promise<{ kind: "done"; value: T } | { kind: "failed"; error: string }>,
	call: (context: Context) => Promise<{ readonly url: string }>,
): Attach {
	return async () => {
		const answer = await overlap(call);
		if (answer.kind === "failed") throw new Error(answer.error);
		return answer.value;
	};
}
