import type { Dirent } from "node:fs";
import { readdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import { type ParsedFrontmatter, parseFrontmatter, scalarValue } from "./frontmatter";
import {
  formatHook,
  INDEX_MAX_CHARS,
  INDEX_MAX_LINES,
  INDEX_TRUNCATION_MARKER_PREFIX,
  MEMORY_INDEX_FILE_NAME,
  rebuildMemoryIndex,
  staleSuffix,
} from "./index";
import { atomicWriteText, withFileLock } from "./storage";

/**
 * Проверка и починка хранилища памяти (tasks 1.1–1.2 change add-memory-health-skill).
 * checkMemoryDir — чистая проверка по правилам плоского парсера src/frontmatter.ts без
 * изменения файлов; fixMemoryDir — минимальные нормализации: склейка свёрнутых переносов
 * frontmatter (блок «metadata:» с пустым значением не склеивается), возврат *.corrupt-*
 * из карантина после успешной нормализации, достройка/чистка индекса в формате entryLine
 * без пересборки и без бюджетной адмиссии.
 */

/** Карантинный файл по паттерну quarantineCorruptFile (src/index.ts:34-42). */
const QUARANTINE_RE = /\.corrupt-\d+-\d+-[0-9a-f-]+$/;

/** Строка индекса «- [name](file.md) — hook»: файл памяти берётся из скобок ссылки. */
export const ENTRY_LINE_RE = /^- \[[^\]]*\]\(([^)]+)\)/;

/**
 * Разбор маркера обрезки индекса (truncationMarker) и его счётчиков; сам префикс
 * живёт в src/index.ts рядом с формированием маркера — единая точка правды там.
 */
export function parseIndexTruncationMarker(
  line: string,
): { kept: number; total: number } | undefined {
  if (!line.startsWith(INDEX_TRUNCATION_MARKER_PREFIX)) return undefined;
  const match = /kept (\d+) of (\d+)/.exec(line);
  if (!match) return undefined;
  return { kept: Number(match[1]), total: Number(match[2]) };
}

export type FrontmatterIssueKind =
  | "structural"
  | "folded"
  | "missingName"
  | "missingDescription"
  | "invalidType";

export interface FrontmatterIssue {
  file: string;
  kind: FrontmatterIssueKind;
  message: string;
}

export interface IndexBudget {
  lines: number;
  chars: number;
  overLines: boolean;
  overChars: boolean;
}

export interface IndexCheck {
  missingEntries: string[];
  danglingEntries: string[];
  duplicateEntries: string[];
  budget: IndexBudget;
}

export interface CheckResult {
  memoryDir: string;
  issues: FrontmatterIssue[];
  quarantine: string[];
  index: IndexCheck;
  hasProblems: boolean;
}

export interface UnresolvedFile {
  file: string;
  reason: string;
}

export interface FixResult {
  normalized: string[];
  restored: string[];
  indexAdded: string[];
  indexRemoved: string[];
  unfixable: UnresolvedFile[];
}

interface SourceAnalysis {
  structural: string[];
  folds: { index: number; key: string; hasColon: boolean }[];
}

