// What fingers did on the picture for a minute, as a text a person can send on: when and where, and how the picture was
// magnified by it. Nothing of what the picture shows. Tests run on such texts (`test/fingers.ts` reads them).
//
//   fingers 1
//   {"pane":[390,640],"picture":[390,252]}
//   d0,0,1200,3405;m0,8,-12,4;z,8,1.5,20,-3;u0,16,0,0
//
// `d` down, `m` moved, `u` up, `c` taken away, then the finger's number; `z` the picture's zoom and shift. Each says the
// milliseconds since the one before, then its place in tenths of the page's pixels: at `d` whole, after it what changed.

/** The most of it: more is no message any more. */
const EVENTS_MAX = 4000;
const TIME_MAX = 60_000;

const NAMES = { pointerdown: "d", pointermove: "m", pointerup: "u", pointercancel: "c" } as const;
const TYPES = Object.keys(NAMES) as readonly (keyof typeof NAMES)[];

/** Records the fingers on `stage` until `stop`, or for a minute. */
export class FingerTrace {
	readonly #stage: HTMLElement;
	readonly #onOver: () => void;
	readonly #events: string[] = [];
	readonly #fingers = new Map<number, { readonly name: number; x: number; y: number }>();
	readonly #timer: ReturnType<typeof setTimeout>;
	#named = 0;
	#last: number | undefined;
	#zoom = "";

	constructor(stage: HTMLElement, onOver: () => void) {
		this.#stage = stage;
		this.#onOver = onOver;
		for (const type of TYPES) stage.addEventListener(type, this.#heard, { capture: true });
		this.#timer = setTimeout(() => this.stop(), TIME_MAX);
	}

	get count(): number {
		return this.#events.length;
	}

	/** Ends it; the text is whole. */
	stop(): void {
		clearTimeout(this.#timer);
		for (const type of TYPES) this.#stage.removeEventListener(type, this.#heard, { capture: true });
		this.#onOver();
	}

	/** All of it so far. */
	text(): string {
		const picture = this.#picture();
		const sizes = {
			pane: [this.#stage.clientWidth, this.#stage.clientHeight],
			picture: [picture?.offsetWidth ?? 0, picture?.offsetHeight ?? 0],
			pixels: devicePixelRatio,
		};
		return `fingers 1\n${JSON.stringify(sizes)}\n${this.#events.join(";")}`;
	}

	#picture(): HTMLElement | null | undefined {
		return this.#stage.querySelector("canvas")?.parentElement;
	}

	readonly #heard = (event: PointerEvent): void => {
		if (event.pointerType !== "touch") return;
		const type = event.type as keyof typeof NAMES;
		const box = this.#stage.getBoundingClientRect();
		const [x, y] = [Math.round((event.clientX - box.left) * 10), Math.round((event.clientY - box.top) * 10)];
		if (type === "pointerdown") this.#fingers.set(event.pointerId, { name: this.#named++ % 10, x: 0, y: 0 });
		const finger = this.#fingers.get(event.pointerId);
		if (finger === undefined) return;
		const time = Math.round(event.timeStamp);
		this.#zoomed(time);
		this.#note(`${NAMES[type]}${finger.name}`, time, x - finger.x, y - finger.y);
		finger.x = x;
		finger.y = y;
		if (type === "pointerup" || type === "pointercancel") this.#fingers.delete(event.pointerId);
		if (this.#events.length >= EVENTS_MAX) this.stop();
	};

	/** Notes how the picture is magnified, where that is new. */
	#zoomed(time: number): void {
		const transform = this.#picture()?.style.transform ?? "";
		if (transform === this.#zoom) return;
		this.#zoom = transform;
		const [x, y, scale] = (transform.match(/-?[\d.]+/g) ?? []).map(Number);
		this.#note("z", time, Number((scale ?? 1).toFixed(3)), Math.round(x ?? 0), Math.round(y ?? 0));
	}

	#note(what: string, time: number, ...numbers: number[]): void {
		this.#events.push([what, time - (this.#last ?? time), ...numbers].join(","));
		this.#last = time;
	}
}
