# Рецепты: команды

Копируй и запускай; личных значений в командах нет (модель — плейсхолдер `<provider/model>`, пути — переменные).
Зачем каждая команда: SKILL.md; почему прогон лёг: `triage.md`; поведение хоста за ним: `host-facts.md`.

## Стенд

```sh
T=$(mktemp -d /tmp/ocm-smok.XXXXXX) && mkdir -p "$T/data/opencode" "$T/config/opencode" "$T/cache" "$T/project"
ln -s "$HOME/.local/share/opencode/auth.json" "$T/data/opencode/auth.json"
cp -R "$HOME/.cache/opencode" "$T/cache/opencode"
```

Дальше конфиг под матрицу (пример — базовый, plugin без MCP):

```sh
printf '{"$schema":"https://opencode.ai/config.json","plugins":["ocm991"],"model":"<provider/model>"}' \
  > "$T/config/opencode/opencode.json"
```

Варианты конфига: MCP-запись добавляется ключом `"mcp":{"servers":{"memory":{"type":"local","command":["bunx","--package","ocm991","ocm991-mcp"],"codemode":false}}}` — с полем или без него по матрице; проект каталога стенда — `$T/project` (без VCS-маркера, canonical = сам каталог). Все прогоны — из `$T/project` с тремя переменными в окружении. Строку `OCM991_NATIVE_TOOLS=1 \` оставлять только для native-ячейки матрицы, в остальных ячейках убрать её; примечания — только в прозе или строкой выше блока, комментарий внутри многострочной команды после `\` ломает перенос строки:

```sh
cd "$T/project" && env XDG_DATA_HOME="$T/data" XDG_CONFIG_HOME="$T/config" XDG_CACHE_HOME="$T/cache" \
  OCM991_NATIVE_TOOLS=1 \
  opencode run --standalone --agent build --model "<provider/model>" \
  "Вызови инструмент memory_list и процитируй его вывод. Если такого инструмента у тебя нет в списке инструментов, напиши ровно: NO_MEMORY_TOOL"
```

Признаки в выводе: `⚙ memory_list` / `⚙ memory_memory_list` — прямой вызов native/MCP-тула; `⚙ execute {"code":"…tools.search…"}` — тул достали через codemode-каталог; `NO_MEMORY_TOOL` — тулов нет.

## Матрица прогонов

| Ячейка | Конфиг | Ожидание |
| --- | --- | --- |
| Native (откат-транспорт) | plugin без MCP, `OCM991_NATIVE_TOOLS=1` | `⚙ memory_list`, в логе `tools=memory_save+memory_list` |
| MCP, прямой тул | plugin + MCP с `"codemode": false` | `⚙ memory_memory_list` |
| MCP без поля | plugin + MCP без `codemode` | вызов только через `⚙ execute` + `tools.search` |
| Контроль без всего | plugin без MCP, `OCM991_NATIVE_TOOLS` не задан | `NO_MEMORY_TOOL`, в логе `tools=выключены (env-гейт)` |

## Чтение лога

```sh
cat "$T/data/opencode-memory/plugin.log"
```

Ключевые строки: `setup: dir=<каталог>, tools=<список или «выключены (env-гейт)»>`; `mcp: MEMORY_PROJECT_DIR …` и `mcp: сервер запущен, dir=` (спавн сервера, каталог для сверки с `setup:`); `context: … snapshot=…` (инжект); `list:`/`save:` (исполнение тулов — пишутся в общий plugin.log и plugin-, и MCP-вызовами; подтверждено прогоном 2027-01-02, хост 2.7.0).

## Прямой смок MCP-сервера

Всегда с изоляцией — без `XDG_DATA_HOME`/`MEMORY_PROJECT_DIR` сервер пишет в реальный стор. Команда — из корня репозитория плагина (там лежит `src/mcp-server.ts`), не из `$T/project`:

```sh
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"memory_list","arguments":{}}}' \
  | env XDG_DATA_HOME="$T/data" MEMORY_PROJECT_DIR="$T/project" bun src/mcp-server.ts
```

Ожидание: `serverInfo.version` — актуальная версия пакета; `tools/list` — `memory_save`, `memory_list`; вызов `memory_list` пишет в каталог стенда. Версия сервера проверяется так же (`initialize` → `serverInfo`), изолированный смок опубликованного пакета — через `bunx --package ocm991@latest ocm991-mcp` с той же изоляцией.

## Стенд «как у пользователя» (командный путь установки)

Дословная последовательность из README — в стенде с пустым конфигом `{}`:

```sh
printf '{}\n' > "$T/config/opencode/opencode.json"
env XDG_CONFIG_HOME="$T/config" opencode plugin add ocm991
env XDG_CONFIG_HOME="$T/config" opencode mcp add memory --global -- bunx --package ocm991 ocm991-mcp
```

Затем добавить `"codemode": false` в запись сервера (команда `mcp add` поле не пишет) и гнать прогон модели как выше.

## CLI здоровья

```sh
bun skills/check-memory-health/scripts/memory-health.ts check "$T/data/opencode-memory/projects/<slug>-<hash>/memory"
```

Режимы `fix` и `reindex` — та же команда, первым аргументом вместо `check`. Явный аргумент — для чужого/временного хранилища; каталог стенда берётся из строк `setup: dir=` лога.
