import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseFrontmatter } from "./frontmatter";
import { flushLog } from "./log";
import { resolveMemoryRoot } from "./paths";
import pluginDefault, {
  type MemorySkill,
  type MemoryTool,
  NATIVE_TOOLS_ENV,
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

// Регистрация нативных тулов по умолчанию выключена (env-гейт, design D5) —
// контракт-тесты ставят флаг только на время setup (образец — plugin.save.test.ts).
async function setupWithNativeTools(context: PluginContext): Promise<() => Promise<void>> {
  const previous = process.env[NATIVE_TOOLS_ENV];
  process.env[NATIVE_TOOLS_ENV] = "1";
  try {
    return await pluginDefault.setup(context);
  } finally {
    if (previous === undefined) delete process.env[NATIVE_TOOLS_ENV];
    else process.env[NATIVE_TOOLS_ENV] = previous;
  }
}

describe("plugin: контракт регистрации инструментов", () => {
  test("default-экспорт — { id, setup }", () => {
    expect(typeof pluginDefault.id).toBe("string");
    expect(pluginDefault.id.length).toBeGreaterThan(0);
    expect(typeof pluginDefault.setup).toBe("function");
  });

  test("setup регистрирует ровно memory_save + memory_list, оба с codemode: false", async () => {
    const { context, added } = createContractContext();
    const cleanup = await setupWithNativeTools(context);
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
    const cleanup = await setupWithNativeTools(context);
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

// Список навыков плагина: ресурс SKILL.md и относительный путь CLI-скрипта, который
// в inline-контенте заменяется на абсолютный. У обоих навыков скрипт один и тот же.
const SKILL_TEST_CASES = [
  {
    resource: "../skills/check-memory-health/SKILL.md",
    scriptRel: "skills/check-memory-health/scripts/memory-health.ts",
  },
  {
    resource: "../skills/memory-inventory/SKILL.md",
    scriptRel: "skills/check-memory-health/scripts/memory-health.ts",
  },
] as const;

describe("plugin: контракт регистрации навыков", () => {
  test("setup регистрирует оба навыка с id/name/content из своих SKILL.md, cleanup диспозит", async () => {
    const { context, skill } = createSkillContext();
    const cleanup = await setupWithNativeTools(context);
    try {
      expect(skill.entries.length).toBe(2);
      const scriptPath = fileURLToPath(
        new URL("../skills/check-memory-health/scripts/memory-health.ts", import.meta.url),
      );
      // Абсолютный путь CLI-скрипта указывает на существующий файл.
      expect(existsSync(scriptPath)).toBe(true);
      for (const { resource, scriptRel } of SKILL_TEST_CASES) {
        // Сепараторы нормализуем: на Windows путь регистрации с «\», а ресурс в тесте — с «/».
        const entry = skill.entries.find((candidate) =>
          candidate.path.replaceAll("\\", "/").endsWith(resource.replace("../", "")),
        );
        expect(entry).toBeDefined();
        // Ожидание строится от настоящего ресурса, не от констант реализации.
        const source = await readFile(new URL(resource, import.meta.url), "utf8");
        const parsed = parseFrontmatter(source);
        expect(entry?.id).toBe(parsed.name);
        expect(entry?.name).toBe(parsed.name);
        expect(entry?.path).toBe(fileURLToPath(new URL(resource, import.meta.url)));
        // parsed.description — string | undefined; при undefined равенство не сойдётся.
        expect(entry?.description).toBe(parsed.description ?? "");
        expect(entry?.content).toBe(parsed.body.replaceAll(scriptRel, scriptPath));
        // Маркер подстановки реально присутствует в ресурсе: без него обе стороны
        // этого toBe совпадали бы с непоставленным относительным путём.
        expect(entry?.content).toContain(scriptPath);
      }

      await cleanup();
      expect(skill.disposed).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("нет skill-домена: setup успешен, инструменты зарегистрированы, в логе пропуск обоих с путями", async () => {
    const { context, added, skill } = createSkillContext(false);
    const cleanup = await setupWithNativeTools(context);
    try {
      expect(added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
      expect(skill.entries.length).toBe(0);
      const log = await readPluginLog();
      expect(log).toContain(
        "skill-домен недоступен — навык пропущен (../skills/check-memory-health/SKILL.md)",
      );
      expect(log).toContain(
        "skill-домен недоступен — навык пропущен (../skills/memory-inventory/SKILL.md)",
      );
    } finally {
      await cleanup();
    }
  });

  test("нечитаемый ресурс: registerMemorySkill возвращает undefined без throw, домен не вызван", async () => {
    const { context, skill } = createSkillContext();
    const registration = await registerMemorySkill(
      context,
      "../skills/does-not-exist/SKILL.md",
      "skills/does-not-exist/scripts/memory-health.ts",
    );
    expect(registration).toBeUndefined();
    expect(skill.entries).toEqual([]);
    const log = await readPluginLog();
    expect(log).toContain("ресурс навыка нечитаем");
    expect(log).toContain("../skills/does-not-exist/SKILL.md");
  });

  test("registerMemorySkill с настоящим ресурсом memory-inventory регистрирует навык", async () => {
    const { context, skill } = createSkillContext();
    const registration = await registerMemorySkill(
      context,
      "../skills/memory-inventory/SKILL.md",
      "skills/check-memory-health/scripts/memory-health.ts",
    );
    expect(registration).toBeDefined();
    expect(skill.entries.length).toBe(1);
    expect(skill.entries[0].name).toBe("memory-inventory");
  });

  test("ошибка skill.transform для memory-inventory не прерывает setup: check-memory-health зарегистрирован", async () => {
    const { context, added, skill } = createSkillContext();
    context.skill = {
      transform: (apply) => {
        let thrown = false;
        apply({
          add: (entry) => {
            if (entry.name === "memory-inventory" && !thrown) {
              thrown = true;
              throw new Error("transform сломан");
            }
            skill.entries.push(entry);
          },
        });
        return Promise.resolve({ dispose: async () => {} });
      },
    };
    const cleanup = await setupWithNativeTools(context);
    try {
      expect(added.map((tool) => tool.name).sort()).toEqual(["memory_list", "memory_save"]);
      expect(skill.entries.map((entry) => entry.name)).toEqual(["check-memory-health"]);
      const log = await readPluginLog();
      expect(log).toContain(
        "ошибка регистрации навыка — пропуск (../skills/memory-inventory/SKILL.md)",
      );
    } finally {
      await cleanup();
    }
  });
});

// Контракт guard'а по локации (tasks 1.1–1.3): ключ инстанса — location.directory ??
// location.project.canonical. Setup в другой локации не диспозит предыдущий инстанс,
// в той же — диспозит (hot-reload). location задаётся целиком до setup: createSkillContext
// даёт уникальный canonical, directory — просто строка-ключ, файловая система её не читает.

describe("plugin: контракт guard'а по локации", () => {
  test("setup в другой локации не диспозит предыдущий инстанс", async () => {
    const a = createSkillContext();
    const b = createSkillContext();
    // Локация через const: у PluginContext.location поле directory появится в задаче 2.1,
    // а структурная типизация пропускает лишние свойства только у переменных, не литералов.
    const locationA = {
      directory: "guard-dir-first",
      project: { canonical: "guard-canonical-first" },
    };
    const locationB = {
      directory: "guard-dir-second",
      project: { canonical: "guard-canonical-second" },
    };
    a.context.location = locationA;
    b.context.location = locationB;
    const cleanupA = await setupWithNativeTools(a.context);
    let cleanupB: (() => Promise<void>) | undefined;
    try {
      cleanupB = await setupWithNativeTools(b.context);
      expect(a.skill.disposed).toBe(false);
      expect(b.skill.disposed).toBe(false);
      await cleanupA();
      expect(a.skill.disposed).toBe(true);
      expect(b.skill.disposed).toBe(false);
      // Удаление записи по ключу-локации (design Decision 2), не по canonical.
      const guardHost = globalThis as unknown as Record<symbol, unknown>;
      const guardMap = guardHost[Symbol.for("opencode-memory-991.instance")] as Map<
        string,
        unknown
      >;
      expect(guardMap.has("guard-dir-first")).toBe(false);
    } finally {
      await cleanupA();
      if (cleanupB) await cleanupB();
    }
  });

  test("worktree одной репы независимы", async () => {
    const a = createSkillContext();
    const b = createSkillContext();
    const locationA = {
      directory: "guard-dir-first",
      project: { canonical: "guard-canonical-shared" },
    };
    const locationB = {
      directory: "guard-dir-second",
      project: { canonical: "guard-canonical-shared" },
    };
    a.context.location = locationA;
    b.context.location = locationB;
    const cleanupA = await setupWithNativeTools(a.context);
    let cleanupB: (() => Promise<void>) | undefined;
    try {
      cleanupB = await setupWithNativeTools(b.context);
      expect(a.skill.disposed).toBe(false);
      expect(b.skill.disposed).toBe(false);
    } finally {
      await cleanupA();
      if (cleanupB) await cleanupB();
    }
  });

  test("hot-reload в той же локации диспозит предыдущий инстанс, другие локации не затронуты", async () => {
    const a = createSkillContext();
    const b = createSkillContext();
    const c = createSkillContext();
    const locationA = {
      directory: "guard-dir-same",
      project: { canonical: "guard-canonical-same" },
    };
    const locationB = {
      directory: "guard-dir-same",
      project: { canonical: "guard-canonical-same" },
    };
    const locationC = {
      directory: "guard-dir-third",
      project: { canonical: "guard-canonical-third" },
    };
    a.context.location = locationA;
    b.context.location = locationB;
    c.context.location = locationC;
    await setupWithNativeTools(a.context);
    const cleanupC = await setupWithNativeTools(c.context);
    let cleanupB: (() => Promise<void>) | undefined;
    try {
      cleanupB = await setupWithNativeTools(b.context);
      expect(a.skill.disposed).toBe(true);
      expect(c.skill.disposed).toBe(false);
    } finally {
      if (cleanupB) await cleanupB();
      await cleanupC();
    }
  });

  test("слот старого формата (GuardedInstance вместо Map) диспозится, setup не падает", async () => {
    const guardHost = globalThis as unknown as Record<symbol, unknown>;
    const slot = Symbol.for("opencode-memory-991.instance");
    const stale = {
      disposed: false,
      dispose: async () => {
        stale.disposed = true;
      },
    };
    guardHost[slot] = stale;
    const a = createSkillContext();
    const b = createSkillContext();
    const location = {
      directory: "guard-dir-stale-slot",
      project: { canonical: "guard-canonical-stale-slot" },
    };
    a.context.location = location;
    b.context.location = location;
    const cleanupA = await setupWithNativeTools(a.context);
    let cleanupB: (() => Promise<void>) | undefined;
    try {
      expect(stale.disposed).toBe(true);
      expect(guardHost[slot] instanceof Map).toBe(true);
      // Map после замены живой: hot-reload той же локации диспозит первый инстанс.
      cleanupB = await setupWithNativeTools(b.context);
      expect(a.skill.disposed).toBe(true);
      expect(b.skill.disposed).toBe(false);
    } finally {
      await cleanupA();
      if (cleanupB) await cleanupB();
    }
  });
});
