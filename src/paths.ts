import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const WORKTREE_GITDIR_RE = /[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/;

export function resolveMemoryRoot(env: Record<string, string | undefined> = process.env): string {
  // Пустая строка XDG_DATA_HOME/HOME считается отсутствующей: иначе путь ушёл бы в корень ФС.
  // Конкатенация, не join: POSIX-литеральные XDG/HOME («/home/u») остаются дословными,
  // а смешанные сепараторы на Windows функциональны (ФС принимает оба варианта).
  const base = env.XDG_DATA_HOME || `${env.HOME || "~"}/.local/share`;
  return `${base}/opencode-memory`;
}

export function resolveProjectMemoryDir(
  projectCanonical: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const hash = createHash("sha256").update(projectCanonical).digest("hex").slice(0, 16);
  const slug = sanitizeProjectSlug(basename(projectCanonical) || "project");
  return `${resolveMemoryRoot(env)}/projects/${slug}-${hash}/memory`;
}

export function canonicalizePath(raw: string): string {
  // Канонизация как canonical плагина: хвостовой «/», симлинк, «/var» vs
  // «/private/var» меняют hash16 — memory_save ответил бы ok:true в
  // осиротевший каталог, невидимый для снапшот-инжекта плагина.
  try {
    return realpathSync(raw);
  } catch {
    // каталог ещё не существует — нормализуем лексически (хвостовой «/», «/a/./b»),
    // чтобы hash16 совпал с canonical плагина после создания каталога; относительное
    // значение против cwd не разворачиваем — оно уже попало в стартовое предупреждение
    return isAbsolute(raw) ? resolve(raw) : raw;
  }
}

// Правило canonical хоста: realpath старта, затем ближайший .git/.hg вверх;
// связанный worktree → главный worktree.
export function resolveProjectCanonical(startDir: string): string {
  // realpath до подъёма: cwd может лексически лежать в одном репозитории, а физически —
  // в другом (симлинк из репозитория A внутрь B) — хост считает canonical от физического пути.
  const start = canonicalizePath(resolve(startDir));
  let current = start;
  while (true) {
    const gitMarker = join(current, ".git");
    const markerIsDir = statIsDirectory(gitMarker);
    if (markerIsDir !== undefined) {
      if (!markerIsDir) {
        const firstLine = readGitdirLine(gitMarker);
        const match = /^gitdir:\s*(.*)$/.exec(firstLine);
        const gitdir = match?.[1]?.trim();
        if (gitdir) {
          const resolvedGitdir = canonicalizePath(resolve(current, gitdir));
          if (WORKTREE_GITDIR_RE.test(resolvedGitdir)) {
            return canonicalizePath(resolvedGitdir.replace(WORKTREE_GITDIR_RE, "") || "/");
          }
        }
      }
      return canonicalizePath(current);
    }
    if (existsSync(join(current, ".hg"))) {
      return canonicalizePath(current);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // без маркера стартовый каталог уже каноничен (realpath на старте)
  return start;
}

// Один statSync вместо пары existsSync→statSync: маркер мог исчезнуть между вызовами
// (параллельный git checkout/prune), и сырой ENOENT валил старт сервера и CLI навыка.
// Ошибка stat — «маркера нет», подъём продолжается (как readGitdirLine про EACCES).
function statIsDirectory(path: string): boolean | undefined {
  try {
    return statSync(path).isDirectory();
  } catch {
    return undefined;
  }
}

function readGitdirLine(gitMarker: string): string {
  // Нечитаемый файл маркера (EACCES) трактуем как файл без gitdir: — canonical за
  // каталогом маркера; необработанная ошибка валила старт MCP-сервера и CLI навыка.
  try {
    return readFileSync(gitMarker, "utf8").split(/\r?\n/, 1)[0] ?? "";
  } catch {
    return "";
  }
}

function sanitizeProjectSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "project";
}
