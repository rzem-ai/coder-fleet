import { hostMain } from "../src/host.ts";

// `boards host setup` as its own process, for the test that reads its whole
// output: `bun host-setup.ts <binary> <platform> <launchctl: ok|fail>`, with
// the test's world in the environment. launchctl is a stand-in, so nothing is
// loaded; errors are printed as the CLI prints them (runCli in src/cli.ts).
const [binary, platform, launchctl] = process.argv.slice(2) as [string, string, string];
try {
	process.exit(
		hostMain(["setup"], process.env, {
			binary,
			platform,
			uid: 501,
			launchctl: (argv) => (argv[0] === "bootstrap" && launchctl === "fail" ? { code: 5, err: "Input/output error" } : { code: 0, err: "" }),
			addresses: [{ url: "http://10.0.0.31:4580", kind: "LAN", iface: "en0" }],
		}),
	);
} catch (e) {
	process.stderr.write(`${(e as Error).message}\n`);
	process.exit(1);
}
