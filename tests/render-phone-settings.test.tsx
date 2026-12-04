/** The Phone Access row in Settings, General, with a fake preload bridge. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { PhoneSettings, PHONE_HINT, PHONE_OPEN_ERROR } from "../components/settings/phone-settings.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
after(installModalDom(dom));
let mounted: { root: Root; host: HTMLElement } | null = null;

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	mounted = { root, host };
	await act(async () => root.render(<PhoneSettings />));
	return host;
}
const button = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-testid='phone-access-open']");

afterEach(async () => {
	await act(async () => mounted?.root.unmount());
	mounted?.host.remove();
	mounted = null;
	delete window.lh;
});

describe("Phone Access in Settings", () => {
	it("shows nothing without the desktop bridge", async () => {
		assert.equal(button(await mount()), null);
	});

	it("opens the Phone Access window", async () => {
		let opened = 0;
		window.lh = { expandWindow() {}, openPhoneAccess: async () => { opened++; } };
		const host = await mount();
		assert.match(host.textContent ?? "", new RegExp(PHONE_HINT));
		await act(async () => button(host)!.click());
		assert.equal(opened, 1);
	});

	it("gives a clear message, not the raw error, when the window cannot open", async () => {
		window.lh = { expandWindow() {}, openPhoneAccess: async () => { throw new Error("raw diagnostics"); } };
		const host = await mount();
		await act(async () => button(host)!.click());
		assert.equal(host.querySelector("[role='alert']")?.textContent, PHONE_OPEN_ERROR);
		assert.doesNotMatch(host.textContent ?? "", /raw diagnostics/);
	});
});