/** Построчный разбор блока frontmatter по правилам parseFrontmatter (src/frontmatter.ts:31-74). */
function analyzeSource(source: string): SourceAnalysis {
  const lines = source.split("\n");
  const structural: string[] = [];
  const folds: { index: number; key: string; hasColon: boolean }[] = [];
  if ((lines[0] ?? "").trim() !== "---") {
    structural.push("первая строка файла не «---»");
    return { structural, folds };
  }
  const closeIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closeIndex === -1) {
    structural.push("нет закрывающего «---»");
    return { structural, folds };
  }
  let metadataOpen = false;
  let lastTopKey: string | undefined;
  for (let index = 1; index < closeIndex; index++) {
    const line = lines[index];
    if (line.trim() === "") continue;
    const indented = line.startsWith(" ") || line.startsWith("\t");
    if (!indented) {
      if (!line.includes(":")) {
        structural.push(`строка «${line.trim()}» не является записью «ключ: значение»`);
        lastTopKey = undefined;
        continue;
      }
      const colonIndex = line.indexOf(":");
      lastTopKey = line.slice(0, colonIndex).trim();
      metadataOpen = lastTopKey === "metadata" && line.slice(colonIndex + 1).trim() === "";
      continue;
    }
    // Строка с отступом вне блока «metadata:» — свёрнутое продолжение предыдущего ключа:
    // парсер его молча отбрасывает (с «:») или бросает (без «:»), поле читается из первой строки.
    if (metadataOpen || lastTopKey === undefined) continue;
    folds.push({ index, key: lastTopKey, hasColon: line.includes(":") });
  }
  return { structural, folds };
}

function analyzeFile(file: string, source: string): FrontmatterIssue[] {
  const issues: FrontmatterIssue[] = [];
  const { structural, folds } = analyzeSource(source);
  for (const reason of structural) {
    issues.push({ file, kind: "structural", message: reason });
  }
  for (const fold of folds) {
    if (!fold.hasColon) continue; // без «:» парсер бросает — причина уже в structural
    issues.push({
      file,
      kind: "folded",
      message: `ключ «${fold.key}» продолжен на строке ${fold.index + 1}; значение должно занимать одну строку`,
    });
  }
  if (structural.length > 0) return issues;
  let parsed: ParsedFrontmatter;
  try {
    parsed = parseFrontmatter(source);
  } catch (error) {
    issues.push({ file, kind: "structural", message: readErrorMessage(error) });
    return issues;
  }
  const name = parsed.name?.trim();
  const description = parsed.description?.trim();
  if (!name) issues.push({ file, kind: "missingName", message: "нет непустого поля name" });
  if (!description) {
    issues.push({ file, kind: "missingDescription", message: "нет непустого поля description" });
  }
  if (parsed.type === undefined) {
    const message =
      parsed.typeRaw === undefined
        ? "нет metadata.type"
        : `metadata.type «${parsed.typeRaw}» вне списка user/feedback/project/reference`;
    issues.push({ file, kind: "invalidType", message });
  }
  return issues;
}

function indexLines(content: string | undefined): string[] {
  if (content === undefined || content === "") return [];
  return content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
}

/** Бюджет индекса по формуле rebuildMemoryIndex (src/index.ts:198-201): строки + «\n» за каждой. */
function indexBudget(content: string | undefined): IndexBudget {
  if (content === undefined || content === "") {
    return { lines: 0, chars: 0, overLines: false, overChars: false };
  }
  const lines = indexLines(content);
  const chars = lines.reduce((sum, line) => sum + line.length, 0) + lines.length;
  return {
    lines: lines.length,
    chars,
    overLines: lines.length > INDEX_MAX_LINES,
    overChars: chars > INDEX_MAX_CHARS,
  };
}

interface MemoryFiles {
  mdFiles: string[];
  quarantine: string[];
}

async function listMemoryFiles(memoryDir: string): Promise<MemoryFiles> {
  let dirents: Dirent[];
  try {
    dirents = await readdir(memoryDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { mdFiles: [], quarantine: [] };
    }
    throw error;
  }
  const mdFiles: string[] = [];
  const quarantine: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    if (QUARANTINE_RE.test(dirent.name)) {
      quarantine.push(dirent.name);
    } else if (dirent.name.endsWith(".md") && dirent.name !== MEMORY_INDEX_FILE_NAME) {
      mdFiles.push(dirent.name);
    }
  }
  return { mdFiles: mdFiles.sort(), quarantine: quarantine.sort() };
}

