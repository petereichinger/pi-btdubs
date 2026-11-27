import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

for (const order of ["permission-first", "overlay-first"]) {
	test(`Esc closes the answer overlay before the permission prompt (${order})`, {
		skip: process.platform !== "linux" && "requires the util-linux script command",
		timeout: 15_000,
	}, async (t) => {
		const agentDir = await mkdtemp(join(tmpdir(), "btdubs-escape-"));
		t.after(() => rm(agentDir, { recursive: true, force: true }));
		const terminal = spawn("script", ["--quiet", "--flush", "--return", "--command",
			"stty rows 40 cols 120 && exec pi --no-extensions --no-session -e ./tests/escape-smoke.ts", "/dev/null"], {
			cwd: new URL("../", import.meta.url),
			env: { ...process.env, TERM: "xterm-256color", PI_CODING_AGENT_DIR: agentDir },
			stdio: ["pipe", "pipe", "inherit"],
		});
		await once(terminal, "spawn");
		const exited = once(terminal, "close");
		const output = on(terminal.stdout.setEncoding("utf8"), "data", { signal: t.signal, close: ["end"] });
		// Wait for a complete Pi redraw before sending the next key.
		const endFrame = "\x1b[?2026l";
		let pending = "";

		async function waitForFrame(...markers: string[]) {
			for (;;) {
				const end = pending.indexOf(endFrame);
				if (end !== -1) {
					const frame = pending.slice(0, end);
					pending = pending.slice(end + endFrame.length);
					assert.doesNotMatch(frame, /Escape order failed/);
					if (markers.every((marker) => frame.includes(marker))) return frame;
					assert.doesNotMatch(frame, /Escape order passed/, "the permission prompt closed too early");
					continue;
				}
				const next = await output.next();
				assert.ok(!next.done, `Pi exited before rendering ${markers.join(", ")}: ${pending}`);
				pending += next.value[0];
			}
		}

		try {
			await waitForFrame("escape-smoke.ts");
			terminal.stdin.write(`/btw:escape-smoke${order === "overlay-first" ? " overlay-first" : ""}\r`);
			await waitForFrame("Fixture side question", "Fixture permission prompt");
			terminal.stdin.write("\x1b");
			const prompt = await waitForFrame("escape/ctrl+c");
			assert.doesNotMatch(prompt, /Fixture side question|Escape order passed/);
			terminal.stdin.write("\x1b");
			await waitForFrame("Escape order passed");
			terminal.stdin.write("\x04");
			const [code, signal] = await once(terminal, "close", { signal: t.signal });
			assert.deepEqual([code, signal], [0, null]);
		} finally {
			await output.return?.();
			if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill();
			await exited;
		}
	});
}
