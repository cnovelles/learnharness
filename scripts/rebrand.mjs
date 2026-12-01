#!/usr/bin/env node
// Mobile fork, issue 22 phase E: rename LearnHarness to OrbiTutor in a git
// work tree. The fork runs it once (the rename), and each upstream sync runs
// it on the new upstream tag (docs/UPSTREAM-SYNC.md in the phone repo,
// method b2), so that both sides have the same names and only real code
// changes can conflict.
//
//   node scripts/rebrand.mjs [--root <dir>] [--allow <file>] [--dry-run | --check]
//
//   --root     The work tree (default: the current folder).
//   --allow    The allowlist (default: scripts/rebrand.allow.json).
//   --dry-run  Print what changes. Write nothing.
//   --check    Print each old-name string outside the allowlist. Exit 1 if
//              one exists. Write nothing.
//
// The allowlist keeps: the license files, full lines with a copyright notice
// or the marker `rebrand-keep`, and protected spans (the upstream URLs).
// A second run changes nothing, because no new name contains an old name.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The name table. The longer and more specific forms come first. The forms
 * with the article "a" fix the article ("an OrbiTutor"); they match only at
 * the start of a word.
 */
export const TABLE = [
	["a LearnHarness", "an OrbiTutor"],
	["A LearnHarness", "An OrbiTutor"],
	["LEARNHARNESS", "ORBITUTOR"],
	["LearnHarness", "OrbiTutor"],
	["Learnharness", "OrbiTutor"],
	["learnharness", "orbitutor"],
	["LEARN_HARNESS", "ORBITUTOR"],
	["learn_harness", "orbitutor"],
	["Learn-Harness", "OrbiTutor"],
	["learn-harness", "orbitutor"],
	["Learn Harness", "OrbiTutor"],
];

const OLD_SOURCE = TABLE.map(([from]) => (/^[Aa] /.test(from) ? `\\b${from}` : from)).join("|");
const MAP = new Map(TABLE);
const hasOld = (text) => new RegExp(OLD_SOURCE).test(text);
const replaceOld = (text) => text.replace(new RegExp(OLD_SOURCE, "g"), (match) => MAP.get(match));

// A glob to a RegExp. "**" + "/" is any folder depth, "**" is any text,
// and "*" is any text without "/".
export function globToRegExp(glob) {
	const source = glob
		.split(/(\*\*\/|\*\*|\*)/)
		.map((part) => {
			if (part === "**/") return "(?:.*/)?";
			if (part === "**") return ".*";
			if (part === "*") return "[^/]*";
			return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
		})
		.join("");
	return new RegExp(`^${source}$`);
}

export function parseAllow(raw) {
	return {
		paths: raw.paths.map(globToRegExp),
		keepLine: raw.keepLine.map((source) => new RegExp(source, "i")),
		protect: raw.protect.map((source) => new RegExp(source, "gi")),
	};
}

export const loadAllow = (file) => parseAllow(JSON.parse(fs.readFileSync(file, "utf8")));

/** Rename one line. A kept line stays; protected spans stay. */
export function renameLine(line, allow) {
	if (!hasOld(line)) return line;
	if (allow.keepLine.some((re) => re.test(line))) return line;
	const kept = [];
	let masked = line;
	for (const re of allow.protect) {
		masked = masked.replace(re, (match) => {
			kept.push(match);
			return `\u0000${kept.length - 1}\u0000`;
		});
	}
	return replaceOld(masked).replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

/** Rename a text line by line. CRLF line ends stay as they are. */
export const renameText = (text, allow) =>
	text
		.split("\n")
		.map((line) => renameLine(line, allow))
		.join("\n");

/** Rename a path. Paths have no URLs, so only the table applies. */
export const renamePath = (file) => replaceOld(file);

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

function git(root, args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
}

export function parseArgs(argv) {
	const opts = { root: process.cwd(), allow: null, dryRun: false, check: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--root" || a === "--allow") {
			const value = argv[++i];
			if (!value) throw new Error(`${a} needs a value`);
			opts[a.slice(2)] = path.resolve(value);
		} else if (a === "--dry-run") opts.dryRun = true;
		else if (a === "--check") opts.check = true;
		else throw new Error(`Unknown option: ${a}`);
	}
	if (opts.dryRun && opts.check) throw new Error("Use --dry-run or --check, not both");
	return opts;
}

/**
 * Scan (and, without dryRun or check, change) the tracked files of `root`.
 * Returns { changedFiles, changedLines, moves, leftovers }.
 */
export function rebrand({ root, allow, dryRun = false, check = false }) {
	const write = !dryRun && !check;
	const files = git(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
	const allowed = (file) => allow.paths.some((re) => re.test(file));
	let changedFiles = 0;
	let changedLines = 0;
	const leftovers = [];
	const moves = [];

	for (const file of files) {
		if (allowed(file)) continue;
		const abs = path.join(root, file);
		let stat;
		try {
			stat = fs.lstatSync(abs);
		} catch {
			continue; // Deleted in the work tree.
		}
		if (stat.isFile()) {
			const buf = fs.readFileSync(abs);
			if (!isBinary(buf)) {
				const lines = buf.toString("utf8").split("\n");
				let changed = 0;
				const next = lines.map((line, i) => {
					const out = renameLine(line, allow);
					if (out !== line) {
						changed++;
						leftovers.push(`${file}:${i + 1}: ${line.trim().slice(0, 160)}`);
					}
					return out;
				});
				if (changed) {
					changedFiles++;
					changedLines += changed;
					if (write) fs.writeFileSync(abs, next.join("\n"));
				}
			}
		}
		const target = renamePath(file);
		if (target !== file) {
			moves.push([file, target]);
			leftovers.push(`${file}: the path must be ${target}`);
		}
	}

	if (write) {
		for (const [from, to] of moves) {
			fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
			git(root, ["mv", "--", from, to]);
		}
		// Remove the old folders that are now empty.
		const dirs = [...new Set(moves.map(([from]) => path.dirname(from)))].sort((x, y) => y.length - x.length);
		for (const dir of dirs) {
			for (let d = dir; d && d !== "."; d = path.dirname(d)) {
				const abs = path.join(root, d);
				if (!fs.existsSync(abs) || fs.readdirSync(abs).length) break;
				fs.rmdirSync(abs);
			}
		}
	}
	return { changedFiles, changedLines, moves, leftovers };
}

function main(argv) {
	const opts = parseArgs(argv);
	const here = path.dirname(fileURLToPath(import.meta.url));
	const allow = loadAllow(opts.allow ?? path.join(here, "rebrand.allow.json"));
	const result = rebrand({ root: opts.root, allow, dryRun: opts.dryRun, check: opts.check });
	if (opts.check) {
		for (const line of result.leftovers) console.log(line);
		console.log(`check: ${result.leftovers.length} old-name strings outside the allowlist`);
		process.exitCode = result.leftovers.length ? 1 : 0;
		return;
	}
	console.log(
		`${opts.dryRun ? "dry run: " : ""}${result.changedFiles} files changed (${result.changedLines} lines), ${result.moves.length} paths renamed`,
	);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (err) {
		console.error(`rebrand: ${err.message}`);
		process.exitCode = 2;
	}
}
