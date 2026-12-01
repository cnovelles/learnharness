/**
 * Mobile fork, issue 22 phase E: the first start copies the LearnHarness
 * userData folder to OrbiTutor. Every test uses a temp folder. No test reads
 * or names the owner's real Application Support folder.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, it } from "node:test";

const require = createRequire(import.meta.url);
const { migrateUserData, skipMigration, legacyUserDataDir, lockHeldByLiveProcess, copyLogFile, MARKER } = require("../electron/user-data-migration.cjs");

let root = "";
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-user-data-migration-"));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const OLD = () => path.join(root, "LearnHarness"); // rebrand-keep
const NEW = () => path.join(root, "OrbiTutor");
const write = (file: string, text: string) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

/** A small userData folder with the shape of the real one. */
function makeOld(dir = OLD()) {
	write(path.join(dir, "data", "chats", "chat_a.json"), JSON.stringify({ id: "chat_a", messages: [] }));
	write(path.join(dir, "data", "graph", "nodes.jsonl"), '{"id":"n1"}\n{"id":"n2"}\n');
	write(path.join(dir, "data", "settings.json"), "{}");
	write(path.join(dir, "auth.json"), '{"ANTHROPIC_API_KEY":"test-key"}');
	write(path.join(dir, "phone-access.json"), '{"devices":[]}');
	write(path.join(dir, "phone-access-tls", "key.pem"), "test key");
	write(path.join(dir, "logs", "main.log"), "a log line\n");
	write(path.join(dir, "Local Storage", "leveldb", "000003.log"), "local storage");
	// Chromium caches and locks: not copied.
	write(path.join(dir, "Cache", "Cache_Data", "data_0"), "cache");
	write(path.join(dir, "Code Cache", "js", "index"), "code cache");
	write(path.join(dir, "GPUCache", "data_1"), "gpu");
	write(path.join(dir, "Partitions", "sign-in", "Cache", "data_2"), "partition cache");
	write(path.join(dir, "Partitions", "sign-in", "Cookies"), "cookies");
	fs.symlinkSync(`${os.hostname()}-999999`, path.join(dir, "SingletonLock"));
	return dir;
}

