// A small readout over the picture for whoever looks into why it is slow or fingers do not what they should (a press on
// the words in the bar): how the pictures come, and a recording of the fingers to send on.

import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { FingerTrace } from "./finger-trace.ts";
import { messages } from "./messages.ts";
import type { Person } from "./people.ts";
import styles from "./screen.module.css";
import type { Measured, ScreenSession, ScreenState } from "./screen-session.ts";

/** How often it counts anew. */
const EVERY_MS = 1000;

export function Meter({ session, state }: { readonly session: ScreenSession; readonly state: ScreenState }) {
	const { t } = useMessages(messages);
	const [measured, setMeasured] = useState<Measured>();
	const root = useRef<HTMLDivElement>(null);
	const [trace, setTrace] = useState<FingerTrace>();
	const [text, setText] = useState<string>();
	useEffect(() => {
		const timer = setInterval(() => {
			// Not connected: the last numbers stand.
			void session.measured().then(setMeasured, () => {});
		}, EVERY_MS);
		return () => clearInterval(timer);
	}, [session]);
	const record = () => {
		const stage = root.current?.parentElement?.querySelector<HTMLElement>("[data-screen-stage]");
		if (stage == null) return;
		setText(undefined);
		const started: FingerTrace = new FingerTrace(stage, () => {
			setText(started.text());
			setTrace(undefined);
		});
		setTrace(started);
	};
	return (
		<div className={styles.meter} data-screen-meter="" ref={root}>
			<span>
				{t(state.controls ? "controlling" : "watchOnly")}
				<Others people={state.people} />
			</span>
			<output>{measured === undefined ? "…" : lineOf(measured)}</output>
			<button data-screen-record="" onClick={() => (trace === undefined ? record() : trace.stop())} type="button">
				{trace === undefined ? t("recordFingers") : t("stopRecording", trace.count)}
			</button>
			{text === undefined ? null : (
				<>
					<textarea readOnly value={text} />
					<button onClick={() => void navigator.clipboard.writeText(text)} type="button">
						{t("copyRecording")}
					</button>
				</>
			)}
		</div>
	);
}

/** `measured` in numbers alone: they read the same in every language. */
function lineOf({ pictures, bytes, answerMs, delay, size }: Measured): string {
	const megabits = (bytes * 8) / 1e6 / (EVERY_MS / 1000);
	const pixels = size === undefined ? "–" : `${size.width}×${size.height}`;
	const late = delay === undefined ? "–" : `${Math.round(delay.half)} (${Math.round(delay.worst)}) ms`;
	return `${late} · ${pictures}/s · ${megabits.toFixed(1)} Mbit/s · ↔ ${Math.round(answerMs)} ms · ${pixels}`;
}

/** Who else has the computer's screen open, those who control it said so. */
export function Others({ people }: { readonly people: readonly Person[] }) {
	const { t } = useMessages(messages);
	if (people.length === 0) return null;
	const names = people.map(({ name, controls }) => (controls ? t("controlsToo", name) : name));
	return <span data-screen-others=""> · {t("alsoHere", names.join(", "))}</span>;
}
