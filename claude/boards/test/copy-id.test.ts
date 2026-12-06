import { describe, expect, it } from "bun:test";
import { copyText } from "../web/src/copy.ts";

// CF-65, criterion 1: the web UI's copy button puts the card id alone on the
// clipboard, and reports a refused write rather than showing a tick.
describe("copyText", () => {
	it("writes the bare id and nothing else", async () => {
		const written: string[] = [];
		const ok = await copyText("FTH-245.5", { writeText: async (t) => void written.push(t) });
		expect(ok).toBe(true);
		expect(written).toEqual(["FTH-245.5"]);
	});

	it("reports false when the clipboard refuses and no page is there to fall back on", async () => {
		const ok = await copyText("FTH-245.5", {
			writeText: async () => {
				throw new Error("denied");
			},
		});
		expect(ok).toBe(false);
	});
});
