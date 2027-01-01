/**
 * vibe-plugin-codex
 *
 * OpenAI Codex AI agent provider for VibeControls Agent.
 * Implements the AIAgentProvider interface with dual-mode support:
 * - SDK mode: Uses the openai SDK for direct API access
 * - CLI mode: Uses the `codex` CLI with `--quiet -a full-auto` flags
 *
 * Mode auto-detection: SDK if OPENAI_API_KEY is set, CLI if `codex`
 * binary is found, error if neither is available.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { findCliBinary } from "./cli-lookup";
import {
  bunBinary,
  cliLaunch,
  cliLaunchSync,
  commandVersion,
  hostEnv,
  installNpmCli,
  nodeScriptOf,
  prereqInstallResult,
  resolveCli,
  shortVersion,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  ProviderRegistry,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

interface AIModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
  /** The model a new session starts with (read by the web app). */
  isDefault?: boolean;
}

interface AIProviderCapabilities {
  streaming: boolean;
  vision: boolean;
  fileAttachments: boolean;
  toolUse: boolean;
  mcpSupport: boolean;
  voiceMode: boolean;
  cancelSupport: boolean;
  modelListing: boolean;
  supportedPermissionModes?: PermissionMode[];
}

interface AIFileAttachment {
  filename: string;
  mimeType: string;
  content: Buffer | string;
  size: number;
}

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

export type PermissionMode = "plan" | "acceptEdits" | "fullAuto";

export const CLI_SUPPORTED_PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "acceptEdits",
  "fullAuto",
];

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  /** Autonomy level for CLI mode; ignored by the SDK adapter. */
  permissionMode?: PermissionMode;
  providerConfig?: Record<string, unknown>;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingSteps?: string[];
  durationMs: number;
  metadata?: Record<string, unknown>;
}

interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}

interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  agentMetadata?: Record<string, unknown>;
  createdAt: string;
}

interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
  modelBreakdown?: Record<
    string,
    { inputTokens: number; outputTokens: number; requestCount: number }
  >;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  listModels?(): Promise<AIModelInfo[]>;
  cancelRequest?(sessionId: string): Promise<void>;
  getCapabilities?(): AIProviderCapabilities;
  attachFiles?(sessionId: string, files: AIFileAttachment[]): Promise<void>;
  getMode?(): ProviderMode;
  setMode?(mode: ProviderMode): void;
  getSupportedPermissionModes?(mode?: ProviderMode): PermissionMode[];
  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null;
  sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }>;
}

// Log ingester interface (from ai plugin's service registry)
interface LogIngester {
  append(input: {
    sessionId: string;
    type: AILogType;
    content: string;
    tokenCount?: number;
    model?: string;
    durationMs?: number;
    agentMetadata?: Record<string, unknown>;
  }): unknown;
}

// ── Provider Adapter Interface ──────────────────────────────────────────

interface ProviderAdapter {
  readonly mode: ProviderMode;

