// A computer's screen on the server: the kind (which machine it shows), and the socket each open page has. The
// socket is a sign-in's: it follows that sign-in, the person's rights on the screen and their Use of the machine for as
// long as it is open. When one goes it is over in the same moment: nothing goes either way any more, whatever the socket
// still brings while it closes. The driver's frames pass through as they are; from the page only input and feedback go to
// the driver, input only while the person controls the screen and may. Any number of people see and control a computer at
// once: whose turn it is with its one pointer and keyboard is in `table.ts`.

import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	forbidden,
	isChordError,
	type MessageData,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	type SignInId,
	str,
	until,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { Http, type HttpRequest, Things, thingServer, type WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { type DriversNow, reachFor } from "./computers.ts";
import { ScreenId, ScreenKind } from "./contract.ts";
import { type Driver, DriverFailure, refusal } from "./driver-process.ts";
import { messages } from "./messages.ts";
import {
	CLOSE_AGAIN,
	CLOSE_FORBIDDEN,
	CLOSE_GONE,
	type Display,
	encodePoint,
	type Point,
	parsePoint,
	SCREEN_PATH,
	ScreenRequest,
	screenPath,
} from "./own.ts";
import { hasDrawn } from "./picture.ts";
import { computerPlugin } from "./plugin.ts";
import { Decoder, encode, frameBody, frameHead, KIND, type Message, readdressed } from "./protocol.ts";
import { SaidError } from "./said-error.ts";
import { SignInLives } from "./sign-in-lives.ts";
import { type Busy, Company, type Member, type Person, type Seat, Table } from "./table.ts";

/** A screen's machine: none until chosen. */
const Shown = computerPlugin.thingValue(ScreenKind, "machine", { version: 1, schema: str(), empty: "" });

/** Serves the screens on `host`. */
export function serveScreens(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	serveKind(host, drivers);
	contribute(host, computerPlugin.id("screens"), (self) => {
		const keep = self.registry(MachineConnections);
		const things = self.get(Things, {});
		const rooms: Rooms = { drivers, things, keep: () => keep.value, computers: new Map() };
		self.contribute(Http, {
			sockets: {
				[`${SCREEN_PATH}/:workspace/:screen`]: (socket, request, ctx) => attach(rooms, socket, request, ctx),
			},
		});
	});
}

function serveKind(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	thingServer(host, ScreenKind, {
		values: [Shown],
		implement: ({ thing, workspace, caller, self }) => {
			const shown = Shown.at(self, thing);
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const signIns = self.get(SignIns, {});
			return {
				machine: () => shown.value,
				attach: async (_args, ctx) => {
					// The calling sign-in: one object serves every sign-in of the person.
					const signedIn = ctx.principal;
					if (signedIn?.kind !== "person" || signedIn.signIn === undefined) {
						throw forbidden("computer use: a screen opens for a signed-in person", {
							message: messages.message("noSignIn"),
						});
					}
					return signIns.urlToken({ signIn: signedIn.signIn, path: screenPath(workspace, thing) }, ctx);
				},
				choose: async ({ machine }, ctx) => {
					const at = await reachFor({ things, keep: keep.value }, workspace, machine, caller, ctx);
					const found = await drivers().find(at.host, ctx);
					if (found.kind === "none") throw refusal(found.why(at.name));
					await shown.update(() => machine, ctx);
					return null;
				},
			};
		},
	});
}

/** What every socket shares. */
type Rooms = {
	readonly drivers: DriversNow;
	readonly things: Reference<typeof Things>;
	keep(): MachineKeep;
	/** The computers someone has a screen of open: several screens may show the same. */
	readonly computers: Map<MachineId, Computer>;
};

/** Everyone at one computer: who they are, and whose turn it is with its pointer and keyboard. */
type Computer = { readonly company: Company; readonly table: Table };

/** Computer `machine`, kept while someone is there. */
function computerOf({ computers }: Rooms, machine: MachineId): Computer {
	const known = computers.get(machine) ?? { company: new Company(), table: new Table() };
	computers.set(machine, known);
	return known;
}

/** What a socket's person may do now; `unsure` while it is being worked out anew, as at each change of a role. */
type Right = "none" | "watch" | "control" | "unsure";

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
	const { workspace, screen: thing } = request.params;
	// The socket is signed in by the address's token: Pi Roam's principals (Chord types any app's).
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	// The address is the page's: checked against the brands' schemas.
	if (checkValue(WorkspaceId, workspace) !== undefined || checkValue(ScreenId, thing) !== undefined) {
		return socket.close(CLOSE_GONE, "gone");
	}
	if (principal?.kind !== "person" || principal.signIn === undefined) {
		return socket.close(CLOSE_FORBIDDEN, "forbidden");
	}
	const at = { workspace: workspace as WorkspaceId, thing: thing as ScreenId };
	const held = await holdFor(at, { person: principal.person, signIn: principal.signIn }, ctx);
	if (held === undefined) return socket.close(CLOSE_FORBIDDEN, "forbidden");
	const { machine } = held;
	const right = () => rightOf(held, machine);
	if (machine === "" || socket.readyState !== socket.OPEN) {
		held.release();
		return socket.close(CLOSE_GONE, "gone");
	}
	const viewer = new Viewer(rooms, socket, at, machine as MachineId, principal, right, ctx);
	socket.once("close", () => {
		viewer.close();
		held.release();
	});
	const { screen, machines, signedIn, listed } = held;
	follow(screen.state.watch(ctx), viewer, ctx);
	follow(screen.machine!.watch(ctx), viewer, ctx);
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

/** What lets a socket's person see and control a screen, held as they are. */
type Held = {
	readonly screen: Reference<typeof ScreenKind.contract>;
	readonly machines: Reference<typeof Machines>;
	readonly signedIn: Reference<typeof SignInLives>;
};

/**
 * What lets a person see screen `thing`, held as the request's person, with the machine it shows; none when they may not
 * watch it.
 */
async function holdFor(
	{ workspace, thing }: { readonly workspace: WorkspaceId; readonly thing: ScreenId },
	who: { readonly person: PersonId; readonly signIn: SignInId },
	ctx: Ctx,
): Promise<(Held & { readonly machine: string; readonly listed: Watch; release(): void }) | undefined> {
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
		const screen = kept(await ctx.get(ScreenKind.contract, { workspace, thing }));
		const machines = kept(await ctx.get(Machines, { workspace }));
		const held = { screen, machines, signedIn };
		// The list has a value only while something follows it: from here on.
		const listed = await machines.machines.watch(ctx);
		references.push({ release: () => void listed.stop() });
		await until(signedIn.lives, () => true, ctx);
		const machine = withTicks(screen, "watch")?.machine.value;
		if (machine === "" || (machine !== undefined && ["watch", "control"].includes(rightOf(held, machine)))) {
			return { ...held, listed, machine, release };
		}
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

/** What a person may do with a screen that shows `machine`, by what is held of it now. */
function rightOf({ screen, machines, signedIn }: Held, machine: string): Right {
	const states = [screen, machines, signedIn].map(({ state }) => state.value);
	// Refused, or gone for good.
	if (states.some((state) => state.kind === "ended" || (state.kind === "failed" && isForbidden(state.cause.error)))) {
		return "none";
	}
	if (states.some(({ kind }) => kind !== "live")) return "unsure";
	const uses = machines.machines.value.rows.some((row) => row.machine === machine && row.access === "use");
	const watched = withTicks(screen, "watch")?.machine.value;
	if (!signedIn.lives.value || !uses || watched !== machine) return "none";
	return screen.granted.has("control") ? "control" : "watch";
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

/** Record 7 of the input: lets go of every button and key. */
const LET_GO = Uint8Array.of(7);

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
	release(): void;
};

/** The last view's number. */
let lastView = 0;

/** One page with a screen open. It is a seat at the computer's table while its person controls it. */
class Viewer implements Member, Seat {
	readonly #rooms: Rooms;
	readonly #socket: WebSocketHandle;
	readonly #at: { readonly workspace: WorkspaceId; readonly thing: ScreenId };
	readonly #machine: MachineId;
	readonly #watcher: { readonly person: PersonId; readonly name: string; controls: boolean };
	readonly #right: () => Right;
	readonly #ctx: Ctx;
	readonly #computer: Computer;
	/** Its number among the people at the computer. */
	#seat = 0;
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
	/** Since what the person may do is being worked out. */
	#doubt: ReturnType<typeof setTimeout> | undefined;
	#isBlind = false;
	#closed = false;

	constructor(
		rooms: Rooms,
		socket: WebSocketHandle,
		at: { readonly workspace: WorkspaceId; readonly thing: ScreenId },
		machine: MachineId,
		{ person, name }: Pick<Extract<PiRoamPrincipal, { kind: "person" }>, "person" | "name">,
		right: () => Right,
		ctx: Ctx,
	) {
		this.#rooms = rooms;
		this.#socket = socket;
		this.#at = at;
		this.#machine = machine;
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

	/** Whether the person controls the view shown now and has seen a picture of it. */
	may(): boolean {
		return this.#watcher.controls && this.#stream?.stands === "drawn" && this.#now() === "control";
	}

	/** Gives the driver this person's `input`, when it is their turn. */
	send(input: Uint8Array): void {
		const stream = this.#stream;
		stream?.driver.send(KIND.input, stream.id, input);
	}

	dropped(by: string, why: Busy): void {
		this.#answer(KIND.event, 0, { dropped: { by, why } });
	}

	people(others: readonly Person[]): void {
		this.#answer(KIND.event, 0, { people: others });
	}

	pointed(seat: number, at: Point | undefined): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		// Where someone pointed a moment ago is worth nothing to a page that falls behind.
		if (this.#socket.bufferedAmount > POINTS_MAX) return;
		this.#socket.send(encode(KIND.point, seat, encodePoint(at)), { binary: true });
	}

	start(): void {
		this.#socket.on("message", (data: Buffer, binary: boolean) => {
			// The page's frames are whole messages of the socket; anything else is no page of ours.
			try {
				if (!binary || this.#closed) return;
				this.#computer.table.heard(this);
				this.#decoder.push(new Uint8Array(data));
			} catch {
				this.#end(CLOSE_GONE, "protocol");
			}
		});
		this.#seat = this.#computer.company.join(this);
		this.look();
	}

	/** Looks what the person may do now: nothing any more ends it, Control withdrawn leaves them watching. */
	look(): void {
		if (this.#closed) return;
		const right = this.#now();
		if (right === "none") this.#end(CLOSE_FORBIDDEN, "forbidden");
		else if (right === "unsure") {
			this.#doubt ??= setTimeout(() => this.#end(CLOSE_AGAIN, "again"), UNSURE_MS);
			return;
		} else if (right === "watch" && this.#watcher.controls) {
			this.#giveBack();
			this.#answer(KIND.event, 0, { controls: false });
		}
		clearTimeout(this.#doubt);
		this.#doubt = undefined;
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
		this.#computer.company.points(this.#seat, undefined);
		this.#computer.company.leave(this.#seat);
		if (this.#computer.company.isEmpty) this.#rooms.computers.delete(this.#machine);
	}

	/** Whether the person controls the screen now, once the driver gave them its mouse and keyboard, or why not. */
	async #control(): Promise<boolean> {
		const turn = ++this.#controlTurn;
		const stream = this.#stream;
		if (stream === undefined || stream.stands === "over" || this.#now() !== "control") return false;
		await stream.driver.ask({ do: "control", stream: stream.id, on: true }, this.#ctx);
		// Given back, withdrawn or another view meanwhile.
		if (turn !== this.#controlTurn || stream !== this.#stream || this.#now() !== "control") return false;
		this.#setControls(true);
		return true;
	}

	/** Gives the mouse and keyboard back: what is held down is let go, watching goes on. */
	#giveBack(): void {
		this.#controlTurn++;
		if (!this.#watcher.controls) return;
		this.#setControls(false);
		const stream = this.#stream;
		stream?.driver.tell({ do: "control", stream: stream.id, on: false });
	}

	#setControls(controls: boolean): void {
		if (this.#watcher.controls === controls) return;
		this.#watcher.controls = controls;
		if (controls) this.#computer.table.join(this);
		else this.#computer.table.leave(this);
		this.#computer.company.changed();
	}

	/**
	 * What the page sends all the time, of the view shown now alone: its feedback, passed on as it is, its input in its
	 * turn, where it points.
	 */
	#fromPage(frame: Uint8Array): boolean {
		const { kind, id, last } = frameHead(frame);
		if (kind !== KIND.input && kind !== KIND.feedback && kind !== KIND.point) return false;
		// Every page shares the driver: none may leave it waiting for the rest of something.
		if (!last) throw new Error("input in pieces");
		const stream = this.#stream;
		if (this.#closed || stream?.number !== id || stream.stands === "over") return true;
		const body = frameBody(frame);
		if (kind === KIND.feedback) {
			if (hasDrawn(body)) stream.stands = "drawn";
			stream.driver.forward(readdressed(frame, stream.id));
		} else if (kind === KIND.point) this.#computer.company.points(this.#seat, parsePoint(body));
		else if (this.may()) this.#computer.table.input(this, body);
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
				return this.#answer(KIND.answer, id, {});
			case "unview":
				this.#giveBack();
				this.#endStream();
				return this.#answer(KIND.answer, id, {});
			case "view":
				return this.#view(id, request);
		}
	}

	async #view(id: number, request: ScreenRequest): Promise<void> {
		this.#endStream();
		const turn = this.#turn;
		const { drivers, things, keep } = this.#rooms;
		const caller = { kind: "person", person: this.#watcher.person } as const;
		const at = await reachFor({ things, keep: keep() }, this.#at.workspace, this.#machine, caller, this.#ctx);
		const driver = await drivers().driver(at.host, at.name, this.#ctx);
		if (turn !== this.#turn) return;
		const release = drivers().keep(at.host);
		const number = ++lastView;
		const { id: stream, answer } = driver.stream(
			request,
			{ onFrame: (frame) => this.#frame(frame, number), onEnd: (why) => this.#ended(why) },
			this.#ctx,
		);
		this.#stream = { number, driver, id: stream, stands: "waits", release };
		try {
			const { fields } = await answer;
			if (turn !== this.#turn) return;
			this.display = displayOf(request, fields.displays as readonly Display[]);
			this.#answer(KIND.answer, id, { ...fields, view: number });
		} catch (error) {
			if (turn === this.#turn) this.#endStream();
			throw error;
		}
		if (this.#watcher.controls) await this.#goOnControlling();
	}

	/** Another display is shown to someone who controls the screen: they control it there too, or are told they do not. */
	async #goOnControlling(): Promise<void> {
		if (await this.#control().catch(() => false)) return;
		if (this.#closed || !this.#watcher.controls) return;
		this.#giveBack();
		this.#answer(KIND.event, 0, { controls: false });
	}

	/** Passes a frame of view `number` on under that number. Its news count here too. */
	#frame(frame: Uint8Array, number: number): void {
		if (this.#closed || this.#stream?.number !== number) return;
		if (frameHead(frame).kind === KIND.event) this.#heard(frameBody(frame));
		else if (this.#stream.stands === "over") return;
		readdressed(frame, number);
		if (this.#socket.bufferedAmount > BACKLOG_MAX) this.#socket.terminate();
		else this.#socket.send(frame, { binary: true });
	}

	#heard(body: Uint8Array): void {
		// The driver's own JSON, by the protocol.
		const news = JSON.parse(new TextDecoder().decode(body)) as {
			readonly stopped?: string;
			readonly locked?: boolean;
			readonly controls?: boolean;
			readonly busy?: "computer";
		};
		if (news.busy !== undefined) this.#computer.table.interrupted(this);
		if (news.stopped !== undefined || news.locked === true || news.controls === false) this.#giveBack();
		// Unlocked, the page asks for another view: this one only says when.
		if (news.locked === true && this.#stream !== undefined) this.#stream.stands = "over";
		if (news.stopped !== undefined) this.#endStream();
	}

	/** The driver ended on its own. */
	#ended(why: string): void {
		this.#stream?.release();
		this.#stream = undefined;
		this.#turn++;
		this.#giveBack();
		if (!this.#closed) this.#answer(KIND.event, 0, { stopped: why });
	}

	#endStream(): void {
		this.#turn++;
		// Another display is another view: what is held comes up in this one.
		if (this.#watcher.controls) this.#computer.table.input(this, LET_GO);
		const stream = this.#stream;
		this.#stream = undefined;
		stream?.driver.endStream(stream.id);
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
