// Where the others point, over the picture: an arrow with their name for each, in a colour of their own. Drawn on this
// page alone; the computer's one pointer is in the picture itself.

import { type CSSProperties, useSyncExternalStore } from "react";
import type { Point } from "./own.ts";
import type { Person } from "./people.ts";
import styles from "./screen.module.css";

/** Colours that stay apart, one after the other for each person: a step around the wheel that meets itself late. */
const colourOf = (id: number): string => `hsl(${(id * 137) % 360} 75% 42%)`;

/** The pointers of `people` on a picture zoomed `zoom` times: they stay as large as they are. */
export function Cursors({
	people,
	points,
	onPoints,
	zoom,
}: {
	readonly people: readonly Person[];
	readonly points: () => ReadonlyMap<number, Point>;
	readonly onPoints: (changed: () => void) => () => void;
	readonly zoom: number;
}) {
	const now = useSyncExternalStore(onPoints, points);
	return people.map(({ id, name }) => {
		const at = now.get(id);
		if (at === undefined) return null;
		const style: CSSProperties & { readonly "--colour": string } = {
			left: `${(at.x / 65_535) * 100}%`,
			top: `${(at.y / 65_535) * 100}%`,
			transform: `scale(${1 / zoom})`,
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
