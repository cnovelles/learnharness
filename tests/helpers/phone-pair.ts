/**
 * Pair like the phone app (PROTOCOL 3): POST the code, then poll the
 * pairing until the Mac answers. Returns the last answer: 200 with the
 * token, or the refusal (401, 403, 404, 408, 429, 500).
 */
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export async function pairAndPoll(fetch: Fetch, origin: string, body: Record<string, unknown>, { intervalMs = 5, maxPolls = 2000 } = {}): Promise<Response> {
	const start = await fetch(`${origin}/phone/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	if (start.status !== 202) return start;
	const { pairingId } = (await start.json()) as { pairingId: string };
	for (let i = 0; i < maxPolls; i++) {
		const res = await fetch(`${origin}/phone/v1/pair/${pairingId}`);
		if (res.status !== 202) return res;
		await res.arrayBuffer();
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	throw new Error("pairAndPoll: the Mac did not answer");
}
