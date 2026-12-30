/**
 * Гейт прямой записи MEMORY.md тулами хоста write|edit (change add-memory-index-guard):
 * порт проверок скриптового гейта по итоговому содержимому (design D2) в порядке
 * design D3. createIndexGuardHook(storageRoot) — фабрика колбэка для tool-хука
 * "execute.before" (региструется в setup, src/plugin.ts): resolve = allow,
 * reject(new Error(подсказка по-русски)) = deny (design D4).
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { parseFrontmatter } from "./frontmatter";
import {
  contentLength,
  INDEX_MAX_CHARS,
  INDEX_MAX_LINES,
  INDEX_TRUNCATION_MARKER_PREFIX,
  MEMORY_INDEX_FILE_NAME,
} from "./index";
import { errorText, logMemory } from "./log";
import { redactCredentials } from "./redaction";

/** Событие tool-хука "execute.before" — структурная форма хоста, без SDK-типов. */
interface IndexGuardEvent {
  tool: string;
  input: unknown;
}

/** Разобранная строка-указатель «- [Title](file.md) — hook» (em-dash, как entryLine). */
interface PointerLine {
  line: string;
  file: string;
}

/** Каталог тел каталога памяти: имена *.md-файлов (кроме индекса) и значения name: из frontmatter. */
interface BodyIndex {
  files: Set<string>;
  names: Set<string>;
}

const POINTER_LINE_PATTERN = /^- \[([^[\]]+)\]\(([^)]+\.md)\) — (.+)$/;
const WIKI_LINK_PATTERN = /\[\[([^[\]]+)\]\]/g;

/**
 * Фабрика tool-хука "execute.before": гейтит только прямую запись MEMORY.md внутри
 * корня хранилища resolveMemoryRoot() (spec/design D3). Вся логика — в try/catch
 * (fail-open, design D5); reject с подсказкой — строго после catch.
 */
export function createIndexGuardHook(
  storageRoot: string,
): (event: IndexGuardEvent) => Promise<void> {
  return async (event) => {
    let rejection: string | undefined;
    try {
      rejection = await evaluateIndexWrite(storageRoot, event);
    } catch (error) {
      // Fail-open (design D5): внутренняя ошибка разрешает запись и уходит в лог.
      logMemory(
        `guard: гейт индекса пропустил запись ${targetLabel(event)} — fail-open: ${errorText(error)}`,
      );
    }
    // Deny — только здесь: reject изнутри fail-open-catch превратил бы deny в allow.
    if (rejection !== undefined) throw new Error(rejection);
  };
}

/**
 * Порядок design D3: канонизация realpath корня и цели → скоуп (только write|edit,
 * только basename MEMORY.md, цель внутри корня) → итоговое содержимое (write content /
 * edit чтение диска + замена) → проверки rejectionReason. undefined — гейт не применяется
 * или запись валидна.
 */
async function evaluateIndexWrite(
  storageRoot: string,
  event: IndexGuardEvent,
): Promise<string | undefined> {
  if (event.tool !== "write" && event.tool !== "edit") return undefined;
  const input = inputRecord(event.input);
  if (input === undefined) return undefined;
  const rawPath = input.path;
  if (typeof rawPath !== "string" || rawPath.length === 0) return undefined;
  // Канонизация на каждый вызов: realpath ближайшего существующего предка гасит «/var» vs
  // «/private/var», симлинк на корень и отсутствие каталога до первого memory_save;
  // ENOTDIR (storageRoot заменён файлом) уходит в общий catch фабрики (fail-open).
  const root = await canonicalRootPath(storageRoot);
  const target = await canonicalTargetPath(rawPath);
  if (basename(target) !== MEMORY_INDEX_FILE_NAME) return undefined;
  if (!isInsideRoot(root, target)) return undefined;
  const content = await finalContent(rawPath, event.tool, input);
  if (content === undefined) return undefined; // edit к диску не применим — тул упадёт сам (D2)
  // Каталог тел — каталог самого индекса: тела лежат в одном каталоге с ним (подсказки
  // ниже), поэтому MEMORY.md чужого проекта хранилища проверяется по своим телам.
  return rejectionReason(content, dirname(target));
}

/**
 * Проверки итогового содержимого в порядке design D3: лимиты → формат строк-указателей →
 * «/» в ссылке → тело существует → дубли → висячие [[name]] по name: тел bodiesDir.
 * Каталог тел читается только после чистых проверок: его сбой не может проглотить deny.
 */
