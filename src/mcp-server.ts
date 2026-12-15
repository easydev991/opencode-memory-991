#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { logMemory } from "./log";
import { InvalidRequestError, isRecord, type McpHandlers, startMcpStdio } from "./mcp-transport";
import { resolveProjectMemoryDir } from "./paths";
import { createMemoryListTool, createMemorySaveTool, type MemoryTool } from "./plugin";

// MCP-сервер тулов памяти (task 4.3, design D2–D4): склеивает транспорт
// (./mcp-transport) с фабриками plugin-тулов без session — логика памяти не
// дублируется (D2), код CHILD_SESSION в этом транспорте недостижим. Маппинг Result
// → tools/call content (D3): output сериализуется в JSON-текст — хост без
// outputSchema парсит его в объект для модели; isError не выставляется, ошибки
// тулов — данные, JSON-RPC error остаётся протокольным. Резолв каталога (D4):
// MEMORY_PROJECT_DIR (canonical проекта) приоритетнее cwd, формат хранилища тот же,
// что у плагина. Stdio-цикл — только под import.meta.main, чтобы импорт модуля
// тестами не открывал stdin.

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
): string {
  const raw = env[MEMORY_PROJECT_DIR_ENV] || cwd;
  // Канонизация как canonical плагина: хвостовой «/», симлинк, «/var» vs
  // «/private/var» меняют hash16 — memory_save ответил бы ok:true в
  // осиротевший каталог, невидимый для снапшот-инжекта плагина.
  let canonical = raw;
  try {
    canonical = realpathSync(raw);
  } catch {
    // каталог ещё не существует — нормализуем лексически (хвостовой «/», «/a/./b»),
    // чтобы hash16 совпал с canonical плагина после создания каталога; относительное
    // значение против cwd не разворачиваем — оно уже попало в стартовое предупреждение
    if (isAbsolute(raw)) canonical = resolve(raw);
  }
  return resolveProjectMemoryDir(canonical, env);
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
  // Тихая потеря памяти: env не задан (fallback к cwd спавненного процесса) либо
  // не абсолютный путь (тильда в JSON-конфиге не разворачивается) — hash16 не
  // совпадёт с каталогом плагина, а memory_save ответит ok:true.
  const configured = process.env[MEMORY_PROJECT_DIR_ENV] || "";
  if (!configured)
    logMemory(
      `mcp: ${MEMORY_PROJECT_DIR_ENV} не задан — canonical берётся из cwd (${process.cwd()}), хранилище не совпадёт с плагином`,
    );
  else if (!isAbsolute(configured))
    logMemory(
      `mcp: ${MEMORY_PROJECT_DIR_ENV} не абсолютный путь (${configured}) — хранилище не совпадёт с плагином`,
    );
  const memoryDir = resolveServerMemoryDir();
  startMcpStdio(createMcpHandlers(memoryDir));
  logMemory(`mcp: сервер запущен, dir=${memoryDir}`);
}