async function readIndex(memoryDir: string): Promise<string | undefined> {
  try {
    return await readFile(join(memoryDir, MEMORY_INDEX_FILE_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Проверяет каталог памяти по правилам парсера плагина без изменения файлов:
 * проблемы frontmatter каждого *.md (кроме MEMORY.md), карантин *.corrupt-*,
 * расхождения индекса в обе стороны, повторные строки индекса и бюджет 200 строк / 25 000 символов.
 */
export async function checkMemoryDir(memoryDir: string): Promise<CheckResult> {
  const { mdFiles, quarantine } = await listMemoryFiles(memoryDir);
  const issues: FrontmatterIssue[] = [];
  for (const file of mdFiles) {
    let source: string;
    try {
      source = await readFile(join(memoryDir, file), "utf8");
    } catch (error) {
      issues.push({ file, kind: "structural", message: readErrorMessage(error) });
      continue;
    }
    issues.push(...analyzeFile(file, source));
  }

  const indexContent = await readIndex(memoryDir);
  const existing = new Set(mdFiles);
  const indexed = new Set<string>();
  const danglingEntries: string[] = [];
  const duplicateEntries: string[] = [];
  for (const line of indexLines(indexContent)) {
    const match = ENTRY_LINE_RE.exec(line);
    if (!match) continue;
    const file = match[1];
    if (existing.has(file)) {
      if (indexed.has(file) && !duplicateEntries.includes(file)) {
        duplicateEntries.push(file);
      }
      indexed.add(file);
    } else if (!danglingEntries.includes(file)) danglingEntries.push(file);
  }
  const index: IndexCheck = {
    missingEntries: mdFiles.filter((file) => !indexed.has(file)),
    danglingEntries,
    duplicateEntries,
    budget: indexBudget(indexContent),
  };

  const hasProblems =
    issues.length > 0 ||
    quarantine.length > 0 ||
    index.missingEntries.length > 0 ||
    index.danglingEntries.length > 0 ||
    index.duplicateEntries.length > 0 ||
    index.budget.overLines ||
    index.budget.overChars;
  return { memoryDir, issues, quarantine, index, hasProblems };
}

/**
 * Склейка свёрнутых продолжений блока frontmatter в значение предыдущего верхнеуровневого
 * ключа через пробел (design Decision 5): строки с отступом вне блока «metadata:» — и с «:»,
 * и без (обрамляющие кавычки значения-владельца снимаются); вложенная карта «metadata:» и всё тело остаются дословными. Мусорная строка без «:»
 * владельцем не становится — структурно повреждённый блок остаётся дословным (SKILL.md «fix»).
 * undefined — структура не позволяет клеить (нет разделителей «---»).
 */
function glueFrontmatter(source: string): string | undefined {
  const lines = source.split("\n");
  if ((lines[0] ?? "").trim() !== "---") return undefined;
  const closeIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closeIndex === -1) return undefined;
  const block: string[] = [];
  let metadataOpen = false;
  let ownerPosition = -1;
  let ownerHasColon = false;
  let ownerGlued = false;
  for (let index = 1; index < closeIndex; index++) {
    const line = lines[index];
    if (line.trim() === "") {
      block.push(line);
      continue;
    }
    const indented = line.startsWith(" ") || line.startsWith("\t");
    if (!indented) {
      block.push(line);
      ownerPosition = block.length - 1;
      const colonIndex = line.indexOf(":");
      ownerHasColon = colonIndex !== -1;
      ownerGlued = false;
      const key = colonIndex === -1 ? "" : line.slice(0, colonIndex).trim();
      metadataOpen = key === "metadata" && line.slice(colonIndex + 1).trim() === "";
      continue;
    }
    if (!metadataOpen && ownerPosition >= 0 && ownerHasColon) {
      // Кавычки значения-владельца снимаются до первой склейки: иначе продолжение
      // оказалось бы за закрывающей кавычкой, а парсер читает только чисто обрамлённое.
      if (!ownerGlued) block[ownerPosition] = unquoteValue(block[ownerPosition]);
      block[ownerPosition] = `${block[ownerPosition].trimEnd()} ${line.trim()}`;
      ownerGlued = true;
      continue;
    }
    block.push(line);
  }
  return ["---", ...block, "---", ...lines.slice(closeIndex + 1)].join("\n");
}

function unquoteValue(line: string): string {
  const colonIndex = line.indexOf(":");
  const value = line.slice(colonIndex + 1);
  const unquoted = scalarValue(value);
  return unquoted === value ? line : `${line.slice(0, colonIndex + 1)} ${unquoted}`;
}

function parsesOk(source: string): boolean {
  try {
    parseFrontmatter(source);
    return true;
  } catch {
    return false;
  }
}

async function buildEntryLine(
  memoryDir: string,
  file: string,
  now: number,
): Promise<string | undefined> {
  let source: string;
  try {
    source = await readFile(join(memoryDir, file), "utf8");
  } catch {
    return undefined;
  }
  let parsed: ParsedFrontmatter;
  try {
    parsed = parseFrontmatter(source);
  } catch {
    return undefined;
  }
  const name = parsed.name?.trim();
  const description = parsed.description?.trim();
  if (!name || !description) return undefined;
  const mtimeMs = (await stat(join(memoryDir, file))).mtimeMs;
  return `- [${name}](${file}) — ${formatHook(description)}${staleSuffix(parsed.type, now, mtimeMs)}`;
}

function collectUnfixable(after: CheckResult): UnresolvedFile[] {
  const reasons = new Map<string, string[]>();
  for (const issue of after.issues) {
    const list = reasons.get(issue.file) ?? [];
    list.push(issue.message);
    reasons.set(issue.file, list);
  }
  const unfixable = [...reasons].map(([file, list]) => ({ file, reason: list.join("; ") }));
  for (const name of after.quarantine) {
    unfixable.push({
      file: name,
      reason:
        "не возвращён из карантина: frontmatter не нормализуется или целевой *.md уже существует",
    });
  }
  return unfixable.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/**
 * Починивает каталог памяти без потери данных: склейка свёрнутых переносов, возврат
 * *.corrupt-* из карантина переименованием после успешной нормализации, достройка/чистка
 * индекса (недостающие строки entryLine в конец — перед финальным маркером обрезки; висячие и
 * повторные — удаление, порядок остальных сохранён). Ненормализуемые файлы остаются без
 * изменений и перечисляются в unfixable.
 * Весь фикс — под кросс-процессным локом MEMORY.md (тем же, что у memory_save в
 * src/plugin.ts:540): без него параллельная пересборка индекса между readIndex и
 * atomicWriteText затиралась бы фиксом, а два параллельных fix падали бы на rename
 * карантинного файла (ENOENT).
 */
export async function fixMemoryDir(memoryDir: string): Promise<FixResult> {
  // Несуществующий каталог — чистый проект без памятей: ранний выход до лока, иначе
  // withFileLock создал бы каталог памяти (mkdir в src/storage.ts) как побочный эффект fix.
  try {
    await stat(memoryDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { normalized: [], restored: [], indexAdded: [], indexRemoved: [], unfixable: [] };
  }
  return withFileLock(join(memoryDir, MEMORY_INDEX_FILE_NAME), () =>
    fixMemoryDirUnlocked(memoryDir),
  );
}

export interface ReindexResult {
  /** Собранный текст индекса (какой был записан в MEMORY.md, включая маркер обрезки). */
  content: string;
  /** Итог повторной проверки после пересборки. */
  check: CheckResult;
}

/**
 * Пересборка индекса MEMORY.md по правилам плагина (task 1.1 change add-memory-inventory-skill):
 * та же пересборка, что у каждого memory_save, без изменения файлов памяти — кроме файла
 * с невалидным frontmatter, который уходит в карантин *.corrupt-*. Файлы памяти не трогаются.
 */
export async function reindexMemoryDir(memoryDir: string): Promise<ReindexResult> {
  // Несуществующий каталог — чистый проект без памятей: ранний выход до лока, иначе
  // withFileLock создал бы каталог памяти (mkdir в src/storage.ts) как побочный эффект reindex.
  try {
    await stat(memoryDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { content: "", check: await checkMemoryDir(memoryDir) };
  }
  return withFileLock(join(memoryDir, MEMORY_INDEX_FILE_NAME), async () => {
    const content = await rebuildMemoryIndex(memoryDir);
    return { content, check: await checkMemoryDir(memoryDir) };
  });
}

async function fixMemoryDirUnlocked(memoryDir: string): Promise<FixResult> {
  const { mdFiles, quarantine } = await listMemoryFiles(memoryDir);
  const restored: string[] = [];
  const normalized: string[] = [];
  const files = new Set(mdFiles);

  for (const name of quarantine) {
    const match = /^(.+\.md)\.corrupt-/.exec(name);
    if (!match || files.has(match[1])) continue; // не перезаписываем существующий *.md
    const base = match[1];
    let source: string;
    try {
      source = await readFile(join(memoryDir, name), "utf8");
    } catch {
      continue;
    }
    const glued = glueFrontmatter(source);
    if (glued === undefined || !parsesOk(glued)) continue;
    // Сначала запись, затем rename: упавшая запись оставляет файл в карантине (следующий fix
    // повторит), а не *.md с несклеенным frontmatter, который пересборка снова карантирует.
    if (glued !== source) {
      await atomicWriteText(join(memoryDir, name), glued);
      normalized.push(base);
    }
    await rename(join(memoryDir, name), join(memoryDir, base));
    restored.push(base);
    files.add(base);
  }

  for (const file of mdFiles) {
    let source: string;
    try {
      source = await readFile(join(memoryDir, file), "utf8");
    } catch {
      continue;
    }
    const glued = glueFrontmatter(source);
    if (glued === undefined || glued === source || !parsesOk(glued)) continue;
    await atomicWriteText(join(memoryDir, file), glued);
    normalized.push(file);
  }

  const now = Date.now();
  const indexContent = await readIndex(memoryDir);
  const kept: string[] = [];
  const indexed = new Set<string>();
  const indexRemoved: string[] = [];
  for (const line of indexLines(indexContent)) {
    const match = ENTRY_LINE_RE.exec(line);
    if (!match) {
      kept.push(line);
      continue;
    }
    const file = match[1];
    if (files.has(file)) {
      if (indexed.has(file)) continue; // повторная строка того же файла — удаляется
      indexed.add(file);
      kept.push(line);
    } else if (!indexRemoved.includes(file)) {
      indexRemoved.push(file);
    }
  }
  const appended: string[] = [];
  const indexAdded: string[] = [];
  for (const file of [...files].filter((name) => !indexed.has(name)).sort()) {
    const entry = await buildEntryLine(memoryDir, file, now);
    if (entry === undefined) continue;
    appended.push(entry);
    indexAdded.push(file);
  }
  // Маркер обрезки остаётся последней строкой индекса (как в src/index.ts): недостающие
  // строки встают перед ним.
  const last = kept.at(-1);
  const lines = last?.startsWith(INDEX_TRUNCATION_MARKER_PREFIX)
    ? [...kept.slice(0, -1), ...appended, last]
    : [...kept, ...appended];
  const newContent = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  if (newContent !== (indexContent ?? "") && (indexContent !== undefined || newContent !== "")) {
    await atomicWriteText(join(memoryDir, MEMORY_INDEX_FILE_NAME), newContent);
  }

  // Отчёт о неисправленном — состояние каталога после починки; превышение бюджета не входит:
  // fix без бюджетной адмиссии, его снимает пересборка после следующего memory_save.
  const after = await checkMemoryDir(memoryDir);
  return {
    normalized: normalized.sort(),
    restored: restored.sort(),
    indexAdded,
    indexRemoved,
    unfixable: collectUnfixable(after),
  };
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
