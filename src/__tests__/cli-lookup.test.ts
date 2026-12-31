import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  cliExtraBinDirs,
  defaultCliLookupHost,
  findCliBinary,
  type CliLookupHost,
} from "../cli-lookup";

function host(
  files: string[],
  over: Partial<CliLookupHost> = {},
): CliLookupHost {
  const set = new Set(files);
  return {
    platform: "linux",
    env: { PATH: "/usr/bin:/bin" },
    home: "/home/dev",
    exists: (p) => set.has(p),
    ...over,
  };
}

describe("findCliBinary", () => {
  test("finds codex on PATH first", () => {
    const h = host(["/usr/bin/codex", "/home/dev/.bun/bin/codex"]);
    expect(findCliBinary("codex", h)).toBe("/usr/bin/codex");
  });

  test("finds a codex installed by bun install -g outside the agent's PATH", () => {
    const h = host(["/home/dev/.bun/bin/codex"]);
    expect(findCliBinary("codex", h)).toBe("/home/dev/.bun/bin/codex");
  });

  test("honours BUN_INSTALL for Bun's global bin folder", () => {
    const h = host(["/opt/bun/bin/codex"], {
      env: { PATH: "/usr/bin", BUN_INSTALL: "/opt/bun" },
    });
    expect(findCliBinary("codex", h)).toBe("/opt/bun/bin/codex");
  });

  test("finds codex in ~/.local/bin, ~/.npm-global/bin and Homebrew", () => {
    expect(findCliBinary("codex", host(["/home/dev/.local/bin/codex"]))).toBe(
      "/home/dev/.local/bin/codex",
    );
    expect(
      findCliBinary("codex", host(["/home/dev/.npm-global/bin/codex"])),
    ).toBe("/home/dev/.npm-global/bin/codex");
    expect(findCliBinary("codex", host(["/opt/homebrew/bin/codex"]))).toBe(
      "/opt/homebrew/bin/codex",
    );
  });

  test("falls back to the agent's tool cache", () => {
    const cached = "/home/dev/.boff/vibecontrols/tools/codex/codex";
    expect(findCliBinary("codex", host([cached]))).toBe(cached);
  });

  test("returns null when codex is not installed anywhere", () => {
    expect(findCliBinary("codex", host([]))).toBeNull();
    expect(findCliBinary("", host(["/usr/bin/"]))).toBeNull();
  });

  test("tries .exe, .cmd and .bat on Windows and reads Path", () => {
    const appData = "C:\\Users\\dev\\AppData\\Roaming";
    const cmd = join(appData, "npm", "codex.cmd");
    const h = host([cmd], {
      platform: "win32",
      env: { Path: "C:\\Windows", APPDATA: appData },
      home: "C:\\Users\\dev",
    });
    expect(findCliBinary("codex", h)).toBe(cmd);
  });

  test("returns null when the file system lookup throws", () => {
    const h = host([], {
      exists: () => {
        throw new Error("EACCES");
      },
    });
    expect(findCliBinary("codex", h)).toBeNull();
  });
});

describe("cliExtraBinDirs", () => {
  test("lists the same folders in the same order as vendor-cli.ts", () => {
    expect(cliExtraBinDirs(host([]))).toEqual([
      "/home/dev/.bun/bin",
      "/home/dev/.local/bin",
      "/home/dev/.npm-global/bin",
      "/usr/local/bin",
      "/opt/homebrew/bin",
    ]);
  });

  test("adds npm and Programs folders on Windows only when set", () => {
    const dirs = cliExtraBinDirs(
      host([], {
        platform: "win32",
        env: { APPDATA: "A", LOCALAPPDATA: "L" },
        home: "H",
      }),
    );
    expect(dirs).toContain(join("A", "npm"));
    expect(dirs).toContain(join("L", "Programs", "bin"));
    expect(dirs).not.toContain("/usr/local/bin");
  });
});

describe("defaultCliLookupHost", () => {
  test("reads the real machine", () => {
    const h = defaultCliLookupHost();
    expect(h.platform).toBe(process.platform);
    expect(typeof h.home).toBe("string");
    expect(h.exists("/definitely/not/here/codex")).toBe(false);
  });
});
