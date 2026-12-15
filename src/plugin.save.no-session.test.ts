import { describe, expect, test } from "bun:test";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { parseFrontmatter } from "./frontmatter";
import { resolveProjectMemoryDir } from "./paths";
import { createMemorySaveTool, type SaveOutput, type SessionDomain } from "./plugin";

// MCP-путь memory_save (tasks 1.1/1.2, секция «Переиспользование логики тулов»): фабрика
// вызывается напрямую, без pluginDefault.setup — session-домен необязателен. Без session
// проверка CHILD_SESSION пропускается (ветка недостижима); с session — plugin-поведение
// не меняется (structured CHILD_SESSION, ничего не записано). Каждый тест изолирован своим
// каталогом памяти (уникальный projectCanonical), очистка — вручную.
// Нужен export createMemorySaveTool: PluginContext.session обязателен, сценарий «без
// session» через pluginDefault.setup недостижим.

let uniqueCounter = 0;

function stubSession(sessionInfo: Map<string, { parentID?: string }>): SessionDomain {
  return {
    hook: async () => ({ dispose: async () => {} }),
    get: async ({ sessionID }) => ({ id: sessionID, ...sessionInfo.get(sessionID) }),
  };
}

async function newMemoryDir(): Promise<string> {
  uniqueCounter += 1;
  return resolveProjectMemoryDir(`plugin-save-no-session-test-${uniqueCounter}`);
}

async function memoryFiles(memoryDir: string): Promise<string[]> {
  try {
    return (await readdir(memoryDir)).filter((file) => file.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

describe("plugin: memory_save без session (MCP-путь)", () => {
  test("без session: сохранение ok, файл с frontmatter + синхронный индекс", async () => {
    const memoryDir = await newMemoryDir();
    const save = createMemorySaveTool(memoryDir);
    try {
      const result = await save.execute(
        { text: "Prefers dark theme", name: "theme-preference", type: "user" },
        { sessionID: "mcp-1" },
      );
      const out = result.output as SaveOutput;
      expect(out.ok).toBe(true);
      if (!out.ok) throw new Error(`ожидался успешный ответ: ${JSON.stringify(out)}`);
      expect(out.name).toBe("theme-preference");
      expect(out.path).toBe(join(memoryDir, "theme-preference.md"));

      const source = await readFile(join(memoryDir, "theme-preference.md"), "utf8");
      const parsed = parseFrontmatter(source);
      expect(parsed.name).toBe("theme-preference");
      expect(parsed.type).toBe("user");
      expect(parsed.description).toBe("Prefers dark theme");
      expect(parsed.body).toBe("Prefers dark theme");

      const index = await readFile(join(memoryDir, "MEMORY.md"), "utf8");
      expect(index).toContain("- [theme-preference](theme-preference.md) — Prefers dark theme");
    } finally {
      await rm(memoryDir, { recursive: true, force: true });
    }
  });

  test("без session: ветка CHILD_SESSION недостижима", async () => {
    // sessionID с parentID в plugin-пути дал бы CHILD_SESSION; домена session нет —
    // проверка пропускается, сохранение проходит (файлов-отказов нет).
    const memoryDir = await newMemoryDir();
    const save = createMemorySaveTool(memoryDir);
    try {
      const result = await save.execute(
        { text: "fact from child", name: "from-child", type: "user" },
        { sessionID: "child-1" },
      );
      const out = result.output as SaveOutput;
      expect(out.ok).toBe(true);
      // Успех, а не отказ: каталог содержит и файл памяти, и индекс.
      expect(await memoryFiles(memoryDir)).toEqual(["MEMORY.md", "from-child.md"]);
    } finally {
      await rm(memoryDir, { recursive: true, force: true });
    }
  });

  test("с session: отказ CHILD_SESSION — plugin-путь не меняется", async () => {
    const memoryDir = await newMemoryDir();
    const sessionInfo = new Map<string, { parentID?: string }>();
    sessionInfo.set("child-1", { parentID: "root-1" });
    const save = createMemorySaveTool(memoryDir, stubSession(sessionInfo));
    try {
      const result = await save.execute(
        { text: "fact from child", name: "from-child", type: "user" },
        { sessionID: "child-1" },
      );
      const out = result.output as SaveOutput;
      expect(out.ok).toBe(false);
      if (out.ok) throw new Error("ожидался structured-ответ с ошибкой");
      expect(out.error.code).toBe("CHILD_SESSION");
      expect(out.error.message.length).toBeGreaterThan(0);
      expect(out.error.suggestion.length).toBeGreaterThan(0);
      expect(await memoryFiles(memoryDir)).toEqual([]);
    } finally {
      await rm(memoryDir, { recursive: true, force: true });
    }
  });
});