async function rejectionReason(content: string, bodiesDir: string): Promise<string | undefined> {
  // Лимит строк — по строкам-записям (candidateLines), как считает rebuildMemoryIndex
  // (src/index.ts:176,183) и оригинальный гейт (MAX_ENTRIES): заголовки/пустые строки/
  // маркер усечения счёт не раздувают.
  const candidates = candidateLines(content);
  if (candidates.length > INDEX_MAX_LINES) {
    return `Индекс превысит лимит ${INDEX_MAX_LINES} строк-записей (сейчас ${candidates.length}): ужми индекс — одна строка-указатель на память, подробности в теле памяти.`;
  }
  // Лимит символов — по строкам-записям (contentLength), как бюджетная адмиссия
  // rebuildMemoryIndex (src/index.ts:176): заголовок и маркер не съедают бюджет,
  // метрика совпадает с записью через memory_save (design D8.1).
  const chars = contentLength(candidates);
  if (chars > INDEX_MAX_CHARS) {
    return `Индекс превысит лимит ${INDEX_MAX_CHARS} символов (сейчас ${chars}): ужми индекс — подробности в телах памяти, не в указателях.`;
  }
  const entries: PointerLine[] = [];
  for (const line of candidates) {
    const entry = parsePointerLine(line);
    if (entry === undefined) {
      // Креды из строки в подсказку не утекают — как formatHook (src/index.ts:143).
      return `Строка «${redactCredentials(line)}» не по формату «- [Title](file.md) — hook» (em-dash между ссылкой и хуком): исправь формат строки индекса.`;
    }
    entries.push(entry);
  }
  for (const entry of entries) {
    if (entry.file.includes("/")) {
      return `Ссылка «${entry.file}» содержит слэш «/»: тела памяти лежат в одном каталоге с индексом — ссылайся просто на <name>.md.`;
    }
  }
  const bodies = await collectBodyIndex(bodiesDir);
  for (const entry of entries) {
    if (!bodies.files.has(entry.file)) {
      return `Тела ${entry.file} ещё нет: сначала создай тело памяти (memory_save или файл <name>.md с frontmatter), потом строку индекса.`;
    }
  }
  // Дубль — любая повторная ссылка на то же тело, включая дословный повтор строки (spec:
  // «повторную ссылку на одно и то же тело»; оригинальный гейт браковал повтор target).
  const seenFiles = new Set<string>();
  for (const entry of entries) {
    if (seenFiles.has(entry.file)) {
      return `Дублирующаяся ссылка на ${entry.file}: у каждого тела одна строка индекса — убери повтор.`;
    }
    seenFiles.add(entry.file);
  }
  for (const entry of entries) {
    for (const link of wikiLinks(entry.line)) {
      if (!bodies.names.has(link)) {
        return `Висячая ссылка [[${link}]]: в каталоге нет тела с name: ${link} — сначала создай его, потом ссылайся.`;
      }
    }
  }
  return undefined;
}

/** Строки итогового содержимого без пустого хвоста после финального «\n». */
function contentLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Строки-кандидаты в указатели: все непустые не-заголовочные строки, как в оригинальном
 * гейте (entry_lines guard.py), кроме маркера усечения — единственной легитимной
 * не-указательной строки, которую пишет сам rebuildMemoryIndex.
 */
function candidateLines(content: string): string[] {
  return contentLines(content).filter(
    (line) =>
      line.trim().length > 0 &&
      !line.startsWith("#") &&
      !line.startsWith(INDEX_TRUNCATION_MARKER_PREFIX),
  );
}

function parsePointerLine(line: string): PointerLine | undefined {
  const match = POINTER_LINE_PATTERN.exec(line);
  if (match === null) return undefined;
  return { line, file: match[2] };
}

/** [[name]]-ссылки в тексте строки-указателя (хуки ссылаются на связанные памяти). */
function wikiLinks(line: string): string[] {
  return Array.from(line.matchAll(WIKI_LINK_PATTERN), (match) => match[1]);
}

/**
 * Каталог тел: readdir *.md (кроме MEMORY.md) + name: из frontmatter. Повреждённое или
 * неполное тело не даёт name (rebuildIndex его пропускает) — здесь оно просто не попадает
 * в names, без падения сбора. Нет каталога (ENOENT) — пустой каталог.
 */
