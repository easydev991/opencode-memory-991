# Design

## Context

См. proposal.md — Why. Номера строк чужого кода ниже — на момент написания (хост `dev@08871706`), при синке сверять по символам, а не по строкам. Потеря plugin-тулов с `codemode: false` на v2.5.1 подтверждена экспериментально; статическая сверка с исходниками хоста (`dev@08871706`) локализацию не дала (ветвление codemode в `packages/core/src/tool.ts:633-643` на месте, кандидаты — `hidden`/permission), причину не чиним; MCP-транспорт в той же сборке доставляется надёжно. Важное следствие из исходников для гейта: реестр тулов один и ключуется по `effectiveName`; plugin-тулы идут под голым именем, MCP — с namespace-префиксом имени сервера (`packages/core/src/tool/runtime.ts:403-408`) — при обоих транспортах модель увидела бы два тула памяти, поэтому гейт D5 обязателен. Ещё следствие: `defaultCodeMode` = `options.codemode !== false` (`runtime.ts:410`), а MCP-серверам хост по умолчанию ставит codemode=true → без `codemode: false` в конфиге MCP-тула попадают в code-mode каталог, не в нативный список. Существующая логика тулов: `createMemorySaveTool`/`createMemoryListTool` в `src/plugin.ts` (стр. 402/610) поверх `src/storage.ts` (кросс-процессные pid-based локи, `withFileLock`, `atomicWriteText`), `src/redaction.ts` (`redactCredentials`), `src/index.ts` (`rebuildMemoryIndex`), `src/paths.ts` (`resolveProjectMemoryDir`). В package.json runtime-зависимостей нет — инвариант (спека plugin-packaging) сохраняем: SDK отвергнут, транспорт пишется руками (решение пользователя).

## Goals / Non-Goals

**Goals:**

- Доставить `memory_save`/`memory_list` модели через stdio MCP без дублирования логики памяти.
- Сохранить инвариант «без runtime-зависимостей и сборки».
- Сосуществование с plugin-транспортом без дублей (env-гейт).

**Non-Goals:**

- Починка регрессии хоста; поддержка SSE/HTTP-транспортов MCP; полная поверхность протокола MCP (ресурсы, промпты, сэмплинг).
- Изменение формата хранилища и контрактов тулов.
- Проверка дочерних сессий в MCP-транспорте (принятое ограничение, см. proposal).

## Decisions

### D1. Транспорт: рукописный NDJSON JSON-RPC 2.0 (сабсет MCP)

Реализуются только: `initialize`, уведомление `notifications/initialized` (без ответа), `tools/list`, `tools/call`, `ping`. Одна строка stdin — одно JSON-сообщение; ответы — в stdout (одна строка на сообщение, хост режет по `\n` и strip `\r`, лимит кадра 16 MiB — `packages/core/src/mcp/stdio.ts:139-158`), диагностика — в stderr. ProtocolVersion: сервер SHALL отвечать эхом запрошенной клиентом версии; хост v2.5.1 по умолчанию (`protocol: "auto"`) probe'ает ревизию `2026-07-28` и при отказе падает в legacy-режим (initialize, revisions ≤ `2025-11-25`) — для детерминизма README рекомендует `protocol: "legacy"` в конфиге сервера. Альтернатива — `@modelcontextprotocol/sdk`: отвергнута пользователем, т.к. это runtime-зависимость (конфликт со спекой plugin-packaging и AGENTS.md; хост сам использует SDK 2.4.0 с собственным stdio-транспортом, а не `StdioClientTransport`). Сабсет стабилен и покрывается тестами; при дрейфе протокола — апгрейд на SDK отдельным change.

### D2. Переиспользование логики: session-домен становится необязательным

`createMemorySaveTool(memoryDir, session)` получает сигнатуру `createMemorySaveTool(memoryDir, session?)`: при отсутствии session проверка `isChildSession` пропускается (ветка `CHILD_SESSION` недостижима). Plugin передаёт `context.session` как раньше (поведение plugin-транспорта не меняется); MCP-сервер вызывает фабрики без session. Так MCP получает ту же логику валидации/дедуп/локов/редакции без копий — контрактные тесты `plugin.save.test.ts`/`plugin.list.test.ts` продолжают гонять ту же execute.

### D3. Маппинг результата в MCP

