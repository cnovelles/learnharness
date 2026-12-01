"use strict";
/**
 * Mobile fork, issue 22 phase E: the first start of OrbiTutor COPIES the
 * LearnHarness userData folder to the OrbiTutor folder.
 *
 * Data rules (owner): the old folder holds the owner's real courses.
 *   - Read the old folder only. Never write to, move or delete it.
 *   - Copy into a temporary sibling, check the copy, then rename it in one
 *     step. A failed copy leaves no half folder, and the app does not start
 *     on an empty folder.
 *   - Do not copy while the old app runs (its files can change during the
 *     copy).
 *
 * The old folder is the SIBLING of userData with the new name changed to the
 * old name ("OrbiTutor" -> "LearnHarness", "OrbiTutor-dev" ->
 * "LearnHarness-dev"). A start with --user-data-dir=<temp>/OrbiTutor thus
 * reads <temp>/LearnHarness, never the real folder. Any other userData name
 * (the desktop sandbox, tests) has no old folder.
 *
 * The lines that name the old app carry the marker rebrand-keep, so that
 * scripts/rebrand.mjs does not rename them.
 */
const fs = require("node:fs");
const path = require("node:path");

const OLD_NAME = "LearnHarness"; // rebrand-keep
const NEW_NAME = "OrbiTutor";
const MARKER = "migrated-from-learnharness.json"; // rebrand-keep

/** Chromium folders that the app makes again. Skipped at every depth. */
const SKIP = new Set([
	"Cache",
	"Code Cache",
	"GPUCache",
	"DawnCache",
	"DawnGraphiteCache",
	"DawnWebGPUCache",
	"GrShaderCache",
	"GraphiteDawnCache",
	"ShaderCache",
	"Crashpad",
]);
const skipped = (name) => SKIP.has(name) || name.startsWith("Singleton");

const RUNNING_MESSAGE =
	"Quit LearnHarness, and then open OrbiTutor again. On its first start, OrbiTutor copies your LearnHarness data. It cannot copy the data while LearnHarness is open."; // rebrand-keep
const FAILED_TITLE = "OrbiTutor could not copy your LearnHarness data."; // rebrand-keep
const failedDetail = (reason, logFile) =>
	[
		"Your LearnHarness data did not change.", // rebrand-keep
		"",
		`Reason: ${reason}`,
		`Log: ${logFile}`,
		"",
		"Quit: OrbiTutor tries the copy again on the next start.",
		"Start without your LearnHarness data: OrbiTutor starts empty and does not try the copy again. Your LearnHarness data stays in its folder.", // rebrand-keep
	].join("\n");

/** The copy log: a sibling file of userData, never in the old folder. */
const copyLogFile = (userData) => `${userData}-copy.log`;

/** A short reason for the user: the error code and the file, relative to the old folder. */
function describeError(error, oldDir) {
	const code = error?.code ?? error?.name ?? "Error";
	const file = typeof error?.path === "string" ? path.relative(oldDir, error.path) || error.path : "";
	return file ? `${code} on ${file}` : `${code}: ${error?.message ?? String(error)}`;
}

function failed(userData, oldDir, error, now) {
	const reason = describeError(error, oldDir);
	const logFile = copyLogFile(userData);
	try {
		fs.appendFileSync(logFile, `[${now().toISOString()}] copy from ${oldDir} failed: ${reason}\n${error?.stack ?? error}\n`, { mode: 0o600 });
	} catch {
		/* Best effort: the dialog shows the reason. */
	}
	const detail = failedDetail(reason, logFile);
	return { status: "failed", title: FAILED_TITLE, detail, message: `${FAILED_TITLE}\n${detail}`, reason, logFile, error };
}

/** The old folder for this userData folder, or null when it has none. */
function legacyUserDataDir(userData) {
	const base = path.basename(userData);
	if (base !== NEW_NAME && !base.startsWith(`${NEW_NAME}-`)) return null;
	return path.join(path.dirname(userData), OLD_NAME + base.slice(NEW_NAME.length));
}

/**
 * True when the folder's Chromium SingletonLock names a live process. The
 * lock is a symlink to "<host>-<pid>". The host is not compared: a Mac
 * without a fixed HostName can change its network name while the old app
 * runs. A live pid thus blocks the copy, whatever the host (fail safe).
 */
function lockHeldByLiveProcess(dir, { isAlive = processAlive } = {}) {
	let target;
	try {
		target = fs.readlinkSync(path.join(dir, "SingletonLock"));
	} catch {
		return false; // No lock: the app is not open.
	}
	const cut = target.lastIndexOf("-");
	const pid = Number(target.slice(cut + 1));
	if (cut < 0 || !Number.isInteger(pid) || pid <= 0) return false;
	return isAlive(pid);
}

