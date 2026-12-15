import { describe, expect, test } from "bun:test";

import { buildRulesSection } from "./plugin";

// Юнит секции правил (tasks 1.1/1.2, design D1, спек-сценарий «Объявление навыков
// присутствует»): финальный абзац объявляет навыки memory-inventory и
// check-memory-health, существующий текст секции не меняется. Маркер/формат
// system-частей покрыты plugin.context.test.ts — здесь не дублируются.

const MEMORY_DIR = "/tmp/opencode-memory/projects/demo/memory";

describe("buildRulesSection", () => {
  test("заголовок # Memory на месте", () => {
    expect(buildRulesSection(MEMORY_DIR).startsWith("# Memory\n")).toBe(true);
  });

  test("фронтматтер-блок формата памяти не меняется", () => {
    const section = buildRulesSection(MEMORY_DIR);
    expect(section).toContain("```markdown");
    expect(section).toContain("name: <short-kebab-case-slug>");
    expect(section).toContain(
      "description: <one-line summary, used to decide relevance during recall>",
    );
    expect(section).toContain("type: user | feedback | project | reference");
  });

  test("memory_save и memory_list упомянуты как прежде", () => {
    const section = buildRulesSection(MEMORY_DIR);
    expect(section).toContain("`memory_save`");
    expect(section).toContain("`memory_list`");
  });

  test("подставляет memoryDir", () => {
    expect(buildRulesSection(MEMORY_DIR)).toContain(`${MEMORY_DIR}/`);
  });

  test("секция содержит имена навыков memory-inventory и check-memory-health", () => {
    const section = buildRulesSection(MEMORY_DIR);
    expect(section).toContain("memory-inventory");
    expect(section).toContain("check-memory-health");
  });

  test("объявление называет назначение каждого навыка", () => {
    const section = buildRulesSection(MEMORY_DIR);
    expect(section).toMatch(/`memory-inventory`[^`]*review[^`]*cleanup/i);
    expect(section).toMatch(/`check-memory-health`[^`]*health[^`]*fix/i);
  });

  test("объявление указывает вызывать навыки по имени при ревизии/проверке памяти", () => {
    const section = buildRulesSection(MEMORY_DIR);
    expect(section).toMatch(/invoke[^.]*by name/i);
    expect(section).toMatch(/user asks for a memory review[^.]*health check/i);
  });

  test("абзац-объявление — финальный в секции", () => {
    const paragraphs = buildRulesSection(MEMORY_DIR)
      .split("\n\n")
      .filter((paragraph) => paragraph.length > 0);
    const last = paragraphs.at(-1) ?? "";
    expect(last).toContain("memory-inventory");
    expect(last).toContain("check-memory-health");
    expect(last).toContain("by name");
  });
});
