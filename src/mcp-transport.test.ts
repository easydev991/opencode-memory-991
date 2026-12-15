import { describe, expect, test } from "bun:test";

import { handleLine, InvalidRequestError, type McpHandlers, SERVER_VERSION } from "./mcp-transport";

// Транспорт JSON-RPC 2.0 — сабсет MCP (tasks 3.1, design D1). Ядро — чистый
// обработчик строки, тесты гоняются in-process без спавна процесса; спавн
// реального stdio — зона tasks 5.1/6.2. Хендлеры тулов — стабы: реальные
// фабрики и маппинг Result подключает src/mcp-server.ts (task 4.3).

interface RpcResponse {
  jsonrpc: unknown;
  id: unknown;
  result?: unknown;
  error?: { code: unknown; message: unknown };
}

function parseResponse(line: string | null): RpcResponse {
  if (line === null) throw new Error("ожидается ответ, получен null (уведомление)");
  return JSON.parse(line) as RpcResponse;
}

function stubHandlers(overrides: Partial<McpHandlers> = {}): McpHandlers {
  return {
    listTools: () => [],
    callTool: () => ({}),
    ...overrides,
  };
}

describe("mcp-transport: JSON-RPC 2.0 сабсет MCP", () => {
  test("initialize отвечает эхом protocolVersion клиента, capabilities и serverInfo", async () => {
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "host", version: "2.5.1" },
      },
    });
    const parsed = parseResponse(await handleLine(request, stubHandlers()));
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(7);
    expect(parsed.error).toBeUndefined();
    expect(parsed.result).toMatchObject({
      // Эхо версии запроса, не константа сервера
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "ocm991" },
    });
  });

  test("notifications/initialized и неизвестное уведомление не получают ответа", async () => {
    const initialized = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const unknown = JSON.stringify({ jsonrpc: "2.0", method: "notifications/whatever" });
    expect(await handleLine(initialized, stubHandlers())).toBeNull();
    expect(await handleLine(unknown, stubHandlers())).toBeNull();
  });

  test("tools/list возвращает result из инъектного хендлера", async () => {
    const tools = [{ name: "memory_save" }, { name: "memory_list" }];
    const handlers = stubHandlers({ listTools: () => tools });
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const parsed = parseResponse(await handleLine(request, handlers));
    expect(parsed.id).toBe(1);
    expect(parsed.error).toBeUndefined();
    expect(parsed.result).toEqual(tools);
  });

  test("tools/call доставляет params в хендлер и возвращает result с тем же id", async () => {
    const params = {
      name: "memory_save",
      arguments: { name: "Логин", body: "Тело [[Логин]]." },
    };
    let received: unknown;
    const handlers = stubHandlers({
      callTool: async (input) => {
        received = input;
        return { content: [{ type: "text", text: '{"ok":true}' }] };
      },
    });
    const request = JSON.stringify({ jsonrpc: "2.0", id: "call-1", method: "tools/call", params });
    const parsed = parseResponse(await handleLine(request, handlers));
    expect(received).toEqual(params);
    expect(parsed.id).toBe("call-1");
    expect(parsed.error).toBeUndefined();
    expect(parsed.result).toEqual({ content: [{ type: "text", text: '{"ok":true}' }] });
  });

  test("tools/call: InvalidRequestError хендлера даёт -32602, прочий сбой — -32603", async () => {
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "nope" },
    });
    const invalid = parseResponse(
      await handleLine(
        request,
        stubHandlers({
          callTool: () => {
            throw new InvalidRequestError("неизвестный тул");
          },
        }),
      ),
    );
    expect(invalid.error).toEqual({ code: -32602, message: "неизвестный тул" });
    const internal = parseResponse(
      await handleLine(
        request,
        stubHandlers({
          callTool: () => {
            throw new Error("boom");
          },
        }),
      ),
    );
    expect(internal.error).toEqual({ code: -32603, message: "Internal error" });
  });

  test("ping отвечает обычным result", async () => {
    const request = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
    const parsed = parseResponse(await handleLine(request, stubHandlers()));
    expect(parsed.id).toBe(9);
    expect(parsed.result).toEqual({});
    expect(parsed.error).toBeUndefined();
  });

  test("невалидный JSON даёт parse error (-32700), следующая строка обрабатывается", async () => {
    const broken = await handleLine("это не json", stubHandlers());
    expect(broken).not.toBeNull();
    const parsed = parseResponse(broken);
    expect(parsed.id).toBeNull();
    expect(parsed.error?.code).toBe(-32700);

    const recovery = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const after = parseResponse(await handleLine(recovery, stubHandlers()));
    expect(after.result).toEqual({});
    expect(after.error).toBeUndefined();
  });

  test("неизвестный метод запроса (с id) даёт method not found (-32601)", async () => {
    const request = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    const parsed = parseResponse(await handleLine(request, stubHandlers()));
    expect(parsed.id).toBe(3);
    expect(parsed.error?.code).toBe(-32601);
  });

  test("SERVER_VERSION совпадает с версией package.json (дубликат закреплён тестом)", async () => {
    const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
      version: string;
    };
    expect(SERVER_VERSION).toBe(pkg.version);
  });
});
