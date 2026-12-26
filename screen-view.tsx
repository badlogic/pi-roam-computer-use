// A computer's screen: its picture, who has it open, and the one press that takes control. It opens watching. Until a
// machine is chosen it offers those the person may use; a computer that lacks a permission says which, with the button
// that asks for it there.

import { Button } from "@earendil-works/elanor-react";
import { type Context, oneOf, type Static, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import {
	plugin,
	RowList,
	RowNote,
	type ThingViewProps,
	useAction,
	useHeld,
	useMessages,
	useMessageText,
	usePageSlot,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { ComputerChoice } from "./computer-choice.tsx";
import { ComputerRow } from "./computers-part.tsx";
import type { ScreenKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { Meter } from "./meter.tsx";
import { ComputerChecks } from "./own.ts";
import type { Person } from "./people.ts";
import { computerPlugin } from "./plugin.ts";
import styles from "./screen.module.css";
import { Cursors } from "./screen-cursors.tsx";
import { ALT, CMD, CTRL, pressKey, SHIFT } from "./screen-input.ts";
import { OPENING, type Problem, ScreenSession, type ScreenState } from "./screen-session.ts";
import { ScreenStage } from "./screen-stage.tsx";

/** What the view reads of a screen, with Watch. */
export const SCREEN_READ = ["machine"] as const;

/** What fingers on the picture do: move the pointer from where it is, or point where they touch. */
const Touching = oneOf("trackpad", "direct");
type Touching = Static<typeof Touching>;

/** That, as the person chose it on this device. */
const Touch = plugin(computerPlugin.name).pageSlot<Touching>("touch", {
	initial: "trackpad",
	stored: { version: 1, schema: Touching },
});

/** What a person is told of what was left out. */
const DROPPED = {
	holds: "droppedHolds",
	types: "droppedTypes",
	computer: "droppedComputer",
	late: "droppedLate",
	refused: "droppedRefused",
	expired: "droppedExpired",
	long: "droppedLong",
	slow: "droppedSlow",
} as const;

type Props = ThingViewProps<typeof ScreenKind, typeof SCREEN_READ>;

/** The view: the machines to choose from, or the chosen one's screen. */
export function ScreenView({ held, thing, workspace }: Props) {
	const { t } = useMessages(messages);
	const [choosing, setChoosing] = useState(false);
	const { machine } = held.data;
	const choose = held.can.control?.choose;
	if (machine !== "" && !choosing) {
		// Another machine is another screen: nothing of the last one stays.
		return (
			<OpenScreen change={choose && (() => setChoosing(true))} held={held} key={machine} {...{ thing, workspace }} />
		);
	}
	if (choose === undefined) return <RowNote>{t("notChosen")}</RowNote>;
	return <MachineChoice choose={choose} done={() => setChoosing(false)} held={held} workspace={workspace} />;
}

/** The computers to choose another one from, for this screen. */
function MachineChoice({
	choose,
	done,
	held,
	workspace,
}: {
	readonly choose: NonNullable<Props["held"]["can"]["control"]>["choose"];
	readonly done: () => void;
	readonly held: Props["held"];
	readonly workspace: WorkspaceId;
}) {
	const { run, pending, error } = useAction(held);
	const pick = async (machine: MachineId) => {
		if ((await run((ctx) => choose({ machine }, ctx))).kind === "done") done();
	};
	return (
		<ComputerChoice error={error} onPick={(one) => void pick(one.machine)} pending={pending} workspace={workspace} />
	);
}

/** The chosen machine's screen. */
function OpenScreen({
	held,
	workspace,
	change,
}: {
	readonly held: Props["held"];
	readonly thing: ThingId;
	readonly workspace: WorkspaceId;
	readonly change: (() => void) | undefined;
}) {
	const { t } = useMessages(messages);
	const canvas = useRef<HTMLCanvasElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const session = useRef<ScreenSession>(undefined);
	const [state, setState] = useState<ScreenState>(OPENING);
	const [keys, setKeys] = useState(0);
	const [touch, setTouch] = usePageSlot(Touch);
	const [metered, setMetered] = useState(false);
	const { overlap } = useAction(held);
	const attach = useEffectEvent((ctx: Context) => held.can.watch!.attach({}, ctx));
	const runOf = useEffectEvent(() => overlap);
	useEffect(() => {
		const shown = () => {
			const box = canvas.current?.closest("[data-screen-stage]")?.getBoundingClientRect();
			const own = canvas.current?.getBoundingClientRect();
			// At least the pane's own size: before the first picture the canvas has none.
			const width = Math.max(box?.width ?? 0, own?.width ?? 0) * devicePixelRatio;
			const height = Math.max(box?.height ?? 0, own?.height ?? 0) * devicePixelRatio;
			return { width: Math.min(Math.round(width), 65_535), height: Math.min(Math.round(height), 65_535) };
		};
		const opened = new ScreenSession(
			canvas.current!,
			{ attach: (ctx) => attach(ctx), runOf: () => runOf() },
			shown,
			setState,
		);
		session.current = opened;
		opened.start();
		return () => opened.stop();
	}, []);
	const mayUse = held.can.control !== undefined;
	const { controls, displays } = state;
	const input = (record: Uint8Array) => session.current?.input(record);
	const use = () => {
		if (mayUse) session.current?.use();
	};
	const root = useRef<HTMLDivElement>(null);
	const isInUse = controls || state.taking;
	// As a terminal: what is done elsewhere, in Pi or in another window, is not for the computer any more.
	const left = useEffectEvent((to: EventTarget | null) => {
		const isHere = to instanceof Node && root.current?.contains(to) === true;
		if (isInUse && !isHere) void session.current?.control(false);
	});
	useEffect(() => {
		const pressed = (event: PointerEvent) => left(event.target);
		const focused = ({ target }: FocusEvent) => {
			// What holds the picture gets the focus with it: a pane does so at each press.
			if (!(target instanceof Node && target.contains(root.current))) left(target);
		};
		const away = () => left(null);
		document.addEventListener("pointerdown", pressed, { capture: true });
		document.addEventListener("focusin", focused);
		window.addEventListener("blur", away);
		return () => {
			document.removeEventListener("pointerdown", pressed, { capture: true });
			document.removeEventListener("focusin", focused);
			window.removeEventListener("blur", away);
		};
	}, []);
	const control = async (on: boolean) => {
		await session.current?.control(on);
		if (on && !matchMedia("(pointer: coarse)").matches) field.current?.focus({ preventScroll: true });
	};
	return (
		<div className={styles.screen} data-screen="" data-screen-link={state.link} ref={root}>
			<div className={styles.bar} data-controls={controls}>
				<button
					aria-expanded={metered}
					className={styles.who}
					data-screen-status=""
					onClick={() => setMetered(!metered)}
					type="button"
				>
					<span className={styles.dot} />
					{t(controls ? "controlling" : mayUse ? "clickToUse" : "watchOnly")}
					<Others people={state.people} />
				</button>
				{displays.length > 1 ? (
					<select
						aria-label={t("screenView")}
						onChange={(event) => {
							// Another display is another picture: it takes another click.
							void session.current?.control(false);
							void session.current?.view(Number(event.target.value));
						}}
						value={state.display ?? displays.find(({ main }) => main)?.display}
					>
						{displays.map(({ display, name }) => (
							<option key={display} value={display}>
								{name}
							</option>
						))}
					</select>
				) : null}
				{change === undefined ? null : (
					<Button hierarchy="tertiary" onClick={change}>
						{t("change")}
					</Button>
				)}
			</div>
			<div style={{ position: "relative", display: "flex", flex: 1, minHeight: 0 }}>
				<ScreenStage
					canvas={canvas}
					controls={isInUse}
					mayUse={mayUse}
					use={use}
					field={field}
					held={{ value: keys, clear: () => setKeys(0) }}
					alone={!state.people.some((person) => person.controls)}
					input={input}
					isTrackpad={touch === "trackpad"}
					label={t("screenView")}
					over={
						session.current === undefined ? null : (
							<Cursors
								onPoints={session.current.onPoints}
								people={state.people}
								points={session.current.points}
							/>
						)
					}
					point={(at) => session.current?.point(at)}
					type={(text) => session.current?.type(text)}
					resized={() => session.current?.resized()}
					size={state.size}
					windows={state.system === "windows"}
				/>
				{state.dropped === undefined ? null : (
					<output className={styles.dropped} data-screen-dropped={state.dropped.why}>
						{t(DROPPED[state.dropped.why], state.dropped.by)}
					</output>
				)}
				{metered && session.current !== undefined ? <Meter session={session.current} /> : null}
				<Notice
					again={() => void session.current?.view()}
					controlAgain={async () => {
						// A driver that lacked the permission was replaced: its pictures come anew, then the control.
						await session.current?.view();
						await control(true);
					}}
					machine={held.data.machine as MachineId}
					state={state}
					watch={() => void session.current?.control(false)}
					workspace={workspace}
				/>
			</div>
			{mayUse ? (
				<KeyRow
					field={field}
					held={keys}
					input={(record) => {
						use();
						input(record);
					}}
					use={use}
					setHeld={setKeys}
					setTouch={setTouch}
					touch={touch}
					type={(text) => session.current?.type(text)}
					windows={state.system === "windows"}
				/>
			) : null}
		</div>
	);
}

/** Who else has the computer's screen open, those who control it said so. */
function Others({ people }: { readonly people: readonly Person[] }) {
	const { t } = useMessages(messages);
	if (people.length === 0) return null;
	const names = people.map(({ name, controls }) => (controls ? t("controlsToo", name) : name));
	return <span data-screen-others=""> · {t("alsoHere", names.join(", "))}</span>;
}

/** What stands in the way of the picture, over it. */
function Notice({
	state,
	machine,
	workspace,
	again,
	controlAgain,
	watch,
}: {
	readonly state: ScreenState;
	readonly machine: MachineId;
	readonly workspace: WorkspaceId;
	/** Asks for the pictures again; for control; and leaves it at watching. */
	readonly again: () => void;
	readonly controlAgain: () => void;
	readonly watch: () => void;
}) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	const wordsOf = ({ said, message }: Problem) => (said === undefined ? message : text(said));
	const note = (content: ReactNode) => (
		<div className={styles.note} data-screen-note={(state.problem ?? state.controlProblem)?.code ?? state.link}>
			{content}
		</div>
	);
	switch (state.link) {
		case "connecting":
			return note(t("connecting"));
		case "lost":
			return note(t("reconnecting"));
		case "forbidden":
			return note(t("notAllowed"));
		case "gone":
			return note(t("gone"));
		case "open":
			break;
	}
	if (state.locked) return note(t("screenLocked"));
	if (state.problem === undefined && state.controlProblem !== undefined) {
		const { code } = state.controlProblem;
		return note(
			<>
				{code === "not_permitted" ? (
					<PermissionNote again={controlAgain} machine={machine} workspace={workspace} />
				) : (
					t("failed", wordsOf(state.controlProblem))
				)}
				<Button onClick={watch}>{t("watchInstead")}</Button>
			</>,
		);
	}
	if (state.problem === undefined) return state.size === undefined ? note(t("starting")) : null;
	switch (state.problem.code) {
		case "no_codecs":
			return note(t("noCodecs"));
		case "locked":
			return note(<LockedNote again={again} />);
		case "not_permitted":
			return note(<PermissionNote again={again} machine={machine} workspace={workspace} />);
		case "stopped_there":
			return note(
				<>
					{t("stoppedThere")}
					<Button onClick={again}>{t("showAgain")}</Button>
				</>,
			);
		default:
			return note(
				<>
					{t("stopped", wordsOf(state.problem))}
					<Button onClick={again}>{t("again")}</Button>
				</>,
			);
	}
}

function LockedNote({ again }: { readonly again: () => void }) {
	const { t } = useMessages(messages);
	return (
		<>
			{t("screenLocked")}
			<Button onClick={again}>{t("again")}</Button>
		</>
	);
}

/** The computer's own row of what it still has to allow; the picture comes once it does. */
function PermissionNote({
	machine,
	workspace,
	again,
}: {
	readonly machine: MachineId;
	readonly workspace: WorkspaceId;
	readonly again: () => void;
}) {
	const { t } = useMessages(messages);
	const checks = useHeld(ComputerChecks, { workspace }, []);
	const machines = useHeld(Machines, { workspace }, ["machines"]);
	if (checks.kind !== "ready" || machines.kind !== "ready") return null;
	const name = machines.held.data.machines.rows.find((row) => row.machine === machine)?.name ?? "";
	return (
		<div>
			<RowList>
				<ComputerRow asks checks={checks.held.plain} machine={machine} name={name} onReady={again} />
			</RowList>
			<Button onClick={again}>{t("again")}</Button>
		</div>
	);
}

/** The keys a phone's keyboard lacks, and the button that brings that keyboard up. */
function KeyRow({
	field,
	held,
	input,
	setHeld,
	use,
	touch,
	setTouch,
	type,
	windows,
}: {
	readonly field: { readonly current: HTMLTextAreaElement | null };
	readonly held: number;
	readonly input: (record: Uint8Array) => void;
	readonly use: () => void;
	readonly setHeld: (held: number) => void;
	readonly touch: Touching;
	readonly setTouch: (touch: Touching) => void;
	readonly type: (text: string) => void;
	readonly windows: boolean;
}) {
	const { t } = useMessages(messages);
	const send = (usage: number) => {
		input(pressKey(usage, true, held));
		input(pressKey(usage, false, held));
		setHeld(0);
	};
	const paste = async () => {
		const text = await navigator.clipboard?.readText().catch(() => "");
		type(text ?? "");
	};
	const KEYS = [
		["esc", 0x29],
		["tab", 0x2b],
		["←", 0x50],
		["↑", 0x52],
		["↓", 0x51],
		["→", 0x4f],
	] as const;
	const HELD = windows
		? ([
				["Ctrl", CTRL],
				["Alt", ALT],
				["⇧", SHIFT],
				["Win", CMD],
			] as const)
		: ([
				["⌘", CMD],
				["⌃", CTRL],
				["⌥", ALT],
				["⇧", SHIFT],
			] as const);
	// A press must not take the focus from the field: the phone's keyboard would go.
	const stay = { onPointerDown: (event: { preventDefault(): void }) => event.preventDefault() };
	return (
		<div className={styles.keys} data-screen-keys="">
			<button
				onClick={() => {
					use();
					field.current?.focus({ preventScroll: true });
				}}
				type="button"
			>
				{t("keyboard")}
			</button>
			{/* A screen without fingers has no use for it. */}
			{matchMedia("(any-pointer: coarse)").matches ? (
				<button
					aria-pressed={touch === "trackpad"}
					data-screen-trackpad=""
					onClick={() => setTouch(touch === "trackpad" ? "direct" : "trackpad")}
					type="button"
					{...stay}
				>
					{t("trackpad")}
				</button>
			) : null}
			{KEYS.map(([name, usage]) => (
				<button key={name} onClick={() => send(usage)} type="button" {...stay}>
					{name}
				</button>
			))}
			{HELD.map(([name, bit]) => (
				<button
					aria-pressed={(held & bit) !== 0}
					key={name}
					onClick={() => setHeld(held ^ bit)}
					type="button"
					{...stay}
				>
					{name}
				</button>
			))}
			<button onClick={() => void paste()} type="button" {...stay}>
				{t("paste")}
			</button>
		</div>
	);
}
