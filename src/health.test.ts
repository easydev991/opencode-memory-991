import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { type MemoryType, parseFrontmatter, serializeFrontmatter } from "./frontmatter";
import {
  checkMemoryDir,
  fixMemoryDir,
  parseIndexTruncationMarker,
  reindexMemoryDir,
} from "./health";
import {
  INDEX_MAX_CHARS,
  INDEX_MAX_LINES,
  MEMORY_INDEX_FILE_NAME,
  rebuildMemoryIndex,
} from "./index";
import { resolveProjectMemoryDir } from "./paths";

// Логика check/fix хранилища (tasks 1.1–1.3 change add-memory-health-skill).
// check — только чтение (гарантия фиксируется снапшотом каталога до/после);
// fix — минимальные нормализации: склейка свёрнутых переносов, возврат из карантина,
// достройка/чистка индекса без пересборки. Возраст памятей контролируется utimes.

const DAY_MS = 86_400_000;

const QUARANTINE_SUFFIX = "1700000000000-123-abcdefab-abcd-abcd-abcd-abcdefabcdef";

async function makeMemoryDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeRaw(dir: string, name: string, content: string): Promise<void> {
  await writeFile(join(dir, name), content, "utf8");
}

async function writeMemory(
  dir: string,
  fileName: string,
  name: string,
  description: string,
  type: MemoryType,
  mtime?: Date,
): Promise<void> {
  const file = join(dir, fileName);
  await writeFile(
    file,
    serializeFrontmatter({ name, description, type }, `Тело [[${name}]].\n`),
    "utf8",
  );
  if (mtime !== undefined) {
    await utimes(file, mtime, mtime);
  }
}

async function snapshotDir(dir: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  for (const name of await readdir(dir)) {
    snapshot.set(name, await readFile(join(dir, name), "utf8"));
  }
  return snapshot;
}

/** Свёрнутое description с продолжением, содержащим «:» — парсер его молча отбрасывает. */
function foldedReaderWithColon(): string {
  return [
    "---",
    "name: Логин",
    "description: Как устроен вход",
    "  в приложении: два шага",
    "metadata:",
    "  type: project",
    "---",
    "Тело [[Логин]].",
    "",
  ].join("\n");
}

/** Свёрнутое description с продолжением без «:» — parseFrontmatter бросает. */
function foldedReaderNoColon(): string {
  return [
    "---",
    "name: Логин",
    "description: Как устроен вход",
    "  в приложении",
    "metadata:",
    "  type: project",
    "---",
    "Тело [[Логин]].",
    "",
  ].join("\n");
}

function normalizedReader(): string {
  return [
    "---",
    "name: Логин",
    "description: Как устроен вход в приложении: два шага",
    "metadata:",
    "  type: project",
    "---",
    "Тело [[Логин]].",
    "",
  ].join("\n");
}

