// A running driver: one process on the computer it operates, started over the machine's own connection with plain pipes,
// spoken to in frames (`protocol.ts`). Requests are answered by id; a stream's messages go to its listener.

import { spawn } from "node:child_process";
import { type ChordError, type Context, invalid, isChordError, type MessageData } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv, openProcess, RemoteExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { messages } from "./messages.ts";
import { type Command, Decoder, encode, frameHead, KIND, type Message, PROTOCOL } from "./protocol.ts";
import { SaidError } from "./said-error.ts";

/** A program running on a machine: bytes in, bytes out. */
export type Program = {
	write(bytes: Uint8Array): void;
	/** Ends its input: it finishes what it does and ends itself. */
	closeInput(): void;
	/** Ends it at once. */
	kill(): void;
	/** Resolves once it ended, to its exit code where it is known; rejects when the connection to it is lost. */
	readonly exited: Promise<unknown>;
};

/** Where a program's output goes. */
export type ProgramOutput = {
	readonly onStdout: (bytes: Uint8Array) => void;
	readonly onStderr: (bytes: Uint8Array) => void;
};

/** Starts `argv` on the machine behind `host`: through its pi-env connection, or here where the server runs on it. */
export async function startProgram(
	host: MachineHost,
	argv: readonly string[],
	output: ProgramOutput,
): Promise<Program> {
	const { env } = host;
	if (env instanceof RemoteExecutionEnv) {
		const remote = await openProcess(env.connection, { cwd: host.home, argv, ...output });
		return {
			write: (bytes) => remote.write(bytes),
			closeInput: () => remote.closeStdin(),
			kill: () => remote.close(),
			exited: remote.exited,
		};
	}
	if (env instanceof NodeExecutionEnv) return startHere(host.home, argv, output);
	throw new Error("this kind of machine offers no way to start a program with binary input and output");
}

/** Starts `argv` on the server's own machine. */
function startHere(cwd: string, argv: readonly string[], output: ProgramOutput): Promise<Program> {
	const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: "pipe" });
	child.stdout.on("data", output.onStdout);
	child.stderr.on("data", output.onStderr);
	// A write after its end: `exited` says so.
	child.stdin.on("error", () => {});
	const exited = new Promise((resolve) => {
		child.once("close", (code, signal) => resolve(signal ?? code));
		child.once("error", resolve);
	});
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("spawn", () =>
			resolve({
				write: (bytes) => void child.stdin.write(bytes),
				closeInput: () => void child.stdin.end(),
				kill: () => void child.kill("SIGKILL"),
				exited,
			}),
		);
	});
}

/** An answer: its fields, and its picture's bytes where it has one. */
export type DriverAnswer = {
	readonly fields: Readonly<Record<string, unknown>>;
	readonly picture?: Uint8Array<ArrayBuffer>;
};

/** Why a driver refused a request, with everything it said. */
export class DriverFailure extends Error {
	readonly fields: Readonly<Record<string, unknown>>;
	constructor(fields: Readonly<Record<string, unknown>>) {
		super(String(fields.message));
		this.fields = fields;
	}
}

/** The connection to the computer is gone, and its driver with it. */
export class ConnectionLost extends SaidError {
	constructor(why: string) {
		super(`the connection to the computer was lost: ${why}`, messages.message("connectionLost"));
	}
}

/** Whether `error` says that a connection was lost: the driver's own, or that of a command on the computer. */
function isLost(error: unknown): boolean {
	return (
		error instanceof ConnectionLost || (error as { fields?: { lost?: unknown } } | undefined)?.fields?.lost === true
	);
}

/** What only reads: done twice it does nothing twice. */
const READS: ReadonlySet<Command["do"]> = new Set(["status", "apps", "tree", "screenshot"]);

/**
 * Does `work`, which asks a driver for `verb`. A connection lost meanwhile is there again at the next use: what only reads is
 * asked once more. Anything else may be done already, and is said to be.
 */
export async function againWhenLost<T>(verb: Command["do"], context: Context, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (!isLost(error)) throw error;
		context.abortSignal?.throwIfAborted();
		if (READS.has(verb)) return work();
		const why = error instanceof Error ? error.message : String(error);
		throw new SaidError(
			`${why}. Whether ${verb} was done is not known: look before you do it again`,
			messages.message("connectionLost"),
		);
	}
}

/** How long a driver may take to say hello, and to answer. A slow PC takes a while to look at the file and start it. */
const HELLO_MS = 60_000;
const ANSWER_MS = 45_000;

