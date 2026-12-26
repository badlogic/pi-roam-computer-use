// Where the others point, over the picture: an arrow with their name for each, in a colour of their own. Drawn on this
// page alone; the computer's one pointer is in the picture itself.

import { type CSSProperties, type RefObject, useSyncExternalStore } from "react";
import type { Point } from "./own.ts";
import type { Person } from "./people.ts";
import styles from "./screen.module.css";
import type { Spot } from "./screen-input.ts";

/** Colours that stay apart, one after the other for each person: a step around the wheel that meets itself late. */
const colourOf = (id: number): string => `hsl(${(id * 137) % 360} 75% 42%)`;

/** The pointers of `people` on the picture: as large however much it is zoomed (`--zoom`). */
export function Cursors({
	people,
	points,
	onPoints,
}: {
	readonly people: readonly Person[];
	readonly points: () => ReadonlyMap<number, Point>;
	readonly onPoints: (changed: () => void) => () => void;
}) {
	const now = useSyncExternalStore(onPoints, points);
	return people.map(({ id, name }) => {
		const at = now.get(id);
		if (at === undefined) return null;
		const style: CSSProperties & { readonly "--colour": string } = {
			left: `${(at.x / 65_535) * 100}%`,
			top: `${(at.y / 65_535) * 100}%`,
			"--colour": colourOf(id),
		};
		return (
			<div className={styles.cursor} data-screen-cursor={name} key={id} style={style}>
				<svg aria-hidden="true" height="20" viewBox="0 0 14 20" width="14">
					<path d="M1 1v15l4-3.6L7.6 19l2.6-1.1L7.6 11.6H13z" />
				</svg>
				<span>{name}</span>
			</div>
		);
	});
}

/** The person's own pointer while fingers move it: large, as a finger never covers it, and larger while it holds. */
export function OwnPointer({
	element,
	holds,
}: {
	readonly element: RefObject<HTMLDivElement | null>;
	readonly holds: boolean;
}) {
	return (
		<div className={styles.own} data-holds={holds} data-screen-pointer="" hidden ref={element}>
			<svg aria-hidden="true" height="24" viewBox="0 0 14 20" width="17">
				<path d="M1 1v15l4-3.6L7.6 19l2.6-1.1L7.6 11.6H13z" />
			</svg>
			{/* Over a window's edge: which way that goes. */}
			<svg aria-hidden="true" className={styles.edge} height="24" viewBox="0 0 24 24" width="24">
				<path d="M2 12l5.5-5v3.2h9V7L22 12l-5.500 5v-3.200h-9V17z" />
			</svg>
		</div>
	);
}

/** Puts `pointer` at `at` of the picture: as fast as fingers move, so not through React. */
export function drawPointer(pointer: HTMLElement | null, at: Spot): void {
	if (pointer === null) return;
	// Until fingers moved it nobody knows where it is: the computer's own is in the picture.
	pointer.hidden = false;
	pointer.style.left = `${at.x * 100}%`;
	pointer.style.top = `${at.y * 100}%`;
}