/** Path, size, mode, mtime and content hash of every entry. */
function snapshot(dir: string) {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of fs.readdirSync(d).sort()) {
			const full = path.join(d, name);
			const st = fs.lstatSync(full);
			const rel = path.relative(dir, full);
			if (st.isSymbolicLink()) out.push(`${rel} -> ${fs.readlinkSync(full)}`);
			else if (st.isDirectory()) {
				out.push(`${rel}/ ${st.mode} ${st.mtimeMs}`);
				walk(full);
			} else out.push(`${rel} ${st.size} ${st.mode} ${st.mtimeMs} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
		}
	};
	walk(dir);
	return out;
}

const noLock = () => false;
const siblings = () => fs.readdirSync(root).sort();

it("finds the old folder as the sibling with the old name", () => {
	assert.equal(legacyUserDataDir("/x/OrbiTutor"), "/x/LearnHarness"); // rebrand-keep
	assert.equal(legacyUserDataDir("/x/OrbiTutor-dev"), "/x/LearnHarness-dev"); // rebrand-keep
	// The desktop sandbox, tests and any other name have no old folder.
	assert.equal(legacyUserDataDir("/tmp/learnharness-sandbox/x/electron"), null);
	assert.equal(legacyUserDataDir("/x/OrbiTutorX"), null);
	assert.equal(legacyUserDataDir("/x/LearnHarness"), null); // rebrand-keep
});

it("copies the old folder, skips the caches and the lock, and writes the marker", () => {
	makeOld();
	const before = snapshot(OLD());
	const result = migrateUserData({ userData: NEW(), lockCheck: noLock, now: () => new Date("2026-12-01T10:00:00Z") });
	assert.equal(result.status, "copied");
	assert.equal(result.from, OLD());
	assert.equal(result.files, 9); // The caches and the lock are not counted.
	assert.deepEqual(snapshot(OLD()), before, "the old folder must not change");
	for (const rel of ["data/chats/chat_a.json", "data/graph/nodes.jsonl", "auth.json", "phone-access.json", "phone-access-tls/key.pem", "logs/main.log", "Partitions/sign-in/Cookies"]) {
		assert.equal(fs.readFileSync(path.join(NEW(), rel), "utf8"), fs.readFileSync(path.join(OLD(), rel), "utf8"), rel);
	}
	for (const rel of ["Cache", "Code Cache", "GPUCache", "Partitions/sign-in/Cache", "SingletonLock"]) {
		assert.equal(fs.existsSync(path.join(NEW(), rel)), false, rel);
	}
	const marker = JSON.parse(fs.readFileSync(path.join(NEW(), MARKER), "utf8"));
	assert.deepEqual(marker, { from: OLD(), at: "2026-12-01T10:00:00.000Z", files: result.files, bytes: result.bytes });
	// No temporary folder stays.
	assert.deepEqual(siblings(), ["LearnHarness", "OrbiTutor"]); // rebrand-keep
});

it("does nothing on the next start", () => {
	makeOld();
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "copied");
	write(path.join(NEW(), "data", "chats", "chat_b.json"), "{}");
	write(path.join(OLD(), "data", "chats", "chat_late.json"), "{}");
	const after = snapshot(NEW());
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "already");
	assert.deepEqual(snapshot(NEW()), after);
});

it("never copies over a new folder that has data", () => {
	makeOld();
	write(path.join(NEW(), "data", "settings.json"), '{"mine":true}');
	const before = snapshot(NEW());
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "new-has-data");
	assert.deepEqual(snapshot(NEW()), before);
});

it("starts normally when there is no old data", () => {
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "no-old-data");
	write(path.join(OLD(), "logs", "main.log"), "x");
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "no-old-data");
	assert.equal(fs.existsSync(NEW()), false);
});

it("does not copy while the old app is open", () => {
	makeOld();
	const before = snapshot(OLD());
	const result = migrateUserData({ userData: NEW(), lockCheck: () => true });
	assert.equal(result.status, "old-app-running");
	assert.match(result.message, /^Quit LearnHarness, and then open OrbiTutor again\./); // rebrand-keep
	assert.equal(fs.existsSync(NEW()), false);
	assert.deepEqual(snapshot(OLD()), before);
});

it("reads the old app's lock: a live pid blocks the copy", () => {
	const dir = makeOld();
	const alive = (pid: number) => pid === 999999;
	assert.equal(lockHeldByLiveProcess(dir, { isAlive: alive }), true);
	assert.equal(lockHeldByLiveProcess(dir, { isAlive: () => false }), false, "a stale lock");
	fs.unlinkSync(path.join(dir, "SingletonLock"));
	assert.equal(lockHeldByLiveProcess(dir, { isAlive: alive }), false, "no lock");
	fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(dir, "SingletonLock"));
	assert.equal(lockHeldByLiveProcess(dir), true, "this test process is alive");
});

it("blocks the copy when the lock names another host and a live pid", () => {
	// A Mac without a fixed HostName can change its network name while the old app runs.
	const dir = makeOld();
	fs.unlinkSync(path.join(dir, "SingletonLock"));
	fs.symlinkSync(`another-name.local-${process.pid}`, path.join(dir, "SingletonLock"));
	assert.equal(lockHeldByLiveProcess(dir), true);
	const before = snapshot(OLD());
	assert.equal(migrateUserData({ userData: NEW() }).status, "old-app-running");
	assert.equal(fs.existsSync(NEW()), false);
	assert.deepEqual(snapshot(OLD()), before);
});

it("leaves no half folder when the copy fails, and the old folder stays the same", () => {
	makeOld();
	const locked = path.join(OLD(), "data", "chats", "chat_a.json");
	const mode = fs.statSync(locked).mode & 0o777;
	const before = snapshot(OLD());
	fs.chmodSync(locked, 0o000);
	let result;
	try {
		result = migrateUserData({ userData: NEW(), lockCheck: noLock });
		assert.equal(result.status, "failed");
		assert.match(result.message, /Your LearnHarness data did not change\./); // rebrand-keep
		assert.ok(result.error instanceof Error);
		// The reason names the error and the file; the log is a sibling file.
		assert.equal(result.reason, `EACCES on ${path.join("data", "chats", "chat_a.json")}`);
		assert.match(result.detail, /Reason: EACCES on data.chats.chat_a\.json/);
		assert.equal(result.logFile, copyLogFile(NEW()));
		assert.match(result.detail, new RegExp(`Log: ${result.logFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		assert.match(fs.readFileSync(result.logFile, "utf8"), /failed: EACCES on data.chats.chat_a\.json/);
		assert.equal(fs.existsSync(NEW()), false);
		assert.deepEqual(siblings(), ["LearnHarness", "OrbiTutor-copy.log"]); // rebrand-keep
	} finally {
		fs.chmodSync(locked, mode);
	}
	assert.deepEqual(snapshot(OLD()), before);
	// The next start tries again and succeeds.
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "copied");
});

