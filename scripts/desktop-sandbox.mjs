#!/usr/bin/env node
// Mobile fork: the desktop app on throwaway data, for checks by hand.
//
//   npm run desktop:sandbox                 # golden data copy, port 3008
//   npm run desktop:sandbox -- --fresh      # no data: a new user
//   npm run desktop:sandbox -- --keep       # keep the data of the last run
//   npm run desktop:sandbox -- --port 3009  # any free port outside 3000-3004
//   npm run desktop:sandbox -- --dry-run    # show the paths and stop
//
// It starts `next dev` and the Electron shell (as `desktop:dev`), with:
// All its files are in one sandbox folder outside the repo,
// <system temp>/learnharness-sandbox/<checkout folder name>. (Inside the repo,
// the Tailwind scan of `next dev` reads it and fails on Electron's socket.)
//   - LH_DATA_DIR = <sandbox>/data: a copy of tests/fixtures/golden-data, or
//     empty with --fresh. Removed at the next start unless --keep.
//   - LH_AUTH_FILE = <sandbox>/auth.json and LH_IGNORE_ENV_KEYS=1: no real
//     API key reaches the app, so no model call costs money.
//   - Electron's own userData under <sandbox>/electron (not
//     ~/Library/Application Support/LearnHarness or LearnHarness-dev).
//
// Guards for the real data (the installed app's folder):
//   - It stops if a sandbox path is inside ~/Library/Application Support,
//     or if the sandbox folder is a symbolic link.
//   - It records the name, size and change time of each file in the real
//     data folder before the start (no file is opened), and compares them
//     after the window closes. A change is printed. The installed app, if it
//     runs at the same time, can also cause a change.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_PORT = 3008;
const RESERVED_PORTS = [3000, 3001, 3002, 3003, 3004];

/** Parse the command line. Throws an Error with a message for the user. */
export function parseArgs(argv) {
	const out = { fresh: false, keep: false, dryRun: false, port: DEFAULT_PORT };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--fresh") out.fresh = true;
		else if (a === "--keep") out.keep = true;
		else if (a === "--dry-run") out.dryRun = true;
		else if (a === "--port" || a.startsWith("--port=")) {
			const v = a === "--port" ? argv[++i] : a.slice("--port=".length);
			if (v === undefined || !/^\d+$/.test(v)) throw new Error(`--port needs a number, not "${v ?? ""}".`);
			out.port = Number(v);
		} else throw new Error(`Unknown option "${a}". Use --fresh, --keep, --port <n> or --dry-run.`);
	}
	if (out.fresh && out.keep) throw new Error("Use --fresh or --keep, not both.");
	if (RESERVED_PORTS.includes(out.port) || out.port < 1024 || out.port > 65535)
		throw new Error(`Port ${out.port} is not permitted. Use a port from 1024 to 65535, outside 3000-3004.`);
	return out;
}

/** All the sandbox paths for a repo root, under the temp folder `tmp`. */
export function sandboxPaths(root, tmp) {
	const dir = path.join(tmp, "learnharness-sandbox", path.basename(root));
	return {
		dir,
		data: path.join(dir, "data"),
		auth: path.join(dir, "auth.json"),
		electron: path.join(dir, "electron"),
		golden: path.join(root, "tests", "fixtures", "golden-data"),
	};
}

/** The installed app's data folder (read only: names, sizes and times). */
export function realDataDir(home) {
	return path.join(home, "Library", "Application Support", "LearnHarness", "data");
}

/** True when `p` is `parent` or inside it. */
function inside(p, parent) {
	const rel = path.relative(parent, p);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The real path of `p`, or of its nearest existing parent plus the rest. */
function realish(p) {
	let cur = path.resolve(p);
	const rest = [];
	while (!fs.existsSync(cur)) {
		rest.unshift(path.basename(cur));
		const up = path.dirname(cur);
		if (up === cur) break;
		cur = up;
	}
	return path.join(fs.realpathSync(cur), ...rest);
}

/** The reasons to refuse these sandbox paths. Empty = safe. */
export function guardProblems(paths, home) {
	const problems = [];
	const appSupport = realish(path.join(home, "Library", "Application Support"));
	if (fs.existsSync(paths.dir) && fs.lstatSync(paths.dir).isSymbolicLink())
		problems.push(`${paths.dir} is a symbolic link. Remove it; the sandbox must be a real folder.`);
	for (const key of ["dir", "data", "auth", "electron"]) {
		const p = realish(paths[key]);
		if (inside(p, appSupport)) problems.push(`${key} (${p}) is inside ${appSupport}. The sandbox never uses that folder.`);
	}
	return problems;
}

/** Name → "size mtime" for each file under `dir`, with lstat only. */
export function fingerprint(dir) {
	const out = new Map();
	if (!fs.existsSync(dir)) return out;
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else {
				const s = fs.lstatSync(p);
				out.set(path.relative(dir, p), `${s.size} ${Math.round(s.mtimeMs)}`);
			}
		}
	};
	walk(dir);
	return out;
}

