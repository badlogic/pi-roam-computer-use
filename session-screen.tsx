// The remote desktop beside a session: tabs of computers' screens, the session's as its terminals are, so everyone there sees
// the same ones; which is in front is each person's own, and in the address. Whoever may use a computer there opens, works,
// changes and closes its tab; whoever may only read sees it while someone else has it before them. Only the one in front
// streams.

import { Button } from "@earendil-works/elanor-react";
import { checkValue, idOf, type SessionId } from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	AddIcon,
	CloseIcon,
	ErrorLine,
	NotAvailable,
	type RouteShape,
	RowNote,
	useAction,
	useHeld,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { Fragment, type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { ComputerChoice } from "./computer-choice.tsx";
import { messages } from "./messages.ts";
import { type ScreenTab, SessionScreens, TabId } from "./own.ts";
import styles from "./screen.module.css";
import type { ScreenState } from "./screen-session.ts";
import { OpenScreen } from "./screen-view.tsx";

/** The pane's piece of the address: the tab in front, or none. */
export const screenRoute: RouteShape<TabId | undefined> = {
	parse: ([tab, ...rest]) => {
		if (tab === undefined) return { value: undefined, inner: [] };
		// A segment of the address: checked before it is taken as an id.
		if (rest.length > 0 || checkValue(TabId, tab) !== undefined) return undefined;
		return { value: tab as TabId, inner: [] };
	},
	format: (tab) => (tab === undefined ? [] : [tab]),
};

/** How soon a screen that others show is looked for again after it was closed. */
const AGAIN_MS = 1000;

type PaneProps = Pick<SidePartProps<TabId | undefined>, "session" | "route">;

/** The pane; started over when what it needs could not be had and the person asks for it again. */
export function SessionScreen({ session, route }: SidePartProps<TabId | undefined>) {
	const [turn, setTurn] = useState(0);
	return <Pane again={() => setTurn(turn + 1)} key={turn} route={route} session={session} />;
}

function Pane({ session, route, again }: PaneProps & { readonly again: () => void }) {
	const { t } = useMessages(messages);
	const machines = useHeld(Machines, { workspace: session as never }, ["machines"]);
	const screens = useHeld(SessionScreens, { session }, ["tabs", "open"]);
	const { run, overlap, error } = useAction(screens.kind === "ready" ? screens.held : undefined);
	const own = useSessionMachine(session);
	/** "+" was pressed: the computers to choose from. */
	const [isChoosing, setChoosing] = useState(false);
	/** The tabs that were in front since the page is open: those stay, stopped, to be there again at once. */
	const [seen, setSeen] = useState<readonly TabId[]>([]);
	const [states, setStates] = useState<Readonly<Record<TabId, ScreenState>>>({});
	const [isMetered, setMetered] = useState(false);
	const ready = screens.kind === "ready" && machines.kind === "ready";
	const rows = ready ? machines.held.data.machines.rows : [];
	const accessOf = (machine: MachineId) => rows.find((row) => row.machine === machine)?.access ?? "none";
	const tabs = ready ? screens.held.data.tabs.rows.filter(({ machine }) => accessOf(machine) !== "none") : [];
	const usable = rows
		.filter(({ access }) => access === "use")
		// The one the session works on first.
		.sort((a, b) => Number(b.machine === own) - Number(a.machine === own));
	const front = isChoosing ? undefined : (tabs.find(({ tab }) => tab === route.value) ?? tabs.at(-1));
	const open = async (machine: MachineId) => {
		const tab = crypto.randomUUID() as TabId;
		const opened = await run((ctx) => plainOf().openTab({ tab, machine, display: 0 }, ctx));
		if (opened.kind !== "done") return;
		setChoosing(false);
		route.go(tab);
	};
	const plainOf = () => {
		if (screens.kind !== "ready") throw new Error("the session's screens are not there");
		return screens.held.plain;
	};
	// The only computer there is opens by itself, once: closed, it stays so.
	const only = ready && tabs.length === 0 && usable.length === 1 ? usable[0]!.machine : undefined;
	const [isOffered, setOffered] = useState(false);
	const openOnly = useEffectEvent(() => {
		if (only === undefined || isOffered) return;
		setOffered(true);
		void open(only);
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: looked at when it becomes known which one is the only one.
	useEffect(() => openOnly(), [only]);
	const inFront = front?.tab;
	if (inFront !== undefined && !seen.includes(inFront)) setSeen([...seen, inFront]);
	if (tabs.length > 0 && !isOffered) setOffered(true);

	if (screens.kind === "unavailable" || machines.kind === "unavailable") return <NotAvailable />;
	const failed = [screens, machines].find((hold) => hold.kind === "failed");
	if (failed !== undefined) {
		return (
			<div data-screen-failed="">
				<ErrorLine text={failed.error} />
				<Button onClick={again}>{t("again")}</Button>
			</div>
		);
	}
	if (screens.kind !== "ready" || machines.kind !== "ready") return <RowNote>{t("connecting")}</RowNote>;
	const nameOf = (machine: MachineId) => rows.find((row) => row.machine === machine)?.name ?? "";
	const shown = screens.held.data.open;
	return (
		<div className={styles.desk}>
			<div className={styles.row} data-screen-row="">
				<div aria-label={t("tabs")} className={styles.tabs} role="tablist">
					{tabs.map((tab) => (
						<Tab
							isFront={tab === front}
							key={tab.tab}
							mayClose={accessOf(tab.machine) === "use"}
							name={nameOf(tab.machine)}
							onClose={() => void run((ctx) => plainOf().closeTab({ tab: tab.tab }, ctx))}
							onShow={() => {
								setChoosing(false);
								route.go(tab.tab);
							}}
						/>
					))}
					{usable.length === 0 ? null : (
						<button
							aria-label={t("newTab")}
							data-screen-new=""
							onClick={() => (usable.length === 1 ? void open(usable[0]!.machine) : setChoosing(true))}
							title={t("newTab")}
							type="button"
						>
							<AddIcon />
						</button>
					)}
				</div>
				{front === undefined || accessOf(front.machine) !== "use" ? null : (
					<Shown
						computers={usable}
						displays={states[front.tab]?.displays ?? []}
						onChange={(change) => void run((ctx) => plainOf().changeTab({ ...change, tab: front.tab }, ctx))}
						tab={front}
					/>
				)}
				{front === undefined ? null : (
					<Status
						isMetered={isMetered}
						mayUse={accessOf(front.machine) === "use"}
						onPress={() => setMetered(!isMetered)}
						state={states[front.tab]}
					/>
				)}
			</div>
			<ErrorLine text={error} />
			{front === undefined ? (
				<ComputerChoice computers={usable} onPick={(machine) => void open(machine)} />
			) : (
				<div className={styles.fronts}>
					{tabs
						.filter(({ tab }) => seen.includes(tab))
						.map(({ tab, machine, display }) => {
							const mayUse = accessOf(machine) === "use";
							if (!mayUse && !shown.includes(machine)) {
								return tab === inFront ? <RowNote key={tab}>{t("notOpen")}</RowNote> : null;
							}
							return (
								<Again key={`${tab} ${machine} ${mayUse}`} state={states[tab]}>
									<OpenScreen
										attach={(ctx) => plainOf().attach({ machine }, ctx)}
										display={display === 0 ? undefined : display}
										isFront={tab === inFront}
										isMetered={isMetered}
										machine={machine}
										mayUse={mayUse}
										onState={(state) => setStates((before) => ({ ...before, [tab]: state }))}
										overlap={overlap}
										workspace={session as never}
									/>
								</Again>
							);
						})}
				</div>
			)}
		</div>
	);
}

/** Starts its screen over a moment after it was closed though its tab is still there: someone shows it again. */
function Again({ state, children }: { readonly state: ScreenState | undefined; readonly children: ReactNode }) {
	const [turn, setTurn] = useState(0);
	const isClosed = state?.link === "closed";
	useEffect(() => {
		if (!isClosed) return;
		const timer = setTimeout(() => setTurn((before) => before + 1), AGAIN_MS);
		return () => clearTimeout(timer);
	}, [isClosed]);
	return <Fragment key={turn}>{children}</Fragment>;
}

/** A tab: its computer's name, and its close where the person may. */
function Tab({
	name,
	isFront,
	mayClose,
	onShow,
	onClose,
}: {
	readonly name: string;
	readonly isFront: boolean;
	readonly mayClose: boolean;
	readonly onShow: () => void;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	return (
		<div data-active={isFront} data-screen-tab={name}>
			<button aria-selected={isFront} onClick={onShow} role="tab" title={name} type="button">
				{name}
			</button>
			{mayClose ? (
				<button aria-label={t("closeTab", name)} data-screen-close="" onClick={onClose} type="button">
					<CloseIcon size={14} />
				</button>
			) : null}
		</div>
	);
}

/** What the tab in front shows, to choose something else: the computers, and the displays of its own where it has several. */
function Shown({
	tab,
	computers,
	displays,
	onChange,
}: {
	readonly tab: ScreenTab;
	readonly computers: readonly { readonly machine: MachineId; readonly name: string }[];
	readonly displays: ScreenState["displays"];
	readonly onChange: (change: Omit<ScreenTab, "tab">) => void;
}) {
	const { t } = useMessages(messages);
	const main = displays.find((one) => one.main)?.display ?? 0;
	const several = displays.length > 1;
	const choiceOf = (machine: MachineId, display: number) => `${display} ${machine}`;
	return (
		<select
			aria-label={t("shownHere")}
			data-screen-shown=""
			onChange={({ target }) => {
				const [display, machine] = target.value.split(" ") as [string, MachineId];
				onChange({ machine, display: Number(display) });
			}}
			value={choiceOf(tab.machine, several && tab.display === 0 ? main : tab.display)}
		>
			{computers.map(({ machine, name }) =>
				machine === tab.machine && several ? (
					<optgroup key={machine} label={name}>
						{displays.map((one) => (
							<option key={one.display} value={choiceOf(machine, one.display)}>
								{one.name}
							</option>
						))}
					</optgroup>
				) : (
					<option key={machine} value={choiceOf(machine, machine === tab.machine ? tab.display : 0)}>
						{name}
					</option>
				),
			)}
		</select>
	);
}

/** How the screen in front stands, in few words; a press shows more (`meter.tsx`). */
function Status({
	state,
	mayUse,
	isMetered,
	onPress,
}: {
	readonly state: ScreenState | undefined;
	readonly mayUse: boolean;
	readonly isMetered: boolean;
	readonly onPress: () => void;
}) {
	const { t } = useMessages(messages);
	const controls = state?.controls === true;
	const words = t(controls ? "controlling" : mayUse ? "clickToUse" : "watchOnly");
	const others = state?.people.length ?? 0;
	return (
		<button
			aria-expanded={isMetered}
			className={styles.who}
			data-controls={controls}
			data-screen-status=""
			onClick={onPress}
			title={words}
			type="button"
		>
			<span className={styles.dot} />
			<span className={styles.words}>{words}</span>
			{others === 0 ? null : <span data-screen-others="">+{others}</span>}
		</button>
	);
}

/** What is read of the session's agent. */
const LOCATION = ["location"] as const;

/** The machine session `session` works on, once it is known. */
function useSessionMachine(session: SessionId): MachineId | undefined {
	const agents = useThings(session, { kind: AgentKind });
	// Rows come nearest last: the session's own is linked right there.
	const nearest = agents.kind === "ready" ? agents.rows.at(-1) : undefined;
	const own = nearest?.from === null ? idOf(AgentKind, nearest) : undefined;
	const agent = useThing(AgentKind, session, own, LOCATION);
	return agent.kind === "ready" ? agent.held.data.location?.machine : undefined;
}
