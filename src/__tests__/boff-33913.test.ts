/**
 * BOFF-33913: the Codex CLI from npm is a Node.js script. On a Linux machine
 * without Node.js it failed with "/usr/bin/env: node: No such file or
 * directory", `vibe ai list` said "exit code 127", and the prereqs install
 * ended with "Prerequisites still missing" and no cause. It now runs on the
 * agent's Bun, and a failed install says why.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import {
  cliCommand,
  cliHealth,
  cliLaunchBinary,
  createPrereqsRoutes,
  CodexCliAdapter,
} from "../index.js";
import {
  clearVersionCache,
  type RunResult,
  type VendorCliEnv,
} from "../vendor-cli.js";

const CODEX = "/home/u/.bun/bin/codex";
const SCRIPT =
  "/home/u/.bun/install/global/node_modules/@openai/codex/bin/codex.js";
const BUN = "/home/u/.bun/bin/bun";

function host(
  files: string[],
  run: (cmd: string[]) => RunResult,
  overrides: Partial<VendorCliEnv> = {},
): VendorCliEnv & { calls: string[][] } {
  const calls: string[][] = [];
  const set = new Set(files);
  return {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    exists: (p) => set.has(p),
    execPath: "/opt/agent/vibe",
    readHead: (p) => (p === SCRIPT ? "#!/usr/bin/env node\n" : null),
    realPath: (p) => (p === CODEX ? SCRIPT : p),
    ...overrides,
    run: (cmd) => {
      calls.push(cmd);
      return run(cmd);
    },
    runSync: (cmd) => {
      calls.push(cmd);
      return run(cmd);
    },
    calls,
  };
}

const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: "" });
const fail: RunResult = { exitCode: 127, stdout: "", stderr: "not found" };

beforeEach(() => clearVersionCache());

describe("Codex CLI without Node.js (BOFF-33913)", () => {
  it("runs the Node.js script on the agent's Bun when Node.js is missing", async () => {
    const h = host([CODEX, BUN], (cmd) =>
      cmd[0] === BUN ? ok("codex-cli 0.77.0") : fail,
    );
    expect(await cliCommand(h)).toEqual([BUN, SCRIPT]);
    const health = await cliHealth(h);
    expect(health.ok).toBe(true);
    expect(health.message).toContain("0.77.0");
    expect(health.message).toContain("runs on the agent's Bun");
  });

  it("runs the CLI itself where Node.js 16 or newer is installed", async () => {
    const h = host([CODEX, BUN, "/usr/bin/node"], (cmd) =>
      cmd[0] === "/usr/bin/node" ? ok("v22.3.0") : ok("codex-cli 0.77.0"),
    );
    expect(await cliCommand(h)).toEqual([CODEX]);
    expect((await cliHealth(h)).ok).toBe(true);
  });

  it("names the install step when the CLI is not installed", async () => {
    const health = await cliHealth(host([BUN], () => fail));
    expect(health.ok).toBe(false);
    expect(health.message).toContain("not found");
    expect(health.message).toContain("vibe ai install codex");
  });

  it("names the missing runtime when neither Node.js nor Bun can run the script", async () => {
    const health = await cliHealth(host([CODEX], () => fail));
    expect(health.ok).toBe(false);
    expect(health.message).toContain("Node.js");
    expect(health.message).toContain("Bun");
    expect(health.message).not.toContain("exit code 127");
  });

  it("starts `vibe ai run codex` on Bun when no Node.js is on PATH", () => {
    expect(cliLaunchBinary(host([CODEX, BUN], () => fail))).toEqual({
      binary: BUN,
      baseArgs: [SCRIPT],
    });
    expect(
      cliLaunchBinary(
        host([CODEX, BUN, "/usr/bin/node"], (cmd) =>
          cmd[0] === "/usr/bin/node" ? ok("v22.3.0") : fail,
        ),
      ),
    ).toEqual({ binary: CODEX });
    expect(cliLaunchBinary(host([], () => fail))).toEqual({ binary: "codex" });
  });

  it("checks the Node.js 16 minimum for `vibe ai run codex` too", () => {
    expect(
      cliLaunchBinary(
        host([CODEX, BUN, "/usr/bin/node"], (cmd) =>
          cmd[0] === "/usr/bin/node" ? ok("v14.21.3") : fail,
        ),
      ),
    ).toEqual({ binary: BUN, baseArgs: [SCRIPT] });
  });

  it("starts the script on a Node.js outside PATH by its absolute path", async () => {
    const brewNode = "/opt/homebrew/bin/node";
    const h = host([CODEX, BUN, brewNode], (cmd) =>
      cmd[0] === brewNode ? ok("v22.3.0") : ok("codex-cli 0.77.0"),
    );
    expect(cliLaunchBinary(h)).toEqual({
      binary: brewNode,
      baseArgs: [SCRIPT],
    });
    expect(await cliCommand(h)).toEqual([brewNode, SCRIPT]);
    const health = await cliHealth(h);
    expect(health.ok).toBe(true);
    expect(health.message).toContain("not on the agent's PATH");
  });

  it("starts login and prompts through the launch command", async () => {
    const seen: string[][] = [];
    const spawnFn = ((cmd: string[]) => {
      seen.push([...cmd]);
      return {
        stdin: { write: (c: string) => c.length, end: () => Promise.resolve() },
        stdout: new Response("answer").body,
        stderr: new Response("").body,
        exited: Promise.resolve(0),
      };
    }) as unknown as typeof Bun.spawn; // A minimal Subprocess double for the two calls under test.
    const adapter = new CodexCliAdapter(async () => "sk-test", {
      spawnFn,
      cliCommand: async () => [BUN, SCRIPT],
    });
    const result = await adapter.sendPrompt("hi", {
      name: "t",
      agentType: "codex",
      workingDirectory: "/tmp",
    });
    expect(result.content).toBe("answer");
    expect(seen[0]?.slice(0, 3)).toEqual([BUN, SCRIPT, "login"]);
    expect(seen[1]?.slice(0, 2)).toEqual([BUN, SCRIPT]);
    adapter.dispose();
  });
});

describe("prereqs install names the cause (BOFF-33913)", () => {
  async function install(
    outcome: { ok: boolean; message: string; manual: string },
    versionAfter: string | null,
    why = "OpenAI Codex CLI at /x is a Node.js script, and neither Node.js 16 or newer nor Bun was found to run it.",
  ) {
    let calls = 0;
    const app = createPrereqsRoutes(
      () => outcome,
      () => (calls++ === 0 ? null : versionAfter),
      async () => ({ ok: false, message: why }),
    );
    const res = await app.handle(
      new Request("http://local/prereqs/install", { method: "POST" }),
    );
    return (await res.json()) as {
      ok: boolean;
      installed: string[];
      errors: { name: string; message: string }[];
    };
  }

  it("reports success when the CLI runs after the install", async () => {
    const body = await install(
      { ok: true, message: "bun add -g @openai/codex", manual: "" },
      "codex-cli 0.77.0",
    );
    expect(body.ok).toBe(true);
    expect(body.installed).toEqual(["codex"]);
  });

  it("says why the CLI still does not run after a finished install", async () => {
    const body = await install(
      { ok: true, message: "bun add -g @openai/codex", manual: "" },
      null,
    );
    expect(body.ok).toBe(false);
    expect(body.errors[0]?.name).toBe("codex");
    expect(body.errors[0]?.message).toContain("still does not run");
    expect(body.errors[0]?.message).toContain("Node.js 16 or newer nor Bun");
  });

  it("passes the installer's own error through", async () => {
    const body = await install(
      {
        ok: false,
        message: "Installing @openai/codex failed. bun: 403",
        manual: "bun add -g @openai/codex",
      },
      null,
    );
    expect(body.ok).toBe(false);
    expect(body.errors[0]?.message).toContain("bun: 403");
    expect(body.errors[0]?.message).toContain("To install it yourself");
  });
});
