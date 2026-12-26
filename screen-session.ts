// A screen while it is open on the page: its link, the player on its canvas, and whether the person controls it. It asks
// for pictures only while the page is seen, and starts watching: control is asked for, and gone after a lost connection, a
// locked screen or a glance away. What may no longer be seen is taken off the canvas at once. Once someone at the computer
// stopped the pictures, none is asked for until the person here says so.

import type { MessageData } from "@earendil-works/pi-roam/v1";
import type { Display } from "./own.ts";
import { KIND } from "./protocol.ts";
import { type Attach, type LinkState, Refused, type Run, ScreenLink } from "./screen-link.ts";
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
	readonly problem?: Problem;
	/** Why the person can't control it though they may: the computer said so. */
	readonly controlProblem?: Problem;
};

/** What stands in the way, `code` as the driver's. */
export type Problem = { readonly code: string; readonly message: string; readonly said?: MessageData };

/** What a refusal says stands in the way. */
const problemOf = ({ code, message, said }: Refused): Problem => ({ code, message, ...(said && { said }) });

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
	/** Someone at the computer stopped the pictures: only the person here asks for them again. */
	#stoppedThere = false;
	/** Rises with each view asked: only the newest gets a player. */
	#turn = 0;
	/** Rises with each asking for control and each loss of it, likewise. */
	#controlTurn = 0;

	constructor(
		canvas: HTMLCanvasElement,
		link: { readonly attach: Attach; readonly runOf: () => Run },
		shown: () => Size,
		onChange: (state: ScreenState) => void,
	) {
		this.#canvas = canvas;
		this.#shown = shown;
		this.#onChange = onChange;
		this.#link = new ScreenLink(link.attach, link.runOf, {
			onState: (link) => {
				this.#change({ link, controls: false, locked: false });
				if (link === "open") this.#seen();
				else this.#blank();
			},
			onVideo: (body) => this.#take({ kind: "video", body }),
			onStill: (body) => this.#take({ kind: "still", body }),
			onEvent: ({ stopped, byPerson, locked, controls }) => {
				if (locked === true || controls === false) this.#change({ controls: false });
				if (locked !== undefined) this.#lock(locked);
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

	/** The person asks for the pictures, of display `display` from now on where one is given. */
	async view(display = this.#state.display): Promise<void> {
		// Nothing of the last view stays: neither its picture, which another display's is easily taken for, nor its lock.
		this.#blank();
		this.#change({ locked: false });
		this.#stoppedThere = false;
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
			this.#change({ problem: problemOf(error) });
		}
	}

	/** Asks to control the screen, or gives it back: that counts at once. */
	async control(on: boolean): Promise<void> {
		const { controlProblem: _solved, ...state } = this.#state;
		this.#state = state;
		this.#change(on ? {} : { controls: false });
		const turn = ++this.#controlTurn;
		try {
			const { controls } = await this.#link.ask({ do: "control", on });
			if (turn === this.#controlTurn) this.#change({ controls: controls === true });
		} catch (error) {
			if (turn !== this.#controlTurn) return;
			const said = error instanceof Refused ? { controlProblem: problemOf(error) } : {};
			this.#change({ controls: false, ...said });
		}
	}

	/** Sends what the person did, while they control the screen and see it: before its first picture they aim at nothing. */
	input(record: Uint8Array): void {
		if (this.#state.controls && this.#state.size !== undefined) this.#link.send(KIND.input, record);
	}

	/** The picture shows larger or smaller now. */
	resized(): void {
		const { width, height } = this.#shown();
		this.#player?.show(width, height);
	}

	/** The pictures ended: asked for again by itself, but not twice in a row nor when someone at the computer ended them. */
	#stopped(why: string, byPerson: boolean): void {
		this.#blank();
		this.#change({ controls: false });
		if (byPerson) {
			this.#stoppedThere = true;
			this.#change({ problem: { code: "stopped_there", message: why } });
			return;
		}
		const turn = this.#turn;
		const now = Date.now();
		if (now - this.#askedAgain < AGAIN_MS) {
			this.#change({ problem: { code: "stopped", message: why } });
			return;
		}
		this.#askedAgain = now;
		setTimeout(() => {
			if (turn === this.#turn) void this.view();
		}, 500);
	}

	/** The computer's screen was locked, or unlocked: then its pictures come by themselves. */
	#lock(locked: boolean): void {
		if (locked) {
			this.#player?.clear();
			this.#early = [];
		}
		this.#change({ locked });
	}

	/** The page is seen, or the link is there: the pictures are asked for where that is still to do. */
	readonly #seen = (): void => {
		clearTimeout(this.#hidden);
		if (!document.hidden) {
			const wanted = this.#player === undefined && !this.#stoppedThere;
			if (wanted && this.#state.link === "open") void this.view();
			return;
		}
		this.#hidden = setTimeout(() => {
			this.#blank();
			this.#change({ controls: false });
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
		// The rest of one that was on its way when the screen was locked.
		if (this.#state.locked) return;
		if (this.#player === undefined) this.#early.push(picture);
		else void this.#player[picture.kind](picture.body);
	}

	/** Ends the pictures and takes the last one off the page. */
	#blank(): void {
		this.#end();
		this.#canvas.width = 0;
		const { size: _gone, ...state } = this.#state;
		this.#state = state;
		this.#change({});
	}

	#end(): void {
		this.#turn++;
		this.#player?.close();
		this.#player = undefined;
		this.#early = [];
	}

	#change(part: Partial<ScreenState>): void {
		if (part.controls === false) this.#controlTurn++;
		this.#state = { ...this.#state, ...part };
		this.#onChange(this.#state);
	}
}
