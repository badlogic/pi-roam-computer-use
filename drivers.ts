// The drivers of this server: at most one per machine connection, found, installed and started at its first use, shared by
// the agents and the view, ended after a few minutes without either. What a machine is, is remembered for its connection
// only: a machine may come back as another one.

import { awaitWithContext, BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/pi-roam/v1";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import type { DriverFiles } from "./driver-file.ts";
import { Driver, startProgram } from "./driver-process.ts";
import { messages } from "./messages.ts";
import type { DriverStatus } from "./protocol.ts";
import { SaidError } from "./said-error.ts";
import { findSystem, install, run, type System, type SystemFound } from "./systems.ts";

/** How long a driver runs on without a use. */
export const IDLE_MS = 5 * 60_000;

/** How often a driver in use hears something, whatever else is said. A driver ends itself after ten minutes of silence. */
const WORD_MS = 2 * 60_000;

/** A machine's connection: what it is, and its driver. */
type Machine = {
	found?: Promise<SystemFound>;
	starting?: Promise<Driver>;
	/** Uses under way that keep the driver running: the views. */
	uses: number;
	/** While there are any, the driver hears from here: one that hears nothing for long ends itself. */
	word?: ReturnType<typeof setInterval>;
	idle?: ReturnType<typeof setTimeout>;
};

/** Every driver of a server. */
export class Drivers {
	readonly #files: DriverFiles;
	readonly #idleMs: number;
	readonly #machines = new WeakMap<MachineHost, Machine>();
	readonly #running = new Set<Driver>();
	/** The machines with a timer that runs. */
	readonly #timed = new Set<Machine>();
	/** What the drivers do for everyone, no caller's own: finding, copying, starting. It ends with the plugin. */
	readonly #life = withCancel(BACKGROUND_CONTEXT);
	#closed = false;

	constructor(files: DriverFiles, idleMs = IDLE_MS) {
		this.#files = files;
		this.#idleMs = idleMs;
	}

	/** What the machine behind `host` is; asked once per connection. A failure is asked again. */
	find(host: MachineHost, context: Context): Promise<SystemFound> {
		const machine = this.#machine(host);
		// Shared by every caller: one giving up only stops waiting.
		machine.found ??= forgotten(findSystem(host, this.#life.context), () => {
			machine.found = undefined;
		});
		return awaitWithContext(machine.found, context);
	}

	/** The driver of the machine behind `host`, named `name` where it is refused; started when none runs. */
	driver(host: MachineHost, name: string, context: Context): Promise<Driver> {
		if (this.#closed) return Promise.reject(restarts());
		const machine = this.#machine(host);
		this.#rest(machine);
		machine.starting ??= forgotten(
			this.#start(host, name, () => {
				machine.starting = undefined;
			}),
			() => {
				machine.starting = undefined;
			},
		);
		return awaitWithContext(machine.starting, context);
	}

	/** Keeps the driver of `host` running until the answer is called. */
	keep(host: MachineHost): () => void {
		const machine = this.#machine(host);
		machine.uses++;
		this.#rest(machine);
		if (!this.#closed) {
			machine.word ??= setInterval(() => void this.#sayWord(machine), WORD_MS).unref();
			this.#timed.add(machine);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			machine.uses--;
			if (machine.uses === 0) {
				clearInterval(machine.word);
				machine.word = undefined;
			}
			this.#rest(machine);
		};
	}

	/**
	 * The permissions as a new process sees them: one that runs keeps what it saw at its start. A running driver that
	 * lacked one is ended, so the next use has it.
	 */
	async permissions(host: MachineHost, name: string, context: Context): Promise<DriverStatus> {
		const { system, path, sha256 } = await this.#installed(host, name, context);
		const { code, out } = await run(host.env, system.start(path, sha256, "permissions"), context);
		if (code !== 0) throw new Error(`the driver does not start on ${name}: ${out}`);
		const status = JSON.parse(out) as DriverStatus;
		const running = await this.#machine(host).starting?.catch(() => undefined);
		if (running !== undefined) {
			const seen = (await running.ask({ do: "status" }, context)).fields as unknown as DriverStatus;
			const lacked = seen.permissions.filter(({ granted }) => !granted).map(({ id }) => id);
			if (status.permissions.some(({ id, granted }) => granted && lacked.includes(id))) running.close();
		}
		return status;
	}

	/** Whether the driver for `system` is a developer's local file, and which. */
	async local(system: System): Promise<string | undefined> {
		return (await this.#files.expected(system.name)).local;
	}

	/** Ends every driver, what was being done to start one, and every timer. */
	close(): void {
		this.#closed = true;
		this.#life.cancel(restarts());
		for (const machine of this.#timed) {
			clearTimeout(machine.idle);
			clearInterval(machine.word);
		}
		this.#timed.clear();
		for (const driver of this.#running) driver.close();
	}

	#machine(host: MachineHost): Machine {
		let machine = this.#machines.get(host);
		if (machine === undefined) {
			machine = { uses: 0 };
			this.#machines.set(host, machine);
		}
		return machine;
	}

	/** The time without a use starts over; it runs only while nothing keeps the driver. */
	#rest(machine: Machine): void {
		clearTimeout(machine.idle);
		if (machine.word === undefined) this.#timed.delete(machine);
		if (machine.uses > 0 || this.#closed) return;
		this.#timed.add(machine);
		machine.idle = setTimeout(async () => {
			this.#timed.delete(machine);
			(await machine.starting?.catch(() => undefined))?.close();
		}, this.#idleMs);
		machine.idle.unref();
	}

	async #sayWord(machine: Machine): Promise<void> {
		const driver = await machine.starting?.catch(() => undefined);
		await driver?.ask({ do: "ping" }, BACKGROUND_CONTEXT).catch(() => {});
	}

	async #installed(
		host: MachineHost,
		name: string,
		context: Context,
	): Promise<{ readonly system: System; readonly path: string; readonly sha256: string }> {
		const found = await this.find(host, context);
		if (found.kind === "none") throw found.why(name);
		const { system } = found;
		// The machine first: one that has the driver needs neither the kept file nor the network.
		const { sha256 } = await this.#files.expected(system.name);
		const bytes = async () => (await this.#files.file(system.name, this.#life.context.abortSignal)).bytes;
		return { system, path: await install(host, system, sha256, bytes, context), sha256 };
	}

	/** Starts a driver; `ended` is called once it ended. */
	async #start(host: MachineHost, name: string, ended: () => void): Promise<Driver> {
		const { system, path, sha256 } = await this.#installed(host, name, this.#life.context);
		if (this.#closed) throw restarts();
		const driver = await Driver.start((output) => startProgram(host, system.start(path, sha256), output));
		if (this.#closed) {
			driver.close();
			throw restarts();
		}
		this.#running.add(driver);
		void driver.ended.then(() => {
			this.#running.delete(driver);
			ended();
		});
		return driver;
	}
}

/** Why nothing starts any more here: the plugin was reloaded, and its successor answers the next try. */
function restarts(): SaidError {
	return new SaidError("the plugin restarts: try again", messages.message("restarts"));
}

/** `work`, with `forget` called when it fails: its next caller tries again. */
function forgotten<T>(work: Promise<T>, forget: () => void): Promise<T> {
	work.catch(forget);
	return work;
}
