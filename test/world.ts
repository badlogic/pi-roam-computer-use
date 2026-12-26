// What the end-to-end tests share: a copy of the plugin a test server loads, and This device passing for a Mac whose
// driver is the stand-in.

import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Ctx, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * The plugin's own files in a folder of their own: the repository can't be a test server's plugin, as Pi Roam's built-in
 * plugins under its `node_modules` would lie inside it.
 */
export async function pluginCopy(): Promise<string> {
	const copy = await mkdtemp(join(tmpdir(), "mac-cu-plugin-"));
	for (const name of await readdir(ROOT))
		if (/\.(ts|tsx|css|json|md)$/.test(name) && name !== "package-lock.json")
			await cp(join(ROOT, name), join(copy, name));
	return copy;
}

/** Makes this machine say it is a Mac on macOS 26.4 and run the stand-in driver, until the answer is called. */
export async function passForMac(): Promise<() => Promise<void>> {
	const folder = await mkdtemp(join(tmpdir(), "mac-cu-mac-"));
	const bin = join(folder, "bin");
	await mkdir(bin);
	await writeFile(join(bin, "uname"), '#!/bin/sh\n[ "$1" = -m ] && echo arm64 || echo Darwin\n');
	await writeFile(join(bin, "sw_vers"), "#!/bin/sh\necho 26.4\n");
	for (const name of await readdir(bin)) await chmod(join(bin, name), 0o755);
	const before = process.env.PATH;
	process.env.PATH = `${bin}:${before}`;
	process.env.MAC_CU_DRIVER_MACOS = join(ROOT, "test/stand-in-driver.mjs");
	return async () => {
		process.env.PATH = before;
		delete process.env.MAC_CU_DRIVER_MACOS;
		await rm(folder, { recursive: true, force: true });
	};
}

/** This device's id. */
export async function thisDevice(ctx: Ctx) {
	const device = await ctx.get(OneThing, { kind: ThisDevice.name });
	return ids.thing(await until(device.thing, (id) => id !== "", within("This device", ctx)), ThisDevice);
}
