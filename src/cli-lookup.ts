/**
 * Finds the Codex command-line tool the same way the other harness plugins
 * and the bake-off check in vibe-plugin-ai do (`resolveCli` in their
 * vendor-cli.ts, BOFF-33913): the agent's current PATH first, then the bin
 * folders global CLIs are installed into that an agent started by systemd or
 * launchd often lacks on its PATH, then the agent's own tool cache.
 *
 * A PATH-only lookup made a working install look missing: this plugin's own
 * "Install CLI" step runs `bun install -g @openai/codex`, which puts the
 * command in `~/.bun/bin`, and a bake-off entrant that passed the check in
 * vibe-plugin-ai then failed when Codex spawned the bare command name.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What the lookup reads from the machine (replaced in tests). */
export interface CliLookupHost {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (path: string) => boolean;
}

export function defaultCliLookupHost(): CliLookupHost {
  return {
    platform: process.platform,
    env: process.env,
    // HOME first, as the other harness plugins do: Bun's os.homedir() reads
    // the passwd entry, so an agent started with another HOME would look in
    // the wrong place.
    home: process.env["HOME"] || process.env["USERPROFILE"] || homedir(),
    exists: existsSync,
  };
}

/**
 * Bin folders that are often missing from the agent's PATH, in the same
 * order as `extraBinDirs` in vendor-cli.ts: Bun's global bin, `~/.local/bin`,
 * npm's per-user prefix, then the system and Homebrew folders, or npm's
 * `%APPDATA%\npm` and `%LOCALAPPDATA%\Programs\bin` on Windows.
 */
export function cliExtraBinDirs(host: CliLookupHost): string[] {
  const dirs: string[] = [];
  const bunInstall = host.env["BUN_INSTALL"];
  dirs.push(join(bunInstall || join(host.home, ".bun"), "bin"));
  dirs.push(join(host.home, ".local", "bin"));
  dirs.push(join(host.home, ".npm-global", "bin"));
  if (host.platform === "win32") {
    if (host.env["APPDATA"]) dirs.push(join(host.env["APPDATA"], "npm"));
    if (host.env["LOCALAPPDATA"])
      dirs.push(join(host.env["LOCALAPPDATA"], "Programs", "bin"));
  } else {
    dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  }
  return dirs;
}

/**
 * Absolute path of the command `binary`, or null when it is not installed.
 * On Windows `.exe`, `.cmd` and `.bat` are tried, because Bun.spawn calls
 * CreateProcess directly and does not apply PATHEXT to a bare name.
 */
export function findCliBinary(
  binary: string,
  host: CliLookupHost = defaultCliLookupHost(),
): string | null {
  if (!binary) return null;
  const win = host.platform === "win32";
  const pathDirs = (host.env["PATH"] ?? host.env["Path"] ?? "")
    .split(win ? ";" : ":")
    .filter(Boolean);
  const toolCache = join(host.home, ".boff", "vibecontrols", "tools", binary);
  const names = win
    ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`, binary]
    : [binary];
  try {
    for (const dir of [...pathDirs, ...cliExtraBinDirs(host), toolCache]) {
      for (const name of names) {
        const full = join(dir, name);
        if (host.exists(full)) return full;
      }
    }
  } catch {
    return null;
  }
  return null;
}
