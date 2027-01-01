/**
 * BOFF-36880: the prompt, which carries the whole conversation from the
 * second message of a session on, must never be an argument of `codex
 * exec`, because every local user can read process arguments (`ps`,
 * `/proc/<pid>/cmdline`). The fake CLI below fails when any argument holds
 * the marker and records its stdin.
 */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexCliAdapter } from "../index.js";

const MARK = "MARK-36880";
const dir = mkdtempSync(join(tmpdir(), "codex-argv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FAKE_CODEX = join(dir, "codex");
writeFileSync(
  FAKE_CODEX,
  `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$dir/last-args"
for a in "$@"; do
  case "$a" in *MARK-36880*) echo "prompt passed as an argument" >&2; exit 9 ;; esac
done
cat > "$dir/last-input"
printf 'bytes=%s' "$(wc -c < "$dir/last-input" | tr -d ' ')"
`,
);
chmodSync(FAKE_CODEX, 0o755);

function adapter(): CodexCliAdapter {
  return new CodexCliAdapter(async () => undefined, {
    dataDir: dir,
    cliCommand: async () => [FAKE_CODEX],
  });
}

describe.skipIf(process.platform === "win32")("codex prompt transport", () => {
  it("sends the prompt on stdin to `codex exec -`, never as an argument", async () => {
    const prompt = `-leading dash, "double" and 'single' quotes, $HOME and \`ticks\` ${MARK}\nsecond line\r\nwindows line`;
    const reply = await adapter().sendPrompt(prompt, {
      name: "t",
      agentType: "codex",
      model: "gpt-5",
      workingDirectory: dir,
    });
    const args = readFileSync(join(dir, "last-args"), "utf8").split("\n");
    expect(args).not.toContain(prompt);
    expect(args.join("\n")).not.toContain(MARK);
    expect(args[0]).toBe("exec");
    expect(args.filter(Boolean).at(-1)).toBe("-");
    const input = readFileSync(join(dir, "last-input"), "utf8");
    expect(input).toBe(prompt);
    expect(reply.content).toBe(`bytes=${Buffer.byteLength(prompt)}`);
  });

  it("passes a prompt longer than one command-line argument may be", async () => {
    // Linux refuses a single argument over 128 KiB (E2BIG).
    const prompt = `${MARK} ${"x".repeat(400_000)} ü 日本`;
    const reply = await adapter().sendPrompt(prompt, {
      name: "t",
      agentType: "codex",
      workingDirectory: dir,
    });
    expect(readFileSync(join(dir, "last-input"), "utf8")).toBe(prompt);
    expect(reply.content).toBe(`bytes=${Buffer.byteLength(prompt)}`);
  });
});
