import { stat } from "node:fs/promises";

import {
  type CheckResult,
  checkMemoryDir,
  ENTRY_LINE_RE,
  type FixResult,
  fixMemoryDir,
  parseIndexTruncationMarker,
  reindexMemoryDir,
} from "../../../src/health";
import { resolveProjectCanonical, resolveProjectMemoryDir } from "../../../src/paths";

/**
 * CLI-обёртка навыка check-memory-health (task 2.2 change add-memory-health-skill):
 * первый аргумент — режим check|fix, второй опциональный — каталог памяти (иначе
 * resolveProjectMemoryDir от canonical проекта рабочего каталога — то же правило,
 * что у MCP-сервера); человекочитаемый отчёт в stdout,
 * коды выхода 0/1/2 по спеке (design Decision 4 — тонкая обёртка над src/health.ts).
 */

const USAGE =
  "Использование: bun skills/check-memory-health/scripts/memory-health.ts check|fix|reindex [каталог-памяти]";

const mode = process.argv[2];
if (mode !== "check" && mode !== "fix" && mode !== "reindex") {
  // Неверный режим — ошибка запуска (код 2): код 1 занят «найдены проблемы».
  console.error(USAGE);
  process.exit(2);
}

const memoryDir =
  process.argv[3] ?? resolveProjectMemoryDir(resolveProjectCanonical(process.cwd()));

// Явно заданный каталог обязан существовать: иначе опечатка дала бы чистый отчёт
// «проблем не найдено» (listMemoryFiles глотает ENOENT). Для вычисленного пути
// отсутствие каталога — легитимный чистый проект без памятей, не ошибка.
// Неверный путь — ошибка запуска (код 2): обычный файл дал бы сырой ENOTDIR из readdir.
if (process.argv[3] !== undefined) {
  let exists = false;
  let isDirectory = false;
  try {
    const stats = await stat(memoryDir);
    exists = true;
    isDirectory = stats.isDirectory();
  } catch {}
  if (!isDirectory) {
    const what = exists ? "не является каталогом" : "не существует";
    console.error(`Каталог памяти ${what}: ${memoryDir}`);
    process.exit(2);
  }
}

function reportCheck(result: CheckResult): void {
  if (result.issues.length > 0) {
    console.log(`\nПроблемы frontmatter (${result.issues.length}):`);
    for (const issue of result.issues) {
      console.log(`  ${issue.file}: [${issue.kind}] ${issue.message}`);
    }
  }
  if (result.quarantine.length > 0) {
    console.log(`\nКарантин — недоступны плагину (${result.quarantine.length}):`);
    for (const name of result.quarantine) {
      console.log(`  ${name}`);
    }
  }
  console.log("\nИндекс MEMORY.md:");
  if (result.index.missingEntries.length > 0) {
    console.log(`  нет строки в индексе: ${result.index.missingEntries.join(", ")}`);
  }
  if (result.index.danglingEntries.length > 0) {
    console.log(`  висячие строки (файла нет): ${result.index.danglingEntries.join(", ")}`);
  }
  if (result.index.duplicateEntries.length > 0) {
    console.log(`  повторные строки: ${result.index.duplicateEntries.join(", ")}`);
  }
  const budget = result.index.budget;
  const over: string[] = [];
  if (budget.overLines) over.push("строки");
  if (budget.overChars) over.push("символы");
  const budgetNote = over.length > 0 ? `превышение: ${over.join(", ")}` : "в норме";
  console.log(`  бюджет: ${budget.lines} строк / ${budget.chars} символов — ${budgetNote}`);
  console.log(result.hasProblems ? "\nИтог: найдены проблемы." : "\nИтог: проблем не найдено.");
}

function reportFix(result: FixResult): void {
  const sections: [string, string[]][] = [
    ["Нормализовано frontmatter", result.normalized],
    ["Возвращено из карантина", result.restored],
    ["Добавлено строк в индекс", result.indexAdded],
    ["Удалено висячих строк индекса", result.indexRemoved],
  ];
  for (const [title, names] of sections) {
    console.log(`\n${title} (${names.length}):`);
    for (const name of names) {
      console.log(`  ${name}`);
    }
  }
  console.log(`\nНе исправлено (${result.unfixable.length}):`);
  for (const item of result.unfixable) {
    console.log(`  ${item.file}: ${item.reason}`);
  }
  console.log(
    result.unfixable.length > 0
      ? "\nИтог: часть исправлений не удалась."
      : "\nИтог: все исправления выполнены.",
  );
}

// Ошибка выполнения (EACCES, rename-ENOENT и др.) — код 2 без стека: код 1 только за
// «найдены проблемы / часть исправлений не удалась».
try {
  if (mode === "check") {
    const result = await checkMemoryDir(memoryDir);
    console.log(`Каталог памяти: ${memoryDir}`);
    reportCheck(result);
    process.exitCode = result.hasProblems ? 1 : 0;
  } else if (mode === "reindex") {
    const result = await reindexMemoryDir(memoryDir);
    console.log(`Каталог памяти: ${memoryDir}`);
    const count = result.content.split("\n").filter((line) => ENTRY_LINE_RE.test(line)).length;
    console.log(`\nПамятей в индексе: ${count}`);
    const marker = result.content.split("\n").map(parseIndexTruncationMarker).find(Boolean);
    if (marker === undefined) {
      console.log("Обрезки по бюджету нет.");
    } else {
      // Обрезка — информационная и на код выхода не влияет (код 0); непомещённые памяти
      // ниже честно показывает reportCheck как «нет строки в индексе».
      const missed = marker.total - marker.kept;
      console.log(
        `Индекс обрезан по бюджету: kept ${marker.kept} of ${marker.total}, не попали ${missed}.`,
      );
    }
    reportCheck(result.check);
    process.exitCode = 0;
  } else {
    const result = await fixMemoryDir(memoryDir);
    console.log(`Каталог памяти: ${memoryDir}`);
    reportFix(result);
    process.exitCode = result.unfixable.length > 0 ? 1 : 0;
  }
} catch (error) {
  console.error(`Ошибка выполнения: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
