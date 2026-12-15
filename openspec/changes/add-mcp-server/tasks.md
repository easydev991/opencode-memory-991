# Tasks

## 1. Переиспользование логики тулов

- [x] 1.1 Тест (TDD): `createMemorySaveTool` без session-домена — сохранение работает, ветка `CHILD_SESSION` недостижима; plugin-путь с session не меняется. Verify: `bun test` — новый тест и существующие `plugin.save.test.ts`/`plugin.list.test.ts` зелёные
- [x] 1.2 Рефакторинг: `createMemorySaveTool(memoryDir, session?)` — session необязателен, при отсутствии проверка `isChildSession` пропускается; вызов в plugin.ts передаёт `context.session` как раньше. Verify: `bun test` — контрактные тесты зелёные без правок их кейсов

## 2. Гейт нативных тулов

- [x] 2.1 Тест (TDD): setup плагина без `OCM991_NATIVE_TOOLS` — `context.tool.transform` не вызывается (тулов нет), инжект контекста и навыки работают; с `OCM991_NATIVE_TOOLS=1` — оба тула зарегистрированы. Verify: `bun test`
- [x] 2.2 Гейт в `src/plugin.ts` (обёртка `context.tool.transform`), env-константа в стиле `MEMORY_LOCK_TIMEOUT_MS`. Verify: тесты из 2.1 зелёные

## 3. Транспорт JSON-RPC (сабсет MCP)

- [x] 3.1 Тесты (TDD) транспорта: `initialize` — эхо protocolVersion запроса клиента, `notifications/initialized` без ответа, `tools/list`, `tools/call`, `ping`, невалидный JSON → JSON-RPC error и процесс продолжает работу, неизвестный метод → JSON-RPC error. Verify: `bun test`
- [x] 3.2 Реализация транспорта: NDJSON (строка stdin = сообщение), ответы в stdout, диагностика в stderr, без runtime-зависимостей. Verify: тесты из 3.1 зелёные

## 4. MCP-сервер

- [x] 4.1 Тесты (TDD) `tools/call`: контрактные кейсы из `plugin.save.test.ts`/`plugin.list.test.ts` через MCP-обёртку — валидное сохранение, дедуп, `INVALID_*`, `INJECTION_REJECTED`, private, over_limit, пустой `memory_list`; ошибки — structured `ok:false` в result, не JSON-RPC error; `tools/list` возвращает оба тула с input-схемами, идентичными plugin-тулам; outputSchema не экспонируется (иначе хост не парсит JSON-текст, см. design D3). Verify: `bun test`
- [x] 4.2 Тесты (TDD) резолва каталога: `MEMORY_PROJECT_DIR` приоритетнее cwd; формат каталога `<slug>-<hash16>/memory` тот же, что у плагина; общее хранилище с плагином (запись через MCP видна через `rebuildMemoryIndex`/чтение индекса). Verify: `bun test`
- [x] 4.3 Реализация `src/mcp-server.ts` (транспорт JSON-RPC/NDJSON вынесен в `src/mcp-transport.ts`): резолв по D4, фабрики тулов без session, маппинг Result → `content: [{ type: "text", text: JSON.stringify(output) }]`. Verify: тесты из 4.1–4.2 зелёные

## 5. Упаковка и документация

- [x] 5.1 `bin` в package.json (`ocm991-mcp` → `./src/mcp-server.ts`) с shebang `#!/usr/bin/env bun`; `dependencies` остаются пустыми. Verify: `bun run src/mcp-server.ts` отвечает на `initialize`; `bun run check` зелёный
- [x] 5.2 README: канонический блок `mcp.servers.<имя>` для `.opencode/opencode.json` проекта — `type: "local"`, `command: ["bun", "<путь>/src/mcp-server.ts"]`, `environment: { MEMORY_PROJECT_DIR }`, `codemode: false` (дефолт true гонит тула в code-mode каталог), `protocol: "legacy"`; второй вариант для установленного пакета — `command: ["ocm991-mcp"]` при глобальной установке (bin в PATH) либо примечание, как получить фактический путь к `src/mcp-server.ts` после npm-установки; примечания: имена тулов у модели видны с префиксом имени сервера (`<сервер>_memory_save`), `OCM991_NATIVE_TOOLS=1` как откат, принятое ограничение child-session. Verify: шаги из README воспроизводятся дословно для обоих вариантов (конфиг проходит валидацию схемы хоста)

## 6. Интеграция

- [x] 6.1 Гейт: `bun run check` (biome + `tsc --noEmit` + `bun test`) — всё зелёное. Verify: вывод команды
- [x] 6.2 Smoke реальным клиентом: handshake → `tools/list` → `memory_save` → `memory_list` на временном хранилище. Verify: ответ `{ ok: true }` и запись в индексе
- [x] 6.3 Real-host верификация (2026-12-15): полный прогон плана на живом хосте opencode v2.5.1 — кейсы 1–7 подтверждены. Конфиг валиден схеме хоста (`mcp connected server=memory tools=2`, ошибок MCP нет); тула доставлены с namespace-префиксом (`memory_memory_save`/`memory_memory_list`) и вызываются моделью напрямую; контракт через модель — пустой `memory_list` до первой записи даёт явный пустой ответ, валидный save → `ok:true`, инъекция → `INJECTION_REJECTED` без записи; общее хранилище — файл и строка индекса на диске в `<slug(A)>-<hash16>/memory`, новая сессия плагина цитирует запись из снапшота context-hook; гейт/откаты — с `OCM991_NATIVE_TOOLS=1` нативные тула без префикса, без флага ровно MCP-версии без дублей (plugin.log «tools=выключены (env-гейт)»); отказоустойчивость — предупреждения в stderr при незаданном/относительном `MEMORY_PROJECT_DIR` (прогон `bun src/mcp-server.ts` в обоих вариантах), кривая строка конфига не роняет сессию; child-session — subagent пишет через MCP без `CHILD_SESSION`. Сцена plugin-packaging «Инструменты доступны после установки» подтверждена (2026-12-15, после публикации npm 0.4.0): `opencode plugin add ocm991` записал пакет в `plugins` глобального конфига, кэш хоста получил копию 0.4.0 с env-гейтом; в проекте с MCP-блоком из README модель вызывает `memory_memory_save`/`memory_memory_list` через MCP (save → `ok:true`, list → 1 запись), нативных дублей без флага нет. Нюанс изоляции: хост v2.5.1 не протягивает `XDG_DATA_HOME` в спавненный MCP-процесс (standalone bun — протягивает) — для изоляции хранилища тестов использовать только `MEMORY_PROJECT_DIR`. Изоляция удалена после прогона — tmp-каталоги `/var/folders/.../T/` снесены.