/** The end of what a driver wrote to its log, for the reason it ended. */
const LOG_MAX = 2000;

type Waiting = {
	picture?: Uint8Array<ArrayBuffer>;
	resolve(answer: DriverAnswer): void;
	reject(error: Error): void;
};

/** What a stream gives: each of its frames as the driver sent it, and the driver's own end. */
export type StreamListener = {
	onFrame(frame: Uint8Array<ArrayBuffer>): void;
	onEnd(why: string): void;
};

/** One running driver. */
export class Driver {
	readonly #waiting = new Map<number, Waiting>();
	readonly #streams = new Map<number, StreamListener>();
	readonly #hello = Promise.withResolvers<{ readonly version: string }>();
	readonly #ended = Promise.withResolvers<void>();
	#program: Program | undefined;
	#last = 0;
	#log = "";
	/** Why it is over, once it is. */
	#over: Error | undefined;
	readonly #answerMs: number;

	private constructor(answerMs: number) {
		this.#answerMs = answerMs;
	}

	/** Starts the driver with `start` and waits for its hello; `answerMs` is another limit in tests. */
	static async start(start: (output: ProgramOutput) => Promise<Program>, answerMs = ANSWER_MS): Promise<Driver> {
		const driver = new Driver(answerMs);
		driver.#hello.promise.catch(() => {});
		const decoder = new Decoder(
			(message) => driver.#take(message),
			(frame) => driver.#passed(frame),
		);
		driver.#program = await start({
			onStdout: (bytes) => {
				try {
					if (driver.#over === undefined) decoder.push(bytes);
				} catch (error) {
					driver.#end(`the driver broke its protocol: ${String(error)}`);
				}
			},
			onStderr: (bytes) => {
				driver.#log = (driver.#log + Buffer.from(bytes).toString()).slice(-LOG_MAX);
			},
		});
		const log = () => (driver.#log === "" ? "" : `: ${driver.#log.trim()}`);
		driver.#program.exited.then(
			(code) =>
				driver.#end(`the driver ended${code === 0 || code === undefined ? "" : ` (${String(code)})`}${log()}`),
			(error) =>
				driver.#end(new ConnectionLost(`${error instanceof Error ? error.message : String(error)}${log()}`)),
		);
		const timer = setTimeout(() => driver.#end("the driver did not start in time"), HELLO_MS);
		try {
			await driver.#hello.promise;
		} finally {
			clearTimeout(timer);
		}
		return driver;
	}

	/** Resolves once it ended, for any reason. */
	get ended(): Promise<void> {
		return this.#ended.promise;
	}

	/**
	 * Asks it `request`; rejects with its `DriverFailure`, or once it ended. A caller giving up, or no answer in time,
	 * takes the request back: it does not begin any more, or stops halfway.
	 */
	ask(request: object, context: Context): Promise<DriverAnswer> {
		const id = ++this.#last;
		return this.#ask(id, request, context, () => this.tell({ do: "cancel", request: id }));
	}

	/** Starts the stream `request` asks for: its id, by which `listener` gets its frames, and the driver's answer. */
	stream(
		request: object,
		listener: StreamListener,
		context: Context,
	): { readonly id: number; readonly answer: Promise<DriverAnswer> } {
		const id = ++this.#last;
		this.#streams.set(id, listener);
		// Whatever kept it from starting, the driver hears that nobody wants it: it may start late.
		const answer = this.#ask(id, request, context, () => {});
		answer.catch(() => this.endStream(id));
		return { id, answer };
	}

