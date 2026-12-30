# AGENTS.md

Плагин памяти для opencode v2 (`opencode-memory-991`; в npm публикуется как `ocm991`). Потребление — через npm-имя `ocm991` в `plugins`-массиве конфига opencode; при разработке — локальный путь в глобальном `~/.config/opencode/opencode.json` (hot-reload).

- Стек: TypeScript, Bun. Без runtime-зависимостей. Тесты: `bun test` из корня (в этом репо можно, в отличие от monorepo opencode).
- Планы и актуальная документация — в `openspec/` (главные спеки `openspec/specs/`, завершённые change — `openspec/changes/archive/`); не расширяй скоуп без запроса.
- Формат на диске: `~/.local/share/opencode-memory/projects/<slug>-<hash16>/memory/`, `MEMORY.md` + `*.md` с frontmatter `name`/`description`/`metadata.type` (user|feedback|project|reference). Не менять без явного запроса.
- Обязательные инварианты:
  - у каждого инструмента `options: { codemode: false }`;
  - инжект в `session.hook("context")` детерминирован на сессию (снапшот MEMORY.md, не перечитывать каждый ход);
  - никакой сети, eval, install-скриптов; креды редакдируются на входе (`src/redaction.ts`).
- `src/storage.ts` и `src/redaction.ts` — трансплантаты из репозитория `opencode-working-memory` (без evidence-хуков), синк с апстримом вручную; не переусложнять.
- Стиль: минимум сущностей, `const`, без `any` и без alias-импортов, Bun API (`Bun.file`) где уместно.
- Формат/линт: Biome (`biome.json` — двойные кавычки, `;`, trailing commas all, ширина 100; область — `src/**` + корневые конфиги). Автофикс: `bun run lint:fix`. Концы строк — LF (`* text=auto eol=lf` в `.gitattributes`, без него Windows-checkout даёт CRLF и формат-гейт падает).
- Гейт перед коммитом: `bun run check` = `biome check` + `tsc --noEmit` + `bun test`. DevDeps (`@biomejs/biome`, `@opencode/plugin`, `typescript`, `@types/bun`) разрешены; runtime-зависимости — нет. Bun живёт в `~/.bun/bin` (в чистом шелле добавь в PATH).
- Гейт гоняется автоматически: локально — хуки `.githooks` (`pre-commit` — biome по staged + typecheck, `pre-push` — полный `bun run check`; активация через `prepare`), в репозитории — CI на GitHub Actions (PR и push в main, ubuntu + windows; macOS не включён — маленький пул раннеров). Bun в CI запиннован на конкретную версию (`bun-version` в `.github/workflows/ci.yml`) — пин поднимать руками, прогнав полный сьют на новой версии. SDK-импорты (`@opencode/**`) — только в `src/plugin.ts`, граница закреплена линтом в `biome.json`.
- Коммиты — по навыку `commit-ru`. Ветки: до трёх слов через дефис, без слэшей и префиксов типа `feat/`.
- Релизы: поднять версию в `package.json` + `SERVER_VERSION`, закоммитить, затем тег `X.Y.Z` и его пуш запускают автопубликацию в npm через trusted publishing (`.github/workflows/release.yml`); тот же workflow после npm-публикации создаёт GitHub Release (заметки — буллеты `-`/`*` в теле релизного коммита, строки «Что нового» и «Все изменения» дописывает workflow); навык `publish-gh-release` — для аварийных/ручных случаев и правки заметок; довыпуск упавшего релиза — workflow_dispatch с именем тега.