  sendPrompt(
    prompt: string,
    config: AISessionConfig,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  dispose?(): void;
}

// ── Constants ───────────────────────────────────────────────────────────

const PROVIDER_NAME = "codex";
const CLI_COMMAND = "codex";
/**
 * The bare command name, used only when the CLI is not found anywhere, so
 * spawning fails with the usual "not installed" message. The lookup itself
 * (resolveCli in vendor-cli.ts) runs on every use and covers PATH, the global
 * bin folders a service's PATH often lacks and the agent's tool cache.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * The Codex CLI from npm is a Node.js script (`#!/usr/bin/env node`) that
 * starts its native binary. It needs Node.js 16 or newer; where Node.js is
 * missing or older, the script runs on the agent's Bun instead (Linux and
 * macOS; Bun's shim does it on Windows), like crush, copilot, pi and gemini
 * (BOFF-33913).
 */
const MIN_NODE: [number, number] = [16, 0];

/**
 * How to start the CLI, resolved on every use and not once at load: a CLI
 * installed by `/prereqs/install` (often into `~/.bun/bin`, which may not be
 * on the agent's PATH) is found without a restart.
 */
export async function cliCommand(
  host: VendorCliEnv = hostEnv(),
): Promise<string[]> {
  const launch = await cliLaunch(CLI_COMMAND, host, { minNode: MIN_NODE });
  return launch?.argv ?? [platformExeName(CLI_COMMAND)];
}

/** `codex --version`, run the way `cliCommand` starts it; null when it cannot run. */
async function getCliVersion(
  host: VendorCliEnv = hostEnv(),
): Promise<string | null> {
  const launch = await cliLaunch(CLI_COMMAND, host, { minNode: MIN_NODE });
  return launch ? commandVersion(launch.argv, host) : null;
}

const INSTALL_HINT =
  "bun add -g @openai/codex   (or: npm install -g @openai/codex)";
const INSTALL_STEP = `Run \`vibe ai install codex\` (or Plugins > OpenAI Codex > Prerequisites). By hand: ${INSTALL_HINT}`;

const DISPLAY_NAME = "OpenAI Codex";
const DEFAULT_MODEL = "gpt-4.1-mini";
const DEFAULT_MAX_TOKENS = 16_384;
const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["sdk", "cli"];
const CLI_NPM_PACKAGE = "@openai/codex";

/**
 * Models OpenAI no longer serves. `codex-mini-latest` answers "404 The model
 * does not exist or you do not have access to it" (BOFF-36774). Sessions
 * saved with one of these run on the default model instead of failing.
 */
const RETIRED_MODELS: ReadonlySet<string> = new Set(["codex-mini-latest"]);

/** The model to call for a configured one: the default for none or a retired one. */
export function resolveCodexModel(model: string | null | undefined): string {
  const id = model?.trim();
  return id && !RETIRED_MODELS.has(id) ? id : DEFAULT_MODEL;
}

// The default model is listed first and marked, so every client that picks
// "the marked one, else the first one" starts on a model that works.
const CODEX_MODELS: AIModelInfo[] = [
  {
    id: "gpt-4.1-mini",
    name: "GPT-4.1 Mini",
    provider: PROVIDER_NAME,
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 0.4,
    outputPricePerMToken: 1.6,
    isDefault: true,
  },
  {
    id: "gpt-4.1",
    name: "GPT-4.1",
    provider: PROVIDER_NAME,
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 2.0,
    outputPricePerMToken: 8.0,
  },
  {
    id: "gpt-4.1-nano",
    name: "GPT-4.1 Nano",
    provider: PROVIDER_NAME,
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 0.1,
    outputPricePerMToken: 0.4,
  },
  {
    id: "o4-mini",
    name: "o4-mini",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 1.1,
    outputPricePerMToken: 4.4,
  },
];

// ── SDK Adapter ─────────────────────────────────────────────────────────

/** OpenAI SDK type aliases to avoid importing at module level */
interface OpenAIClient {
  responses: {
    /**
     * Resolves to an OpenAIResponse, or to an async-iterable event stream
     * when `stream: true` is passed. The SDK's promise itself is not
     * iterable, so callers must await it before iterating.
     */
    create(
      params: Record<string, unknown>,
    ): Promise<OpenAIResponse | AsyncIterable<OpenAIStreamEvent>>;
  };
}

interface OpenAIResponse {
  id: string;
  output: Array<{
    type: string;
    content?: Array<{ type: string; text?: string }>;
  }>;
  model: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  };
}

interface OpenAIStreamEvent {
  type: string;
  delta?: string;
}

class CodexSdkAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "sdk";
  private client: OpenAIClient | null = null;
  private readonly resolveApiKey: () => Promise<string | undefined>;

  /**
   * Takes an async resolver so the key is read fresh from env OR the agent
   * config bag the frontend writes to (PUT /api/config/OPENAI_API_KEY) at
   * first use, rather than only from process.env at construction time.
   */
  constructor(resolveApiKey: () => Promise<string | undefined>) {
    this.resolveApiKey = resolveApiKey;
  }

  private async getClient(): Promise<OpenAIClient> {
    if (this.client) return this.client;

    const apiKey = (await this.resolveApiKey())?.trim();
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY is required for SDK mode. Set it in the AI provider " +
          "credentials (stored in the agent config) or export it in the agent " +
          "environment.",
      );
    }

    let OpenAI: new (opts: { apiKey: string }) => unknown;
    try {
      const mod = await import("openai");
      OpenAI = (mod.default ?? mod) as new (opts: {
        apiKey: string;
      }) => unknown;
    } catch {
      throw new Error(
        "Failed to load openai SDK. Install it with: bun add openai",
      );
    }
    this.client = new OpenAI({ apiKey }) as unknown as OpenAIClient;
    return this.client;
  }

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const client = await this.getClient();
    const startTime = Date.now();
    const model = resolveCodexModel(config.model);

    const params: Record<string, unknown> = {
      model,
      input: prompt,
    };

    if (config.systemPrompt) {
      params["instructions"] = config.systemPrompt;
    }

    if (config.maxTokens) {
      params["max_output_tokens"] = config.maxTokens;
    }

    const response = (await client.responses.create(params)) as OpenAIResponse;
    const durationMs = Date.now() - startTime;

    const content = this.extractResponseText(response);

    return {
      content,
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const client = await this.getClient();
    const startTime = Date.now();
    const model = resolveCodexModel(config.model);

    const params: Record<string, unknown> = {
      model,
      input: prompt,
      stream: true,
    };

    if (config.systemPrompt) {
      params["instructions"] = config.systemPrompt;
    }

    if (config.maxTokens) {
      params["max_output_tokens"] = config.maxTokens;
    }

    const stream = (await client.responses.create(
      params,
    )) as AsyncIterable<OpenAIStreamEvent>;

    const collectedText: string[] = [];
    let finalModel = model;
    let inputTokens = 0;
    let outputTokens = 0;

    for await (const event of stream) {
      if (event.type === "response.output_text.delta" && event.delta) {
        collectedText.push(event.delta);
        onChunk({ type: "text", content: event.delta });
      } else if (event.type === "response.completed") {
        const completed = event as unknown as {
          response?: OpenAIResponse;
        };
        if (completed.response) {
          finalModel = completed.response.model;
          inputTokens = completed.response.usage.input_tokens;
          outputTokens = completed.response.usage.output_tokens;
        }
      }
    }

    const durationMs = Date.now() - startTime;
    const content = collectedText.join("");

    // Fallback token estimation if streaming did not provide usage
    if (inputTokens === 0 && outputTokens === 0) {
      inputTokens = Math.ceil(prompt.length / 4);
      outputTokens = Math.ceil(content.length / 4);
    }

    onChunk({ type: "done", content: "" });

    return {
      content,
      model: finalModel,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    try {
      await this.getClient();
      return {
        ok: true,
        message: `${DISPLAY_NAME} SDK ready (API key configured)`,
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error ? err.message : "SDK initialization failed",
      };
    }
  }

  private extractResponseText(response: OpenAIResponse): string {
    const parts: string[] = [];
    for (const output of response.output) {
      if (output.type === "message" && output.content) {
        for (const block of output.content) {
          if (block.type === "output_text" && block.text) {
            parts.push(block.text);
          }
        }
      }
    }
    return parts.join("");
  }
}

// ── CLI Adapter ─────────────────────────────────────────────────────────

/**
 * Map the provider-agnostic permission mode to Codex CLI approval/sandbox
 * flags (`codex --help`: -a/--ask-for-approval {untrusted|on-request|never},
 * --sandbox {read-only|workspace-write}). We use the explicit `-a`/`--sandbox`
 * pair for every level (including fullAuto → `-a never --sandbox workspace-write`,
 * the documented expansion of the `--full-auto` convenience flag) so the mapping
 * is unambiguous and stable across CLI versions rather than depending on the
 * `--full-auto` shorthand existing. Unknown/undefined → acceptEdits (never the
 * most-permissive level). Flags are CLI-version-dependent.
 */
export function permissionFlags(mode: PermissionMode | undefined): string[] {
  switch (mode) {
    case "plan":
      // Read-only sandbox: the model can inspect but never mutate or escalate.
      return ["--sandbox", "read-only"];
    case "fullAuto":
      // Non-interactive auto-run. `--full-auto` maps to `-a on-request`, which
      // would BLOCK on an approval prompt under `exec` (no TTY) — so we use the
      // bypass flag, which is safe because the agent already runs inside the
      // vibecontrols sandbox container.
      return ["--dangerously-bypass-approvals-and-sandbox"];
    case "acceptEdits":
    default:
      // Writes confined to the workspace; no interactive approval under exec.
      return ["--sandbox", "workspace-write"];
  }
}

const AUTH_OWNER_MARKER = ".vibe-auth-owner";

function sanitizePathSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

interface CodexCliAdapterOptions {
  dataDir?: string;
  profileName?: string;
  instanceId?: string;
  spawnFn?: typeof Bun.spawn;
  /** How to start the CLI (tests); defaults to `cliCommand()`. */
  cliCommand?: () => Promise<string[]>;
}

class CodexCliAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "cli";
  private readonly resolveApiKey: () => Promise<string | undefined>;
  private readonly instanceId: string;
  private readonly scopedHomeDir: string;
  private readonly spawnFn: typeof Bun.spawn;
  private readonly cliCommand: () => Promise<string[]>;
  private loggedInState: { home: string; keyHash: string } | null = null;
  private createdScopedHome = false;

  constructor(
    resolveApiKey: () => Promise<string | undefined>,
    options: CodexCliAdapterOptions = {},
  ) {
    this.resolveApiKey = resolveApiKey;
    this.instanceId = options.instanceId ?? crypto.randomUUID();
    this.spawnFn = options.spawnFn ?? Bun.spawn.bind(Bun);
    this.cliCommand = options.cliCommand ?? (() => cliCommand());
    const profileSegment = sanitizePathSegment(
      options.profileName ?? "default",
    );
    const baseDir = options.dataDir?.trim()
      ? join(options.dataDir.trim(), "codex-home")
      : tmpdir();
    this.scopedHomeDir = join(
      baseDir,
      `vibe-codex-home-${profileSegment}-${process.pid}-${this.instanceId}`,
    );
  }

  /**
   * Resolve the Codex CLI auth directory.
   *
   * Uses an agent-instance-scoped directory by default (never a shared global
   * temp path) with restrictive 0700 permissions so concurrent profiles or
   * processes cannot clobber each other's credentials. An explicit CODEX_HOME
   * operator override is still preserved.
   */
  resolveCodexHome(): { home: string; isExplicit: boolean } {
    const explicit = process.env["CODEX_HOME"]?.trim();
    if (explicit) {
      return { home: explicit, isExplicit: true };
    }
    return { home: this.scopedHomeDir, isExplicit: false };
  }

  private codexHome(): string {
    const { home, isExplicit } = this.resolveCodexHome();
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      if (!isExplicit) {
        this.createdScopedHome = true;
        try {
          chmodSync(home, 0o700);
        } catch {
          /* best effort on platforms without POSIX chmod */
        }
      }
    } catch {
      /* best effort — exec will surface a real error if the dir is unusable */
    }
    return home;
  }

  private isOwnedAuthState(home: string, expectedKeyHash: string): boolean {
    try {
      const raw = readFileSync(join(home, AUTH_OWNER_MARKER), "utf-8");
      const parsed = JSON.parse(raw) as {
        instanceId?: unknown;
        keyHash?: unknown;
      };
      return (
        parsed.instanceId === this.instanceId &&
        parsed.keyHash === expectedKeyHash
      );
    } catch {
      return false;
    }
  }

  private recordOwnedAuthState(home: string, keyHash: string): void {
    const markerPath = join(home, AUTH_OWNER_MARKER);
    try {
      writeFileSync(
        markerPath,
        JSON.stringify({ instanceId: this.instanceId, keyHash }),
        { mode: 0o600 },
      );
      chmodSync(markerPath, 0o600);
    } catch {
      /* best effort */
    }
    const authFile = join(home, "auth.json");
    try {
      if (existsSync(authFile)) {
        chmodSync(authFile, 0o600);
      }
    } catch {
      /* best effort */
    }
  }

  /**
   * Modern Codex authenticates from `auth.json` (written by `codex login`),
   * NOT from the OPENAI_API_KEY env var, so injecting the env alone leaves it
   * unauthenticated. When the user has saved a key we write it into our scoped
   * CODEX_HOME via `codex login --with-api-key` (reads the key from stdin),
   * and bind the cached auth state to both the target directory and on-disk
   * ownership marker so external mutations trigger re-authentication.
   */
  private async ensureAuth(home: string): Promise<void> {
    const apiKey = (await this.resolveApiKey())?.trim();
    if (!apiKey) return;
    const keyHash = hashSecret(apiKey);
    if (
      this.loggedInState?.home === home &&
      this.loggedInState.keyHash === keyHash &&
      this.isOwnedAuthState(home, keyHash)
    ) {
      return;
    }
    const proc = this.spawnFn(
      [...(await this.cliCommand()), "login", "--with-api-key"],
      {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "pipe",
        env: { ...(process.env as Record<string, string>), CODEX_HOME: home },
        timeout: 30_000,
      },
    );
    proc.stdin.write(apiKey);
    await proc.stdin.end();
    const exitCode = await proc.exited;
    if (exitCode === 0) {
      this.loggedInState = { home, keyHash };
      this.recordOwnedAuthState(home, keyHash);
    } else {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(
        `Codex CLI login failed (exit ${exitCode}): ${stderr.trim()}`,
      );
    }
  }

  dispose(): void {
    this.loggedInState = null;
    if (this.createdScopedHome) {
      this.createdScopedHome = false;
      try {
        rmSync(this.scopedHomeDir, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    }
  }

  /**
   * Build args for the modern Codex CLI (`codex exec ...`). Earlier versions
   * accepted `codex --quiet <prompt>`; current releases (0.40+) reject bare
   * `--quiet` and require the `exec` subcommand for non-interactive runs.
   * `--skip-git-repo-check` lets it run in any working directory and
   * `--color never` keeps the captured stdout free of ANSI control codes.
   *
   * The final `-` makes `codex exec` read the prompt from stdin (see
   * sendPrompt). The prompt is never an argument: every local user can read
   * process arguments in the process list, and from the second message of a
   * session on the prompt carries the whole conversation (BOFF-36880).
   */
  private buildCliArgs(config: AISessionConfig): string[] {
    const args: string[] = [
      "exec",
      "--skip-git-repo-check",
      "--color",
      "never",
      ...permissionFlags(config.permissionMode),
    ];
    if (config.model) args.push("--model", resolveCodexModel(config.model));
    args.push("-");
    return args;
  }

  /** Spawn env with the resolved OPENAI_API_KEY + scoped CODEX_HOME. */
  private async spawnEnv(home: string): Promise<Record<string, string>> {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      CODEX_HOME: home,
    };
    const apiKey = (await this.resolveApiKey())?.trim();
    if (apiKey) env["OPENAI_API_KEY"] = apiKey;
    return env;
  }

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const startTime = Date.now();
    const args = this.buildCliArgs(config);
    const home = this.codexHome();
    await this.ensureAuth(home);

    const proc = this.spawnFn([...(await this.cliCommand()), ...args], {
      // Bun writes the bytes and closes the pipe; that end-of-input is where
      // `codex exec -` stops reading the prompt.
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
      cwd: config.workingDirectory || process.cwd(),
      env: await this.spawnEnv(home),
      timeout: (config.providerConfig?.["timeoutMs"] as number) || 300_000,
    });

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    const durationMs = Date.now() - startTime;

    if (exitCode !== 0 && !stdout) {
      throw new Error(
        `${DISPLAY_NAME} CLI exited with code ${exitCode}: ${stderr}`,
      );
    }

    const content = stdout.trim() || stderr.trim();
    // CLI does not provide real token counts; approximate from character lengths
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens = Math.ceil(content.length / 4);
    const model = resolveCodexModel(config.model);

    return {
      content,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    // CLI does not support true streaming; run full prompt then emit chunks
    const result = await this.sendPrompt(prompt, config);
    onChunk({ type: "text", content: result.content });
    onChunk({ type: "done", content: "" });
    return result;
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    return cliHealth();
  }
}

