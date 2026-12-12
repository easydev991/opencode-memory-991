import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseFrontmatter } from "./frontmatter";
import { flushLog } from "./log";
import { resolveMemoryRoot } from "./paths";
import pluginDefault, {
  type MemorySkill,
  type MemoryTool,
  type PluginContext,
  registerMemorySkill,
} from "./plugin";

// Контракт-тест (tasks 5.1): плагин регистрирует ровно memory_save + memory_list,
// оба с options: { codemode: false } — инструменты видны модели в нативном тул-листе.
// setup вызывается с mock-ctx, собирающим вызовы tools.add.

function emptyEventFeed(): AsyncIterable<never> {
  return (async function* () {})();
}

function createContractContext(): { context: PluginContext; added: MemoryTool[] } {
  const added: MemoryTool[] = [];
  const context: PluginContext = {
    location: { project: { canonical: "plugin-contract-test-project" } },
    tool: {
      transform: async (apply) => {
        apply({ add: (tool) => added.push(tool) });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
    event: { subscribe: () => emptyEventFeed() },
  };
  return { context, added };
}

describe("plugin: контракт регистрации инструментов", () => {
  test("default-экспорт — { id, setup }", () => {
    expect(typeof pluginDefault.id).toBe("string");
    expect(pluginDefault.id.length).toBeGreaterThan(0);
    expect(typeof pluginDefault.setup).toBe("function");
  });

  test("setup регистрирует ровно memory_save + memory_list, оба с codemode: false", async () => {
    const { context, added } = createContractContext();
    const cleanup = await pluginDefault.setup(context);
    expect(typeof cleanup).toBe("function");

    expect(added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
    for (const tool of added) {
      expect(tool.options).toEqual({ codemode: false });
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(typeof tool.execute).toBe("function");
      expect(tool.input.type).toBe("object");
    }

    await cleanup();
  });

  test("setup возвращает cleanup, который можно вызвать повторно без ошибки", async () => {
    const { context } = createContractContext();
    const cleanup = await pluginDefault.setup(context);
    await cleanup();
    await cleanup();
  });
});

// Контракт навыка check-memory-health (tasks 3.1–3.2, design Decisions 1–3): setup
// регистрирует навык через skill-домен, тело — из ресурса пакета skills/check-memory-health/
// SKILL.md; отсутствие домена, нечитаемый ресурс и ошибка домена — деградация без сбоя
// с записью о пропуске в plugin.log (XDG изолирован прелоадом, лог копится между файлами —
// только contains-проверки уникальных подстрок).

let uniqueCounter = 0;

interface SkillCapture {
  entries: MemorySkill[];
  disposed: boolean;
}

function createSkillContext(withSkill = true): {
  context: PluginContext;
  added: MemoryTool[];
  skill: SkillCapture;
} {
  uniqueCounter += 1;
  const added: MemoryTool[] = [];
  const skill: SkillCapture = { entries: [], disposed: false };
  const context: PluginContext = {
    location: { project: { canonical: `plugin-contract-test-project-${uniqueCounter}` } },
    tool: {
      transform: async (apply) => {
        apply({ add: (tool) => added.push(tool) });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
    event: { subscribe: () => emptyEventFeed() },
    ...(withSkill
      ? {
          skill: {
            transform: async (apply) => {
              apply({ add: (entry) => skill.entries.push(entry) });
              return {
                dispose: async () => {
                  skill.disposed = true;
                },
              };
            },
          },
        }
      : {}),
  };
  return { context, added, skill };
}

async function readPluginLog(): Promise<string> {
  await flushLog();
  return Bun.file(join(resolveMemoryRoot(), "plugin.log")).text();
}

describe("plugin: контракт навыка check-memory-health", () => {
  test("setup регистрирует навык с id/name/content из ресурса SKILL.md, cleanup диспозит", async () => {
    const { context, skill } = createSkillContext();
    const cleanup = await pluginDefault.setup(context);
    try {
      expect(skill.entries.length).toBe(1);
      const entry = skill.entries[0];
      expect(entry.id).toBe("check-memory-health");
      expect(entry.name).toBe("check-memory-health");
      // Путь — абсолютный путь настоящего ресурса (Skill.Info.path в SDK — AbsolutePath).
      expect(entry.path).toBe(
        fileURLToPath(new URL("../skills/check-memory-health/SKILL.md", import.meta.url)),
      );
      // Ожидание строится от настоящего ресурса, не от констант реализации.
      const source = await readFile(
        new URL("../skills/check-memory-health/SKILL.md", import.meta.url),
        "utf8",
      );
      const parsed = parseFrontmatter(source);
      // parsed.description — string | undefined; при undefined равенство не сойдётся.
      expect(entry.description).toBe(parsed.description ?? "");
      // Относительный путь скрипта в ресурсе заменён на абсолютный (исполняется агентом
      // в каталоге проекта, где путь плагина не резолвится).
      const scriptPath = fileURLToPath(
        new URL("../skills/check-memory-health/scripts/memory-health.ts", import.meta.url),
      );
      expect(entry.content).toBe(
        parsed.body.replaceAll("skills/check-memory-health/scripts/memory-health.ts", scriptPath),
      );
      // Маркер подстановки реально присутствует в ресурсе: без него обе стороны
      // этого toBe совпадали бы с непоставленным относительным путём.
      expect(entry.content).toContain(scriptPath);

      await cleanup();
      expect(skill.disposed).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("нет skill-домена: setup успешен, инструменты зарегистрированы, в логе пропуск", async () => {
    const { context, added } = createSkillContext(false);
    const cleanup = await pluginDefault.setup(context);
    try {
      expect(added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
      expect(await readPluginLog()).toContain("skill-домен недоступен");
    } finally {
      await cleanup();
    }
  });

  test("нечитаемый ресурс: registerMemorySkill возвращает undefined без throw, домен не вызван", async () => {
    const { context, skill } = createSkillContext();
    const registration = await registerMemorySkill(context, "../skills/does-not-exist/SKILL.md");
    expect(registration).toBeUndefined();
    expect(skill.entries).toEqual([]);
    expect(await readPluginLog()).toContain("ресурс навыка нечитаем");
  });

  test("ошибка skill.transform не прерывает setup: инструменты зарегистрированы, в логе запись", async () => {
    const { context, added } = createSkillContext();
    context.skill = {
      transform: () => {
        throw new Error("transform сломан");
      },
    };
    const cleanup = await pluginDefault.setup(context);
    try {
      expect(added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
      expect(await readPluginLog()).toContain("ошибка регистрации навыка");
    } finally {
      await cleanup();
    }
  });
});