function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === "EPERM"; // Alive, owned by another user.
	}
}

/** File count and bytes of a tree, with the same skip rule as the copy. */
function measure(root) {
	let files = 0;
	let bytes = 0;
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (skipped(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) {
				files += 1;
				bytes += fs.statSync(full).size;
			} else if (entry.isSymbolicLink()) files += 1;
		}
	};
	walk(root);
	return { files, bytes };
}

const isEmptyDir = (dir) => fs.readdirSync(dir).length === 0;

/**
 * Copy the old userData folder to `userData` when this is the first start.
 * Returns { status, ... }:
 *   - "not-applicable": userData has no old folder (another name).
 *   - "already": the marker exists (an earlier start copied the data).
 *   - "new-has-data": userData already has data/; nothing is copied.
 *   - "no-old-data": the old folder has no data/; a normal first start.
 *   - "old-app-running": the old app is open; `message` tells the user.
 *   - "copied": the copy is done; `files`, `bytes`, `from`.
 *   - "failed": `title` and `detail` for the dialog (`message` = both),
 *     `reason`, `logFile` (a sibling file of userData) and `error`.
 */
function migrateUserData({ userData, now = () => new Date(), lockCheck = lockHeldByLiveProcess } = {}) {
	const oldDir = legacyUserDataDir(userData);
	if (!oldDir) return { status: "not-applicable" };
	if (fs.existsSync(path.join(userData, MARKER))) return { status: "already" };
	if (fs.existsSync(path.join(userData, "data"))) return { status: "new-has-data" };
	if (!fs.existsSync(path.join(oldDir, "data"))) return { status: "no-old-data" };
	if (lockCheck(oldDir)) return { status: "old-app-running", message: RUNNING_MESSAGE };

	const temp = `${userData}.migrating-${process.pid}`;
	// Guard: the temporary folder is never the old folder or inside it.
	if (path.resolve(temp) === path.resolve(oldDir) || path.resolve(temp).startsWith(path.resolve(oldDir) + path.sep)) {
		return failed(userData, oldDir, new Error("temporary folder overlaps the old folder"), now);
	}
	try {
		fs.rmSync(temp, { recursive: true, force: true });
		fs.cpSync(oldDir, temp, {
			recursive: true,
			errorOnExist: true,
			force: false,
			preserveTimestamps: true,
			verbatimSymlinks: true,
			filter: (src) => !skipped(path.basename(src)),
		});
		const source = measure(oldDir);
		const copy = measure(temp);
		if (source.files !== copy.files || source.bytes !== copy.bytes) {
			throw new Error(`copy check failed: ${copy.files} of ${source.files} files, ${copy.bytes} of ${source.bytes} bytes`);
		}
		fs.writeFileSync(
			path.join(temp, MARKER),
			`${JSON.stringify({ from: oldDir, at: now().toISOString(), files: source.files, bytes: source.bytes }, null, 2)}\n`,
			{ mode: 0o600 },
		);
		// Two starts at the same moment: the first one to finish wins.
		if (fs.existsSync(path.join(userData, MARKER))) {
			fs.rmSync(temp, { recursive: true, force: true });
			return { status: "already" };
		}
		if (fs.existsSync(userData)) {
			// Electron can make an empty userData folder before this runs.
			// Keep anything else under a new name; never delete it.
			if (isEmptyDir(userData)) fs.rmdirSync(userData);
			else fs.renameSync(userData, `${userData}.before-copy-${now().getTime()}`);
		}
		fs.renameSync(temp, userData);
		return { status: "copied", from: oldDir, files: source.files, bytes: source.bytes };
	} catch (error) {
		try {
			fs.rmSync(temp, { recursive: true, force: true });
		} catch {
			/* The error below is the one to report. */
		}
		return failed(userData, oldDir, error, now);
	}
}

/**
 * The user chose "Start without your LearnHarness data" after a failed copy. // rebrand-keep
 * Write the marker with skipped: true, so that the next start does not try
 * the copy again. The old folder does not change.
 */
function skipMigration({ userData, reason, now = () => new Date() }) {
	fs.mkdirSync(userData, { recursive: true });
	fs.writeFileSync(
		path.join(userData, MARKER),
		`${JSON.stringify({ skipped: true, from: legacyUserDataDir(userData), at: now().toISOString(), reason }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

module.exports = { migrateUserData, skipMigration, legacyUserDataDir, lockHeldByLiveProcess, copyLogFile, measure, MARKER, OLD_NAME, NEW_NAME };
