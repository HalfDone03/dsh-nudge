// Offline contract checks for the explicit background native-notification mode.
// This exercises payload logic only; it does not submit notifications or play audio.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, PopupRunner, normalizeConfig } from "../lib/index.js";

const root = join(...fileURLToPath(import.meta.url).split(/[\\/]/u).slice(0, -2));
const customScript = join(root, "tools", "test-system-notification.ps1");
const audioFile = join(root, "lib", "voices", "xiaoxiao", "completed.mp3");
const scenario = { kind: "completed", sessionId: "background", title: "后台构建", detail: "测试通过", project: "demo", at: "20:00", count: 1 };
const configure = (more = {}) => ({
	mergeWindowMs: 0,
	nativeNoticeWhenBackground: true,
	sound: { enabled: true, source: "file", file: audioFile },
	...more,
});
const build = (config, items = [scenario], options = {}) => {
	const runner = new PopupRunner(normalizeConfig(config), () => {});
	const payloads = [];
	runner.spawnOnce = (payload) => { payloads.push(payload); return true; };
	runner.show(items, options);
	return payloads.at(0);
};

assert.equal(DEFAULTS.nativeNoticeWhenBackground, false, "don't change existing users' native opt-in");
assert.equal(normalizeConfig({}).nativeNoticeWhenBackground, false);
assert.throws(() => normalizeConfig({ nativeNoticeWhenBackground: "yes" }), TypeError);
const ordinary = build(configure({ nativeNoticeWhenBackground: false }));
assert.equal(ordinary.nativeNotice, undefined);
assert.equal(ordinary.sound.source, "file");
assert.equal(ordinary.sound.file, audioFile);
const background = build(configure());
assert.equal(background.nativeNotice, true);
assert.equal(background.sound.source, "file");
assert.equal(background.sound.file, audioFile);
assert.equal(background.sound.enabled, true);
assert.equal(background.clickThrough, false);
assert.equal(background.notification.title, "任务完成");
const muted = build(configure({ sound: { enabled: false, file: audioFile } }));
assert.equal(muted.sound.enabled, false);
assert.equal(muted.nativeNotice, true);
const external = build(configure({ popupScript: customScript }));
assert.equal(external.nativeNotice, undefined, "explicit scripts keep their existing contract");
assert.equal(external.sound.source, "file", "custom scripts retain their existing native speech body");
assert.equal(external.sound.file, "");
const custom = build(configure({ sound: { enabled: true, source: "file", file: "C:/other.wav" } }));
assert.equal(custom.sound.file, "C:/other.wav", "the user's configured audio file is forwarded unchanged");
const fullscreen = build(configure({ suppressWhenFullscreen: true }));
assert.equal(fullscreen.nativeNotice, true);
assert.equal(fullscreen.sound.source, "file");
assert.equal(fullscreen.sound.file, audioFile);
const preview = build(configure(), [scenario], { preview: true });
assert.equal(preview.nativeNotice, undefined);
assert.equal(preview.notification, undefined);

// The actual helper owns the foreground gate and preview bypass. Its original
// fullscreen command interface remains unchanged when the opt-in is false.
import { spawnSync } from "node:child_process";
const helper = join(root, "lib", "popup.ps1");
const script = (payload, options) => spawnSync("powershell.exe", [
	"-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", helper,
	"-PayloadB64", Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
	"-NotificationOnly", ...options,
], { encoding: "utf8", timeout: 15000, windowsHide: true, cwd: process.env.TEMP });
const off = script(ordinary, ["-SuppressWhenFullscreen"]);
const psOut = (result) => result.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
const offLines = psOut(off);
assert.equal(off.status, 2, off.stderr);
assert(offLines.some((status) => status.type === "notification" && status.status === "unavailable"), "without the background opt-in there is no native background route");
const plain = script({ ...ordinary, nativeNotice: true }, []);
assert.equal(plain.status, 2, "an explicit NotificationOnly call still needs the guard");
assert.equal(psOut(plain).at(-1).reason, "fullscreen-check-disabled");
const dark = script({ ...ordinary, nativeNotice: true }, ["-SuppressWhenFullscreen"]);
assert.equal(dark.status, 2);
assert(psOut(dark).some((status) => status.type === "notification" && status.status === "unavailable" && ["not-fullscreen", "fullscreen-check-disabled"].includes(status.reason)), "background mode cannot bypass an explicit native-only invocation");
console.log("native background fallback contracts OK");
