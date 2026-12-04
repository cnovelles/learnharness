"use strict";

/* Phone access window script (mobile fork). Runs in the sandboxed renderer. */
const api = window.phoneAccess;
const $ = (id) => document.getElementById(id);
let pairTimer = null;

function text(el, value) {
	el.textContent = value;
}

function fmt(iso) {
	try {
		return new Date(iso).toLocaleString();
	} catch {
		return iso;
	}
}

function render(state) {
	if (!state) return;
	text($("status"), state.running ? "On" : state.enabled ? "Not running" : "Off");
	text($("statusDetail"), state.running ? `Listening on port ${state.port}.` : "The phone cannot connect.");
	text($("toggle"), state.enabled ? "Turn off" : "Turn on");
	$("toggle").dataset.enabled = String(state.enabled);
	$("error").hidden = !state.error;
	text($("error"), state.error ?? "");
	$("pairSection").hidden = !state.running;
	$("addressSection").hidden = !state.running;
	$("firewall").hidden = !state.windows;
	$("noTailscale").hidden = !state.running || state.tailscale;
	if (!state.running) hidePair();

	const addresses = $("addresses");
	addresses.replaceChildren(
		...state.addresses.map((a) => {
			const li = document.createElement("li");
			const code = document.createElement("code");
			text(code, a.url);
			const kind = document.createElement("span");
			kind.className = "small";
			const where = a.kind === "tailscale" ? "Tailscale" : `Local network ${a.network ?? ""}`.trim();
			const note = a.allowed ? "" : a.kind === "lan" && !a.trustable ? ". Too large or not private: use Tailscale." : ". Not trusted: a phone cannot connect here.";
			text(kind, `  ${where} (${a.interface})${note}`);
			li.append(code, kind);
			// A local network with a known range can be trusted from here.
			if (!a.allowed && a.trustable) {
				const trust = document.createElement("button");
				text(trust, "Trust this network");
				trust.addEventListener("click", () => void networkAction(api.trustNetwork(a.network)));
				li.append(" ", trust);
			}
			return li;
		}),
	);
	if (!state.addresses.length) {
		const li = document.createElement("li");
		li.className = "small";
		text(li, "No network address found. Connect to Wi-Fi or Tailscale.");
		addresses.append(li);
	}

	const trusted = $("trustedNetworks");
	trusted.replaceChildren(
		...state.trustedNetworks.map((n) => {
			const li = document.createElement("li");
			li.className = "row";
			const label = document.createElement("div");
			const code = document.createElement("code");
			text(code, n.cidr);
			const since = document.createElement("div");
			since.className = "small";
			text(since, `Trusted ${fmt(n.trustedAt)}`);
			label.append(code, since);
			const forget = document.createElement("button");
			forget.className = "danger";
			text(forget, "Forget");
			forget.addEventListener("click", () => void networkAction(api.forgetNetwork(n.cidr)));
			li.append(label, forget);
			return li;
		}),
	);
	if (!state.trustedNetworks.length) {
		const li = document.createElement("li");
		li.className = "small";
		text(li, "No trusted local networks. Phones can connect only over Tailscale.");
		trusted.append(li);
	}

	const devices = $("devices");
	devices.replaceChildren(
		...state.devices.map((d) => {
			const li = document.createElement("li");
			li.className = "row";
			const info = document.createElement("div");
			const name = document.createElement("div");
			text(name, d.name);
			const seen = document.createElement("div");
			seen.className = "small";
			text(seen, `Paired ${fmt(d.createdAt)} · last seen ${fmt(d.lastSeenAt)}`);
			const expiry = document.createElement("div");
			expiry.className = "small";
			text(expiry, `Removed if not used for ${state.expiryDays} days.`);
			info.append(name, seen, expiry);
			// The phone got no Tailscale address when it paired.
			if (d.tailscale === false) {
				const lan = document.createElement("div");
				lan.className = "warn-text";
				text(lan, "Home Wi-Fi only. Pair again with Tailscale on.");
				info.append(lan);
			}
			const remove = document.createElement("button");
			remove.className = "danger";
			text(remove, "Remove");
			remove.addEventListener("click", async () => {
				$("pairResult").hidden = true;
				render(await api.revoke(d.id));
			});
			li.append(info, remove);
			return li;
		}),
	);
	if (!state.devices.length) {
		const li = document.createElement("li");
		li.className = "small";
		text(li, "No phones are paired.");
		devices.append(li);
	}
}

async function networkAction(pending) {
	const result = await pending;
	if (!result || result.error) {
		$("error").hidden = false;
		text($("error"), result?.error ?? "The network change failed.");
		return;
	}
	render(result);
}

function hidePair() {
	clearInterval(pairTimer);
	pairTimer = null;
	$("pairBox").hidden = true;
	text($("pair"), "Show QR code");
}

async function showPair() {
	$("pairResult").hidden = true;
	const result = await api.pair();
	if (!result || result.error) {
		$("error").hidden = false;
		text($("error"), result?.error ?? "Pairing failed.");
		return;
	}
	// The SVG comes from the qrcode library in the main process (no script content).
	const doc = new DOMParser().parseFromString(result.svg, "image/svg+xml");
	$("qr").replaceChildren(document.importNode(doc.documentElement, true));
	$("pairBox").hidden = false;
	text($("pair"), "New code");
	clearInterval(pairTimer);
	const tick = () => {
		const left = Math.max(0, Math.round((result.expiresAt - Date.now()) / 1000));
		text($("pairDetail"), left > 0
			? `Scan this code with the OrbiTutor phone app, then click Allow on this computer. It works one time and expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.`
			: "This code has expired. Show a new one.");
		if (left === 0) clearInterval(pairTimer);
	};
	tick();
	pairTimer = setInterval(tick, 1000);
}

$("toggle").addEventListener("click", async () => {
	$("toggle").disabled = true;
	try {
		render(await api.setEnabled($("toggle").dataset.enabled !== "true"));
	} finally {
		$("toggle").disabled = false;
	}
});
$("pair").addEventListener("click", () => void showPair());
$("copyPairing").addEventListener("click", async () => {
	const result = await api.copyPairing();
	if (!result || result.error) {
		$("error").hidden = false;
		text($("error"), result?.error ?? "Copy failed.");
		return;
	}
	text($("copyPairing"), "Copied");
	setTimeout(() => text($("copyPairing"), "Copy pairing text"), 2000);
});
api.onChanged(render);
const REFUSED = {
	denied: (name) => `You did not allow ${name}. To pair a phone, show a new QR code.`,
	timeout: (name) => `No one allowed ${name} in time. To pair a phone, show a new QR code.`,
	left: (name) => `${name} stopped the pairing. To pair a phone, show a new QR code.`,
	error: () => "The computer could not ask you to allow the phone. Show a new QR code, and then try again.",
};
api.onPairRefused((info) => {
	hidePair();
	$("pairResult").hidden = false;
	text($("pairResult"), (REFUSED[info.reason] ?? REFUSED.error)(info.name));
});
api.onPairBlocked((info) => {
	$("pairResult").hidden = false;
	text($("pairResult"), `A device at ${info.address} entered too many wrong codes. It cannot use this code. If this is not your phone, do not trust this network.`);
});
api.onPaired((device) => {
	hidePair();
	$("pairResult").hidden = false;
	text($("pairResult"), `${device.name} is paired. To pair another phone, show a new QR code.`);
});
api.state().then(render);
