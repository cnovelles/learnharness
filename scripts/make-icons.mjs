// Regenerate the Windows/Linux icon set from the flat design source
// (build/icon-flat.svg — the owner's Affinity export, rounded squircle
// with baked transparency, owner ruling 2026-10-13).
//
//   build/icon.ico  — Windows (.ico with 16/24/32/48/64/128/256 PNG entries)
//   build/icon.png  — Linux (512×512; AppImage/deb/desktop entry)
//
// macOS 26: build/icon.icon (the Icon Composer document) is the mac
// source of truth, compiled by actool at package time into Assets.car
// (Liquid Glass) + a fallback icns capped at 256px. Mobile fork: this
// script also writes build/icon.icns (16→1024, iconutil) from the flat
// design, which scripts/after-pack.cjs puts in place of that fallback
// (pre-Tahoe keeps full-res). The OrbiTutor art (issue 22 phase D) comes
// from the phone repo's assets/brand/ and scripts/make-icons.mjs.
//
// Renders each size DIRECTLY from the SVG (resvg) — sharper squircle
// edges than downsampling a raster. Committed outputs; rerun only when
// the design changes: `node scripts/make-icons.mjs`.
import { Resvg } from "@resvg/resvg-js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const svg = readFileSync(path.join(root, "build", "icon-flat.svg"), "utf8");

const render = (size) => new Resvg(svg, { fitTo: { mode: "width", value: size } }).render(size, size).asPng();

// ---- build/icon.ico: ICONDIR + PNG entries ------------------------------
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const pngs = ICO_SIZES.map(render);
// Header (6) + one 16-byte directory entry per image, then the PNGs.
const header = Buffer.alloc(6 + ICO_SIZES.length * 16);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(ICO_SIZES.length, 4);
let offset = header.length;
ICO_SIZES.forEach((size, i) => {
	const e = 6 + i * 16;
	header.writeUInt8(size === 256 ? 0 : size, e); // 0 encodes 256
	header.writeUInt8(size === 256 ? 0 : size, e + 1);
	header.writeUInt8(0, e + 2); // colors
	header.writeUInt8(0, e + 3); // reserved
	header.writeUInt16LE(1, e + 4); // planes
	header.writeUInt16LE(32, e + 6); // bpp
	header.writeUInt32LE(pngs[i].length, e + 8);
	header.writeUInt32LE(offset, e + 12);
	offset += pngs[i].length;
});
const ico = Buffer.concat([header, ...pngs]);
writeFileSync(path.join(root, "build", "icon.ico"), ico);
console.log(`build/icon.ico  ${ICO_SIZES.join("/")} — ${(ico.length / 1024).toFixed(1)} KB`);

// ---- build/icon.png: the Linux icon -------------------------------------
const png512 = render(512);
writeFileSync(path.join(root, "build", "icon.png"), png512);
console.log(`build/icon.png  512×512 — ${(png512.length / 1024).toFixed(1)} KB`);

// ---- build/icon.icns: the pre-Tahoe macOS icon (mobile fork, issue 22) --
// The full-res fallback that scripts/after-pack.cjs puts in the app: all
// ten iconset entries (16→1024) from the same flat design, packed by
// iconutil. macOS only; elsewhere the committed file stays.
if (process.platform === "darwin") {
	const iconset = mkdtempSync(path.join(tmpdir(), "lh-icon-")) + "/icon.iconset";
	mkdirSync(iconset);
	for (const size of [16, 32, 128, 256, 512]) {
		writeFileSync(path.join(iconset, `icon_${size}x${size}.png`), render(size));
		writeFileSync(path.join(iconset, `icon_${size}x${size}@2x.png`), render(size * 2));
	}
	const icns = path.join(root, "build", "icon.icns");
	const result = spawnSync("iconutil", ["-c", "icns", iconset, "-o", icns], { stdio: "inherit" });
	rmSync(path.dirname(iconset), { recursive: true, force: true });
	if (result.status !== 0) throw new Error(`iconutil failed (${result.status ?? result.error})`);
	console.log(`build/icon.icns  16→1024 — ${(readFileSync(icns).length / 1024).toFixed(1)} KB`);
} else {
	console.log("build/icon.icns  not rebuilt (iconutil needs macOS)");
}
