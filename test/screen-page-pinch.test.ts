// A computer's screen in the app, in a real browser (`test/screen-page.ts`). Two fingers that zoom the picture on a phone,
// and the recording of what fingers did.

import assert from "node:assert/strict";
import { it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { type Both, hand, traceOf } from "./fingers.ts";
import {
	BROWSER,
	buttons,
	log,
	openScreen,
	page,
	pressTrackpad,
	shot,
	showScreen,
	takeControl,
	touch,
	until,
} from "./screen-page.ts";

for (const mode of ["trackpad", "direct", "watching"] as const)
	it(
		`keeps the picture under fingers that pinch and drift, and says its size once they left: ${mode}`,
		BROWSER,
		async () => {
			await openScreen(PHONE);
			await showScreen();
			const b = page.browser;
			if (mode !== "watching") await takeControl(true);
			if (mode === "direct") await pressTrackpad();
			await b.settled("[data-screen-stage]");
			const stage = await b.box("[data-screen-stage]");
			const middle = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
			const at = (point: { x: number; y: number }) => ({
				x: Math.round(middle.x + point.x),
				y: Math.round(middle.y + point.y),
			});
			const start = [at({ x: -60, y: 40 }), at({ x: 5, y: -30 })] as const;
			/** Which part of the picture is at `point`. */
			const under = async (point: { x: number; y: number }) => {
				await b.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
				const box = await b.box("[data-screen] canvas");
				return { x: (point.x - box.x) / box.width, y: (point.y - box.y) / box.height, width: box.width };
			};
			const between = ([one, two]: Both) => ({ x: (one.x + two.x) / 2, y: (one.y + two.y) / 2 });
			const sizes = async () => (await log()).filter((line) => line.startsWith("size "));
			await new Promise((resolve) => setTimeout(resolve, 400));
			const before = (await sizes()).length;
			const seen: { x: number; y: number; width: number }[] = [];
			await touch("touchStart", ...start);
			const moves = hand(start, { drift: { x: 12, y: 20 }, scale: 2.6, uneven: 0.8, ms: 500 });
			for (const both of moves) {
				await touch("touchMove", ...both);
				seen.push(await under(between(both)));
			}
			const [first, last] = [seen[Math.floor(seen.length / 3)]!, seen.at(-1)!];
			assert.ok(last.width > first.width * 1.3 && last.width > 2.2 * stage.width, `${first.width}, ${last.width}`);
			// Two of the page's pixels, at the size it has by then.
			assert.ok(Math.abs(last.x - first.x) * last.width < 2, `${first.x}, ${last.x}`);
			assert.ok(Math.abs(last.y - first.y) * last.width < 4, `${first.y}, ${last.y}`);
			assert.equal((await sizes()).length, before, "the size while fingers are down");
			// One finger leaves first; the other goes on moving the picture, from where it is.
			const [one, two] = moves.at(-1)!;
			await b.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ ...two, id: 1 }] });
			await new Promise((resolve) => setTimeout(resolve, 250));
			const stays = await b.box("[data-screen] canvas");
			await b.call("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: one.x - 30, y: one.y - 40, id: 0 }],
			});
			await touch("touchEnd");
			await until(async () => (await sizes()).length === before + 1, "the size once");
			await b.settled("[data-screen] canvas");
			const rests = await b.box("[data-screen] canvas");
			assert.ok(Math.abs(rests.x - stays.x + 30) < 3, `${stays.x}, ${rests.x}`);
			assert.deepEqual(await buttons(), []);
			// The pointer came along: its next small move leaves the picture where it is.
			if (mode === "trackpad") {
				const tip = await b.box("[data-screen-pointer]");
				assert.ok(tip.x >= stage.x && tip.x <= stage.x + stage.width, `${tip.x}`);
				await touch("touchStart", middle);
				await touch("touchMove", { x: middle.x + 12, y: middle.y });
				await touch("touchMove", { x: middle.x + 15, y: middle.y });
				await touch("touchEnd");
				const after = await b.box("[data-screen] canvas");
				assert.ok(Math.abs(after.x - rests.x) < 20, `${after.x - rests.x}`);
			}
			assert.deepEqual(b.errors, []);
		},
	);

it("records fingers for whoever looks into them", BROWSER, async () => {
	await openScreen(PHONE);
	await showScreen();
	const b = page.browser;
	const open = async (part: string) => {
		await b.click("[data-screen-more]");
		await b.wait(`document.querySelector("${part}") !== null`);
		await b.settled(part);
	};
	await open("[data-screen-record]");
	await b.wait(`/\\d ms/.test(document.querySelector("[data-screen-speed]").textContent)`);
	// Recording begins with the sheet out of the way.
	await b.evaluate(`document.querySelector("[data-screen-record]").click()`);
	await b.wait(`document.querySelector("[data-screen-record]") === null`);
	await b.settled("[data-screen-stage]");
	const stage = await b.box("[data-screen-stage]");
	const start = [
		{ x: 150, y: stage.y + 300 },
		{ x: 200, y: stage.y + 260 },
	] as const;
	await touch("touchStart", ...start);
	const moves = hand(start, { scale: 2.5 });
	for (const both of moves) await touch("touchMove", ...both);
	await touch("touchEnd");
	await open("[data-screen-record]");
	await b.evaluate(`document.querySelector("[data-screen-record]").click()`);
	await b.wait(`document.querySelector("[data-screen-recorded]") !== null`);
	const text = String(await b.evaluate(`document.querySelector("[data-screen-recorded]").dataset.screenRecorded`));
	const { events, sizes } = traceOf(text);
	assert.equal(sizes.pane[0], Math.round(stage.width));
	const last = events.filter((one) => one.kind === "move").at(-1);
	assert.ok(last?.kind === "move" && Math.abs(last.at.y + stage.y - moves.at(-1)![last.finger]!.y) < 1, text);
	assert.ok(events.some((one) => one.kind === "zoom" && one.scale > 1.5));
	assert.equal(events.filter((one) => one.kind === "up").length, 2);
	assert.deepEqual(b.errors, []);
});
