import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "./lock.ts";
import { type Env, privateStateDir } from "./paths.ts";

// This machine, as a release's test run on a board on a boards host names it:
// a random id made once and kept in the user's private state directory
// (privateStateDir, 0700, refused when it is a symlink or another user's),
// so it stays the same across reboots and a renamed host, and two machines
// with one hostname are still two; and the hostname, for people to read. Only
// the id is compared: a run is judged by its process only on the machine
// whose id it carries (src/releases.ts).
export interface Machine {
	id: string;
	name: string;
}

const ID = /^[0-9a-f]{32}$/;

// The hostname as the board shows it: letters, digits, `.` and `-`, at most
// 64 characters, without a trailing `.local`.
export function machineName(raw: string = hostname()): string {
	const name = raw
		.replace(/\.local$/i, "")
		.replace(/[^A-Za-z0-9.-]/g, "-")
		.slice(0, 64);
	return name || "unnamed";
}

export function thisMachine(env: Env = process.env): Machine {
	const file = join(privateStateDir(env), "machine-id");
	let id = "";
	try {
		id = readFileSync(file, "utf8").trim();
	} catch {}
	if (!ID.test(id)) {
		// Exclusive first, so two processes starting at once agree on one id.
		const made = randomBytes(16).toString("hex");
		try {
			writeAtomic(file, `${made}\n`, true);
		} catch {}
		id = readFileSync(file, "utf8").trim();
		if (!ID.test(id)) {
			writeAtomic(file, `${made}\n`);
			id = made;
		}
	}
	return { id, name: machineName() };
}
