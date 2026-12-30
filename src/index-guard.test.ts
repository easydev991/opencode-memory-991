import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serializeFrontmatter } from "./frontmatter";
import { INDEX_MAX_CHARS, INDEX_MAX_LINES, INDEX_TRUNCATION_MARKER_PREFIX } from "./index";
import { createIndexGuardHook } from "./index-guard";

// Красные тесты чистой логики гейта прямой записи индекса (tasks 1.1, change
// add-memory-index-guard). Контракт фабрики для задачи 2.1: createIndexGuardHook(storageRoot)
// возвращает хук (event: { tool, input }) => Promise<void>, где resolve = allow, а
// reject(new Error(подсказка по-русски)) = deny. Проверки — по итоговому содержимому, в
// порядке (design Decision 3): лимиты (INDEX_MAX_LINES/INDEX_MAX_CHARS) → формат строки
// `- [Title](file.md) — hook` (em-dash, как entryLine) → «/» в ссылке → тело существует →
// дубли → висячие [[name]] против name: из frontmatter *.md-тел каталога. write принимает
// {path, content}, edit — {path, oldString, newString, replaceAll?} с чтением файла с диска.

const DIR_PREFIX = "opencode-memory-991-guard-";

async function makeMemoryDir(): Promise<string> {
  // Некканонизированный mkdtemp-путь: на macOS это /var/folders/… против /private/var/…
  return mkdtemp(join(tmpdir(), DIR_PREFIX));
}

/** Тело памяти с валидным frontmatter, name совпадает с именем файла. */
async function writeBody(dir: string, name: string): Promise<void> {
  await writeFile(
    join(dir, `${name}.md`),
    serializeFrontmatter({ name, description: `Хук ${name}`, type: "project" }, `Тело ${name}.\n`),
    "utf8",
  );
}

const indexLine = (name: string, hook: string): string => `- [${name}](${name}.md) — ${hook}`;

function writeEvent(path: string, content: string): { tool: string; input: unknown } {
  return { tool: "write", input: { path, content } };
}

function editEvent(
  path: string,
  oldString: string,
  newString: string,
  replaceAll?: boolean,
): { tool: string; input: unknown } {
  return {
    tool: "edit",
    input: { path, oldString, newString, ...(replaceAll === undefined ? {} : { replaceAll }) },
  };
}

/** Deny-ветка контракта: хук отклоняется именно Error'ом — возвращаем подсказку. */
async function denyHint(call: Promise<void>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw new Error(`гейт отклонил запись значением, не являющимся Error: ${String(error)}`);
  }
  throw new Error("ожидался reject гейта (deny), получен resolve (allow)");
}