`tools/call` возвращает `content: [{ type: "text", text: JSON.stringify(output) }]`, где `output` — `SaveOkOutput`/`ListOkOutput`/`MemoryErrorOutput` как у plugin-тулов. Хост при отсутствии `outputSchema` парсит JSON-текст в объект для модели (`packages/core/src/tool/mcp.ts:139-142`) — модель получает тот же structured-ответ, что от plugin-тула; `isError` не выставляется (ошибки тулов — данные, не сбои вызова). JSON-RPC error — только для протокольных проблем (неизвестный метод, неизвестный тул в `tools/call` — хост зовёт только тула из `tools/list`, невалидный JSON до парсинга, ошибки handshake). Хост передаёт `_meta: {"ai.opencode/sessionID"}` в `tools/call` (`client.ts:976`) — для child-session гейта этого недостаточно (нет `parentID`), ограничение остаётся. Альтернатива — `structuredContent`: отвергнута, не нужна при JSON-парсинге хостом.

### D4. Резолв проекта: `MEMORY_PROJECT_DIR` → canonical → `resolveProjectMemoryDir`

Порядок: `MEMORY_PROJECT_DIR` (трактуется как canonical-путь проекта) → иначе `process.cwd()`. Оба значения идут в `resolveProjectMemoryDir(projectCanonical, env)` — тот же `<slug>-<hash16>/memory`, что у плагина, хранилище общее. Локи pid-based кросс-процессные (stale 30s, атомарный rename-перехват) — совместная запись безопасна, это уже покрыто тестами `tests/storage-child`. Альтернатива — env прямо на каталог memory: отвергнута, ломает симметрию с плагином и позволяет легко указать не тот каталог.

### D5. Гейт нативных тулов: `OCM991_NATIVE_TOOLS === "1"`

В `src/plugin.ts` (стр. ~937-942) вызов `context.tool.transform(...)` оборачивается в проверку env-флага; по умолчанию — выключено. Формат значения — строго `"1"` (без `true`/`yes`), как у `MEMORY_LOCK_TIMEOUT_MS` — единый стиль env-константы в модуле. Context-инжект и навыки — вне гейта.

### D6. Запуск и упаковка

`bin` в package.json: `"ocm991-mcp": "./src/mcp-server.ts"` с shebang `#!/usr/bin/env bun`; файлы уже публикуются (`files: ["src", ...]`), TS исполняется Bun'ом напрямую — без шага сборки (инвариант plugin-packaging). Bin — только для ручного запуска/отладки: хост спавнит сервер по `command` из конфига и bin не читает. README: пример канонического блока `mcp.servers.<имя>` в `.opencode/opencode.json` проекта — `type: "local"`, `command: ["bun", "<path>/src/mcp-server.ts"]` (массив, спавн без shell), `environment: { MEMORY_PROJECT_DIR: ... }` (мержится с окружением хоста), `codemode: false` (иначе дефолт true гонит тула в code-mode каталог вместо нативного списка), `protocol: "legacy"`. Для установленного из npm пакета README приводит второй вариант конфига: при глобальной установке (`npm i -g ocm991`) — `command: ["ocm991-mcp"]` (npm симлинкует bin в PATH, shebang сохраняется); при локальной/каш-установке — фактический путь к `src/mcp-server.ts` внутри каталога установки пакета. Схема: `packages/schema/src/mcp.ts` (Effect Schema), поля `cwd`/`disabled`/`timeout` опциональны. Альтернатива — компилируемый bin: отвергнута, сломала бы «без сборки».

## Risks / Trade-offs

- [MCP-сейвы обходят гейт дочерних сессий] → принятое ограничение, зафиксировано в proposal и спеке mcp-server; plugin-транспорт сохраняет проверку.
- [Дрейф рукописного протокола от спеки MCP] → сабсет из 5 методов стабилен; контрактные тесты handshake/`tools/call`; апгрейд-путь — SDK отдельным change (снятие инварианта через delta plugin-packaging).
- [Пользователь не задал `MEMORY_PROJECT_DIR`, а cwd процесса ≠ проект] → тула работает с чужим (пустым) хранилищем; README требует environment-оверрайд per-project; пустое хранилище даёт явный пустой `memory_list`, не ошибку.
- [Хост v2.2.6: нативные тулы после апгрейда исчезнут] → доставка сохраняется через MCP; откат — `OCM991_NATIVE_TOOLS=1`.
- [Два транспорта одновременно включены] → plugin-тул виден под голым `memory_save`, MCP-тул — под `<сервер>_memory_save` (namespace-префикс `effectiveName`): модель увидела бы оба, не перезапись; гейт (флаг) устраняет, сценарий в спеке.

## Migration Plan

1. Релиз с MCP-сервером и гейтом (нативные тулы off по умолчанию).
2. Пользователь добавляет блок `mcp` в конфиг проекта (README) и перезапускает хост.
3. Откат: `OCM991_NATIVE_TOOLS=1` возвращает plugin-доставку; блок `mcp` удаляется из конфига. Хранилище общее — данные не переезжают.

## Open Questions

Нет — развилка по транспорту решена с пользователем (без зависимостей).
