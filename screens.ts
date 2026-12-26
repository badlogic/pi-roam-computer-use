// A computer's screen on the server: the socket each open page has. It is a sign-in's: it follows that sign-in and what
// the person may do with the machine in the session, as an attached terminal does: with Use they see and control it, with
// Read alone they see it while someone with Use has it open there. When one goes it is over in the same moment: nothing goes either way any more, whatever the socket
// still brings while it closes. The driver's frames pass through as they are; from the page only input and feedback go to
// the driver, input only while the person controls the screen and may. Any number of people see and control a computer at
// once: whose turn it is with its one pointer and keyboard is in `turns.ts`.

import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	isChordError,
	type MessageData,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	SessionId,
	type SignInId,
	until,
} from "@earendil-works/pi-roam/v1";
import { MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { Http, type HttpRequest, Things, thingServer, type WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import { type DriversNow, reachFor } from "./computers.ts";
import { OldScreenKind } from "./contract.ts";
import { type Driver, DriverFailure } from "./driver-process.ts";
import { OpenScreens, type Shower } from "./open-screens.ts";
import {
	CLOSE_AGAIN,
	CLOSE_CLOSED,
	CLOSE_FORBIDDEN,
	CLOSE_GONE,
	type Display,
	encodePoint,
	type Point,
	parsePoint,
	SCREEN_PATH,
	ScreenRequest,
} from "./own.ts";
import { type Member, People, type Person } from "./people.ts";
import { hasDrawn } from "./picture.ts";
import { computerPlugin } from "./plugin.ts";
import { Decoder, encode, frameBody, frameHead, KIND, type Message, readdressed } from "./protocol.ts";
import { SaidError } from "./said-error.ts";
import { parseHeld } from "./screen-input.ts";
import { placeOf, serveSessionScreens } from "./session-screens.ts";
import { SignInLives } from "./sign-in-lives.ts";
import { type Seat, Turns, type Why } from "./turns.ts";

/** Serves the screens on `host`. */
export function serveScreens(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	thingServer(host, OldScreenKind, { implement: () => ({}) });
	const screens = new OpenScreens();
	serveSessionScreens(host, screens, drivers);
	contribute(host, computerPlugin.id("screens"), (self) => {
		const keep = self.registry(MachineConnections);
		const things = self.get(Things, {});
		const rooms: Rooms = { drivers, things, keep: () => keep.value, computers: new Map(), screens };
		self.contribute(Http, {
			sockets: {
				[`${SCREEN_PATH}/:session/:machine`]: (socket, request, ctx) => attach(rooms, socket, request, ctx),
			},
		});
	});
}

/** What every socket shares. */
type Rooms = {
	readonly drivers: DriversNow;
	readonly things: Reference<typeof Things>;
	keep(): MachineKeep;
	/** The computers someone has a screen of open: several screens may show the same. */
	readonly computers: Map<MachineId, Computer>;
	readonly screens: OpenScreens;
};

/** Everyone at one computer: who they are, and whose turn it is with its pointer and keyboard. */
type Computer = { readonly people: People; readonly turns: Turns };

/** Computer `machine`, kept while someone is there. */
function computerOf({ computers }: Rooms, machine: MachineId): Computer {
	const known = computers.get(machine) ?? { people: new People(), turns: new Turns() };
	computers.set(machine, known);
	return known;
}

/** What a socket's person may do with the machine now: use it, only read, or neither; `unsure` while it is being worked out anew, as at each change of a role. */
type Right = "none" | "read" | "control" | "unsure";

/** Opens `socket` as `open` does. What the page sends before anyone listens waits. */
async function attach(rooms: Rooms, socket: WebSocketHandle, request: HttpRequest, ctx: Ctx): Promise<void> {
	socket.pause();
	try {
		await open(rooms, socket, request, ctx);
	} finally {
		socket.resume();
	}
}

/** Opens `socket` for the person `request` is signed in as, for as long as they may see the screen it names. */
async function open(rooms: Rooms, socket: WebSocketHandle, request: HttpRequest, ctx: Ctx): Promise<void> {
	const { session, machine } = request.params;
	// The socket is signed in by the address's token: Pi Roam's principals (Chord types any app's).
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	// The address is the page's: checked against the brands' schemas.
	if (checkValue(SessionId, session) !== undefined || checkValue(MachineId, machine) !== undefined) {
		return socket.close(CLOSE_GONE, "gone");
	}
	if (principal?.kind !== "person" || principal.signIn === undefined) {
		return socket.close(CLOSE_FORBIDDEN, "forbidden");
	}
	const at = { session: session as SessionId, machine: machine as MachineId };
	const held = await holdFor(at, { person: principal.person, signIn: principal.signIn }, ctx);
	if (held === undefined) return socket.close(CLOSE_FORBIDDEN, "forbidden");
	if (socket.readyState !== socket.OPEN) return held.release();
	const viewer = new Viewer(rooms, socket, at, principal, () => rightOf(held, at.machine), ctx);
	socket.once("close", () => {
		viewer.close();
		held.release();
	});
	const { machines, signedIn, listed } = held;
	follow(machines.state.watch(ctx), viewer, ctx);
	follow(Promise.resolve(listed), viewer, ctx);
	follow(signedIn.state.watch(ctx), viewer, ctx);
	follow(signedIn.lives.watch(ctx), viewer, ctx);
	viewer.start();
}

/** A watch of anything of Chord's, whatever it holds: only that it changed counts here. */
type Watch = {
	start(listener: (call: { readonly kind: "value" | "failed" }) => Promise<void>): void;
	readonly closed: Promise<unknown>;
};

/** What lets a socket's person see and control a machine's screen, held as they are. */
type Held = {
	readonly machines: Reference<typeof Machines>;
	readonly signedIn: Reference<typeof SignInLives>;
};

/** What lets a person see `machine`'s screen in `session`, held as the request's person; none when they may not read it. */
async function holdFor(
	{ session, machine }: { readonly session: SessionId; readonly machine: MachineId },
	who: { readonly person: PersonId; readonly signIn: SignInId },
	ctx: Ctx,
): Promise<(Held & { readonly listed: Watch; release(): void }) | undefined> {
	const references: { release(): void }[] = [];
	const release = () => {
		for (const reference of references) reference.release();
	};
	const kept = <T extends { release(): void }>(reference: T): T => {
		references.push(reference);
		return reference;
	};
	try {
		const signedIn = kept(await ctx.get(SignInLives, who));
		const machines = kept(await ctx.get(Machines, { workspace: placeOf(session) }));
		// The list has a value only while something follows it: from here on.
		const listed = await machines.machines.watch(ctx);
		references.push({ release: () => void listed.stop() });
		await until(signedIn.lives, () => true, ctx);
		const held = { machines, signedIn };
		if (["read", "control"].includes(rightOf(held, machine))) return { ...held, listed, release };
	} catch (error) {
		if (!isForbidden(error)) {
			release();
			throw error;
		}
	}
	release();
	return undefined;
}

function isForbidden(error: unknown): boolean {
	return isChordError(error) && error.code === "forbidden";
}

/** What a person may do with `machine`, by what is held of it now: the machine rule, as for a terminal there. */
function rightOf({ machines, signedIn }: Held, machine: MachineId): Right {
	const states = [machines, signedIn].map(({ state }) => state.value);
	// Refused, or gone for good.
	if (states.some((state) => state.kind === "ended" || (state.kind === "failed" && isForbidden(state.cause.error)))) {
		return "none";
	}
	if (states.some(({ kind }) => kind !== "live")) return "unsure";
	if (!signedIn.lives.value) return "none";
	switch (machines.machines.value.rows.find((row) => row.machine === machine)?.access) {
		case "use":
			return "control";
		case "read":
			return "read";
		default:
			return "none";
	}
}

/** Tells `viewer` of each change `watching` sees in what its rights come from, and of its end. */
function follow(watching: Promise<Watch>, viewer: Viewer, ctx: Ctx): void {
	const followed = watching.then((watch) => {
		watch.start(async ({ kind }) => (kind === "failed" ? viewer.blind() : viewer.look()));
		return watch.closed;
	});
	// Over with the socket, or by itself: then what it said last says nothing any more.
	const over = () => {
		if (ctx.abortSignal?.aborted !== true) viewer.blind();
	};
	void followed.then(over, over);
}

/** What a page may send in pieces: nothing but a request, and those are short. */
const FROM_PAGE = { message: 64 << 10, unfinished: 2 };

/** How long a picture goes on while it is worked out whether the person may still see it: a role changed. No input does. */
const UNSURE_MS = 500;

/** How long a page may take to close its end of a socket that is over. */
const CLOSING_MS = 2000;

/** What a socket may hold unsent at most: a page that reads none of it is cut off, and opens another. */
const BACKLOG_MAX = 16 << 20;

/** What a socket may hold unsent and still be told where others point. */
const POINTS_MAX = 256 << 10;

/**
 * One view of a screen: a stream of the driver's, from the page's asking for it until another one, its end or a locked
 * screen. Its number is on every picture, on what the page says it drew and on all input, so what belongs to another view
 * counts nowhere, however late it comes.
 */
type View = {
	/** Never used again, in no socket: a driver's own ids begin anew with each driver. */
	readonly number: number;
	readonly driver: Driver;
	readonly id: number;
	/** Input counts once a picture of it is drawn: before that the person can't have aimed at anything in it. */
	stands: "waits" | "drawn" | "over";
	/** How many inputs went to the driver, and how many it has done: a move alone does not count. */
	sent: number;
	did: number;
	release(): void;
};

/** The last view's number. */
let lastView = 0;

/** One page with a screen open. It has a seat among those who control the computer while its person does. */
class Viewer implements Member, Seat, Shower {
	readonly #rooms: Rooms;
	readonly #socket: WebSocketHandle;
	readonly session: SessionId;
	readonly machine: MachineId;
	readonly #watcher: { readonly person: PersonId; readonly name: string; controls: boolean };
	readonly #right: () => Right;
	readonly #ctx: Ctx;
	readonly #computer: Computer;
	/** Its number among the people at the computer. */
	#id = 0;
	/** The display shown now. */
	display: number | undefined;
	readonly #decoder = new Decoder(
		(message) => this.#asked(message),
		(frame) => this.#fromPage(frame),
		FROM_PAGE,
	);
	/** The view shown now; `undefined` while none is. */
	#stream: View | undefined;
	/** Rises with each view asked and each end, so an answer that comes late starts nothing. */
	#turn = 0;
	/** Rises when control is asked for or given back, likewise. */
	#controlTurn = 0;
	/** The person had the control and did not give it back: another view of theirs gets it again. */
	#wishes = false;
	/** Since what the person may do is being worked out. */
	#doubt: ReturnType<typeof setTimeout> | undefined;
	#isBlind = false;
	#closed = false;

	constructor(
		rooms: Rooms,
		socket: WebSocketHandle,
		{ session, machine }: { readonly session: SessionId; readonly machine: MachineId },
		{ person, name }: Pick<Extract<PiRoamPrincipal, { kind: "person" }>, "person" | "name">,
		right: () => Right,
		ctx: Ctx,
	) {
		this.#rooms = rooms;
		this.#socket = socket;
		this.session = session;
		this.machine = machine;
		this.#watcher = { person, name, controls: false };
		this.#right = right;
		this.#ctx = ctx;
		this.#computer = computerOf(rooms, machine);
	}

	get name(): string {
		return this.#watcher.name;
	}

	get controls(): boolean {
		return this.#watcher.controls;
	}

	/** Whether the person controls the view shown now, and has seen a picture of it. */
	may(): boolean {
		return this.#watcher.controls && this.#stream?.stands === "drawn" && this.#now() === "control";
	}

	/** Gives the driver this person's `input`, when it is their turn. */
	send(input: Uint8Array): void {
		const stream = this.#stream;
		if (stream === undefined) return;
		if (input[0] !== 1) stream.sent++;
		stream.driver.send(KIND.input, stream.id, input);
	}

	/** It has pictures now, or no longer: that counts for who may see it and for who is there. */
	#showsNow(): void {
		this.#rooms.screens.changed();
		this.#computer.people.changed();
	}

	get shows(): boolean {
		return this.#stream !== undefined;
	}

	/** Whether they hear of someone in `session`: who may use the computer hears of everyone at it. */
	hears(session: SessionId): boolean {
		return session === this.session || this.#now() === "control";
	}

	isBusy(): boolean {
		return this.#stream !== undefined && this.#stream.did < this.#stream.sent;
	}

	dropped(why: Why, by: string): void {
		this.#answer(KIND.event, 0, { dropped: { why, by } });
	}

	people(others: readonly Person[]): void {
		this.#answer(KIND.event, 0, { people: others });
	}

	pointed(id: number, at: Point | undefined): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		// Where someone pointed a moment ago is worth nothing to a page that falls behind.
		if (this.#socket.bufferedAmount > POINTS_MAX) return;
		this.#socket.send(encode(KIND.point, id, encodePoint(at)), { binary: true });
	}

	start(): void {
		this.#socket.on("message", (data: Buffer, binary: boolean) => {
			// The page's frames are whole messages of the socket; anything else is no page of ours.
			try {
				if (!binary || this.#closed) return;
				this.#decoder.push(new Uint8Array(data));
			} catch {
				this.#end(CLOSE_GONE, "protocol");
			}
		});
		this.look();
		if (!this.#closed) this.#id = this.#computer.people.join(this);
	}

	/** Looks what the person may do now: nothing any more ends it, Control withdrawn leaves them watching. */
	look(): void {
		if (this.#closed) return;
		const right = this.#now();
		if (right === "none") this.#end(CLOSE_FORBIDDEN, "forbidden");
		else if (right === "unsure") {
			this.#doubt ??= setTimeout(() => this.#end(CLOSE_AGAIN, "again"), UNSURE_MS);
			return;
		} else {
			if (right === "read" && this.#watcher.controls) {
				this.#giveBack();
				this.#answer(KIND.event, 0, { controls: false });
			}
			this.#rooms.screens.note(this, right === "control");
			// Who only reads sees what others show.
			if (right === "read" && !this.#rooms.screens.isOpen(this.session, this.machine)) this.closed();
			else if (right === "read" && this.shows && !this.#rooms.screens.isShown(this.session, this.machine)) {
				this.#endStream();
				this.#answer(KIND.event, 0, { stopped: "nobody shows it now" });
			}
		}
		clearTimeout(this.#doubt);
		this.#doubt = undefined;
	}

	/** The screen is closed here, for everyone or because nobody shows it any more. */
	closed(): void {
		this.#end(CLOSE_CLOSED, "closed");
	}

	/** A part of what the person may do can't be followed any further: over, and the page asks anew. */
	blind(): void {
		this.#isBlind = true;
		this.look();
	}

	#now(): Right {
		const right = this.#right();
		return this.#isBlind && right !== "none" ? "unsure" : right;
	}

	/** Ends it now, then the socket: what it still brings is nobody's. */
	#end(code: number, why: string): void {
		if (this.#closed) return;
		this.close();
		this.#socket.close(code, why);
		setTimeout(() => this.#socket.terminate(), CLOSING_MS).unref();
	}

	/** Ends it: the stream, and what it held down. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#doubt);
		// First what the person holds, over the view it was done through.
		this.#setControls(false);
		this.#endStream();
		this.#controlTurn++;
		this.#rooms.screens.leave(this);
		this.#computer.people.leave(this.#id);
		if (this.#computer.people.isEmpty) this.#rooms.computers.delete(this.machine);
	}

	/** Whether the person controls the screen now, once the driver gave them its mouse and keyboard, or why not. */
	async #control(): Promise<boolean> {
		const turn = ++this.#controlTurn;
		const stream = this.#stream;
		if (stream === undefined || stream.stands === "over" || this.#now() !== "control") return false;
		await stream.driver.ask({ do: "control", stream: stream.id, on: true }, this.#ctx);
		// Given back, withdrawn or another view meanwhile.
		if (turn !== this.#controlTurn || stream !== this.#stream || this.#now() !== "control") return false;
		this.#wishes = true;
		this.#setControls(true);
		return true;
	}

	/** Gives the mouse and keyboard back: what is held down is let go, watching goes on. */
	#giveBack(keepsWish = false): void {
		this.#wishes &&= keepsWish;
		this.#controlTurn++;
		if (!this.#watcher.controls) return;
		this.#setControls(false);
		const stream = this.#stream;
		stream?.driver.tell({ do: "control", stream: stream.id, on: false });
	}

	#setControls(controls: boolean): void {
		if (this.#watcher.controls === controls) return;
		this.#watcher.controls = controls;
		if (controls) this.#computer.turns.join(this);
		else this.#computer.turns.leave(this);
		this.#computer.people.changed();
	}

	/**
	 * What the page sends all the time, of the view shown now alone: its feedback, passed on as it is, its input in its
	 * turn, where it points.
	 */
	#fromPage(frame: Uint8Array): boolean {
		const { kind, id, last } = frameHead(frame);
		if (kind !== KIND.input && kind !== KIND.feedback && kind !== KIND.point && kind !== KIND.holding) return false;
		// Every page shares the driver: none may leave it waiting for the rest of something.
		if (!last) throw new Error("input in pieces");
		const stream = this.#stream;
		if (this.#closed || stream?.number !== id || stream.stands === "over") return true;
		const body = frameBody(frame);
		if (kind === KIND.feedback) {
			if (hasDrawn(body)) stream.stands = "drawn";
			stream.driver.forward(readdressed(frame, stream.id));
		} else if (kind === KIND.point) this.#computer.people.points(this.#id, parsePoint(body));
		else if (kind === KIND.holding) this.#computer.turns.holding(this, parseHeld(body));
		else if (this.may()) this.#computer.turns.input(this, body);
		return true;
	}

	#asked({ kind, id, body }: Message): void {
		if (kind !== KIND.request || this.#closed) return;
		let request: unknown;
		try {
			request = JSON.parse(new TextDecoder().decode(body));
		} catch {
			return;
		}
		// The page's JSON, checked against its schema.
		if (checkValue(ScreenRequest, request) !== undefined) return;
		void this.#do(id, request as ScreenRequest).catch((error: unknown) => {
			if (this.#closed) return;
			this.#answer(KIND.failure, id, failureOf(error));
		});
	}

	async #do(id: number, request: ScreenRequest): Promise<void> {
		switch (request.do) {
			case "control":
				if (!request.on) this.#giveBack();
				return this.#answer(KIND.answer, id, { controls: request.on && (await this.#control()) });
			case "ping":
				return this.#answer(KIND.answer, id, request.clock === true ? await this.#clock() : {});
			case "unview":
				this.#giveBack();
				this.#endStream();
				return this.#answer(KIND.answer, id, {});
			case "view":
				return this.#view(id, request);
		}
	}

	/** What the computer's clock says; nothing where it can't be asked. */
	async #clock(): Promise<object> {
		const answer = await this.#stream?.driver.ask({ do: "ping" }, this.#ctx).catch(() => undefined);
		return answer?.fields.at === undefined ? {} : { at: answer.fields.at };
	}

	async #view(id: number, request: ScreenRequest): Promise<void> {
		// Another view is controlled only once the driver gave its control: until then the page watches.
		this.#giveBack(true);
		this.#endStream();
		const turn = this.#turn;
		const { drivers, things, keep } = this.#rooms;
		const caller = { kind: "person", person: this.#watcher.person } as const;
		const right = this.#now();
		const sees = right === "read" && this.#rooms.screens.isShown(this.session, this.machine);
		const reach = { things, keep: keep() };
		const at = await reachFor(reach, placeOf(this.session), this.machine, caller, this.#ctx, sees);
		const driver = await drivers().driver(at.host, at.name, this.#ctx);
		if (turn !== this.#turn) return;
		const release = drivers().keep(at.host);
		const number = ++lastView;
		const { id: stream, answer } = driver.stream(
			request,
			{ onFrame: (frame) => this.#frame(frame, number), onEnd: (why) => this.#ended(why) },
			this.#ctx,
		);
		this.#stream = { number, driver, id: stream, stands: "waits", sent: 0, did: 0, release };
		this.#showsNow();
		try {
			const { fields } = await answer;
			if (turn !== this.#turn) return;
			this.display = displayOf(request, fields.displays as readonly Display[]);
			this.#answer(KIND.answer, id, { ...fields, view: number });
		} catch (error) {
			if (turn === this.#turn) this.#endStream();
			throw error;
		}
		if (!this.#wishes) return;
		const controls = await this.#control().catch(() => false);
		// Another view was asked for meanwhile: the wish is that one's.
		if (turn === this.#turn && controls) this.#answer(KIND.event, 0, { controls: true });
	}

	/** Passes a frame of view `number` on under that number. Its news count here too. */
	#frame(frame: Uint8Array, number: number): void {
		if (this.#closed || this.#stream?.number !== number) return;
		if (frameHead(frame).kind === KIND.event) {
			if (!this.#heard(frameBody(frame))) return;
		} else if (this.#stream.stands === "over") return;
		readdressed(frame, number);
		if (this.#socket.bufferedAmount > BACKLOG_MAX) this.#socket.terminate();
		else this.#socket.send(frame, { binary: true });
	}

	/** Takes the driver's news of the view; whether they are the page's too. */
	#heard(body: Uint8Array): boolean {
		// The driver's own JSON, by the protocol.
		const news = JSON.parse(new TextDecoder().decode(body)) as {
			readonly stopped?: string;
			readonly locked?: boolean;
			readonly controls?: boolean;
			readonly did?: number;
			readonly late?: boolean;
			readonly refused?: boolean;
			readonly used?: boolean;
		};
		if (news.did !== undefined) {
			if (this.#stream !== undefined) this.#stream.did = news.did;
			this.#computer.turns.done(this, news.refused === true ? "refused" : news.late === true ? "late" : undefined);
			return false;
		}
		if (news.used !== undefined) {
			this.#computer.turns.used(news.used);
			return false;
		}
		if (news.stopped !== undefined || news.locked === true || news.controls === false) this.#giveBack();
		// Unlocked, the page asks for another view: this one only says when.
		if (news.locked === true && this.#stream !== undefined) this.#stream.stands = "over";
		if (news.stopped !== undefined) this.#endStream();
		return true;
	}

	/** The driver ended on its own. */
	#ended(why: string): void {
		this.#stream?.release();
		this.#stream = undefined;
		this.#showsNow();
		this.#turn++;
		this.#giveBack();
		if (!this.#closed) this.#answer(KIND.event, 0, { stopped: why });
	}

	#endStream(): void {
		this.#turn++;
		this.#computer.people.points(this.#id, undefined);
		const stream = this.#stream;
		this.#stream = undefined;
		stream?.driver.endStream(stream.id);
		if (stream !== undefined) this.#showsNow();
		stream?.release();
	}

	#answer(kind: number, id: number, fields: object): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		this.#socket.send(encode(kind, id, new TextEncoder().encode(JSON.stringify(fields))), { binary: true });
	}
}

/** The display a view shows: the one asked for, else the main one of the computer's, as the driver answered them. */
function displayOf(request: ScreenRequest, displays: readonly Display[]): number | undefined {
	const asked = request.do === "view" ? request.display : undefined;
	return asked ?? displays.find(({ main }) => main)?.display;
}

/** What a page is told of `error`: the driver's own words, or `said` in words for a person where there are some. */
function failureOf(error: unknown): object {
	if (error instanceof DriverFailure) return error.fields;
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof SaidError) return { code: "failed", message, said: error.said };
	// A refusal of Pi Roam's own carries its words like this.
	const details = isChordError(error) ? (error.details as { readonly message?: MessageData } | undefined) : undefined;
	return { code: "failed", message, said: details?.message };
}
