// Mobile fork: the desktop sandbox (scripts/desktop-sandbox.mjs). Its guards
// keep the installed app's data folder out of every sandbox run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sandbox from "../scripts/desktop-sandbox.mjs";

const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "desktop-sandbox.mjs");

function tmp(): string {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-sandbox-test-")));
}

test("parseArgs: the defaults and each option", () => {
	assert.deepEqual(sandbox.parseArgs([]), { fresh: false, keep: false, dryRun: false, port: 3008 });
	assert.equal(sandbox.parseArgs(["--fresh"]).fresh, true);
	assert.equal(sandbox.parseArgs(["--keep"]).keep, true);
	assert.equal(sandbox.parseArgs(["--dry-run"]).dryRun, true);
	assert.equal(sandbox.parseArgs(["--port", "3010"]).port, 3010);
	assert.equal(sandbox.parseArgs(["--port=3011"]).port, 3011);
});

test("parseArgs: each wrong input has a clear message", () => {
	assert.throws(() => sandbox.parseArgs(["--port"]), /--port needs a number/);
	assert.throws(() => sandbox.parseArgs(["--port", "abc"]), /--port needs a number, not "abc"/);
	assert.throws(() => sandbox.parseArgs(["--port", "3000"]), /Port 3000 is not permitted/);
	assert.throws(() => sandbox.parseArgs(["--port", "80"]), /Port 80 is not permitted/);
	assert.throws(() => sandbox.parseArgs(["--fresh", "--keep"]), /not both/);
	assert.throws(() => sandbox.parseArgs(["--data", "x"]), /Unknown option "--data"/);
});

test("sandboxPaths: everything is in the temp folder, named for the checkout", () => {
	const p = sandbox.sandboxPaths("/dev/orbitutor-22c", "/tmp");
	assert.equal(p.dir, "/tmp/orbitutor-sandbox/orbitutor-22c");
	assert.equal(p.data, "/tmp/orbitutor-sandbox/orbitutor-22c/data");
	assert.equal(p.auth, "/tmp/orbitutor-sandbox/orbitutor-22c/auth.json");
	assert.equal(p.electron, "/tmp/orbitutor-sandbox/orbitutor-22c/electron");
	assert.equal(p.golden, "/dev/orbitutor-22c/tests/fixtures/golden-data");
});

test("realDataDirs: the installed app's folders, under the old and the new name", () => {
	assert.deepEqual(sandbox.realDataDirs("/Users/me"), [
		"/Users/me/Library/Application Support/LearnHarness/data", // rebrand-keep
		"/Users/me/Library/Application Support/OrbiTutor/data",
	]);
});

test("report: a change in either real data folder is found", () => {
	const home = tmp();
	const [oldDir, newDir] = sandbox.realDataDirs(home);
	fs.mkdirSync(oldDir!, { recursive: true });
	fs.writeFileSync(path.join(oldDir!, "settings.json"), "{}");
	const lines: string[] = [];
	const out = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
	// No change: 0. The new folder does not exist yet, and that is no change.
	assert.equal(sandbox.report(sandbox.snapshotReal([oldDir!, newDir!]), out), 0);
	// A file added to the old folder.
	const snaps = sandbox.snapshotReal([oldDir!, newDir!]);
	fs.mkdirSync(path.join(oldDir!, "chats"));
	fs.writeFileSync(path.join(oldDir!, "chats", "a.json"), "1");
	lines.length = 0;
	assert.equal(sandbox.report(snaps, out), 3);
	assert.ok(lines.some((l) => l.includes(`files in ${oldDir} changed`)));
	assert.ok(lines.some((l) => /added: chats.a\.json/.test(l)));
	// A file added to the new folder.
	const snaps2 = sandbox.snapshotReal([oldDir!, newDir!]);
	fs.mkdirSync(newDir!, { recursive: true });
	fs.writeFileSync(path.join(newDir!, "settings.json"), "{}");
	assert.equal(sandbox.report(snaps2, out), 3);
});

