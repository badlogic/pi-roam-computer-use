// A computer's screen on the server: the kind (which machine, who has it open), and the socket each open page has. The
// socket is the person's: it follows their rights on the screen and their Use of the machine for as long as it is open, and
// ends at once when either goes. The driver's frames pass through as they are; from the page only input and feedback go
// to the driver, input only while the person controls the screen and may.

import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	forbidden,
	isChordError,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	str,
	type ThingId,
	until,
	WorkspaceId,
	type Writable,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import {
	abortWhenLost,
	Http,
	type HttpRequest,
	Things,
	thingServer,
	type WebSocketHandle,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { type DriversNow, reachFor } from "./computers.ts";
import { ScreenId, ScreenKind, type Watcher } from "./contract.ts";
import { type Driver, DriverFailure, refusal } from "./driver-process.ts";
import { messages } from "./messages.ts";
import { CLOSE_FORBIDDEN, CLOSE_GONE, SCREEN_PATH, ScreenRequest, screenPath } from "./own.ts";
import { computerPlugin } from "./plugin.ts";
import { Decoder, encode, frameHead, KIND, type Message, readdressed } from "./protocol.ts";

/** A screen's machine: none until chosen. */
const Shown = computerPlugin.thingValue(ScreenKind, "machine", { version: 1, schema: str(), empty: "" });

/** Who has each screen open now, by screen. */
type Watching = Readonly<Record<ThingId, readonly Watcher[]>>;
const WatchingNow = computerPlugin.registry<Watching, Watching>("watching", { version: 1 });

const NOBODY: readonly Watcher[] = [];

/** Serves the screens on `host`. */
export function serveScreens(host: FacetHost<PiRoamPrincipal>, drivers: DriversNow): void {
	host.serve(WatchingNow, { compose: ([first]) => first?.value ?? {} });
	serveKind(host, drivers);
	contribute(host, computerPlugin.id("screens"), (self) => {
		const keep = self.registry(MachineConnections);
		const things = self.get(Things, {});
		const watching = self.writable<Watching>({});
		self.contribute(WatchingNow, watching);
		const rooms: Rooms = { drivers, things, keep: () => keep.value, watching };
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
			const watching = self.registry(WatchingNow);
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const signIns = self.get(SignIns, {});
			return {
				machine: () => shown.value,
				watchers: () => self.derive([watching], ([all]) => [...(all[thing] ?? NOBODY)]),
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
					if (found.kind === "none") throw refusal(new Error(found.why.replace("{machine}", at.name)));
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
	readonly watching: Writable<Watching>;
};

/** Opens `socket` for the person `request` is signed in as, for as long as they may see the screen it names. */
async function attach(rooms: Rooms, socket: WebSocketHandle, request: HttpRequest, ctx: Ctx): Promise<void> {
	const { workspace, screen: thing } = request.params;
	// The socket is signed in by the address's token: Pi Roam's principals (Chord types any app's).
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	// The address is the page's: checked against the brands' schemas.
	if (checkValue(WorkspaceId, workspace) !== undefined || checkValue(ScreenId, thing) !== undefined) {
		return socket.close(CLOSE_GONE, "gone");
	}
	if (principal?.kind !== "person") return socket.close(CLOSE_FORBIDDEN, "forbidden");
	const at = { workspace: workspace as WorkspaceId, thing: thing as ScreenId };
	const held = await holdFor(at, ctx);
	if (held === undefined) return socket.close(CLOSE_FORBIDDEN, "forbidden");
	const { screen, machines } = held;
	const release = () => {
		screen.release();
		machines.release();
	};
	const machine = withTicks(screen, "watch")?.machine.value as MachineId | undefined;
	if (machine === undefined || machine === "" || socket.readyState !== socket.OPEN) {
		release();
		return socket.close(CLOSE_GONE, "gone");
	}
	const viewer = new Viewer(rooms, socket, at, machine, principal, () => mayControl(screen), ctx);
	// Watch withdrawn, Use of the machine withdrawn, another machine chosen: over at once.
	const lost = new AbortController();
	abortWhenLost(screen, "attach", lost, ctx);
	const elsewhere = until(machines.machines, ({ rows }) => !usable(rows, machine), ctx);
	const changed = until(screen.machine!, (now) => now !== machine, ctx);
	for (const end of [elsewhere, changed])
		void end.then(
			() => lost.abort(),
			() => lost.abort(),
		);
	lost.signal.addEventListener("abort", () => socket.close(CLOSE_FORBIDDEN, "forbidden"), { once: true });
	// Control withdrawn: what is held down is let go, watching goes on.
	void until(screen.state, () => !mayControl(screen), ctx).then(
		() => viewer.control(false),
		() => {},
	);
	socket.once("close", () => {
		viewer.close();
		release();
	});
	viewer.start();
}

/** The screen and the place's machines held as the request's person; none when they may not watch it on its machine. */
async function holdFor({ workspace, thing }: { readonly workspace: WorkspaceId; readonly thing: ScreenId }, ctx: Ctx) {
	let screen: Reference<typeof ScreenKind.contract> | undefined;
	try {
		screen = await ctx.get(ScreenKind.contract, { workspace, thing });
		const machines = await ctx.get(Machines, { workspace });
		const machine = withTicks(screen, "watch")?.machine.value;
		const { rows } = await until(machines.machines, () => true, ctx);
		if (machine !== undefined && usable(rows, machine)) return { screen, machines };
		machines.release();
	} catch (error) {
		if (!isChordError(error) || error.code !== "forbidden") {
			screen?.release();
			throw error;
		}
	}
	screen?.release();
	return undefined;
}

function usable(rows: readonly { readonly machine: MachineId; readonly access: string }[], machine: string): boolean {
	return rows.some((row) => row.machine === machine && row.access === "use");
}

/** Whether `screen`'s holder may control it now. */
function mayControl(screen: Reference<typeof ScreenKind.contract>): boolean {
	return screen.state.value.kind === "live" && screen.granted.has("control");
}

/** What a socket may hold unsent at most: a page that reads none of it is cut off, and opens another. */
const BACKLOG_MAX = 16 << 20;

/** One page with a screen open. */
class Viewer {
	readonly #rooms: Rooms;
	readonly #socket: WebSocketHandle;
	readonly #at: { readonly workspace: WorkspaceId; readonly thing: ScreenId };
	readonly #machine: MachineId;
	readonly #watcher: { readonly person: PersonId; readonly name: string; controls: boolean };
	readonly #mayControl: () => boolean;
	readonly #ctx: Ctx;
	readonly #decoder = new Decoder(
		(message) => this.#asked(message),
		(frame) => this.#fromPage(frame),
	);
	/** The stream shown now: its driver and id there. `undefined` while none is. */
	#stream: { readonly driver: Driver; readonly id: number; release(): void } | undefined;
	/** Rises with each view asked and each end, so an answer that comes late starts nothing. */
	#turn = 0;
	#closed = false;

	constructor(
		rooms: Rooms,
		socket: WebSocketHandle,
		at: { readonly workspace: WorkspaceId; readonly thing: ScreenId },
		machine: MachineId,
		{ person, name }: Pick<Extract<PiRoamPrincipal, { kind: "person" }>, "person" | "name">,
		mayControl: () => boolean,
		ctx: Ctx,
	) {
		this.#rooms = rooms;
		this.#socket = socket;
		this.#at = at;
		this.#machine = machine;
		this.#watcher = { person, name, controls: false };
		this.#mayControl = mayControl;
		this.#ctx = ctx;
	}

	start(): void {
		this.#socket.on("message", (data: Buffer, binary: boolean) => {
			// The page's frames are whole messages of the socket; anything else is no page of ours.
			try {
				if (binary && !this.#closed) this.#decoder.push(new Uint8Array(data));
			} catch {
				this.#socket.close(CLOSE_GONE, "protocol");
			}
		});
		this.#tell();
	}

	/** Ends it: the stream, and what it held down. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#endStream();
		this.#tell();
	}

	/** Lets the person control the screen, or only watch it. */
	control(on: boolean): boolean {
		const controls = on && this.#mayControl() && !this.#closed;
		if (this.#watcher.controls && !controls) this.#letGo();
		if (this.#watcher.controls !== controls) {
			this.#watcher.controls = controls;
			this.#tell();
		}
		return controls;
	}

	/** The page's own input and feedback, passed on as they are. */
	#fromPage(frame: Uint8Array): boolean {
		const { kind } = frameHead(frame);
		if (kind !== KIND.input && kind !== KIND.feedback) return false;
		const stream = this.#stream;
		if (stream === undefined) return true;
		if (kind === KIND.input && !(this.#watcher.controls && this.#mayControl())) return true;
		stream.driver.forward(readdressed(frame, stream.id));
		return true;
	}

	#asked({ kind, id, body }: Message): void {
		if (kind !== KIND.request) return;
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
			const fields = error instanceof DriverFailure ? error.fields : { code: "failed", message: messageOf(error) };
			this.#answer(KIND.failure, id, fields);
		});
	}

	async #do(id: number, request: ScreenRequest): Promise<void> {
		switch (request.do) {
			case "control":
				return this.#answer(KIND.answer, id, { controls: this.control(request.on) });
			case "ping":
				return this.#answer(KIND.answer, id, {});
			case "unview":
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
		const { id: stream, answer } = driver.stream(
			request,
			{ onFrame: (frame) => this.#frame(frame), onEnd: (why) => this.#ended(why) },
			this.#ctx,
		);
		this.#stream = { driver, id: stream, release };
		try {
			const { fields } = await answer;
			if (turn === this.#turn) this.#answer(KIND.answer, id, fields);
		} catch (error) {
			if (turn === this.#turn) this.#endStream();
			throw error;
		}
	}

	#frame(frame: Uint8Array): void {
		if (this.#closed) return;
		if (this.#socket.bufferedAmount > BACKLOG_MAX) this.#socket.terminate();
		else this.#socket.send(frame, { binary: true });
	}

	/** The driver ended on its own. */
	#ended(why: string): void {
		this.#stream?.release();
		this.#stream = undefined;
		this.#turn++;
		if (!this.#closed) this.#answer(KIND.event, 0, { stopped: why });
	}

	#endStream(): void {
		this.#turn++;
		if (this.#watcher.controls) this.#letGo();
		const stream = this.#stream;
		this.#stream = undefined;
		stream?.driver.endStream(stream.id);
		stream?.release();
	}

	/** Lets go of every button and key: record 7 of the input. */
	#letGo(): void {
		const stream = this.#stream;
		stream?.driver.send(KIND.input, stream.id, Uint8Array.of(7));
	}

	#answer(kind: number, id: number, fields: object): void {
		if (this.#socket.readyState !== this.#socket.OPEN) return;
		this.#socket.send(encode(kind, id, new TextEncoder().encode(JSON.stringify(fields))), { binary: true });
	}

	/** Shows everyone who has the screen open whether this person watches, controls, or left. */
	#tell(): void {
		const { watching } = this.#rooms;
		const { thing } = this.#at;
		const others = (watching.value[thing] ?? NOBODY).filter((one) => one !== this.#listed);
		this.#listed = this.#closed ? undefined : { ...this.#watcher };
		const now = this.#listed === undefined ? others : [...others, this.#listed];
		const { [thing]: _before, ...rest } = watching.value;
		watching.set(now.length === 0 ? rest : { ...rest, [thing]: now });
	}
	#listed: Watcher | undefined;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
