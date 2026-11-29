import { lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// The checks every file holding the shared token goes through, on the host
// (src/host.ts) and on a client (src/remote-setting.ts): the file and its
// directory are this user's own, are what they say they are, are no symlink,
// and are closed to group and others. A path that fails is refused through
// `refuse`, whose message never carries what the file holds.

// How the checks look at a path: lstat, which a test replaces to show a path
// another user owns, since only root can make one.
export type Lstat = (path: string) => ReturnType<typeof lstatSync>;

export type Refuse = (path: string, why: string) => never;

export function checkPrivate(path: string, kind: "directory" | "file", refuse: Refuse, lstat: Lstat = lstatSync): void {
	const st = lstat(path);
	const uid = process.getuid?.();
	if (st.isSymbolicLink()) refuse(path, "is a symlink");
	if (kind === "directory" ? !st.isDirectory() : !st.isFile()) refuse(path, `is not a ${kind}`);
	if (uid !== undefined && st.uid !== uid) refuse(path, "belongs to another user");
	if (st.mode & 0o077) refuse(path, "can be read or written by group or others");
}

// The directory, made 0700 when it is not there, and checked either way.
export function privateDir(dir: string, refuse: Refuse): string {
	mkdirSync(dirname(dir), { recursive: true });
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
	}
	checkPrivate(dir, "directory", refuse);
	return dir;
}
