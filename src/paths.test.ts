import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  canonicalizePath,
  resolveMemoryRoot,
  resolveProjectCanonical,
  resolveProjectMemoryDir,
} from "./paths";

describe("resolveMemoryRoot", () => {
  test("XDG_DATA_HOME перенаправляет корень", () => {
    expect(resolveMemoryRoot({ XDG_DATA_HOME: "/tmp/xdg" })).toBe("/tmp/xdg/opencode-memory");
  });

  test("без XDG_DATA_HOME — $HOME/.local/share/opencode-memory", () => {
    expect(resolveMemoryRoot({ HOME: "/home/u" })).toBe("/home/u/.local/share/opencode-memory");
  });

  test("без HOME — фолбэк на ~", () => {
    expect(resolveMemoryRoot({})).toBe("~/.local/share/opencode-memory");
  });

  test("пустая строка XDG_DATA_HOME/HOME считается отсутствующей — не корень ФС", () => {
    expect(resolveMemoryRoot({ XDG_DATA_HOME: "", HOME: "/home/u" })).toBe(
      "/home/u/.local/share/opencode-memory",
    );
    expect(resolveMemoryRoot({ XDG_DATA_HOME: "", HOME: "" })).toBe(
      "~/.local/share/opencode-memory",
    );
  });
});

