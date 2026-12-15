import { createInterface } from "node:readline";

// Транспорт JSON-RPC 2.0 — сабсет MCP (tasks 3.2, design D1): NDJSON-фрейминг
// (строка stdin = сообщение, хвостовой \r срезается как у хоста в
// packages/core/src/mcp/stdio.ts), ответы одной строкой в stdout, диагностика —
// только в stderr (stdout для чего-либо кроме протокола запрещён).
// tools/list и tools/call доставляются в инъектные хендлеры: маппинг Result
// тулов → content (D3), резолв каталога (D4) и фабрики тулов — зона
// src/mcp-server.ts (task 4.3), сюда их не тащить.

// serverInfo initialize: стабильные константы (имя пакета; версия дублирует
// package.json — совпадение закреплено тестом в mcp-transport.test.ts).
const SERVER_NAME = "ocm991";
export const SERVER_VERSION = "0.4.2";

/** Legacy-ревизия протокола хоста, если клиент не прислал свою (версию не валидируем). */
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

// Стандартные коды ошибок JSON-RPC 2.0.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/**
 * Некорректный запрос клиента (неизвестный тул в tools/call), а не сбой сервера:
 * транспорт маппит её на JSON-RPC -32602, прочие исключения хендлеров — на -32603.
 */
export class InvalidRequestError extends Error {}

/** Инъектные хендлеры тулов: возвращают JSON-сериализуемый result. */
export interface McpHandlers {
  listTools: () => Promise<unknown> | unknown;
  callTool: (params: unknown) => Promise<unknown> | unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function respond(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function respondError(id: unknown, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function initializeResult(params: unknown): Record<string, unknown> {
  // Версию протокола не валидируем: сервер отвечает эхом запрошенной клиентом (D1).
  const protocolVersion =
    isRecord(params) && "protocolVersion" in params
      ? params.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

/**
 * Обработка одной строки NDJSON (одно сообщение JSON-RPC 2.0): строка-ответ или
 * null для уведомлений. Чистое ядро транспорта — stdio-цикл (startMcpStdio)
 * тонкий поверх него, поэтому тесты гоняются in-process без спавна процесса.
 * Цикл не падает на битом вводе: невалидный JSON даёт -32700 и не прерывает
 * обработку следующих строк.
 */
export async function handleLine(line: string, handlers: McpHandlers): Promise<string | null> {
  if (line.trim() === "") return null;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    // id из битой строки не достать — отвечаем с id=null.
    return respondError(null, PARSE_ERROR, "Parse error");
  }
  if (!isRecord(message)) {
    // Валидный JSON, но не объект запроса (массив/число/строка); MCP батчи не использует.
    return respondError(null, INVALID_REQUEST, "Invalid Request");
  }
  const hasId = "id" in message;
  if (typeof message.method !== "string") {
    return hasId ? respondError(message.id, INVALID_REQUEST, "Invalid Request") : null;
  }
  const method = message.method;
  // Уведомление (без id) не получает ответа никогда — включая неизвестный метод
  // (правило JSON-RPC 2.0); «неизвестный метод → error» касается только запросов.
  if (!hasId) return null;
  try {
    switch (method) {
      case "initialize":
        return respond(message.id, initializeResult(message.params));
      case "tools/list":
        return respond(message.id, await handlers.listTools());
      case "tools/call":
        return respond(message.id, await handlers.callTool(message.params));
      case "ping":
        return respond(message.id, {});
      default:
        return respondError(message.id, METHOD_NOT_FOUND, "Method not found");
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.error(`[memory] ошибка метода ${method}: ${text}`);
    if (error instanceof InvalidRequestError) return respondError(message.id, INVALID_PARAMS, text);
    return respondError(message.id, INTERNAL_ERROR, "Internal error");
  }
}

/**
 * Stdio-цикл транспорта: строки process.stdin → handleLine, ответы одной строкой
 * в stdout. Ответы пишутся через очередь, чтобы порядок строк соответствовал
 * порядку запросов при асинхронных хендлерах (образец — очередь logMemory в src/log.ts).
 */
export function startMcpStdio(handlers: McpHandlers): void {
  let queue: Promise<void> = Promise.resolve();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    queue = queue
      .then(async () => {
        const response = await handleLine(trimmed, handlers);
        if (response !== null) process.stdout.write(`${response}\n`);
      })
      .catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        console.error(`[memory] ошибка записи ответа: ${text}`);
      });
  });
}
