/**
 * Finds the Codex command-line tool the same way the other harness plugins
 * and the bake-off check in vibe-plugin-ai do (BOFF-23751): the agent's
 * current PATH first, then the bin folders global CLIs are installed into
 * that an agent started by systemd or launchd often lacks on its PATH, then
 * the agent's own tool cache.
 *
 * A PATH-only lookup made a working install look missing: this plugin's own
 * "Install CLI" step runs `bun install -g @openai/codex`, which puts the
 * command in `~/.bun/bin`, and a bake-off entrant that passed the check in
 * vibe-plugin-ai then failed when Codex spawned the bare command name.
 *
 * The lookup itself lives in vendor-cli.ts (`resolveCli`), which the launch
 * path uses too, so both always agree; this module keeps the small API that
 * never throws.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import {
  extraBinDirs,
  isExecutableRegularFile,
  resolveCli,
  type CliLookupEnv,
} from "./vendor-cli.js";

/** What the lookup reads from the machine (replaced in tests). */
export type CliLookupHost = CliLookupEnv;

export function defaultCliLookupHost(): CliLookupHost {
  return {
    platform: process.platform,
    env: process.env,
    // HOME first, as the other harness plugins do: Bun's os.homedir() reads
    // the passwd entry, so an agent started with another HOME would look in
    // the wrong place.
    home: process.env["HOME"] || process.env["USERPROFILE"] || homedir(),
    exists: existsSync,
    isExecutableFile: (path) => isExecutableRegularFile(path, process.platform),
  };
}

/**
 * Bin folders that are often missing from the agent's PATH: Bun's global
 * bin, `~/.local/bin`, npm's per-user prefix, then the system and Homebrew
 * folders, or npm's `%APPDATA%\npm` and `%LOCALAPPDATA%\Programs\bin` on
 * Windows.
 */
export function cliExtraBinDirs(host: CliLookupHost): string[] {
  return extraBinDirs(host);
}

/**
 * Absolute path of the command `binary`, or null when it is not installed
 * or the lookup fails. Only executable regular files count. On Windows only
 * `.exe`, `.cmd`, `.bat` and `.com` names from PATHEXT are tried, because
 * Bun.spawn calls CreateProcess directly and does not apply PATHEXT itself.
 */
export function findCliBinary(
  binary: string,
  host: CliLookupHost = defaultCliLookupHost(),
): string | null {
  if (!binary) return null;
  try {
    return resolveCli(binary, host);
  } catch {
    return null;
  }
}
