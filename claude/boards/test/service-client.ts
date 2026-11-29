// A client process for the board service's concurrency test:
// `bun service-client.ts <base url> <prefix> <card> <n>`, with the token in
// BOARDS_TEST_TOKEN. Sends n card creations and n comments on <card>, all at
// once, and prints each created id on its own line.
const [base, prefix, card, count] = process.argv.slice(2);
if (!base || !prefix || !card || !count) throw new Error("usage: service-client.ts <base url> <prefix> <card> <n>");
const token = process.env.BOARDS_TEST_TOKEN ?? "";

async function call(op: string, args: unknown[]): Promise<unknown> {
	const res = await fetch(`${base}/v1/boards/${prefix}/${op}`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ args }),
	});
	const body = (await res.json()) as { result?: unknown; error?: { message: string } };
	if (res.status !== 200) throw new Error(`${op}: ${res.status} ${body.error?.message}`);
	return body.result;
}

const n = Number(count);
const created = Array.from({ length: n }, (_, i) => call("createCard", [{ title: `c${process.pid}-${i}` }]));
const comments = Array.from({ length: n }, (_, i) => call("mutateCard", [card, { op: "comment", text: `from ${process.pid} #${i}`, by: "agent" }]));
const [files] = await Promise.all([Promise.all(created), Promise.all(comments)]);
for (const f of files as { card: { id: string } }[]) console.log(f.card.id);