describe("checkMemoryDir: правила frontmatter", () => {
  test("свёрнутое description с «:»-продолжением помечается, чистый файл с посторонними ключами — нет", async () => {
    const dir = await makeMemoryDir("ocm-health-folded-colon-");
    try {
      await writeRaw(dir, "login.md", foldedReaderWithColon());
      await writeRaw(
        dir,
        "clean.md",
        [
          "---",
          "name: Заметка",
          "description: Однострочное описание",
          "tags: посторонний ключ",
          "metadata:",
          "  type: user",
          "---",
          "Тело.",
          "",
        ].join("\n"),
      );
      const result = await checkMemoryDir(dir);

      const folded = result.issues.filter((issue) => issue.file === "login.md");
      expect(folded).toHaveLength(1);
      expect(folded[0]?.kind).toBe("folded");
      expect(folded[0]?.message).toContain("description");
      expect(result.issues.filter((issue) => issue.file === "clean.md")).toHaveLength(0);
      expect(result.hasProblems).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("продолжение без «:» для check — структурное повреждение (парсер бросает)", async () => {
    const dir = await makeMemoryDir("ocm-health-folded-nocolon-");
    try {
      await writeRaw(dir, "login.md", foldedReaderNoColon());
      const result = await checkMemoryDir(dir);

      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]?.kind).toBe("structural");
      expect(result.issues[0]?.message).toContain("ключ: значение");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("нет name, type вне enum и мусор без «---» помечаются с причинами", async () => {
    const dir = await makeMemoryDir("ocm-health-fields-");
    try {
      await writeRaw(
        dir,
        "no-name.md",
        "---\ndescription: без имени\nmetadata:\n  type: user\n---\nтело\n",
      );
      await writeRaw(
        dir,
        "bad-type.md",
        "---\nname: Заметка\ndescription: описание\nmetadata:\n  type: unknown\n---\nтело\n",
      );
      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      const result = await checkMemoryDir(dir);

      const byFile = new Map(result.issues.map((issue) => [issue.file, issue]));
      expect(byFile.get("no-name.md")?.kind).toBe("missingName");
      expect(byFile.get("bad-type.md")?.kind).toBe("invalidType");
      expect(byFile.get("bad-type.md")?.message).toContain("unknown");
      expect(byFile.get("broken.md")?.kind).toBe("structural");
      expect(byFile.get("broken.md")?.message).toContain("«---»");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("checkMemoryDir: карантин, индекс и бюджет", () => {
  test("карантинные файлы перечисляются отдельно и не анализируются как frontmatter", async () => {
    const dir = await makeMemoryDir("ocm-health-quarantine-");
    try {
      await writeMemory(dir, "note.md", "note", "запись", "project");
      await writeRaw(dir, `note.md.corrupt-${QUARANTINE_SUFFIX}`, "мусор\n");
      const result = await checkMemoryDir(dir);

      expect(result.quarantine).toEqual([`note.md.corrupt-${QUARANTINE_SUFFIX}`]);
      expect(result.issues).toHaveLength(0);
      expect(result.hasProblems).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("расхождения индекса в обе стороны: файл без строки, строка без файла", async () => {
    const dir = await makeMemoryDir("ocm-health-index-divergence-");
    try {
      await writeMemory(dir, "alpha.md", "alpha", "запись alpha", "project");
      await writeMemory(dir, "beta.md", "beta", "запись beta", "project");
      await writeRaw(
        dir,
        MEMORY_INDEX_FILE_NAME,
        "- [alpha](alpha.md) — запись alpha\n- [ghost](ghost.md) — призрак\n",
      );
      const result = await checkMemoryDir(dir);

      expect(result.index.missingEntries).toEqual(["beta.md"]);
      expect(result.index.danglingEntries).toEqual(["ghost.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("бюджет индекса: 200 строк и 25 000 символов с фактическими значениями", async () => {
    const dir = await makeMemoryDir("ocm-health-budget-");
    try {
      const overLines = `${Array.from({ length: INDEX_MAX_LINES + 1 }, (_, i) => `- [f${i}](f${i}.md) — запись`).join("\n")}\n`;
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, overLines);
      let result = await checkMemoryDir(dir);

      expect(result.index.budget.lines).toBe(INDEX_MAX_LINES + 1);
      expect(result.index.budget.overLines).toBe(true);
      expect(result.index.budget.overChars).toBe(false);

      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, `${"x".repeat(INDEX_MAX_CHARS)}\n`);
      result = await checkMemoryDir(dir);

      expect(result.index.budget.lines).toBe(1);
      expect(result.index.budget.chars).toBe(INDEX_MAX_CHARS + 1);
      expect(result.index.budget.overChars).toBe(true);
      expect(result.index.budget.overLines).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("чистый каталог — hasProblems false и пустые списки", async () => {
    const dir = await makeMemoryDir("ocm-health-clean-");
    try {
      await writeMemory(dir, "note.md", "note", "запись", "project");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "- [note](note.md) — запись\n");
      const result = await checkMemoryDir(dir);

      expect(result.hasProblems).toBe(false);
      expect(result.issues).toEqual([]);
      expect(result.quarantine).toEqual([]);
      expect(result.index.missingEntries).toEqual([]);
      expect(result.index.danglingEntries).toEqual([]);
      expect(result.index.budget).toEqual({
        lines: 1,
        chars: 27,
        overLines: false,
        overChars: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("checkMemoryDir: неизменность диска", () => {
  test("check не меняет файлы каталога (снапшот до/после)", async () => {
    const dir = await makeMemoryDir("ocm-health-readonly-");
    try {
      await writeRaw(dir, "login.md", foldedReaderWithColon());
      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      await writeRaw(dir, `ghost.md.corrupt-${QUARANTINE_SUFFIX}`, "мусор\n");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "- [ghost](ghost.md) — призрак\n");
      const before = await snapshotDir(dir);

      const result = await checkMemoryDir(dir);
      expect(result.hasProblems).toBe(true);

      const after = await snapshotDir(dir);
      expect(after.size).toBe(before.size);
      for (const [name, content] of before) {
        expect(after.get(name)).toBe(content);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("fixMemoryDir: нормализация frontmatter", () => {
  test("склейка продолжения без «:»: metadata-блок, посторонние ключи и тело дословны", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-folded-");
    try {
      await writeRaw(
        dir,
        "foreign.md",
        [
          "---",
          "name: Заметка",
          "description: Однострочное начало",
          "  продолжение значения",
          "tags: посторонний",
          "metadata:",
          "  type: project",
          "---",
          "Тело [[Заметка]].",
          "",
        ].join("\n"),
      );
      await writeRaw(
        dir,
        MEMORY_INDEX_FILE_NAME,
        "- [Заметка](foreign.md) — Однострочное начало\n",
      );
      const result = await fixMemoryDir(dir);

      expect(result.normalized).toEqual(["foreign.md"]);
      expect(result.unfixable).toEqual([]);
      expect(await readFile(join(dir, "foreign.md"), "utf8")).toBe(
        [
          "---",
          "name: Заметка",
          "description: Однострочное начало продолжение значения",
          "tags: посторонний",
          "metadata:",
          "  type: project",
          "---",
          "Тело [[Заметка]].",
          "",
        ].join("\n"),
      );
      const parsed = parseFrontmatter(await readFile(join(dir, "foreign.md"), "utf8"));
      expect(parsed.description).toBe("Однострочное начало продолжение значения");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("склейка продолжения с «:»: парсер читает результат без ошибки", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-colon-");
    try {
      await writeRaw(dir, "login.md", foldedReaderWithColon());
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "- [Логин](login.md) — Как устроен вход\n");
      const result = await fixMemoryDir(dir);

      expect(result.normalized).toEqual(["login.md"]);
      expect(result.unfixable).toEqual([]);
      const content = await readFile(join(dir, "login.md"), "utf8");
      expect(content).toBe(normalizedReader());
      const parsed = parseFrontmatter(content);
      expect(parsed.name).toBe("Логин");
      expect(parsed.description).toBe("Как устроен вход в приложении: два шага");
      expect(parsed.type).toBe("project");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("структурно повреждённый файл остаётся байт-в-байт и попадает в отчёт", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-broken-");
    try {
      const broken = "вообще не frontmatter\n";
      await writeRaw(dir, "broken.md", broken);
      await writeMemory(dir, "healthy.md", "healthy", "запись", "user");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "- [healthy](healthy.md) — запись\n");
      const result = await fixMemoryDir(dir);

      expect(result.normalized).toEqual([]);
      expect(result.unfixable).toHaveLength(1);
      expect(result.unfixable[0]?.file).toBe("broken.md");
      expect(result.unfixable[0]?.reason).toContain("«---»");
      expect(await readFile(join(dir, "broken.md"), "utf8")).toBe(broken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("мусорная строка без «:» не становится владельцем продолжения: файл остаётся дословным", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-stray-owner-");
    try {
      const stray = [
        "---",
        "stray line",
        "  continuation: x",
        "metadata:",
        "  type: user",
        "---",
        "Тело.",
        "",
      ].join("\n");
      await writeRaw(dir, "stray.md", stray);
      const result = await fixMemoryDir(dir);

      expect(result.normalized).toEqual([]);
      expect(result.unfixable).toHaveLength(1);
      expect(result.unfixable[0]?.file).toBe("stray.md");
      expect(result.unfixable[0]?.reason).toContain("ключ: значение");
      expect(await readFile(join(dir, "stray.md"), "utf8")).toBe(stray);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("карантин: нормализуемый возвращается в *.md, мусор остаётся в отчёте", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-quarantine-");
    try {
      await writeRaw(dir, `login.md.corrupt-${QUARANTINE_SUFFIX}`, foldedReaderWithColon());
      await writeRaw(dir, `garbage.md.corrupt-${QUARANTINE_SUFFIX}`, "мусор\n");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "");
      const result = await fixMemoryDir(dir);

      expect(result.restored).toEqual(["login.md"]);
      expect(result.normalized).toEqual(["login.md"]);
      expect(await readFile(join(dir, "login.md"), "utf8")).toBe(normalizedReader());
      const names = await readdir(dir);
      expect(names).not.toContain(`login.md.corrupt-${QUARANTINE_SUFFIX}`);
      expect(names).toContain(`garbage.md.corrupt-${QUARANTINE_SUFFIX}`);

      expect(result.unfixable).toHaveLength(1);
      expect(result.unfixable[0]?.file).toBe(`garbage.md.corrupt-${QUARANTINE_SUFFIX}`);
      // Восстановленный файл индексируется достроенной строкой.
      expect(result.indexAdded).toEqual(["login.md"]);
      expect(await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8")).toBe(
        "- [Логин](login.md) — Как устроен вход в приложении: два шага\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("карантин не перезаписывает существующий *.md: живой файл дословен, карантин в отчёте", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-quarantine-guard-");
    try {
      await writeMemory(dir, "note.md", "note", "живая заметка", "project");
      const live = await readFile(join(dir, "note.md"), "utf8");
      await writeRaw(dir, `note.md.corrupt-${QUARANTINE_SUFFIX}`, foldedReaderWithColon());
      const result = await fixMemoryDir(dir);

      expect(await readFile(join(dir, "note.md"), "utf8")).toBe(live);
      expect(result.restored).toEqual([]);
      expect(result.normalized).toEqual([]);
      expect(await readdir(dir)).toContain(`note.md.corrupt-${QUARANTINE_SUFFIX}`);
      expect(result.unfixable).toHaveLength(1);
      expect(result.unfixable[0]?.file).toBe(`note.md.corrupt-${QUARANTINE_SUFFIX}`);
      expect(result.unfixable[0]?.reason).toContain("уже существует");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Таймаут 30с против капа bun 5с: ожидание EPERM/EEXIST-ретрая лока на Windows-раннере
  // может занять до LOCK_WAIT_TIMEOUT_MS (5с) — кап теста маскирует реальный вердикт.
  test("сначала запись, затем rename: упавший rename оставляет карантин нормализованным", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-quarantine-order-");
    try {
      // Целевое имя занято каталогом: guard смотрит только файлы, rename(файл → каталог) падает.
      await mkdir(join(dir, "login.md"));
      await writeRaw(dir, `login.md.corrupt-${QUARANTINE_SUFFIX}`, foldedReaderWithColon());

      // Await обязателен: без него readFile читает карантин до нормализации в гонке с летящим promise.
      await expect(fixMemoryDir(dir)).rejects.toThrow();
      expect(await readFile(join(dir, `login.md.corrupt-${QUARANTINE_SUFFIX}`), "utf8")).toBe(
        normalizedReader(),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("несуществующий каталог: пустой результат, каталог не создаётся", async () => {
    const root = await makeMemoryDir("ocm-health-fix-missing-");
    try {
      const result = await fixMemoryDir(join(root, "missing", "memory"));

      expect(result).toEqual({
        normalized: [],
        restored: [],
        indexAdded: [],
        indexRemoved: [],
        unfixable: [],
      });
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("кавычки значения-владельца снимаются только при склейке", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-unquote-");
    try {
      const head = "---\nname: Логин\ndescription:";
      const tail = "  продолжение\nmetadata:\n  type: project\n---\nТело [[Логин]].\n";
      await writeRaw(dir, "double.md", `${head} "Как устроен вход"\n${tail}`);
      await writeRaw(dir, "single.md", `${head} 'Как устроен вход'\n${tail}`);
      await writeRaw(dir, "plain.md", `${head} Как "устроен" вход\n${tail}`);
      await writeRaw(
        dir,
        "quoted.md",
        `${head} "Без продолжений"\nmetadata:\n  type: project\n---\n`,
      );

      const result = await fixMemoryDir(dir);

      expect(result.normalized.sort()).toEqual(["double.md", "plain.md", "single.md"]);
      const descriptionOf = async (name: string) =>
        parseFrontmatter(await readFile(join(dir, name), "utf8")).description;
      expect(await descriptionOf("double.md")).toBe("Как устроен вход продолжение");
      expect(await descriptionOf("single.md")).toBe("Как устроен вход продолжение");
      expect(await descriptionOf("plain.md")).toBe('Как "устроен" вход продолжение');
      expect(await readFile(join(dir, "quoted.md"), "utf8")).toContain(
        'description: "Без продолжений"\n',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("fixMemoryDir: индекс", () => {
  test("недостающие строки добавляются в конец, висячие удаляются, порядок сохранён", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-index-");
    try {
      await writeMemory(dir, "alpha.md", "alpha", "запись alpha", "project");
      await writeMemory(
        dir,
        "beta.md",
        "beta",
        "запись beta",
        "project",
        new Date(Date.now() - 61 * DAY_MS),
      );
      await writeRaw(
        dir,
        MEMORY_INDEX_FILE_NAME,
        "- [alpha](alpha.md) — запись alpha\n- [ghost](ghost.md) — призрак\n",
      );
      const result = await fixMemoryDir(dir);

      expect(result.indexAdded).toEqual(["beta.md"]);
      expect(result.indexRemoved).toEqual(["ghost.md"]);
      expect(result.unfixable).toEqual([]);
      expect(await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8")).toBe(
        "- [alpha](alpha.md) — запись alpha\n- [beta](beta.md) — запись beta [61 d old, verify]\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("hook добавляемой строки — formatHook(description) с повторной редакцией секретов", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-hook-");
    try {
      await writeMemory(dir, "leaked.md", "leaked", "api_key: sk-abc123", "project");
      const result = await fixMemoryDir(dir);

      const content = await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8");
      expect(content).toMatch(/^- \[leaked\]\(leaked\.md\) — api_key: \[REDACTED:[0-9a-f]{8}\]\n$/);
      expect(content).not.toContain("sk-abc123");
      expect(result.indexAdded).toEqual(["leaked.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("нет MEMORY.md — индекс создаётся со всеми файлами", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-no-index-");
    try {
      await writeMemory(dir, "alpha.md", "alpha", "запись alpha", "project");
      await writeMemory(dir, "beta.md", "beta", "запись beta", "user");
      const result = await fixMemoryDir(dir);

      expect(result.indexAdded).toEqual(["alpha.md", "beta.md"]);
      expect(result.indexRemoved).toEqual([]);
      expect(await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8")).toBe(
        "- [alpha](alpha.md) — запись alpha\n- [beta](beta.md) — запись beta\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("превышение бюджета не лечится обрезкой — без пересборки и бюджетной адмиссии", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-budget-");
    try {
      await writeMemory(dir, "note.md", "note", "запись", "project");
      const filler = Array.from({ length: INDEX_MAX_LINES + 5 }, (_, i) => `строка ${i}`);
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, `${filler.join("\n")}\n`);
      const result = await fixMemoryDir(dir);

      expect(result.indexAdded).toEqual(["note.md"]);
      const lines = (await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8"))
        .split("\n")
        .filter((line) => line !== "");
      expect(lines).toHaveLength(INDEX_MAX_LINES + 6);
      expect(lines.at(-1)).toBe("- [note](note.md) — запись");
      expect(lines.join("\n")).not.toContain("Index truncated");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("маркер обрезки остаётся последней строкой: недостающие строки встают перед ним", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-marker-");
    try {
      const marker = "> Index truncated: kept 5 of 9 memories (limit 200 lines / 25000 chars).\n";
      await writeMemory(dir, "note.md", "note", "запись", "project");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, `- [ghost](ghost.md) — призрак\n${marker}`);
      const result = await fixMemoryDir(dir);

      expect(result.indexAdded).toEqual(["note.md"]);
      expect(await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8")).toBe(
        `- [note](note.md) — запись\n${marker}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("повторная строка индекса: check сообщает, fix оставляет первую", async () => {
    const dir = await makeMemoryDir("ocm-health-fix-duplicate-");
    try {
      await writeMemory(dir, "alpha.md", "alpha", "запись alpha", "project");
      await writeMemory(dir, "beta.md", "beta", "запись beta", "project");
      await writeRaw(
        dir,
        MEMORY_INDEX_FILE_NAME,
        [
          "- [alpha](alpha.md) — первая",
          "- [beta](beta.md) — запись beta",
          "- [alpha](alpha.md) — повтор",
          "- [alpha](alpha.md) — ещё повтор",
          "",
        ].join("\n"),
      );

      const before = await checkMemoryDir(dir);
      expect(before.index.duplicateEntries).toEqual(["alpha.md"]);
      expect(before.hasProblems).toBe(true);

      const result = await fixMemoryDir(dir);
      expect(result.unfixable).toEqual([]);
      expect(await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8")).toBe(
        "- [alpha](alpha.md) — первая\n- [beta](beta.md) — запись beta\n",
      );
      expect((await checkMemoryDir(dir)).hasProblems).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI memory-health.ts: коды выхода и каталог", () => {
  const script = join(import.meta.dir, "../skills/check-memory-health/scripts/memory-health.ts");

  interface RunOptions {
    cwd?: string;
    env?: Record<string, string>;
  }

  async function run(
    mode: string,
    arg?: string,
    options: RunOptions = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn([process.execPath, script, mode, ...(arg === undefined ? [] : [arg])], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  test("коды выхода: check 0/1 по наличию проблем; fix 0 всё исправлено, 1 при неисправимом", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-codes-");
    try {
      await writeMemory(dir, "note.md", "note", "запись", "project");
      await writeRaw(dir, MEMORY_INDEX_FILE_NAME, "- [note](note.md) — запись\n");
      expect((await run("check", dir)).code).toBe(0);

      await writeRaw(dir, "login.md", foldedReaderWithColon());
      const found = await run("check", dir);
      expect(found.code).toBe(1);
      expect(found.stdout).toContain("Итог: найдены проблемы.");

      expect((await run("fix", dir)).code).toBe(0);
      expect((await run("check", dir)).code).toBe(0);

      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      const unfixable = await run("fix", dir);
      expect(unfixable.code).toBe(1);
      expect(unfixable.stdout).toContain("Итог: часть исправлений не удалась.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("неверный режим — ошибка запуска: код 2 и подсказка использования", async () => {
    for (const mode of ["", "bogus", "CHECK"]) {
      const result = await run(mode);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Использование:");
      expect(result.stdout).toBe("");
    }
  });

  test("без аргумента — каталог плагина для рабочего каталога; аргумент его переопределяет", async () => {
    const root = await makeMemoryDir("ocm-health-cli-computed-");
    try {
      const project = join(root, "My Project");
      const explicit = join(root, "explicit");
      await mkdir(project);
      await mkdir(explicit);
      const env = { ...process.env, XDG_DATA_HOME: root };

      const computed = await run("check", undefined, { cwd: project, env });
      expect(computed.code).toBe(0);
      expect(computed.stdout).toContain(
        `Каталог памяти: ${resolveProjectMemoryDir(realpathSync(project), env)}`,
      );

      // Вычисленного каталога нет на диске — fix его не создаёт.
      expect((await run("fix", undefined, { cwd: project, env })).code).toBe(0);
      expect(await readdir(root)).not.toContain("opencode-memory");

      const overridden = await run("check", explicit, { cwd: project, env });
      expect(overridden.code).toBe(0);
      expect(overridden.stdout).toContain(`Каталог памяти: ${explicit}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("без аргумента из подкаталога репозитория — хранилище корня (canonical проекта)", async () => {
    const root = await makeMemoryDir("ocm-health-cli-canonical-");
    try {
      const repo = join(root, "repo");
      const subdir = join(repo, "sub");
      // Маркер .git — каталог (git не вызывается): canonical подкаталога — корень репозитория.
      await mkdir(join(repo, ".git"), { recursive: true });
      await mkdir(subdir);
      const env = { ...process.env, XDG_DATA_HOME: root };

      const result = await run("check", undefined, { cwd: subdir, env });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        `Каталог памяти: ${resolveProjectMemoryDir(realpathSync(repo), env)}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reindex: вычисленный несуществующий каталог — код 0 и каталог не создан", async () => {
    const root = await makeMemoryDir("ocm-health-cli-reindex-missing-");
    try {
      const project = join(root, "My Project");
      await mkdir(project);
      const env = { ...process.env, XDG_DATA_HOME: root };
      const result = await run("reindex", undefined, { cwd: project, env });
      expect(result.code).toBe(0);
      expect(await readdir(root)).not.toContain("opencode-memory");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reindex: пересобирает индекс и всегда код 0", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-reindex-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      const result = await run("reindex", dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Памятей в индексе: 1");
      expect(result.stdout).toContain("Обрезки по бюджету нет.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Таймаут 30с против капа bun 5с: 201 запись + спавн CLI-child на Windows-раннере
  // может легитимно выходить за дефолт (биение Defender/нагрузка раннера).
  test("reindex: обрезка по бюджету — код 0, «не попали» в отчёте, непомещённые видны в check", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-reindex-truncate-");
    try {
      for (let i = 0; i < INDEX_MAX_LINES + 1; i++) {
        await writeMemory(
          dir,
          `m${String(i).padStart(3, "0")}.md`,
          `mem-${i}`,
          `Память номер ${i}`,
          "project",
          // Явные возрастающие mtime: реальное время записи на Linux даёт coarse-гранулярность,
          // порядок «новейшие-первыми» и состав непоместившихся становятся недетерминированными.
          new Date(1700000000000 + i),
        );
      }
      const result = await run("reindex", dir);
      // Обрезка — код 0, но повторный check честно показывает непомещённые памяти.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Памятей в индексе: ${INDEX_MAX_LINES - 1}`);
      expect(result.stdout).toContain(
        `Индекс обрезан по бюджету: kept ${INDEX_MAX_LINES - 1} of ${INDEX_MAX_LINES + 1}, не попали 2.`,
      );
      expect(result.stdout).toContain("нет строки в индексе: m000.md, m001.md");
      expect(result.stdout).toContain("Итог: найдены проблемы.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("reindex: повреждённый файл перечислен в блоке карантина отчёта, код 0", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-reindex-quarantine-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      const result = await run("reindex", dir);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Карантин — недоступны плагину (1):");
      expect(result.stdout).toContain("broken.md.corrupt-");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reindex: явно заданный несуществующий путь или файл — код 2", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-reindex-arg-");
    try {
      await writeRaw(dir, "plain.txt", "не каталог\n");
      const missing = await run("reindex", join(dir, "nope"));
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain("не существует");
      const notDir = await run("reindex", join(dir, "plain.txt"));
      expect(notDir.code).toBe(2);
      expect(notDir.stderr).toContain("не является каталогом");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("аргумент — обычный файл или несуществующий путь: код 2, без стека", async () => {
    const dir = await makeMemoryDir("ocm-health-cli-arg-");
    try {
      const file = join(dir, "plain.txt");
      await writeRaw(dir, "plain.txt", "не каталог\n");
      for (const mode of ["check", "fix"]) {
        const notDir = await run(mode, file);
        expect(notDir.code).toBe(2);
        expect(notDir.stderr).toContain("не является каталогом");
        expect(notDir.stderr).not.toContain("ENOTDIR");
        const missing = await run(mode, join(dir, "nope"));
        expect(missing.code).toBe(2);
        expect(missing.stderr).toContain("не существует");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // На win32 chmod не отбирает право читать каталог (только бит записи) — EACCES не возникнет и CLI вернёт 0; кейс только для POSIX.
  test.skipIf(process.platform === "win32")(
    "ошибка выполнения (EACCES): код 2, человекочитаемо",
    async () => {
      if (process.getuid?.() === 0) return; // root читает каталог и без прав
      const dir = await makeMemoryDir("ocm-health-cli-eacces-");
      try {
        await chmod(dir, 0o000);
        for (const mode of ["check", "fix"]) {
          const result = await run(mode, dir);
          expect(result.code).toBe(2);
          expect(result.stderr).toContain("Ошибка выполнения: EACCES");
          expect(result.stderr).not.toContain("    at ");
        }
      } finally {
        await chmod(dir, 0o700);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

const QUARANTINE_RE = /\.corrupt-\d+-\d+-[0-9a-f-]+$/;

describe("reindexMemoryDir", () => {
  // Карантинный суффикс — по паттерну quarantineCorruptFile (src/index.ts:34-42).
  test("изменённое description попадает в индекс и в повторный check", async () => {
    const dir = await makeMemoryDir("ocm-reindex-update-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      const first = await reindexMemoryDir(dir);
      expect(first.content).toContain("- [Логин](login.md) — Как устроен вход");

      await writeMemory(dir, "login.md", "Логин", "Обновлённое описание входа", "project");
      const second = await reindexMemoryDir(dir);
      expect(second.content).toContain("- [Логин](login.md) — Обновлённое описание входа");
      expect(second.content).not.toContain("Как устроен вход");
      expect(second.check.hasProblems).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("строка удалённого файла исчезает из индекса", async () => {
    const dir = await makeMemoryDir("ocm-reindex-deleted-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      await writeMemory(dir, "ghost.md", "Призрак", "Одинокая память", "project");
      await reindexMemoryDir(dir);

      await rm(join(dir, "ghost.md"));
      const result = await reindexMemoryDir(dir);
      expect(result.content).toContain("- [Логин](login.md)");
      expect(result.content).not.toContain("Призрак");
      expect(result.content).not.toContain("ghost.md");
      expect(result.check.hasProblems).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("обрезка по бюджету: 201 память — маркер kept/total в последней строке, непомещённые видны в check", async () => {
    const dir = await makeMemoryDir("ocm-reindex-truncate-");
    try {
      for (let i = 0; i < INDEX_MAX_LINES + 1; i++) {
        await writeMemory(
          dir,
          `m${String(i).padStart(3, "0")}.md`,
          `mem-${i}`,
          `Память номер ${i}`,
          "project",
        );
      }
      const result = await reindexMemoryDir(dir);
      const lines = result.content.trimEnd().split("\n");
      expect(lines).toHaveLength(INDEX_MAX_LINES);
      const marker = parseIndexTruncationMarker(lines.at(-1) ?? "");
      expect(marker).toEqual({ kept: INDEX_MAX_LINES - 1, total: INDEX_MAX_LINES + 1 });
      // Непомещённые памяти остаются без строк индекса — check это показывает, не скрывая.
      expect(result.check.hasProblems).toBe(true);
      expect(result.check.index.missingEntries).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("файлы памяти не изменены (снапшот до/после, кроме MEMORY.md и карантина)", async () => {
    const dir = await makeMemoryDir("ocm-reindex-snapshot-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      const before = await snapshotDir(dir);

      const result = await reindexMemoryDir(dir);
      expect(result.content).toContain("- [Логин](login.md)");

      const after = await snapshotDir(dir);
      const quarantined = [...after.keys()].filter((name) => QUARANTINE_RE.test(name));
      expect(quarantined.length).toBe(1);
      expect(before.has(quarantined[0])).toBe(false);
      for (const [name, content] of before) {
        if (name === MEMORY_INDEX_FILE_NAME || name === "broken.md") continue;
        expect(after.get(name)).toBe(content);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("файл с невалидным frontmatter переименован в *.corrupt-…", async () => {
    const dir = await makeMemoryDir("ocm-reindex-quarantine-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      await writeRaw(dir, "broken.md", "вообще не frontmatter\n");
      const result = await reindexMemoryDir(dir);

      expect(await readdir(dir)).not.toContain("broken.md");
      const names = await readdir(dir);
      const quarantined = names.filter((name) => QUARANTINE_RE.test(name));
      expect(quarantined.length).toBe(1);
      expect(quarantined[0].startsWith("broken.md.corrupt-")).toBe(true);
      expect(result.content).not.toContain("broken.md");

      // Отчёт reindex перечисляет его в блоке карантина (CLI печатает result.check).
      expect(result.check.quarantine).toEqual(quarantined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("несуществующий каталог не создаётся, результат пустой", async () => {
    const dir = join(await makeMemoryDir("ocm-reindex-missing-"), "memory");
    try {
      const result = await reindexMemoryDir(dir);
      expect(result.content).toBe("");
      expect(result.check.issues).toEqual([]);
      expect(result.check.quarantine).toEqual([]);
      expect(result.check.hasProblems).toBe(false);
      expect(await readdir(dirname(dir))).not.toContain(basename(dir));
    } finally {
      await rm(dirname(dir), { recursive: true, force: true });
    }
  });

  test("параллельные reindex и rebuildMemoryIndex сериализованы локом, итог соответствует файлам", async () => {
    const dir = await makeMemoryDir("ocm-reindex-parallel-");
    try {
      await writeMemory(dir, "login.md", "Логин", "Как устроен вход", "project");
      await writeMemory(dir, "notes.md", "Заметки", "Наблюдения за проектом", "project");

      await Promise.all([reindexMemoryDir(dir), rebuildMemoryIndex(dir)]);

      const content = await readFile(join(dir, MEMORY_INDEX_FILE_NAME), "utf8");
      expect(content).toContain("- [Логин](login.md) — Как устроен вход");
      expect(content).toContain("- [Заметки](notes.md) — Наблюдения за проектом");
      const result = await reindexMemoryDir(dir);
      expect(result.check.hasProblems).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
