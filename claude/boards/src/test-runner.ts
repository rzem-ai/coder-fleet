// A release's background test run, the CLI's hidden `test-runner` subcommand,
// started detached by the test gate (src/releases.ts) with the board's
// directory and the release's id. It outlives the hook and the session that
// started it, and writes its result to the event trail and its output to the
// board's test-runs/<id>.log. `test-runner --held <PREFIX> <release> <git
// dir>` is a held run on a board on a boards host, run from this machine's
// checkout, whose log and result go to the host (runHeldRelease).
import { runHeldRelease, runRelease } from "./releases.ts";
import { appendRunLogAt } from "./storage-local.ts";

export async function testRunner(args: string[]): Promise<number> {
	if (args[0] === "--held") {
		const [, prefix, release, gitDir] = args;
		// Nobody reads this process's output, and the host may be the one
		// that failed, so a failure ends it: with no result recorded, its own
		// machine starts it again, or another takes it over once its lease
		// runs out.
		try {
			if (!prefix || !release || !gitDir) throw new Error("usage: test-runner --held <PREFIX> <release id> <git dir>");
			await runHeldRelease(prefix, release, gitDir);
			return 0;
		} catch {
			return 1;
		}
	}
	const [boardDir, release] = args;
	try {
		if (!boardDir || !release) throw new Error("usage: test-runner <board directory> <release id>");
		await runRelease(boardDir, release);
		return 0;
	} catch (e) {
		// Nobody reads this process's stderr, so the failure goes in the run's log;
		// with no result recorded, the next session start starts the run again.
		// By the board's directory alone, since the board may not open at all.
		if (boardDir && release) appendRunLogAt(boardDir, release, `\nThe run stopped: ${(e as Error).message}\n`);
		return 1;
	}
}
