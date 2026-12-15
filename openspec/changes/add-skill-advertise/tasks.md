# Tasks

## 1. Объявление навыков в инжекте

- [ ] 1.1 Тест (TDD): `buildRulesSection` содержит имена `memory-inventory` и `check-memory-health` с кратким назначением; существующие секции правил не ломаются (маркер, формат). Verify: `bun test`
- [ ] 1.2 Строка-объявление в `buildRulesSection` (статический текст, финальный абзац секции правил; константы навыков рядом с `SKILL_RESOURCES`). Verify: тесты из 1.1 зелёные, `bun run check`

## 2. Слэш-команды

- [ ] 2.1 Тесты (TDD): опциональный `command?` в `PluginContext` и опциональный `prompt?` в `SessionDomain`; с доменами — один `command.transform` с двумя `editor.add` в v2-формате `{ name, description, execute }` (имена `memory-inventory`/`check-memory-health`, `execute` подставляет аргументы пользователя из `CommandInvocation.prompt` (`prompt.text`) вместо `$ARGUMENTS` в шаблон и отправляет промпт через `session.prompt`); без доменов — `logMemory` и продолжение setup, остальные регистрации целы; зарегистрированная команда, `session.prompt` недоступен — `logMemory`, без throw, промпт не отправлен. Verify: `bun test`
- [ ] 2.2 Реализация: расширение `SessionDomain` опциональным `prompt?`, домен `command?`, регистрация после цикла навыков вне env-гейта; шаблоны — «выполни навык <имя>» + `$ARGUMENTS`, без маркера аргументы дописываются в конец. Verify: тесты из 2.1 зелёные

## 3. Документация и гейт

- [ ] 3.1 README: в раздел о навыках добавить слэш-команды `/memory-inventory` и `/check-memory-health` как способ запуска. Verify: формулировки соответствуют реализации (шаблоны, имена)
- [ ] 3.2 Гейт: `bun run check` (biome + `tsc --noEmit` + `bun test`) — всё зелёное. Verify: вывод команды
