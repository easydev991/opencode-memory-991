import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveProjectMemoryDir } from "./paths";
import pluginDefault, {
  MEMORY_PART_MARKER,
  type MemorySkill,
  type MemoryTool,
  type PluginContext,
  type SessionContextInput,
} from "./plugin";

// Гейт нативных тулов (tasks 2.1, design D5): без env-флага setup не вызывает
// context.tool.transform (регистрация memory_save/memory_list выключена, доставка
// через MCP), при этом context-хук зарегистрирован, инжектит снапшот и навыки
// регистрируются; с флагом "1" — оба тула зарегистрированы с codemode: false.

let uniqueCounter = 0;

interface GateHarness {
  context: PluginContext;
  added: MemoryTool[];
  hooks: Map<string, (input: SessionContextInput) => Promise<void> | void>;
  skills: MemorySkill[];
  memoryDir: string;
}

function createHarness(): GateHarness {
  uniqueCounter += 1;
  const canonical = `plugin-native-gate-test-project-${uniqueCounter}`;
  const added: MemoryTool[] = [];
  const hooks = new Map<string, (input: SessionContextInput) => Promise<void> | void>();
  const skills: MemorySkill[] = [];
  const context: PluginContext = {
    location: { project: { canonical } },
    tool: {
      transform: async (apply) => {
        apply({ add: (tool) => added.push(tool) });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name, handler) => {
        hooks.set(name, handler);
        return { dispose: async () => {} };
      },
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
    event: { subscribe: () => (async function* () {})() },
    skill: {
      transform: async (apply) => {
        apply({ add: (entry) => skills.push(entry) });
        return { dispose: async () => {} };
      },
    },
  };
  return { context, added, hooks, skills, memoryDir: resolveProjectMemoryDir(canonical) };
}

/** Флаг ставится/снимается строго вокруг setup (образец — plugin.save.test.ts: таймаут лока). */
async function setupWithEnv(harness: GateHarness, enabled: boolean): Promise<() => Promise<void>> {
  const previous = process.env.OCM991_NATIVE_TOOLS;
  if (enabled) process.env.OCM991_NATIVE_TOOLS = "1";
  else delete process.env.OCM991_NATIVE_TOOLS;
  try {
    return await pluginDefault.setup(harness.context);
  } finally {
    if (previous === undefined) delete process.env.OCM991_NATIVE_TOOLS;
    else process.env.OCM991_NATIVE_TOOLS = previous;
  }
}

describe("plugin: гейт нативных тулов", () => {
  test("без флага: тулов нет, context-хук инжектит снапшот, навыки зарегистрированы", async () => {
    const harness = createHarness();
    await mkdir(harness.memoryDir, { recursive: true });
    await writeFile(
      join(harness.memoryDir, "MEMORY.md"),
      "- [alpha](alpha.md) — Alpha fact\n",
      "utf8",
    );
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = await setupWithEnv(harness, false);

      expect(harness.added).toEqual([]);
      expect(harness.hooks.has("context")).toBe(true);
      expect(harness.skills.map((entry) => entry.name).sort()).toEqual([
        "check-memory-health",
        "memory-inventory",
      ]);

      const handler = harness.hooks.get("context");
      if (!handler) throw new Error("context-хук не зарегистрирован");
      const input: SessionContextInput = { sessionID: "sess-1", messageID: "m1", system: [] };
      await handler(input);
      const parts = input.system.filter(
        (part) => part.metadata?.[MEMORY_PART_MARKER] !== undefined,
      );
      expect(parts.length).toBe(2);
      expect(parts[1].text).toContain("- [alpha](alpha.md) — Alpha fact");
    } finally {
      await cleanup?.();
      await rm(harness.memoryDir, { recursive: true, force: true });
    }
  });

  test("с флагом OCM991_NATIVE_TOOLS=1: memory_save и memory_list с codemode: false", async () => {
    const harness = createHarness();
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = await setupWithEnv(harness, true);
      expect(harness.added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
      for (const tool of harness.added) {
        expect(tool.options).toEqual({ codemode: false });
      }
    } finally {
      await cleanup?.();
    }
  });
});