/** The changed, added and removed names between two fingerprints. */
export function compareFingerprints(before, after) {
	const changed = [], added = [], removed = [];
	for (const [k, v] of before) {
		if (!after.has(k)) removed.push(k);
		else if (after.get(k) !== v) changed.push(k);
	}
	for (const k of after.keys()) if (!before.has(k)) added.push(k);
	return { changed, added, removed, same: changed.length + added.length + removed.length === 0 };
}

/** The plugin folders (plugins/<id>/package.json) with no node_modules:
 *  `npm run dev` cannot build them. */
export function pluginsWithoutDeps(root) {
	const dir = path.join(root, "plugins");
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "package.json")))
		.filter((e) => !fs.existsSync(path.join(dir, e.name, "node_modules")))
		.map((e) => e.name)
		.sort();
}

function portFree(port) {
	return new Promise((resolve) => {
		const srv = net.createServer();
		srv.once("error", () => resolve(false));
		srv.listen(port, "localhost", () => srv.close(() => resolve(true)));
	});
}

async function waitForServer(url, child, timeoutMs) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (child.exitCode !== null) return false;
		try {
			const res = await fetch(url);
			if (res.status < 500) return true;
		} catch {
			/* not up yet */
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
	return false;
}

function prepareData(paths, opts) {
	if (!opts.keep) fs.rmSync(paths.dir, { recursive: true, force: true });
	fs.mkdirSync(paths.data, { recursive: true, mode: 0o700 });
	fs.mkdirSync(paths.electron, { recursive: true, mode: 0o700 });
	const empty = fs.readdirSync(paths.data).length === 0;
	if (!opts.fresh && empty) {
		if (!fs.existsSync(paths.golden)) throw new Error(`The golden data is missing: ${paths.golden}.`);
		fs.cpSync(paths.golden, paths.data, { recursive: true });
		fs.rmSync(path.join(paths.data, "README.md"), { force: true });
	}
}

function report(before, realDir) {
	const diff = compareFingerprints(before, fingerprint(realDir));
	if (diff.same) {
		console.log(`Real data check: no change in ${realDir} (${before.size} files).`);
		return 0;
	}
	console.error(`WARNING: files in ${realDir} changed during the sandbox run.`);
	console.error("If the installed LearnHarness app was open, it can be the cause. Check before you continue.");
	for (const [label, list] of [["changed", diff.changed], ["added", diff.added], ["removed", diff.removed]])
		for (const f of list) console.error(`  ${label}: ${f}`);
	return 3;
}

async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
	const home = os.homedir();
	const paths = sandboxPaths(ROOT, os.tmpdir());
	const realDir = realDataDir(home);
	const problems = guardProblems(paths, home);
	if (problems.length) {
		for (const p of problems) console.error(`Refused: ${p}`);
		process.exit(2);
	}
	console.log("── desktop sandbox ─────────────────────────────────────");
	console.log(`  URL       : http://localhost:${opts.port}`);
	console.log(`  data      : ${paths.data} (${opts.fresh ? "empty, a new user" : "golden data copy"}${opts.keep ? ", kept" : ""})`);
	console.log(`  keys      : hidden (LH_IGNORE_ENV_KEYS=1), auth file ${paths.auth}`);
	console.log(`  Electron  : userData under ${paths.electron}`);
	console.log(`  real data : ${realDir} (checked before and after, never opened)`);
	console.log("─────────────────────────────────────────────────────────");
	if (opts.dryRun) return;

	const electronBin = path.join(ROOT, "node_modules", ".bin", "electron");
	if (!fs.existsSync(electronBin)) {
		console.error("Electron is not installed in this checkout. Run npm ci first.");
		process.exit(1);
	}
	const unset = pluginsWithoutDeps(ROOT);
	if (unset.length) {
		console.error(`The plugins ${unset.join(", ")} have no node_modules. Run npm run plugins:setup first.`);
		process.exit(1);
	}
	if (!(await portFree(opts.port))) {
		console.error(`Port ${opts.port} is in use. Stop that server or use --port <n>.`);
		process.exit(1);
	}
	try {
		prepareData(paths, opts);
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
	const before = fingerprint(realDir);
	const env = {
		...process.env,
		PORT: String(opts.port),
		LH_DATA_DIR: paths.data,
		LH_AUTH_FILE: paths.auth,
		LH_IGNORE_ENV_KEYS: "1",
		NEXT_TELEMETRY_DISABLED: "1",
	};
	const url = `http://localhost:${opts.port}`;
	const server = spawn("npm", ["run", "dev"], { cwd: ROOT, env, stdio: "inherit", detached: true });
	const stopServer = () => {
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch {
			/* already gone */
		}
	};
	process.on("SIGINT", () => {
		stopServer();
		process.exit(report(before, realDir));
	});
	console.log(`Waiting for ${url} …`);
	if (!(await waitForServer(url, server, 180_000))) {
		console.error(`The dev server did not start on ${url}. Read its output above.`);
		stopServer();
		process.exit(report(before, realDir) || 1);
	}
	const shell = spawn(electronBin, [".", `--user-data-dir=${paths.electron}`], {
		cwd: ROOT,
		env: { ...env, LH_DEV_URL: url },
		stdio: "inherit",
	});
	shell.on("exit", () => {
		stopServer();
		process.exit(report(before, realDir));
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