	/** Ends stream `id`: nothing more of it reaches its listener. */
	endStream(id: number): void {
		if (this.#streams.delete(id)) this.tell({ do: "unview", stream: id });
	}

	/** Tells it `request`, whose answer nobody waits for. */
	tell(request: object): void {
		this.send(KIND.request, ++this.#last, new TextEncoder().encode(JSON.stringify(request)));
	}

	/** Asks `request` as `id`; `takeBack` is called when its answer is no longer waited for. */
	#ask(id: number, request: object, context: Context, takeBack: () => void): Promise<DriverAnswer> {
		if (context.abortSignal?.aborted === true) return Promise.reject(context.abortSignal.reason);
		if (this.#over instanceof ConnectionLost) return Promise.reject(this.#over);
		if (this.#over !== undefined) return Promise.reject(new Error("the driver ended: try again"));
		return new Promise((resolve, reject) => {
			const settle = (act: () => void) => {
				clearTimeout(timer);
				context.abortSignal?.removeEventListener("abort", aborted);
				this.#waiting.delete(id);
				act();
			};
			const givenUp = (why: unknown) =>
				settle(() => {
					takeBack();
					reject(why);
				});
			const aborted = () => givenUp(context.abortSignal?.reason);
			const late = () => givenUp(new SaidError("the computer did not answer in time", messages.message("noAnswer")));
			const timer = setTimeout(late, this.#answerMs);
			context.abortSignal?.addEventListener("abort", aborted, { once: true });
			this.#waiting.set(id, {
				resolve: (answer) => settle(() => resolve(answer)),
				reject: (error) => settle(() => reject(error)),
			});
			this.send(KIND.request, id, new TextEncoder().encode(JSON.stringify(request)));
		});
	}

	/** Sends message `kind` of `id`; dropped once it ended. */
	send(kind: number, id: number, body: Uint8Array): void {
		if (this.#over === undefined) this.#program?.write(encode(kind, id, body));
	}

	/** Sends whole frame `frame` as it is; dropped once it ended. */
	forward(frame: Uint8Array): void {
		if (this.#over === undefined) this.#program?.write(frame);
	}

	/** Ends it. */
	close(): void {
		this.#end("the driver was stopped");
	}

	#take({ kind, id, body }: Message): void {
		switch (kind) {
			case KIND.hello: {
				const hello = parsed(body);
				if (hello.protocol === PROTOCOL) this.#hello.resolve({ version: String(hello.version) });
				else this.#end(`the driver speaks protocol ${hello.protocol}, this plugin ${PROTOCOL}`);
				return;
			}
			case KIND.answer: {
				const waiting = this.#waiting.get(id);
				waiting?.resolve({ fields: parsed(body), ...(waiting.picture && { picture: waiting.picture }) });
				return;
			}
			case KIND.failure:
				this.#waiting.get(id)?.reject(new DriverFailure(parsed(body)));
				return;
			case KIND.bytes: {
				const waiting = this.#waiting.get(id);
				if (waiting !== undefined) waiting.picture = body;
				return;
			}
		}
	}

	/** Gives a stream's frame to its listener as it is; what is no stream's is put together. */
	#passed(frame: Uint8Array<ArrayBuffer>): boolean {
		const { kind, id } = frameHead(frame);
		if (kind !== KIND.video && kind !== KIND.still && kind !== KIND.event) return false;
		this.#streams.get(id)?.onFrame(frame);
		return true;
	}

	#end(why: string | ConnectionLost): void {
		if (this.#over !== undefined) return;
		const error = typeof why === "string" ? new Error(why) : why;
		this.#over = error;
		// First: whoever asks again once their request failed gets another driver.
		this.#ended.resolve();
		this.#hello.reject(error);
		for (const waiting of [...this.#waiting.values()]) waiting.reject(error);
		for (const { onEnd } of this.#streams.values()) onEnd(error.message);
		this.#streams.clear();
		if (this.#program !== undefined) stop(this.#program);
	}
}

/** How long a driver may take to finish what it does once it is told to end. */
const FINISH_MS = 6000;

/** Lets `program` end itself, and ends it when it does not. */
function stop(program: Program): void {
	program.closeInput();
	const timer = setTimeout(() => program.kill(), FINISH_MS);
	timer.unref?.();
	const over = () => clearTimeout(timer);
	program.exited.then(over, over);
}

/** A JSON body: an object, by the protocol. */
function parsed(body: Uint8Array): Readonly<Record<string, unknown>> {
	return JSON.parse(new TextDecoder().decode(body));
}

/** `error` as a refusal: an agent reads everything the driver said, a person why in their own language. */
export function refusal(error: unknown): ChordError {
	// Refused already, in words of its own.
	if (isChordError(error)) return error;
	if (error instanceof DriverFailure) {
		return invalid("args", `computer use: ${JSON.stringify(error.fields)}`, { message: saidOf(error) });
	}
	const text = error instanceof Error ? error.message : String(error);
	const message = error instanceof SaidError ? error.said : messages.message("failed", text);
	return invalid("args", `computer use: ${text}`, { message });
}

/** What a driver's failure tells a person. */
function saidOf({ fields, message }: DriverFailure): MessageData {
	if (fields.code === "locked") return messages.message("locked");
	if (fields.code === "not_permitted" && fields.permission !== undefined) {
		return messages.message("missing", String(fields.permission));
	}
	return messages.message("failed", message);
}
