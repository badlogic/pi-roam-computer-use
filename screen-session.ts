// A screen while it is open on the page: its link, the player on its canvas, and whether the person controls it. It asks
// for pictures only while the page is seen, and starts watching: control is asked for, and gone after a lost connection.

import type { Display } from "./own.ts";
import { KIND } from "./protocol.ts";
import { type Attach, type LinkState, Refused, ScreenLink } from "./screen-link.ts";
import { type Codec, decodableCodecs, ScreenPlayer } from "./screen-player.ts";

/** A size in the device's pixels. */
export type Size = { readonly width: number; readonly height: number };

/** How a screen stands, for the person. */
export type ScreenState = {
	readonly link: LinkState;
	readonly controls: boolean;
	/** The picture's size, once there is one. */
	readonly size?: Size;
	readonly displays: readonly Display[];
	/** The display shown, once another than the main one was picked. */
	readonly display?: number;
	readonly locked: boolean;
	/** Why there is no picture: the browser can't, or the computer said so (`code` as the driver's). */
	readonly problem?: { readonly code: string; readonly message: string };
};

/** A screen just opened. */
export const OPENING: ScreenState = { link: "connecting", controls: false, displays: [], locked: false };

/** How long a hidden page keeps its pictures: a glance at another tab starts nothing over. */
const HIDDEN_MS = 3000;

/** Pictures that end twice within this time are not asked for again without the person. */
const AGAIN_MS = 30_000;

/** A picture that came before the answer naming its codec. */
type Early = { readonly kind: "video" | "still"; readonly body: Uint8Array<ArrayBuffer> };

/** One open screen, from `start` until `stop`. */
export class ScreenSession {
	readonly #canvas: HTMLCanvasElement;
	/** How large the picture shows now. */
	readonly #shown: () => Size;
	readonly #onChange: (state: ScreenState) => void;
	readonly #link: ScreenLink;
	#state = OPENING;
	#player: ScreenPlayer | undefined;
	#early: Early[] = [];
	#hidden: ReturnType<typeof setTimeout> | undefined;
	#askedAgain = 0;
	/** Rises with each view asked: only the newest gets a player. */
	#turn = 0;

	constructor(canvas: HTMLCanvasElement, attach: Attach, shown: () => Size, onChange: (state: ScreenState) => void) {
		this.#canvas = canvas;
		this.#shown = shown;
		this.#onChange = onChange;
		this.#link = new ScreenLink(attach, {
			onState: (link) => {
				this.#change({ link, controls: false, locked: false });
				if (link === "open") void this.view();
				else this.#end();
			},
			onVideo: (body) => this.#take({ kind: "video", body }),
			onStill: (body) => this.#take({ kind: "still", body }),
			onEvent: ({ stopped, byPerson, locked }) => {
				if (locked !== undefined) this.#change({ locked });
				if (stopped !== undefined) this.#stopped(stopped, byPerson === true);
			},
		});
	}

	start(): void {
		document.addEventListener("visibilitychange", this.#seen);
		this.#link.start();
	}

	stop(): void {
		document.removeEventListener("visibilitychange", this.#seen);
		clearTimeout(this.#hidden);
		this.#end();
		this.#link.stop();
	}

	/** Asks for the pictures, of display `display` from now on where one is given. */
	async view(display = this.#state.display): Promise<void> {
		this.#end();
		if (document.hidden) return;
		const turn = this.#turn;
		const { problem: _solved, ...state } = this.#state;
		this.#state = state;
		this.#change(display === undefined ? {} : { display });
		const codecs = await decodableCodecs();
		if (codecs.size === 0) return this.#change({ problem: { code: "no_codecs", message: "" } });
		try {
			const which = display === undefined ? {} : { display };
			const answer = await this.#link.ask({
				do: "view",
				codecs: [...codecs.keys()],
				...this.#shown(),
				...which,
			});
			if (turn !== this.#turn) return;
			this.#play(codecs.get(answer.codec as Codec)!);
			this.#change({ displays: answer.displays as Display[] });
		} catch (error) {
			// A lost connection says so itself.
			if (turn !== this.#turn || !(error instanceof Refused)) return;
			this.#change({ problem: { code: error.code, message: error.message } });
		}
	}

	/** Asks to control the screen, or gives it back. */
	async control(on: boolean): Promise<void> {
		const answer = await this.#link.ask({ do: "control", on }).catch(() => undefined);
		this.#change({ controls: answer?.controls === true });
	}

	/** Sends what the person did, while they control the screen. */
	input(record: Uint8Array): void {
		if (this.#state.controls) this.#link.send(KIND.input, record);
	}

	/** The picture shows larger or smaller now. */
	resized(): void {
		const { width, height } = this.#shown();
		this.#player?.show(width, height);
	}

	/** The pictures ended: asked for again by itself, but not twice in a row nor when someone at the computer ended them. */
	#stopped(why: string, byPerson: boolean): void {
		this.#end();
		const turn = this.#turn;
		const now = Date.now();
		if (byPerson || now - this.#askedAgain < AGAIN_MS) {
			this.#change({ problem: { code: "stopped", message: why } });
			return;
		}
		this.#askedAgain = now;
		setTimeout(() => {
			if (turn === this.#turn) void this.view();
		}, 500);
	}

	readonly #seen = (): void => {
		clearTimeout(this.#hidden);
		if (!document.hidden) {
			if (this.#player === undefined && this.#state.link === "open") void this.view();
			return;
		}
		this.#hidden = setTimeout(() => {
			this.#end();
			void this.#link.ask({ do: "unview" }).catch(() => {});
		}, HIDDEN_MS);
	};

	#play(config: VideoDecoderConfig): void {
		this.#player = new ScreenPlayer(
			this.#canvas,
			config,
			(feedback) => this.#link.send(KIND.feedback, feedback),
			(size) => this.#change({ size }),
		);
		this.resized();
		for (const picture of this.#early.splice(0)) this.#take(picture);
	}

	#take(picture: Early): void {
		if (this.#player === undefined) this.#early.push(picture);
		else void this.#player[picture.kind](picture.body);
	}

	#end(): void {
		this.#turn++;
		this.#player?.close();
		this.#player = undefined;
		this.#early = [];
	}

	#change(part: Partial<ScreenState>): void {
		this.#state = { ...this.#state, ...part };
		this.#onChange(this.#state);
	}
}
