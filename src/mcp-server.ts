#!/usr/bin/env bun
import { isAbsolute } from "node:path";
import { logMemory } from "./log";
import { InvalidRequestError, isRecord, type McpHandlers, startMcpStdio } from "./mcp-transport";
import { canonicalizePath, resolveProjectCanonical, resolveProjectMemoryDir } from "./paths";
import { createMemoryListTool, createMemorySaveTool, type MemoryTool } from "./plugin";

// MCP-сервер тулов памяти (task 4.3, design D2–D4): склеивает транспорт
// (./mcp-transport) с фабриками plugin-тулов без session — логика памяти не
// дублируется (D2), код CHILD_SESSION в этом транспорте недостижим. Маппинг Result
// → tools/call content (D3): output сериализуется в JSON-текст — хост без
// outputSchema парсит его в объект для модели; isError не выставляется, ошибки
// тулов — данные, JSON-RPC error остаётся протокольным. Резолв каталога (D4):
// env MEMORY_PROJECT_DIR — готовый canonical-путь проекта; без env canonical
// ищется от cwd, как у плагина (ближайший .git/.hg, связанный worktree → главный
// worktree), формат хранилища тот же, что у плагина; стартовая диагностика —
// logServerMemoryDirResolution. Stdio-цикл — только под import.meta.main, чтобы
// импорт модуля тестами не открывал stdin.

/** Env-оверрайд canonical-пути проекта (design D4); стиль константы — как NATIVE_TOOLS_ENV. */
export const MEMORY_PROJECT_DIR_ENV = "MEMORY_PROJECT_DIR";

/**
 * Каталог памяти сервера: env-значение трактуется как canonical-путь проекта и имеет
 * приоритет над cwd (пустая строка считается отсутствующей, как в paths.ts); значение
 * идёт в resolveProjectMemoryDir — тот же <slug>-<hash16>/memory, что у плагина,
 * хранилище общее (design D4). Параметры — шов тестов (как resolveMemoryRoot в paths.ts).
 */
export function resolveServerMemoryDir(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  // Предвычисленный canonical (main считает его один раз на старт); без него —
  // обычный подъём по маркерам, как раньше.
  canonical?: string,
): string {
  const raw = env[MEMORY_PROJECT_DIR_ENV];
  // env — готовый canonical-путь проекта (пустая строка считается отсутствующей,
  // как в paths.ts); без env canonical ищется от cwd, как у плагина: ближайший
  // .git/.hg, связанный worktree → главный, иначе хранилище cwd-подкаталога
  // осиротеет относительно снапшот-инжекта плагина.
  const resolved = raw ? canonicalizePath(raw) : (canonical ?? resolveProjectCanonical(cwd));
  return resolveProjectMemoryDir(resolved, env);
}

/**
 * Стартовая диагностика резолва до resolveServerMemoryDir (D4): незаданный env — уже не
 * тихая потеря, сервер сам находит canonical проекта от cwd; предупреждение остаётся
 * только для неабсолютного значения (тильда в JSON-конфиге не разворачивается) — тогда
 * hash16 не совпадёт с каталогом плагина, а memory_save ответит ok:true. Canonical
 * приходит предвычисленным (один вызов resolveProjectCanonical на старт, из main).
 */
export function logServerMemoryDirResolution(
  configured: string,
  cwd: string,
  canonical?: string,
): void {
  if (!configured) {
    const resolved = canonical ?? resolveProjectCanonical(cwd);
    logMemory(
      `mcp: ${MEMORY_PROJECT_DIR_ENV} не задан — canonical проекта рассчитан от cwd (${cwd} → ${resolved})`,
    );
  } else if (!isAbsolute(configured)) {
    logMemory(
      `mcp: ${MEMORY_PROJECT_DIR_ENV} не абсолютный путь (${configured}) — хранилище не совпадёт с плагином`,
    );
  }
}

/** Хендлеры tools/list и tools/call поверх фабрик plugin-тулов (D2/D3). */
export function createMcpHandlers(memoryDir: string): McpHandlers {
  const tools: MemoryTool[] = [createMemorySaveTool(memoryDir), createMemoryListTool(memoryDir)];
  return {
    listTools: () => ({
      // Голые имена (namespace-префикс <сервер>_ добавляет хост); outputSchema/options
      // plugin-тулов в дескриптор не попадают (D3).
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.input,
      })),
    }),
    callTool: async (params) => {
      const call = isRecord(params) ? params : {};
      const name = typeof call.name === "string" ? call.name : "";
      const tool = tools.find((entry) => entry.name === name);
      if (tool === undefined) {
        // Некорректный запрос клиента (JSON-RPC -32602), а не внутренний сбой
        // (-32603): хост вызывает только тула из tools/list, но имя вне списка —
        // ошибка параметров запроса.
        throw new InvalidRequestError(`неизвестный тул: ${JSON.stringify(call.name)}`);
      }
      const args = isRecord(call.arguments) ? call.arguments : {};
      // session-домена нет в MCP-процессе: execute пропускает гейт CHILD_SESSION (D2).
      const result = await tool.execute(args, { sessionID: "mcp" });
      return { content: [{ type: "text", text: JSON.stringify(result.output) }] };
    },
  };
}

if (import.meta.main) {
  // Canonical считается один раз на старт и шарится в диагностику и резолв:
  // иначе обе точки независимо ходят по маркерам и рискуют разъехаться.
  const cwd = process.cwd();
  const canonical = resolveProjectCanonical(cwd);
  // Диагностика до резолва: незаданный env — информационная строка (canonical ищется
  // от cwd спавна), предупреждение — только неабсолютный env.
  logServerMemoryDirResolution(process.env[MEMORY_PROJECT_DIR_ENV] || "", cwd, canonical);
  const memoryDir = resolveServerMemoryDir(undefined, cwd, canonical);
  startMcpStdio(createMcpHandlers(memoryDir));
  logMemory(`mcp: сервер запущен, dir=${memoryDir}`);
}
