// The plugin's texts people read: the tools kind's Settings, and the check of a computer's permissions.

import { computerPlugin } from "./plugin.ts";

export const messages = computerPlugin.messages({
	en: {
		toolsTitle: "Computer use tools",
		toolsNote:
			"Agents can read and operate the apps of the computers they work on, in the background. Whoever can write to them can operate those apps as the computer's user.",
		toolsHidden: "Disabled here: agents here and below get no computer use tools.",
		toolStatus: "See whether a computer can be used",
		toolApps: "List apps and windows",
		toolTree: "Read what a window shows",
		toolScreenshot: "Take pictures of a window",
		toolPress: "Press buttons, links and menu items",
		toolType: "Type text",
		toolKey: "Press keys",
		toolClick: "Click at a point",
		toolClickLine: "A click can bring the app's window above others.",
		toolScroll: "Scroll",
		toolCloseMenu: "Close menus",
		computers: "Computers",
		computersNote: "A computer has to allow this once. Check one to see what is missing.",
		noComputers: "No machine here that you may use.",
		check: "Check",
		checking: "Checking…",
		ready: (system: string) => `Ready, ${system}`,
		missing: (names: string) => `Missing: ${names}`,
		locked: "The screen is locked: nothing works until someone unlocks it.",
		grant: "Ask on that computer",
		grantNote: (holder: string) =>
			`Someone at that computer has to switch on "${holder}" in System Settings, Privacy & Security. This line changes by itself once it is done. If it does not, restart "${holder}" there.`,
		localDriver: (file: string) => `Runs a developer's own driver: ${file}`,
	},
	de: {
		toolsTitle: "Werkzeuge für Computer",
		toolsNote:
			"Agenten können die Apps der Computer, an denen sie arbeiten, im Hintergrund lesen und bedienen. Wer ihnen schreiben kann, kann diese Apps als Benutzer des Computers bedienen.",
		toolsHidden: "Hier abgeschaltet: Agenten hier und darunter bekommen keine Werkzeuge für Computer.",
		toolStatus: "Sehen, ob ein Computer benutzt werden kann",
		toolApps: "Apps und Fenster auflisten",
		toolTree: "Lesen, was ein Fenster zeigt",
		toolScreenshot: "Bilder von einem Fenster machen",
		toolPress: "Knöpfe, Links und Menüpunkte drücken",
		toolType: "Text tippen",
		toolKey: "Tasten drücken",
		toolClick: "Auf eine Stelle klicken",
		toolClickLine: "Ein Klick kann das Fenster der App über andere holen.",
		toolScroll: "Scrollen",
		toolCloseMenu: "Menüs schließen",
		computers: "Computer",
		computersNote: "Ein Computer muss das einmal erlauben. Prüfe einen, um zu sehen, was fehlt.",
		noComputers: "Hier ist kein Computer, den du benutzen darfst.",
		check: "Prüfen",
		checking: "Prüft…",
		ready: (system: string) => `Bereit, ${system}`,
		missing: (names: string) => `Es fehlt: ${names}`,
		locked: "Der Bildschirm ist gesperrt: nichts geht, bis ihn jemand entsperrt.",
		grant: "Dort danach fragen",
		grantNote: (holder: string) =>
			`Jemand an diesem Computer muss „${holder}“ in den Systemeinstellungen unter Datenschutz & Sicherheit einschalten. Diese Zeile ändert sich dann von selbst. Wenn nicht, starte „${holder}“ dort neu.`,
		localDriver: (file: string) => `Benutzt den eigenen Treiber eines Entwicklers: ${file}`,
	},
});
