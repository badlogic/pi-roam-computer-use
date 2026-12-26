// Whether a phone's keyboard takes room from the page, as Pi Roam's composer tells it: the visual viewport shorter than the
// tallest one seen at its width. A focused field alone says nothing: Android's Back puts the keyboard down and leaves the
// focus in the field.

import { useEffect, useState } from "react";

/** More than an address bar coming and going, less than any phone's keyboard, in the page's pixels. */
const KEYBOARD_MIN = 150;

/** Whether a keyboard is up, on a page worked with fingers (`touch`). */
export function useKeyboardUp(touch: boolean): boolean {
	const [isUp, setUp] = useState(false);
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!touch || viewport === null) return;
		let width = 0;
		let tallest = 0;
		const measure = () => {
			const nowWidth = Math.round(viewport.width * viewport.scale);
			const height = viewport.height * viewport.scale;
			tallest = nowWidth === width ? Math.max(tallest, height) : height;
			width = nowWidth;
			setUp(height < tallest - KEYBOARD_MIN);
		};
		measure();
		viewport.addEventListener("resize", measure);
		return () => viewport.removeEventListener("resize", measure);
	}, [touch]);
	return isUp;
}
