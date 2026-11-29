import { readRemoteSetting, RemoteRefused } from "../src/remote-setting.ts";
import { RemoteClient, RemoteUnreachable, RemoteWriteUnknown } from "../src/storage-remote.ts";

// One call through the remote store's client, for the transport tests, whose
// fake hosts run in the test's own process (a client there would block the
// host it waits on): `bun remote-call.ts <read|write> <route> <op> [<args json>]`
// with the machine's boards host setting in the environment. Prints one line
// of JSON: the result, or the error's kind and message, and the time taken.
const [kind, route, op, args] = process.argv.slice(2);
if ((kind !== "read" && kind !== "write") || !route || !op) throw new Error("usage: remote-call.ts <read|write> <route> <op> [<args json>]");
const setting = readRemoteSetting();
if (!setting) throw new Error("no boards host setting");
const client = new RemoteClient(setting, process.env);
const started = Date.now();
let out: Record<string, unknown>;
try {
	const argv = args ? (JSON.parse(args) as unknown[]) : [];
	out = { ok: true, result: kind === "read" ? client.read(route, op, argv) : client.write(route, op, argv) };
} catch (e) {
	const name = e instanceof RemoteWriteUnknown ? "RemoteWriteUnknown" : e instanceof RemoteUnreachable ? "RemoteUnreachable" : e instanceof RemoteRefused ? "RemoteRefused" : "Error";
	out = { ok: false, error: name, message: (e as Error).message };
}
console.log(JSON.stringify({ ...out, ms: Date.now() - started }));
