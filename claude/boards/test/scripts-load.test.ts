import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Every script under scripts/ (the build, the web UI's dev server and its
// seed) still resolves against src/: each is bundled, not run, so an export
// dropped from src/ that a script imports fails here rather than at
// `bun run dev` or `bun run build`.
const SCRIPTS = join(import.meta.dir, "..", "scripts");

describe("the package's scripts", () => {
	const scripts = readdirSync(SCRIPTS).filter((f) => f.endsWith(".ts"));

	it.each(scripts)("%s resolves every import", async (script) => {
		const out = await Bun.build({ entrypoints: [join(SCRIPTS, script)], target: "bun", packages: "external", throw: false });
		expect(out.logs.filter((l) => l.level === "error").map((l) => l.message)).toEqual([]);
		expect(out.success).toBe(true);
	});
});