async function collectBodyIndex(dir: string): Promise<BodyIndex> {
  let files: Dirent[];
  try {
    files = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { files: new Set(), names: new Set() };
    }
    throw error;
  }
  const bodies: BodyIndex = { files: new Set(), names: new Set() };
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".md") || file.name === MEMORY_INDEX_FILE_NAME) {
      continue;
    }
    bodies.files.add(file.name);
    try {
      const name = parseFrontmatter(await readFile(join(dir, file.name), "utf8")).name?.trim();
      if (name !== undefined && name.length > 0) bodies.names.add(name);
    } catch {
      // Повреждённое/неполное тело не даёт name — пропускаем, как rebuildIndex.
    }
  }
  return bodies;
}

/**
 * Итоговое содержимое операции (design D2): write — content (не строка — внутренняя
 * ошибка в общий catch фабрики); edit — чтение файла с диска + замена. undefined —
 * oldString не найден или встречается несколько раз без replaceAll, либо файла нет
 * (ENOENT): штатно упадёт сам тул, это не ошибка гейта.
 */
async function finalContent(
  rawPath: string,
  tool: string,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  if (tool === "write") {
    const content = input.content;
    if (typeof content !== "string") {
      throw new Error(`гейт индекса: в write по ${rawPath} нет строкового content`);
    }
    return content;
  }
  let source: string;
  try {
    source = await readFile(rawPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const oldString = input.oldString;
  const newString = input.newString;
  if (typeof oldString !== "string" || typeof newString !== "string") {
    throw new Error(`гейт индекса: в edit по ${rawPath} нет строковых oldString/newString`);
  }
  return applyEdit(source, oldString, newString, input.replaceAll === true);
}

/** Замена литералом (без $-паттернов replacement-строк). undefined — allow по D2. */
function applyEdit(
  source: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string | undefined {
  const first = source.indexOf(oldString);
  if (first === -1) return undefined;
  if (!replaceAll) {
    if (source.indexOf(oldString, first + oldString.length) !== -1) return undefined;
    return `${source.slice(0, first)}${newString}${source.slice(first + oldString.length)}`;
  }
  return source.split(oldString).join(newString);
}

/**
 * Цель по realpath: несуществующий файл (ENOENT — write создаёт MEMORY.md, равно как и
 * весь каталог до первого memory_save) канонизируется по ближайшему существующему предку
 * + basename, так что симлинк в цепочке родителя всё равно гасится; остальные ошибки
 * (ENOTDIR при memoryDir-файле) пробрасываются в общий catch.
 */
async function canonicalTargetPath(rawPath: string): Promise<string> {
  try {
    return await realpath(rawPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(await canonicalRootPath(dirname(rawPath)), basename(rawPath));
  }
}

/**
 * Канонизация пути, которого может ещё не быть: realpath ближайшего существующего предка
 * плюс дословный хвост несуществующих сегментов. До первого memory_save каталога проекта
 * ещё нет (mkdir — только в atomicWriteText), прямой realpath дал бы ENOENT и гейт молча
 * fail-open'ил бы каждую запись. Ошибки кроме ENOENT пробрасываются в общий catch фабрики.
 */
async function canonicalRootPath(path: string): Promise<string> {
  const tail: string[] = [];
  let current = path;
  while (true) {
    try {
      return join(await realpath(current), ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      tail.unshift(basename(current));
      current = dirname(current);
    }
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function inputRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

function targetLabel(event: IndexGuardEvent): string {
  const input = inputRecord(event.input);
  const path = input === undefined ? undefined : input.path;
  return typeof path === "string" && path.length > 0 ? path : "(путь недоступен)";
}

// ============================================================
// Сноска (design D8.2 + D5)
// ============================================================
// CRLF-отклонение: edit хоста подстраивает переносы строк под доминирующий стиль файла
// (вплоть до LF→CRLF), а проверка читает диск как есть — строка с «\r» на хвосте не
// совпадёт с шаблоном формата и даст редкое ложное отклонение; осознанный trade-off.
// Fail-open-инвариант: вычисление — в try/catch, возвращающем причину отказа |
// undefined; throw с подсказкой — строго после catch: reject изнутри catch означал бы
// deny, проглоченный fail-open-веткой. Любая внутренняя ошибка — logMemory + resolve.