describe("index-guard: write проверяет итоговое содержимое", () => {
  test("битая строка (дефис вместо em-dash) → reject с подсказкой", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const path = join(dir, "MEMORY.md");
      const hint = await denyHint(
        hook(writeEvent(path, "- [login-flow](login-flow.md) - как устроен логин\n")),
      );
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deny-подсказка по бракованной строке не ретранслирует секрет из неё", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(
          writeEvent(join(dir, "MEMORY.md"), "- [login-flow](login-flow.md) - password: hunter2\n"),
        ),
      );
      expect(hint).toMatch(/формат/i);
      expect(hint).toContain("[REDACTED:");
      expect(hint).not.toContain("hunter2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("валидный индекс: тела существуют, [[name]] совпадают с name: frontmatter → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeBody(dir, "main");
      const hook = createIndexGuardHook(dir);
      const content = `${[
        indexLine("login-flow", "Как устроен логин"),
        indexLine("main", "Точка входа; см. [[login-flow]] и [[main]]"),
      ].join("\n")}\n`;
      expect(await hook(writeEvent(join(dir, "MEMORY.md"), content))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("проза вместо строки-указателя → reject (проверяются все непустые не-заголовочные строки)", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(hook(writeEvent(join(dir, "MEMORY.md"), "заметка на память\n")));
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("заголовок, пустая строка и маркер усечения не бракуются как не-указатели → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "main");
      const hook = createIndexGuardHook(dir);
      const content = `${[
        "# Память",
        "",
        indexLine("main", "Точка входа"),
        `${INDEX_TRUNCATION_MARKER_PREFIX}1 of 3 memories (limit 200 lines / 25000 chars).`,
      ].join("\n")}\n`;
      expect(await hook(writeEvent(join(dir, "MEMORY.md"), content))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("дублирующаяся ссылка на одно тело → reject с подсказкой", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "dup");
      const hook = createIndexGuardHook(dir);
      const content = `${[indexLine("dup", "первая"), "- [копия](dup.md) — вторая"].join("\n")}\n`;
      const hint = await denyHint(hook(writeEvent(join(dir, "MEMORY.md"), content)));
      expect(hint).toMatch(/дубл/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("дословный повтор строки-указателя → reject как дубль", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "dup");
      const hook = createIndexGuardHook(dir);
      const content = `${[indexLine("dup", "первая"), indexLine("dup", "первая")].join("\n")}\n`;
      const hint = await denyHint(hook(writeEvent(join(dir, "MEMORY.md"), content)));
      expect(hint).toMatch(/дубл/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("висячая [[name]]: тело-файл есть, name: в его frontmatter нет → reject", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "main");
      await writeFile(
        join(dir, "orphan.md"),
        "---\ndescription: без имени\n---\n\nТело без name.\n",
        "utf8",
      );
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(writeEvent(join(dir, "MEMORY.md"), `${indexLine("main", "см. [[orphan]]")}\n`)),
      );
      expect(hint).toMatch(/висяч/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ссылка с «/» в пути файла → reject с подсказкой", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(writeEvent(join(dir, "MEMORY.md"), "- [sub](sub/entry.md) — вложенный путь\n")),
      );
      expect(hint).toMatch(/слэш/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ссылка на несуществующее тело → reject с подсказкой создать тело", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(writeEvent(join(dir, "MEMORY.md"), `${indexLine("missing", "хвост")}\n`)),
      );
      // missing.md не создан: reject именно проверкой существования тела (design D3).
      expect(hint).toMatch(/ещё нет/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`заголовки, пустые строки и маркер не раздувают лимит: ${INDEX_MAX_LINES} записей + служебные строки → allow`, async () => {
    const dir = await makeMemoryDir();
    try {
      const names = Array.from(
        { length: INDEX_MAX_LINES },
        (_, i) => `n${String(i).padStart(3, "0")}`,
      );
      for (const name of names) await writeBody(dir, name);
      const hook = createIndexGuardHook(dir);
      // Сырых строк больше лимита, но строк-записей ровно INDEX_MAX_LINES — как в индексе,
      // который выпишет сам rebuildMemoryIndex (лимит считается по записям, src/index.ts:183).
      const content = `${[
        "# Память",
        "",
        ...names.map((name) => indexLine(name, `хук ${name}`)),
        `${INDEX_TRUNCATION_MARKER_PREFIX}200 of 200 memories (limit 200 lines / 25000 chars).`,
        "",
      ].join("\n")}\n`;
      expect((content.match(/\n/g) ?? []).length).toBeGreaterThan(INDEX_MAX_LINES);
      expect(await hook(writeEvent(join(dir, "MEMORY.md"), content))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`строка №${INDEX_MAX_LINES + 1} сверх лимита → reject с подсказкой (лимит проверяется первым)`, async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const lines = Array.from({ length: INDEX_MAX_LINES + 1 }, (_, i) =>
        indexLine(`n${String(i).padStart(3, "0")}`, `хук ${i}`),
      );
      const hint = await denyHint(
        hook(writeEvent(join(dir, "MEMORY.md"), `${lines.join("\n")}\n`)),
      );
      // Тела не созданы: reject именно по лимиту — он первый в порядке проверок.
      expect(hint).toMatch(/ужми|лимит/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`${INDEX_MAX_LINES} строк в лимите (тела существуют) → allow`, async () => {
    const dir = await makeMemoryDir();
    try {
      const names = Array.from(
        { length: INDEX_MAX_LINES },
        (_, i) => `n${String(i).padStart(3, "0")}`,
      );
      for (const name of names) await writeBody(dir, name);
      const hook = createIndexGuardHook(dir);
      const content = `${names.map((name) => indexLine(name, `хук ${name}`)).join("\n")}\n`;
      expect(await hook(writeEvent(join(dir, "MEMORY.md"), content))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`итог свыше ${INDEX_MAX_CHARS} символов → reject с подсказкой`, async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const content = `- [big](big.md) — ${"х".repeat(INDEX_MAX_CHARS)}\n`;
      const hint = await denyHint(hook(writeEvent(join(dir, "MEMORY.md"), content)));
      // Тело big.md не создано: reject именно по лимиту символов.
      expect(hint).toMatch(/ужми|лимит/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("index-guard: edit проверяет итог после замены", () => {
  const VALID = "- [login-flow](login-flow.md) — как устроен логин";
  const BROKEN = "- [login-flow](login-flow.md) - как устроен логин";

  test("oldString найден ровно один раз: битый итог замены → reject", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeFile(join(dir, "MEMORY.md"), `${VALID}\n`, "utf8");
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(hook(editEvent(join(dir, "MEMORY.md"), VALID, BROKEN)));
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("oldString найден ровно один раз: валидный итог → allow (проверяется итог, не диск)", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeFile(join(dir, "MEMORY.md"), `${BROKEN}\n`, "utf8");
      const hook = createIndexGuardHook(dir);
      expect(await hook(editEvent(join(dir, "MEMORY.md"), BROKEN, VALID))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("oldString не найден на диске → allow (упадёт сам тул)", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeFile(join(dir, "MEMORY.md"), `${VALID}\n`, "utf8");
      const hook = createIndexGuardHook(dir);
      expect(
        await hook(editEvent(join(dir, "MEMORY.md"), "нет такого текста", BROKEN)),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("несколько вхождений без replaceAll → allow (упадёт сам тул)", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeFile(join(dir, "MEMORY.md"), `${VALID}\n${VALID}\n`, "utf8");
      const hook = createIndexGuardHook(dir);
      expect(await hook(editEvent(join(dir, "MEMORY.md"), VALID, BROKEN))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("replaceAll чинит все вхождения → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "a");
      await writeBody(dir, "b");
      await writeFile(
        join(dir, "MEMORY.md"),
        "- [a](a.md) - битый хвост\n- [b](b.md) - битый хвост\n",
        "utf8",
      );
      const hook = createIndexGuardHook(dir);
      // Замена только первого вхождения оставила бы битую строку и дала бы reject.
      expect(
        await hook(editEvent(join(dir, "MEMORY.md"), " - битый хвост", " — хвост", true)),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("replaceAll чинит формат обеих строк, но итог — две ссылки на одно тело → reject (дубль)", async () => {
    const dir = await makeMemoryDir();
    try {
      await writeBody(dir, "login-flow");
      await writeFile(join(dir, "MEMORY.md"), `${BROKEN}\n${BROKEN}\n`, "utf8");
      const hook = createIndexGuardHook(dir);
      // Reject именно по дублю (не по формату): все вхождения заменены, но повторная
      // ссылка на то же тело бракуется и при дословном совпадении строк.
      const hint = await denyHint(hook(editEvent(join(dir, "MEMORY.md"), BROKEN, VALID, true)));
      expect(hint).toMatch(/дубл/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("edit: MEMORY.md отсутствует на диске (ENOENT) → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      expect(await hook(editEvent(join(dir, "MEMORY.md"), VALID, BROKEN))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("index-guard: когда гейт применяется", () => {
  test("путь вне корня хранилища → allow", async () => {
    const dir = await makeMemoryDir();
    const other = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      expect(
        await hook(writeEvent(join(other, "MEMORY.md"), "произвольный текст\n")),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  test("MEMORY.md чужого проекта внутри корня хранилища → гейтится (spec: скоуп — корень хранилища)", async () => {
    const root = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(root);
      const foreign = join(root, "projects", "other-hash", "memory");
      const hint = await denyHint(
        hook(writeEvent(join(foreign, "MEMORY.md"), "- [x](x.md) - битая строка\n")),
      );
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("запись тела <name>.md (basename не MEMORY.md) → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      expect(
        await hook(writeEvent(join(dir, "notes.md"), "произвольный текст без формата\n")),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("другой тул (не write/edit) → allow", async () => {
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      expect(
        await hook({ tool: "bash", input: { command: "echo сломано > MEMORY.md" } }),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("неканонический memoryDir («/var/…» против «/private/var/…»): гейт применяется", async () => {
    // На macOS mkdtemp возвращает /var/folders/…, а realpath того же каталога —
    // /private/var/folders/…; расхождение гасится канонизацией в самом гейте,
    // поэтому здесь dir не realpath-ится (design Decision 3).
    const dir = await makeMemoryDir();
    try {
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(writeEvent(join(dir, "MEMORY.md"), "- [x](x.md) - битая строка\n")),
      );
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("запись через symlink внутрь root на сам root: гейт применяется", async () => {
    const dir = await makeMemoryDir();
    try {
      await symlink(dir, join(dir, "link"), "dir");
      const hook = createIndexGuardHook(dir);
      const hint = await denyHint(
        hook(writeEvent(join(dir, "link", "MEMORY.md"), "- [x](x.md) - битая строка\n")),
      );
      expect(hint).toMatch(/формат/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("свежий проект: каталога памяти ещё нет — гейт применяется (не fail-open)", async () => {
    const parent = await makeMemoryDir();
    // mkdir делает только atomicWriteText при первом memory_save: до него каталога нет.
    const dir = join(parent, "projects", "slug-hash", "memory");
    try {
      const hook = createIndexGuardHook(dir);
      const path = join(dir, "MEMORY.md");
      const hint = await denyHint(hook(writeEvent(path, "заметка на память\n")));
      expect(hint).toMatch(/формат/i);
      // Пустой индекс валиден: без строк-кандидатов проверкам нечего браковать.
      expect(await hook(writeEvent(path, ""))).toBeUndefined();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
