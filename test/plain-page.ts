// A page with a computer's screen open, without a browser: its socket, what it brought, and whatever the test sends over
// it, which need not be what a real page would.

import assert from "node:assert/strict";
import {
	BACKGROUND_CONTEXT as context,
	type PersonId,
	type SessionId,
	type SignInId,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import type { TestServer } from "@earendil-works/pi-roam/v1/testing";
import { type Point, parsePoint, screenPath } from "../own.ts";
import type { Person } from "../people.ts";
import { encodeFeedback } from "../picture.ts";
import { Decoder, encode, KIND } from "../protocol.ts";
import { moveTo } from "../screen-input.ts";

/** Whose page it is. */
export type Who = { readonly person: PersonId; readonly name: string };

/** The screen it opens. */
type At = { readonly server: TestServer; readonly session: SessionId; readonly machine: MachineId };

export async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`waited for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** A page of person `who`, signed in anew, with the screen's socket open and everything it brought. */
export async function plainPage({ server, session, machine }: At, who: Who) {
	const { signIn, url } = await server.host.root(async (ctx) => {
		const signIns = await ctx.get(SignIns, {});
		const said = { provider: "test", subject: who.person, label: "a page", kind: "browser" } as const;
		const issued = await signIns.issue({ ...who, ...said }, ctx);
		return {
			...issued,
			...(await signIns.urlToken({ signIn: issued.signIn, path: screenPath(session, machine) }, ctx)),
		};
	}, context);
	const socket = new WebSocket(`ws://127.0.0.1:${server.port}${url}`);
	socket.binaryType = "arraybuffer";
	const events: Record<string, unknown>[] = [];
	const answers = new Map<number, Record<string, unknown>>();
	const state = {
		pictures: 0,
		code: 0,
		view: 0,
		people: undefined as readonly Person[] | undefined,
		points: [] as [number, Point | undefined][],
	};
	const page = { signIn: signIn as SignInId, socket, events, state, ask, input, does, view, drawn };
	const decoder = new Decoder(({ kind, id, body }) => {
		if (kind === KIND.video || kind === KIND.still) state.pictures++;
		else if (kind === KIND.point) state.points.push([id, parsePoint(body)]);
		else {
			const fields = JSON.parse(new TextDecoder().decode(body));
			if (kind === KIND.event && fields.people !== undefined) state.people = fields.people;
			else if (kind === KIND.event) events.push(fields);
			else answers.set(id, { ...fields, failed: kind === KIND.failure });
		}
	});
	socket.onmessage = ({ data }) => decoder.push(new Uint8Array(data));
	socket.onclose = ({ code }) => {
		state.code = code;
	};
	let last = 0;
	const text = (value: object) => new TextEncoder().encode(JSON.stringify(value));
	async function ask(request: object): Promise<Record<string, unknown>> {
		const id = ++last;
		socket.send(encode(KIND.request, id, text(request)));
		await until(() => answers.has(id), `the answer to ${JSON.stringify(request)}`);
		return answers.get(id)!;
	}
	/** Sends input whatever it was told: a page of someone who does not care what they may. */
	function input(x: number, view = state.view): void {
		socket.send(encode(KIND.input, view, moveTo({ x, y: 0 })));
	}
	function does(...input: Uint8Array[]): void {
		for (const record of input) socket.send(encode(KIND.input, state.view, record));
	}
	/** Asks for the pictures and says that the first is drawn, unless it is not. */
	async function view(isDrawn = true): Promise<void> {
		const answer = await ask({ do: "view", codecs: ["h264"], width: 640, height: 360 });
		assert.equal(answer.codec, "h264", JSON.stringify(answer));
		state.view = Number(answer.view);
		if (isDrawn) drawn(1);
	}
	/** Says which video picture was drawn last. */
	function drawn(video: number, view = state.view): void {
		const feedback = { video, still: 0, needsKey: false, needsSharp: false, width: 640, height: 360 };
		socket.send(encode(KIND.feedback, view, encodeFeedback(feedback)));
	}
	await until(() => socket.readyState !== WebSocket.CONNECTING, "the socket");
	return page;
}

/** A page of its own (see `plainPage`). */
export type PlainPage = Awaited<ReturnType<typeof plainPage>>;