describe("resolveProjectMemoryDir", () => {
  test("каталог <memoryRoot>/projects/<slug>-<hash16>/memory", () => {
    expect(resolveProjectMemoryDir("/Users/u/proj", { HOME: "/home/u" })).toBe(
      "/home/u/.local/share/opencode-memory/projects/proj-b644c69dd2152300/memory",
    );
  });

  test("хэш детерминирован: одинаковый canonical → одинаковый <hash16> из 16 hex-символов", () => {
    const first = resolveProjectMemoryDir("/Users/u/proj", { HOME: "/home/u" });
    const second = resolveProjectMemoryDir("/Users/u/proj", { HOME: "/home/u" });
    expect(first).toBe(second);
    const dirName = first.split("/").at(-2) ?? "";
    const hash = dirName.slice(dirName.lastIndexOf("-") + 1);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe("b644c69dd2152300");
  });

  test("разные canonical → разные каталоги (изоляция проектов)", () => {
    const a = resolveProjectMemoryDir("/a/app", { HOME: "/home/u" });
    const b = resolveProjectMemoryDir("/b/app", { HOME: "/home/u" });
    expect(a).not.toBe(b);
    expect(a).toBe("/home/u/.local/share/opencode-memory/projects/app-8463b3739d7559cc/memory");
    expect(b).toBe("/home/u/.local/share/opencode-memory/projects/app-b6bec32a2e850d8b/memory");
  });

  test("XDG_DATA_HOME перенаправляет корень для проектного каталога", () => {
    expect(resolveProjectMemoryDir("/w/p", { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/opencode-memory/projects/p-6153bc205717a804/memory",
    );
    expect(resolveProjectMemoryDir("/w/p", {})).toBe(
      "~/.local/share/opencode-memory/projects/p-6153bc205717a804/memory",
    );
  });

  test("slug: пробелы → «-», lowercase, точки сохраняются", () => {
    expect(resolveProjectMemoryDir("/w/Hello World", { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/opencode-memory/projects/hello-world-b64431b14f46790d/memory",
    );
    expect(resolveProjectMemoryDir("/w/MY.Project.Final", { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/opencode-memory/projects/my.project.final-a4cb3f47eb18ba13/memory",
    );
  });

  test("slug: кириллица в basename → «-», вырожденный slug → «project»", () => {
    expect(resolveProjectMemoryDir("/w/Мой Проект", { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/opencode-memory/projects/project-68e6d5b01a944832/memory",
    );
  });

  test("slug: длинный basename обрезается до 48 символов", () => {
    const long = `/tmp/${"a".repeat(60)}`;
    expect(resolveProjectMemoryDir(long, { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      `/tmp/xdg/opencode-memory/projects/${"a".repeat(48)}-bb47a225d2d90962/memory`,
    );
  });
});

describe("canonicalizePath", () => {
  test("симлинк → realpath", () => {
    const raw = mkdtempSync(join(tmpdir(), "paths-canon-"));
    const real = realpathSync(raw);
    const link = join(dirname(raw), `paths-canon-link-${basename(raw)}`);
    symlinkSync(raw, link, "dir");
    try {
      expect(canonicalizePath(link)).toBe(real);
      expect(canonicalizePath(`${link}/`)).toBe(real);
    } finally {
      rmSync(link, { force: true });
      rmSync(raw, { recursive: true, force: true });
    }
  });

  test("хвостовой «/» и «./» схлопываются", () => {
    const raw = mkdtempSync(join(tmpdir(), "paths-slash-"));
    const real = realpathSync(raw);
    try {
      expect(canonicalizePath(`${raw}/`)).toBe(real);
      expect(canonicalizePath(`${raw}/./`)).toBe(real);
    } finally {
      rmSync(raw, { recursive: true, force: true });
    }
  });

  // На win32 path.resolve подставляет корень cwd/диск — POSIX-литерал недостижим; кейсы только для POSIX.
  test.skipIf(process.platform === "win32")("POSIX-литералы схлопываются без исключения", () => {
    expect(canonicalizePath("/elsewhere/project/")).toBe("/elsewhere/project");
    expect(canonicalizePath("/elsewhere/./project/")).toBe("/elsewhere/project");
  });

  test.skipIf(process.platform === "win32")(
    "несуществующий абсолютный путь → лексическая нормализация без исключения",
    () => {
      expect(canonicalizePath("/elsewhere/a/../project/")).toBe("/elsewhere/project");
    },
  );

  test("относительное значение возвращается как есть", () => {
    expect(canonicalizePath("relative/path")).toBe("relative/path");
    expect(canonicalizePath("relative/path/")).toBe("relative/path/");
    expect(canonicalizePath("./relative")).toBe("./relative");
  });
});

describe("resolveProjectCanonical", () => {
  test("подкаталог с каталогом .git → корень", () => {
    const root = mkdtempSync(join(tmpdir(), "paths-git-"));
    try {
      mkdirSync(join(root, ".git"));
      const sub = join(root, "a", "b");
      mkdirSync(sub, { recursive: true });
      expect(resolveProjectCanonical(sub)).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("каталог .hg → корень", () => {
    const root = mkdtempSync(join(tmpdir(), "paths-hg-"));
    try {
      mkdirSync(join(root, ".hg"));
      const sub = join(root, "nested");
      mkdirSync(sub);
      expect(resolveProjectCanonical(sub)).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("вложенные репозитории → ближайший маркер", () => {
    const outer = mkdtempSync(join(tmpdir(), "paths-nested-"));
    try {
      mkdirSync(join(outer, ".git"));
      const inner = join(outer, "packages", "inner");
      mkdirSync(inner, { recursive: true });
      mkdirSync(join(inner, ".git"));
      const sub = join(inner, "src");
      mkdirSync(sub);
      expect(resolveProjectCanonical(sub)).toBe(realpathSync(inner));
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("старт в корне → тот же canonical", () => {
    const root = mkdtempSync(join(tmpdir(), "paths-root-"));
    try {
      mkdirSync(join(root, ".git"));
      expect(resolveProjectCanonical(root)).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("симлинк на репозиторий и его подкаталог → realpath корня", () => {
    const root = mkdtempSync(join(tmpdir(), "paths-sym-"));
    const real = realpathSync(root);
    const link = join(dirname(root), `paths-sym-link-${basename(root)}`);
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, "sub"));
      symlinkSync(root, link, "dir");
      expect(resolveProjectCanonical(link)).toBe(real);
      expect(resolveProjectCanonical(join(link, "sub"))).toBe(real);
    } finally {
      rmSync(link, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("симлинк из репозитория A внутрь репозитория B → корень B (как у хоста)", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-sym-cross-"));
    try {
      const repoA = join(base, "repo-a");
      const repoB = join(base, "repo-b");
      mkdirSync(join(repoA, ".git"), { recursive: true });
      mkdirSync(join(repoA, "tools"));
      mkdirSync(join(repoB, ".git"), { recursive: true });
      mkdirSync(join(repoB, "pkg", "sub"), { recursive: true });
      symlinkSync(join(repoB, "pkg"), join(repoA, "tools", "link"), "dir");
      const viaLink = join(repoA, "tools", "link");
      expect(resolveProjectCanonical(viaLink)).toBe(realpathSync(repoB));
      expect(resolveProjectCanonical(join(viaLink, "sub"))).toBe(realpathSync(repoB));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("без маркера → сам каталог (включая подкаталог без VCS)", () => {
    const root = mkdtempSync(join(tmpdir(), "paths-novcs-"));
    try {
      const sub = join(root, "sub");
      mkdirSync(sub);
      expect(resolveProjectCanonical(root)).toBe(realpathSync(root));
      expect(resolveProjectCanonical(sub)).toBe(realpathSync(sub));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "несуществующий /elsewhere/project/ → лексическая нормализация",
    () => {
      expect(resolveProjectCanonical("/elsewhere/project/")).toBe("/elsewhere/project");
      expect(resolveProjectCanonical("/elsewhere/./project/")).toBe("/elsewhere/project");
    },
  );

  test.skipIf(process.platform === "win32")("корень ФС «/» → «/»", () => {
    expect(resolveProjectCanonical("/")).toBe("/");
  });
});

describe("resolveProjectCanonical: .git-файл", () => {
  test("связанный worktree с абсолютным gitdir → canonical главного worktree", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-wt-abs-"));
    try {
      const main = join(base, "main");
      const wtGitdir = join(main, ".git", "worktrees", "feat");
      mkdirSync(wtGitdir, { recursive: true });
      const wt = join(base, "wt");
      const wtSub = join(wt, "src");
      mkdirSync(wtSub, { recursive: true });
      writeFileSync(join(wt, ".git"), `gitdir: ${wtGitdir}\n`);
      expect(resolveProjectCanonical(wt)).toBe(realpathSync(main));
      expect(resolveProjectCanonical(wtSub)).toBe(realpathSync(main));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("связанный worktree с относительным gitdir → canonical главного worktree", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-wt-rel-"));
    try {
      const main = join(base, "main");
      const wtGitdir = join(main, ".git", "worktrees", "wt-1");
      mkdirSync(wtGitdir, { recursive: true });
      const wt = join(base, "wt");
      const wtSub = join(wt, "nested");
      mkdirSync(wtSub, { recursive: true });
      writeFileSync(join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt-1\n");
      expect(resolveProjectCanonical(wt)).toBe(realpathSync(main));
      expect(resolveProjectCanonical(wtSub)).toBe(realpathSync(main));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("сабмодуль gitdir: ../.git/modules/<имя> → каталог маркера", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-submod-"));
    try {
      mkdirSync(join(base, ".git", "modules", "sub"), { recursive: true });
      const sub = join(base, "sub");
      const subNested = join(sub, "lib");
      mkdirSync(subNested, { recursive: true });
      writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
      expect(resolveProjectCanonical(sub)).toBe(realpathSync(sub));
      expect(resolveProjectCanonical(subNested)).toBe(realpathSync(sub));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("репозиторий без главного worktree: gitdir: <X>.git/worktrees/<имя> → каталог маркера", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-bare-wt-"));
    try {
      const bareGitdir = join(base, "repo.git", "worktrees", "wt-1");
      mkdirSync(bareGitdir, { recursive: true });
      const wt = join(base, "wt");
      mkdirSync(wt);
      writeFileSync(join(wt, ".git"), `gitdir: ${bareGitdir}\n`);
      expect(resolveProjectCanonical(wt)).toBe(realpathSync(wt));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("файл .git без gitdir: или с пустым путём → каталог маркера", () => {
    const base = mkdtempSync(join(tmpdir(), "paths-bad-gitfile-"));
    try {
      const noPrefix = join(base, "no-prefix");
      const emptyPath = join(base, "empty-path");
      mkdirSync(noPrefix);
      mkdirSync(emptyPath);
      writeFileSync(join(noPrefix, ".git"), "not a gitdir line\n");
      writeFileSync(join(emptyPath, ".git"), "gitdir:   \n");
      expect(resolveProjectCanonical(noPrefix)).toBe(realpathSync(noPrefix));
      expect(resolveProjectCanonical(emptyPath)).toBe(realpathSync(emptyPath));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // На win32 chmod не делает файл нечитаемым (только read-only) — gitdir прочитается и regex сработает; кейс только для POSIX.
  test.skipIf(process.platform === "win32")(
    "нечитаемый файл .git → каталог маркера (без исключения)",
    () => {
      const base = mkdtempSync(join(tmpdir(), "paths-unread-gitfile-"));
      const locked = join(base, "locked");
      try {
        mkdirSync(locked);
        writeFileSync(join(locked, ".git"), "gitdir: /elsewhere/main/.git/worktrees/feat\n");
        chmodSync(join(locked, ".git"), 0o000);
        expect(resolveProjectCanonical(locked)).toBe(realpathSync(locked));
      } finally {
        chmodSync(join(locked, ".git"), 0o644);
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});