test("guardProblems: a temp folder outside Application Support is safe", () => {
	const home = tmp();
	const temp = path.join(home, "tmp");
	fs.mkdirSync(temp, { recursive: true });
	assert.deepEqual(sandbox.guardProblems(sandbox.sandboxPaths("/dev/orbitutor", temp), home), []);
});

test("guardProblems: a temp folder inside Application Support is refused", () => {
	const home = tmp();
	const temp = path.join(home, "Library", "Application Support", "OrbiTutor");
	fs.mkdirSync(temp, { recursive: true });
	const problems = sandbox.guardProblems(sandbox.sandboxPaths("/dev/orbitutor", temp), home);
	assert.equal(problems.length, 4);
	assert.match(problems[0] ?? "", /is inside .*Application Support/);
});

test("guardProblems: a sandbox symbolic link into the real folder is refused", () => {
	const home = tmp();
	const real = path.join(home, "Library", "Application Support", "OrbiTutor");
	const temp = path.join(home, "tmp");
	fs.mkdirSync(real, { recursive: true });
	fs.mkdirSync(path.join(temp, "orbitutor-sandbox"), { recursive: true });
	fs.symlinkSync(real, path.join(temp, "orbitutor-sandbox", "orbitutor"));
	const problems = sandbox.guardProblems(sandbox.sandboxPaths("/dev/orbitutor", temp), home);
	assert.ok(problems.some((p: string) => /is a symbolic link/.test(p)));
	assert.ok(problems.some((p: string) => /is inside .*Application Support/.test(p)));
});

test("fingerprint and compareFingerprints: find changed, added and removed files", () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, "chats"));
	fs.writeFileSync(path.join(dir, "settings.json"), "{}");
	fs.writeFileSync(path.join(dir, "chats", "a.json"), "1");
	fs.writeFileSync(path.join(dir, "chats", "b.json"), "2");
	const before = sandbox.fingerprint(dir);
	assert.equal(before.size, 3);
	assert.ok(sandbox.compareFingerprints(before, sandbox.fingerprint(dir)).same);

	fs.writeFileSync(path.join(dir, "settings.json"), '{"x":1}');
	fs.rmSync(path.join(dir, "chats", "b.json"));
	fs.writeFileSync(path.join(dir, "chats", "c.json"), "3");
	const diff = sandbox.compareFingerprints(before, sandbox.fingerprint(dir));
	assert.equal(diff.same, false);
	assert.deepEqual(diff.changed, ["settings.json"]);
	assert.deepEqual(diff.removed, [path.join("chats", "b.json")]);
	assert.deepEqual(diff.added, [path.join("chats", "c.json")]);
});

test("fingerprint: a missing folder is empty", () => {
	assert.equal(sandbox.fingerprint(path.join(tmp(), "none")).size, 0);
});

test("pluginsWithoutDeps: lists only plugin folders with no node_modules", () => {
	const root = tmp();
	for (const [id, deps] of [["b-plugin", false], ["a-plugin", false], ["ready", true]] as const) {
		fs.mkdirSync(path.join(root, "plugins", id), { recursive: true });
		fs.writeFileSync(path.join(root, "plugins", id, "package.json"), "{}");
		if (deps) fs.mkdirSync(path.join(root, "plugins", id, "node_modules"));
	}
	fs.mkdirSync(path.join(root, "plugins", "no-package"));
	assert.deepEqual(sandbox.pluginsWithoutDeps(root), ["a-plugin", "b-plugin"]);
	assert.deepEqual(sandbox.pluginsWithoutDeps(tmp()), []);
});

test("the script: --dry-run shows the paths and starts nothing", () => {
	const res = spawnSync(process.execPath, [SCRIPT, "--dry-run", "--fresh"], { encoding: "utf8" });
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stdout, /data {6}: .*orbitutor-sandbox\/[^/]+\/data \(empty, a new user\)/);
	assert.match(res.stdout, /keys {6}: hidden/);
	assert.match(res.stdout, /checked before and after, never opened/);
});

test("the script: a wrong option exits 1 with the message", () => {
	const res = spawnSync(process.execPath, [SCRIPT, "--port", "3001"], { encoding: "utf8" });
	assert.equal(res.status, 1);
	assert.match(res.stderr, /Port 3001 is not permitted/);
});