it("the way out of a failure that repeats: start without the old data, and never copy again", () => {
	makeOld();
	const locked = path.join(OLD(), "data", "chats", "chat_a.json");
	const mode = fs.statSync(locked).mode & 0o777;
	const before = snapshot(OLD());
	fs.chmodSync(locked, 0o000);
	try {
		const first = migrateUserData({ userData: NEW(), lockCheck: noLock });
		assert.equal(first.status, "failed");
		assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "failed", "the same failure on the next start");
		skipMigration({ userData: NEW(), reason: first.reason, now: () => new Date("2026-12-01T10:00:00Z") });
		const marker = JSON.parse(fs.readFileSync(path.join(NEW(), MARKER), "utf8"));
		assert.deepEqual(marker, { skipped: true, from: OLD(), at: "2026-12-01T10:00:00.000Z", reason: first.reason });
		assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "already");
		assert.deepEqual(fs.readdirSync(NEW()), [MARKER]);
	} finally {
		fs.chmodSync(locked, mode);
	}
	assert.deepEqual(snapshot(OLD()), before);
});

it("two starts at the same moment: the second copy sees the marker and stops", () => {
	makeOld();
	// The other start finishes its copy while this one copies.
	let other = false;
	const result = migrateUserData({
		userData: NEW(),
		lockCheck: () => false,
		now: () => {
			if (!other) {
				other = true;
				write(path.join(NEW(), MARKER), "{}");
				write(path.join(NEW(), "data", "settings.json"), '{"other":true}');
			}
			return new Date(0);
		},
	});
	assert.equal(result.status, "already");
	assert.equal(fs.readFileSync(path.join(NEW(), "data", "settings.json"), "utf8"), '{"other":true}');
	assert.deepEqual(siblings(), ["LearnHarness", "OrbiTutor"]); // rebrand-keep
});

it("replaces an empty new folder and keeps a non-empty one under a new name", () => {
	makeOld();
	fs.mkdirSync(NEW());
	assert.equal(migrateUserData({ userData: NEW(), lockCheck: noLock }).status, "copied");

	fs.rmSync(NEW(), { recursive: true });
	write(path.join(NEW(), "Preferences"), "{}");
	const result = migrateUserData({ userData: NEW(), lockCheck: noLock, now: () => new Date(1_000) });
	assert.equal(result.status, "copied");
	assert.equal(fs.readFileSync(path.join(root, "OrbiTutor.before-copy-1000", "Preferences"), "utf8"), "{}");
	assert.ok(fs.existsSync(path.join(NEW(), MARKER)));
});

it("copies the dev pair the same way", () => {
	makeOld(path.join(root, "LearnHarness-dev")); // rebrand-keep
	const result = migrateUserData({ userData: path.join(root, "OrbiTutor-dev"), lockCheck: noLock });
	assert.equal(result.status, "copied");
	assert.ok(fs.existsSync(path.join(root, "OrbiTutor-dev", "data", "settings.json")));
	assert.equal(fs.existsSync(NEW()), false);
});

it("ignores a userData folder with another name", () => {
	makeOld();
	const sandbox = path.join(root, "electron");
	assert.equal(migrateUserData({ userData: sandbox, lockCheck: noLock }).status, "not-applicable");
	assert.equal(fs.existsSync(sandbox), false);
});
