/**
 * Default model (BOFF-36774): OpenAI no longer serves `codex-mini-latest`,
 * so new sessions must not start on it and saved sessions that still name it
 * must run on the default model instead of failing with a 404.
 */
import { describe, expect, it } from "bun:test";

const { createPlugin, resolveCodexModel } = await import("../index.js");

interface ModelLister {
  listModels(): Promise<Array<{ id: string; isDefault?: boolean }>>;
}

function getProvider(): ModelLister {
  const plugin = createPlugin({ name: "test", dataDir: "/tmp" });
  return plugin.providers!.ai! as unknown as ModelLister;
}

describe("Codex default model", () => {
  it("lists the default model first and marks it", async () => {
    const models = await getProvider().listModels();
    expect(models[0]?.id).toBe("gpt-4.1-mini");
    expect(models[0]?.isDefault).toBe(true);
    expect(models.filter((m) => m.isDefault === true)).toHaveLength(1);
  });

  it("no longer offers the retired codex-mini-latest", async () => {
    const models = await getProvider().listModels();
    expect(models.map((m) => m.id)).not.toContain("codex-mini-latest");
    expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
  });

  it("runs a saved retired or empty model on the default model", () => {
    expect(resolveCodexModel("codex-mini-latest")).toBe("gpt-4.1-mini");
    expect(resolveCodexModel(" codex-mini-latest ")).toBe("gpt-4.1-mini");
    expect(resolveCodexModel(undefined)).toBe("gpt-4.1-mini");
    expect(resolveCodexModel("")).toBe("gpt-4.1-mini");
    expect(resolveCodexModel("o4-mini")).toBe("o4-mini");
  });
});
