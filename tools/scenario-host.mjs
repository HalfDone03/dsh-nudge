// Scenario checks. Each foreground case is selected by the PowerShell controller
// and runs in a fresh process with a private card slot. Host-only mute checks
// use a controlled ceiling clock; no foreground activation occurs in this file.
import { DEFAULTS, PopupRunner } from "../lib/index.js";

const helper = new URL("../lib/popup.ps1", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1");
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
				runner.child.once("error", () => { clearTimeout(timer); done(); });
				runner.child.once("exit", () => { clearTimeout(timer); done(); });
			});
			// A card can report `shown`, or a fullscreen reminder can submit a native
			// notification before exiting. Neither assertion proves visual delivery.
			const status = states.find((item) => item.type === "shown" || item.type === "suppressed" || item.type === "notification");
			observation.actual = status?.type === "suppressed" ? `suppressed(${status.reason})` : status?.type === "shown" ? "shown" : status?.type === "notification" ? `notification(${status.status})` : states[0]?.message || "missing status";
			observation.valid = sent === true && (status?.type === (probe.kind === "default" ? "shown" : "suppressed") && (probe.kind === "default" || status.reason === probe.kind) || (probe.kind === "fullscreen" && status?.type === "notification" && status.status === "shown"));
		} finally { runner.dispose(); }
	}
} catch (error) { observation.note = String(error); }
process.stdout.write(`${JSON.stringify(observation)}\n`);
