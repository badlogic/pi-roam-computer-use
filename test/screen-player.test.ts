// What a screen's player leaves out: a still that newer video has drawn over, also once so much video came that it is no
// longer remembered; then the driver is asked for all of it sharp again. The browser's decoder is a stand-in here.

import assert from "node:assert/strict";
import { it } from "node:test";
import { ScreenPlayer } from "../screen-player.ts";

/** Picture `number` of a screen of 100 by 100, captured at `captured`, new in one place. */
function picture(number: number, captured: number, [x, y, width, height]: readonly number[], isKey = false) {
	const body = new Uint8Array(29);
	const view = new DataView(body.buffer);
	view.setUint32(0, number, true);
	view.setBigUint64(4, BigInt(captured), true);
	view.setUint16(12, 100, true);
	view.setUint16(14, 100, true);
	view.setUint8(16, 1);
	view.setUint8(17, isKey ? 1 : 0);
	view.setUint16(18, 1, true);
	for (const [at, side] of [x!, y!, width!, height!].entries()) view.setUint16(20 + at * 2, side, true);
	return body;
}

it("draws no still that is older than what it remembers of the video", async () => {
	const drawn: string[] = [];
	const context = { drawImage: (what: { readonly name: string }) => drawn.push(what.name) };
	const canvas = { width: 0, height: 0, getContext: () => context };
	class Decoder {
		state = "unconfigured";
		readonly #init: VideoDecoderInit;
		constructor(init: VideoDecoderInit) {
			this.#init = init;
		}
		configure() {
			this.state = "configured";
		}
		decode({ timestamp }: { readonly timestamp: number }) {
			this.#init.output({ name: "video", timestamp, close: () => {} } as never);
		}
		close() {
			this.state = "closed";
		}
	}
	const before = { VideoDecoder: globalThis.VideoDecoder, EncodedVideoChunk: globalThis.EncodedVideoChunk };
	const still = { name: "still", close: () => {} };
	Object.assign(globalThis, {
		VideoDecoder: Decoder,
		EncodedVideoChunk: function chunk(this: object, given: object) {
			Object.assign(this, given);
		},
		createImageBitmap: async () => still,
	});
	try {
		const flags: number[] = [];
		const player = new ScreenPlayer(
			canvas as never,
			{ codec: "" },
			(feedback) => flags.push(feedback[8]!),
			() => {},
		);
		player.video(picture(1, 100, [0, 0, 100, 100], true));
		await player.still(picture(1, 100, [0, 0, 10, 10]));
		assert.deepEqual(drawn, ["video", "still"]);
		// Video over the still's place, then so much elsewhere that this is forgotten.
		player.video(picture(2, 200, [0, 0, 10, 10]));
		for (let number = 3; number < 203; number++) player.video(picture(number, number * 100, [50, 50, 10, 10]));
		drawn.length = 0;
		await player.still(picture(2, 150, [0, 0, 10, 10]));
		assert.deepEqual([drawn, flags.at(-1)], [[], 2]);
		await player.still(picture(3, 20_200, [0, 0, 10, 10]));
		assert.deepEqual([drawn, flags.at(-1)], [["still"], 0]);
		// Cleared, nothing but a key frame is drawn.
		player.clear();
		drawn.length = 0;
		player.video(picture(203, 20_300, [0, 0, 10, 10]));
		assert.deepEqual([drawn, canvas.width], [[], 0]);
		player.video(picture(204, 20_400, [0, 0, 100, 100], true));
		assert.deepEqual(drawn, ["video"]);
	} finally {
		Object.assign(globalThis, before);
	}
});