/**
 * Whether the Codex CLI can run here, with the next step when it cannot
 * (BOFF-33913). A Node.js script runs on the agent's Bun where Node.js is
 * missing, so "/usr/bin/env: node: No such file or directory" no longer ends
 * in "exit code 127".
 */
export async function cliHealth(
  host: VendorCliEnv = hostEnv(),
): Promise<{ ok: boolean; message: string }> {
  const bin = resolveCli(CLI_COMMAND, host);
  if (!bin) {
    return {
      ok: false,
      message: `${DISPLAY_NAME} CLI (${CLI_COMMAND}) not found on PATH or in ~/.bun/bin. ${INSTALL_STEP}`,
    };
  }
  const launch = (await cliLaunch(CLI_COMMAND, host, {
    minNode: MIN_NODE,
  })) ?? { argv: [bin], viaBun: false };
  const version = await commandVersion(launch.argv, host);
  if (!version) {
    const noRuntime =
      !launch.viaBun && nodeScriptOf(bin, host) !== null && !bunBinary(host);
    return {
      ok: false,
      message: noRuntime
        ? `${DISPLAY_NAME} CLI at ${bin} is a Node.js script, and neither Node.js 16 or newer nor Bun was found to run it. Install Node.js (https://nodejs.org) or Bun (https://bun.sh), then press Check again.`
        : `${DISPLAY_NAME} CLI is installed at ${bin} but \`${CLI_COMMAND} --version\` failed${launch.viaBun ? " (also on the agent's Bun)" : ""}. Reinstall it with \`vibe ai install codex\`; if it still fails, install Node.js 16 or newer.`,
    };
  }
  return {
    ok: true,
    message: `${DISPLAY_NAME} CLI ${shortVersion(version)}${
      launch.viaBun
        ? " (runs on the agent's Bun: Node.js 16 or newer was not found)"
        : launch.argv.length > 1
          ? ` (runs on ${launch.argv[0]}, which is not on the agent's PATH)`
          : ""
    }`,
  };
}

// ── Provider Implementation ─────────────────────────────────────────────

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  abortController: AbortController | null;
  files: AIFileAttachment[];
  createdAt: string;
  updatedAt: string;
}

class CodexProvider implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private readonly profileCtx?: ProfileContext;
  private sessions = new Map<string, ManagedSession>();
  private logIngester: LogIngester | null = null;
  private hostServices: HostServices | null = null;
  private logger: BoundLogger | null = null;
  private activeMode: ProviderMode | null = null;
  private adapter: ProviderAdapter | null = null;
  private cachedApiKey: string | undefined;

  constructor(profileCtx?: ProfileContext) {
    this.profileCtx = profileCtx;
  }

  dispose(): void {
    this.adapter?.dispose?.();
    this.adapter = null;
  }

  setHostServices(hs: HostServices): void {
    this.hostServices = hs;
    this.logger = new BoundLogger(hs.logger, `${PROVIDER_NAME}-provider`);
    const registry = new ProviderRegistry(hs);
    this.logIngester =
      registry.getProvider<LogIngester>("ai", "log-ingester") ?? null;

    // Warm the cache so detectMode()/getCliLaunchSpec() (sync) see a key the
    // user stored in the agent config bag, not just env vars.
    void Promise.resolve(hs.getConfig?.("OPENAI_API_KEY"))
      .then((apiKey) => {
        const trimmed = apiKey?.trim();
        if (trimmed) this.cachedApiKey = trimmed;
      })
      .catch(() => {});
  }

  /**
   * Resolve OPENAI_API_KEY from env (operator override wins), the warmed
   * cache, then the agent config bag the frontend writes to. Mirrors the
   * resolution the other providers use so SDK + CLI mode work with a key
   * saved purely through the UI.
   */
  private async resolveApiKey(): Promise<string | undefined> {
    const envKey = process.env["OPENAI_API_KEY"]?.trim();
    if (envKey) return envKey;

    if (this.cachedApiKey) return this.cachedApiKey;

    if (this.hostServices?.getConfig) {
      try {
        const apiKey = (
          await this.hostServices.getConfig("OPENAI_API_KEY")
        )?.trim();
        if (apiKey) {
          this.cachedApiKey = apiKey;
          return apiKey;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }

  getSupportedPermissionModes(mode?: ProviderMode): PermissionMode[] {
    const targetMode = mode ?? this.getMode();
    return targetMode === "cli" ? [...CLI_SUPPORTED_PERMISSION_MODES] : [];
  }

  getDisplayName(): string {
    return DISPLAY_NAME;
  }

  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }

  // ── Mode Management ──────────────────────────────────────────────────

  getMode(): ProviderMode {
    if (this.activeMode) return this.activeMode;
    return this.detectMode();
  }

  setMode(mode: ProviderMode): void {
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new Error(`${DISPLAY_NAME} does not support ${mode} mode`);
    }
    this.activeMode = mode;
    this.adapter?.dispose?.();
    this.adapter = null; // Force re-creation on next use
    this.log("info", `Mode explicitly set to: ${mode}`);
  }

  private detectMode(): ProviderMode {
    if (process.env["OPENAI_API_KEY"]?.trim() || this.cachedApiKey)
      return "sdk";

    try {
      // Same lookup as the spawn path: PATH, global bin folders, tool cache.
      if (findCliBinary(CLI_COMMAND)) return "cli";
    } catch {
      // CLI not found
    }

    // Default to SDK mode; healthCheck will report the actual failure
    return "sdk";
  }

  private getAdapter(): ProviderAdapter {
    if (this.adapter) return this.adapter;

    const mode = this.getMode();
    this.adapter =
      mode === "sdk"
        ? new CodexSdkAdapter(() => this.resolveApiKey())
        : new CodexCliAdapter(() => this.resolveApiKey(), {
            dataDir: this.profileCtx?.dataDir,
            profileName: this.profileCtx?.name,
          });
    this.activeMode = mode;
    this.log("info", `Adapter initialized in ${mode} mode`);
    return this.adapter;
  }

  // ── Session Management ───────────────────────────────────────────────

  async createSession(config: AISessionConfig): Promise<AISession> {
    if (
      config.permissionMode !== undefined &&
      !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
        config.permissionMode,
      )
    ) {
      throw new Error(
        `Codex does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
      );
    }
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();

    // If session already exists in memory, return it
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return this.toAISession(existing);
    }

    const session: ManagedSession = {
      id,
      config,
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      abortController: null,
      files: [],
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(id, session);
    this.log("info", `Session created: ${id} (${config.name})`);

    return this.toAISession(session);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const result = await adapter.sendPrompt(
        fullPrompt,
        session.config,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      session.abortController = null;
    }
  }

  async streamPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const chunkHandler = onChunk ?? ((_c: AIStreamChunk) => {});

      const result = await adapter.streamPrompt(
        fullPrompt,
        session.config,
        chunkHandler,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      session.abortController = null;
    }
  }

  // ── Extended Methods ─────────────────────────────────────────────────

  async listModels(): Promise<AIModelInfo[]> {
    return [...CODEX_MODELS];
  }

  async cancelRequest(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.log("info", `Request cancelled for session: ${sessionId}`);
    }
  }

  getCapabilities(): AIProviderCapabilities {
    const mode = this.getMode();
    return {
      streaming: mode === "sdk",
      vision: mode === "sdk",
      fileAttachments: true,
      toolUse: false,
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: mode === "sdk",
      modelListing: true,
      supportedPermissionModes: this.getSupportedPermissionModes(mode),
    };
  }

  async attachFiles(
    sessionId: string,
    files: AIFileAttachment[],
  ): Promise<void> {
    const session = this.getSession(sessionId);
    session.files.push(...files);
    session.updatedAt = new Date().toISOString();
    this.log(
      "debug",
      `Attached ${files.length} file(s) to session ${sessionId}`,
    );
  }

  // ── Standard Methods ─────────────────────────────────────────────────

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }

  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    const session = this.sessions.get(sessionId);
    return (
      session?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }

  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (
      config.permissionMode !== undefined &&
      !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
        config.permissionMode,
      )
    ) {
      throw new Error(
        `Codex does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
      );
    }
    Object.assign(session.config, config);
    session.updatedAt = new Date().toISOString();
  }

  async destroySession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.abortController) {
        session.abortController.abort();
        session.abortController = null;
      }
      session.status = "terminated";
      session.files = [];
      session.updatedAt = new Date().toISOString();
      this.log("info", `Session terminated: ${sessionId}`);
    }
  }

  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => this.toAISession(s));
  }

  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const adapter = this.getAdapter();
    return adapter.healthCheck();
  }

  // ── `vibe ai run` / `vibe ai sdk` integration ────────────────────────

  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null {
    const env: Record<string, string> = {};
    const apiKey = process.env["OPENAI_API_KEY"]?.trim() || this.cachedApiKey;
    if (apiKey) env["OPENAI_API_KEY"] = apiKey;
    return { ...cliLaunchBinary(), env };
  }

  async sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }> {
    const adapter = new CodexSdkAdapter(() => this.resolveApiKey());
    const config: AISessionConfig = {
      name: "vibe-ai-sdk",
      agentType: PROVIDER_NAME,
      model: resolveCodexModel(opts.model),
      maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
      providerConfig: opts.extras,
    };
    const result = await adapter.sendPrompt(opts.prompt, config);
    return {
      text: result.content,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      },
    };
  }

  // ── Private Helpers ──────────────────────────────────────────────────

  private getSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");
    return session;
  }

  private buildFullPrompt(
    prompt: string,
    context?: AIContext[],
    files?: AIFileAttachment[],
  ): string {
    let fullPrompt = prompt;

    if (context && context.length > 0) {
      const contextStr = context
        .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
        .join("\n\n");
      fullPrompt = `${prompt}\n\n${contextStr}`;
    }

    if (files && files.length > 0) {
      const fileStr = files
        .map((f) => {
          const textContent =
            typeof f.content === "string"
              ? f.content
              : f.content.toString("utf-8");
          return `--- File: ${f.filename} (${f.mimeType}, ${f.size} bytes) ---\n${textContent}`;
        })
        .join("\n\n");
      fullPrompt = `${fullPrompt}\n\n${fileStr}`;
    }

    return fullPrompt;
  }

  private updateSessionStats(
    session: ManagedSession,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const model = resolveCodexModel(session.config.model);
    const modelInfo = CODEX_MODELS.find((m) => m.id === model);

    session.stats.inputTokens += inputTokens;
    session.stats.outputTokens += outputTokens;
    session.stats.requestCount += 1;

    if (modelInfo) {
      const cost =
        (inputTokens / 1_000_000) * modelInfo.inputPricePerMToken +
        (outputTokens / 1_000_000) * modelInfo.outputPricePerMToken;
      session.stats.estimatedCostUsd += cost;
    }

    if (!session.stats.modelBreakdown) {
      session.stats.modelBreakdown = {};
    }
    const breakdown = session.stats.modelBreakdown[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
    };
    breakdown.inputTokens += inputTokens;
    breakdown.outputTokens += outputTokens;
    breakdown.requestCount += 1;
    session.stats.modelBreakdown[model] = breakdown;

    session.status = "active";
    session.updatedAt = new Date().toISOString();
  }

  private toAISession(s: ManagedSession): AISession {
    return {
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private log(level: "info" | "error" | "debug", msg: string): void {
    this.logger?.[level](msg);
  }
}

// ── Plugin Export ────────────────────────────────────────────────────────

/**
 * The binary for `vibe ai run codex` (synchronous): the same choice as
 * `cliCommand`, including the Node.js 16 minimum. The Node.js script runs on
 * a Node.js outside PATH by its absolute path, or on the agent's Bun, when
 * the Node.js on PATH is missing or too old.
 */
export function cliLaunchBinary(host: VendorCliEnv = hostEnv()): {
  binary: string;
  baseArgs?: string[];
} {
  const launch = cliLaunchSync(CLI_COMMAND, host, { minNode: MIN_NODE });
  if (!launch) return { binary: CLI_COMMAND };
  const [binary = CLI_COMMAND, ...baseArgs] = launch.argv;
  return baseArgs.length ? { binary, baseArgs } : { binary };
}

function installCli(): Promise<InstallOutcome> {
  return installNpmCli(CLI_NPM_PACKAGE);
}

/**
 * Prerequisite routes the agent calls for `vibe plugin prereqs … install`
 * and `vibe ai install codex`. When the CLI is still missing or cannot run
 * after an install, the error says why and what to do (BOFF-33913).
 */
export function createPrereqsRoutes(
  install: () => InstallOutcome | Promise<InstallOutcome> = installCli,
  version: () => string | null | Promise<string | null> = () => getCliVersion(),
  health: () => Promise<{ ok: boolean; message: string }> = () => cliHealth(),
) {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const found = await version();
      return {
        satisfied: Boolean(found),
        missing: found
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: "npm" as const,
                requiresSudo: false,
                description: `${DISPLAY_NAME} CLI for CLI mode. By hand: ${INSTALL_HINT}`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await version())
        return prereqInstallResult(CLI_COMMAND, { ok: true, message: "" });
      const outcome = await install();
      if (outcome.ok && !(await version())) {
        const why = await health();
        return prereqInstallResult(CLI_COMMAND, {
          ok: false,
          message: `${outcome.message} finished, but the ${CLI_COMMAND} command still does not run. ${why.message}`,
          manual:
            "add the folder it was installed to (for Bun: ~/.bun/bin) to PATH, then restart the agent with `vibe restart`",
        });
      }
      return prereqInstallResult(CLI_COMMAND, outcome);
    });
}

const PLUGIN_NAME = "codex";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type CodexVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

export { CodexCliAdapter };

export const createPlugin = (ctx: ProfileContext): CodexVibePlugin => {
  const provider = new CodexProvider(ctx);

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: () => {
      for (const [id] of (provider as CodexProvider)["sessions"]) {
        provider.destroySession(id).catch(() => {});
      }
      provider.dispose();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      gateway: false,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "OpenAI Codex AI agent provider for VibeControls (dual-mode: SDK + CLI)",
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: "npm",
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};
