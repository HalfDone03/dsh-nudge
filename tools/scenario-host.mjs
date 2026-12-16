// Scenario checks. Each foreground case is selected by the PowerShell controller
// and runs in a fresh process with a private card slot. Host-only mute checks
// use a controlled ceiling clock; no foreground activation occurs in this file.
import { DEFAULTS, PopupRunner } from "../lib/index.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const helper = resolve(dirname(fileURLToPath(import.meta.url)), "../lib/popup.ps1");
const probe = JSON.parse(process.env.NUDGE_PROBE_OPTIONS || "{}");
const observation = { expected: probe.expected, actual: "unavailable", valid: false, note: "" };
try {
	const config = { ...DEFAULTS, popupScript: helper, mergeWindowMs: 0, sound: { ...DEFAULTS.sound, enabled: false }, showWhenFocused: probe.kind !== "foreground", suppressWhenFullscreen: probe.kind === "fullscreen" };
	if (probe.kind === "muted") {
		const { AlertCenter } = await import("../lib/index.js");
		const accepted = [];
		const target = { show(items) { accepted.push(items); return true; }, dispose() {} };
		const center = new AlertCenter({ ...config, muteRanges: ["23:59-23:58"] }, { runner: target, now: () => new Date(2026, 11, 16, 23, 59, 0) });
		try {
			for (const kind of probe.kinds || ["completed", "needs_choice"]) center.push(kind, { sessionId: "scenario" });
			center.flush();
			observation.actual = accepted.length === 0 && center.lastShown.length === 0 ? "muted" : "accepted";
			observation.valid = observation.actual === "muted";
		} finally { center.dispose(); }
	} else {
		const states = [];
		const runner = new PopupRunner(config, (level, message) => states.push({ type: "log", level, message }));
		runner.onStatus = (state) => states.push(state);
		try {
			const sent = runner.show([{ kind: "completed", sessionId: "scenario", title: "Scenario", detail: "probe", at: "23:58", count: probe.count || 1 }]);
			if (!sent || !runner.child) throw new Error("real helper did not start");
			await new Promise((done) => {
				if (runner.child.exitCode !== null) return done();
				const timer = setTimeout(done, 15000);
				runner.child.once("exit", () => { clearTimeout(timer); done(); });
			});
			// A real card can report `shown` before the helper exits. The expected
			// predicate in this scenario matrix is shown (not a timeout promise).
			const status = states.find((item) => item.type === "shown" || item.type === "suppressed");
			observation.actual = status?.type === "suppressed" ? `suppressed(${status.reason})` : status?.type === "shown" ? "shown" : states[0]?.message || "missing status";
			observation.valid = sent === true && status?.type === (probe.kind === "default" ? "shown" : "suppressed") && (probe.kind === "default" || status.reason === probe.kind);
		} finally { runner.dispose(); }
	}
} catch (error) { observation.note = String(error); }
process.stdout.write(`${JSON.stringify(observation)}\n`);
