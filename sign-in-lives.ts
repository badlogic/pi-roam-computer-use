// Whether a sign-in still lives, for what is signed in once and stays open: a screen's socket. Pi Roam closes a page's own
// link when its sign-in ends, a plugin's socket it leaves to the plugin.

import { bool, type FacetHost, PersonId, type PiRoamPrincipal, SignInId } from "@earendil-works/pi-roam/v1";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { computerPlugin } from "./plugin.ts";

/** Sign-in `signIn` of person `person`: `lives` turns false once it ended, however that came. */
export const SignInLives = computerPlugin.local("sign-in-lives", {
	version: 1,
	params: { person: PersonId, signIn: SignInId },
	members: { lives: bool() },
});

/** The most sign-ins looked through, the last used first: one that is in use is among them, else it counts as ended. */
const MOST = 1000;

/** Serves `SignInLives` on `host`. */
export function serveSignInLives(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SignInLives, ({ person, signIn }, self) => {
		const { rows } = self.get(SignIns, {});
		const theirs = self.liveQuery(rows.ofPersonByLastUse, { person }, { first: MOST });
		return { lives: self.derive([theirs], ([now]) => now.rows.some((row) => row.signIn === signIn)) };
	});
}
