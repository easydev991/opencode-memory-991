# Tasks

## 1. Red: контракт-тесты guard'а

- [x] 1.1 `src/plugin.contract.test.ts`: тест «setup в другой локации не диспозит предыдущий инстанс» — два контекста `createSkillContext` с разными `directory` и `project.canonical`, заданными перед setup; после второго setup `firstSkill.disposed === false` и `secondSkill.disposed === false`; `cleanupA()` диспозит только первый. Оба cleanup вызываются в `finally`, чтобы не оставлять инстансы в хранилище guard'а между тестами. Проверка: на текущем коде тест падает (`bun test src/plugin.contract.test.ts`).
- [x] 1.2 `src/plugin.contract.test.ts`: тест «worktree одной репы независимы» — одинаковый `project.canonical`, разные `directory`; после второго setup оба инстанса живы; оба cleanup вызываются в `finally`, чтобы не оставлять инстансы в хранилище guard'а между тестами. Проверка: на текущем коде тест падает.
- [x] 1.3 `src/plugin.contract.test.ts`: тест «hot-reload в той же локации диспозит предыдущий инстанс» — одинаковый ключ дважды, после второго setup `firstSkill.disposed === true`; cleanup второго вызывается в `finally` (первый диспозится guard'ом). Проверка: тест зелёный и на текущем коде — фиксирует сохраняемое поведение; остальные тесты `bun test` зелёные.

## 2. Green: guard по локации

- [x] 2.1 `src/plugin.ts`, `PluginContext.location`: опциональное `directory?: string` с однострочным комментарием — ключ инстанса, различает worktree одной репы. Проверка: `bun run typecheck` проходит с тестами группы 1.
- [x] 2.2 `src/plugin.ts`: одиночный слот → `Map<ключ, GuardedInstance>` (тип guard-host, чтение предыдущего инстанса по ключу, запись своего, удаление своего элемента в `cleanup` по идентичности); ключ — `context.location.directory || context.location.project.canonical`; остальную логику `cleanup` не трогать. Проверка: `bun test` зелёный, включая тесты группы 1.
- [x] 2.3 `src/plugin.ts`: комментарий guard'а — по локации, потому что хост держит по инстансу на каталог в одном процессе. Проверка: чтение комментария.
- [x] 2.4 `README.md`, заметка про desktop в примечаниях: до версии с этим исправлением навыки, команды и инжект памяти пропадали в ранее открытых проектах после открытия другого проекта (guard плагина — один инстанс на процесс); лечится обновлением плагина и перезапуском хоста. Проверка: чтение README; текст финализируется после ручной проверки на desktop-хосте (см. Workflow follow-up), при её провале — откатывается.

## 3. Гейт

- [x] 3.1 `bun run check` (biome + tsc + тесты); при замечаниях стиля — `bun run lint:fix` и повторный прогон. Проверка: команда проходит.
- [x] 3.2 `openspec validate fix-instance-guard-per-location`. Проверка: команда проходит без ошибок.

## Workflow follow-up

- Ручная проверка на реальном desktop-хосте вне change: подключить исправленную сборку локальным путём, перезапустить хост, открыть сессию в проекте A, затем проект B, вернуться в A — навыки `memory-inventory` и `check-memory-health` на месте, слэш-команды работают, инжект памяти идёт на каждом промпте; в логах хоста — по одной загрузке плагина на локацию и без повторного setup для A. По итогу финализировать или откатить текст README (задача 2.4).
- Отметить задачи выполненными по факту, затем `openspec validate fix-instance-guard-per-location` и `openspec archive "fix-instance-guard-per-location"`.
- Коммит `fix: guard инстанса плагина — по локации`.
