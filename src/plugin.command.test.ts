import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flushLog } from "./log";
import { resolveMemoryRoot } from "./paths";
import pluginDefault, {
  type CommandDefinition,
  type CommandInvocation,
  type MemorySkill,
  type MemoryTool,
  NATIVE_TOOLS_ENV,
  type PluginContext,
  renderCommandTemplate,
} from "./plugin";

// Тесты слэш-команд (tasks 2.1/2.2, design D2/D3, спека skill-commands): setup делает
// ровно один command.transform с двумя editor.add в v2-формате { name, description,
// execute }; execute подставляет аргументы пользователя вместо $ARGUMENTS и отправляет
// промпт через session.prompt. Регистрация — вне env-гейта нативных тулов. Деградации —
// без throw: нет command-домена, нет session.prompt, ошибка transform/prompt логируется,
// setup и остальные регистрации целы. Изоляция лога не нужна: XDG прелоадится
// (bunfig.toml), лог копится между файлами — только contains уникальных подстрок
// («command-домен»/«prompt-домен» не коллидируют с skill-сообщениями).

function emptyEventFeed(): AsyncIterable<never> {
  return (async function* () {})();
}

interface HookCapture {
  calls: number;
}

interface CommandCapture {
  transformCalls: number;
  entries: CommandDefinition[];
  disposed: boolean;
}

function createCommandContext(options: { withCommand?: boolean; withPrompt?: boolean } = {}): {
  context: PluginContext;
  added: MemoryTool[];
  skills: MemorySkill[];
  hooks: HookCapture;
  commands: CommandCapture;
  prompts: { sessionID: string; text: string }[];
} {
  const { withCommand = true, withPrompt = true } = options;
  const added: MemoryTool[] = [];
  const skills: MemorySkill[] = [];
  const prompts: { sessionID: string; text: string }[] = [];
  const hooks: HookCapture = { calls: 0 };
  const commands: CommandCapture = { transformCalls: 0, entries: [], disposed: false };
  const context: PluginContext = {
    location: { project: { canonical: "plugin-command-test-project" } },
    tool: {
      transform: async (apply) => {
        apply({ add: (tool) => added.push(tool) });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async () => {
        hooks.calls += 1;
        return { dispose: async () => {} };
      },
      get: async ({ sessionID }) => ({ id: sessionID }),
      ...(withPrompt
        ? {
            prompt: async (input) => {
              prompts.push(input);
            },
          }
        : {}),
    },
    event: { subscribe: () => emptyEventFeed() },
    skill: {
      transform: async (apply) => {
        apply({ add: (entry) => skills.push(entry) });
        return { dispose: async () => {} };
      },
    },
    ...(withCommand
      ? {
          command: {
            transform: async (apply) => {
              commands.transformCalls += 1;
              apply({ add: (entry) => commands.entries.push(entry) });
              return {
                dispose: async () => {
                  commands.disposed = true;
                },
              };
            },
          },
        }
      : {}),
  };
  return { context, added, skills, hooks, commands, prompts };
}

// Регистрация команд — вне env-гейта: тесты гоняют setup без флага нативных тулов.
async function setupWithoutNativeTools(context: PluginContext): Promise<() => Promise<void>> {
  const previous = process.env[NATIVE_TOOLS_ENV];
  delete process.env[NATIVE_TOOLS_ENV];
  try {
    return await pluginDefault.setup(context);
  } finally {
    if (previous !== undefined) process.env[NATIVE_TOOLS_ENV] = previous;
  }
}

// Вариант с флагом: команды обязаны зарегистрироваться и при включённых нативных тулах.
async function setupWithNativeTools(context: PluginContext): Promise<() => Promise<void>> {
  const previous = process.env[NATIVE_TOOLS_ENV];
  process.env[NATIVE_TOOLS_ENV] = "1";
  try {
    return await pluginDefault.setup(context);
  } finally {
    if (previous === undefined) delete process.env[NATIVE_TOOLS_ENV];
    else process.env[NATIVE_TOOLS_ENV] = previous;
  }
}

async function readPluginLog(): Promise<string> {
  await flushLog();
  return Bun.file(join(resolveMemoryRoot(), "plugin.log")).text();
}

const SORTED_COMMAND_NAMES = ["check-memory-health", "memory-inventory"];
const SORTED_TOOL_NAMES = ["memory_list", "memory_save"];

describe("plugin: слэш-команды навыков", () => {
  test("setup делает ровно один command.transform с двумя командами в v2-формате, вне env-гейта", async () => {
    const { context, added, skills, hooks, commands } = createCommandContext();
    const cleanup = await setupWithoutNativeTools(context);
    try {
      expect(commands.transformCalls).toBe(1);
      expect(commands.entries.length).toBe(2);
      expect(commands.entries.map((command) => command.name).sort()).toEqual(SORTED_COMMAND_NAMES);
      for (const command of commands.entries) {
        expect(typeof command.execute).toBe("function");
        expect(typeof command.description).toBe("string");
        expect(command.description.length).toBeGreaterThan(0);
      }
      // Без NATIVE_TOOLS_ENV нативных тулов нет, остальные регистрации целы.
      expect(added).toEqual([]);
      expect(hooks.calls).toBe(1);
      expect(skills.map((skill) => skill.name).sort()).toEqual(SORTED_COMMAND_NAMES);
      // Registration команд диспозится через registrations в cleanup.
      await cleanup();
      expect(commands.disposed).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("регистрация команд сохраняется с флагом OCM991_NATIVE_TOOLS=1", async () => {
    const { context, added, commands } = createCommandContext();
    const cleanup = await setupWithNativeTools(context);
    try {
      expect(commands.transformCalls).toBe(1);
      expect(commands.entries.map((command) => command.name).sort()).toEqual(SORTED_COMMAND_NAMES);
      // Гейт при этом работает: с флагом зарегистрированы и нативные тула.
      expect(added.map((tool) => tool.name).sort()).toEqual(SORTED_TOOL_NAMES);
    } finally {
      await cleanup();
    }
  });

  test("execute подставляет аргументы вместо $ARGUMENTS и отправляет session.prompt", async () => {
    const { context, commands, prompts } = createCommandContext();
    const cleanup = await setupWithoutNativeTools(context);
    try {
      const args = "сводка по типам памяти";
      for (const command of commands.entries) {
        await command.execute({ sessionID: "sess-12345678", prompt: { text: args } });
      }
      expect(prompts.length).toBe(2);
      for (const command of commands.entries) {
        const sent = prompts.find((prompt) => prompt.text.includes(command.name));
        expect(sent).toBeDefined();
        expect(sent?.sessionID).toBe("sess-12345678");
        // Имя навыка в шаблоне, аргументы подставлены, маркера больше нет.
        expect(sent?.text).toContain(command.name);
        expect(sent?.text).toContain(args);
        expect(sent?.text).not.toContain("$ARGUMENTS");
      }
    } finally {
      await cleanup();
    }
  });

  test("execute пробрасывает вложения и delivery вызова в session.prompt", async () => {
    const { context, commands, prompts } = createCommandContext();
    const cleanup = await setupWithoutNativeTools(context);
    try {
      const command = commands.entries.find((candidate) => candidate.name === "memory-inventory");
      if (command === undefined) throw new Error("команда memory-inventory не зарегистрирована");
      await command.execute({
        sessionID: "sess-12345678",
        prompt: { text: "аргументы", files: [{ uri: "file:///tmp/notes.md" }] },
        delivery: "queue",
      });
      const sent = prompts[0] as {
        text: string;
        files?: { uri: string }[];
        delivery?: string;
      };
      expect(sent?.delivery).toBe("queue");
      expect(sent?.files).toEqual([{ uri: "file:///tmp/notes.md" }]);
      expect(sent?.text).toContain("аргументы");
    } finally {
      await cleanup();
    }
  });

  test("нет command-домена: setup успешен, остальные регистрации целы, деградация в логе", async () => {
    const { context, skills, hooks, commands } = createCommandContext({ withCommand: false });
    const cleanup = await setupWithoutNativeTools(context);
    try {
      expect(commands.transformCalls).toBe(0);
      expect(commands.entries.length).toBe(0);
      expect(hooks.calls).toBe(1);
      expect(skills.map((skill) => skill.name).sort()).toEqual(SORTED_COMMAND_NAMES);
      const log = await readPluginLog();
      expect(log).toContain("command-домен недоступен — команды пропущены");
    } finally {
      await cleanup();
    }
  });

  test("session.prompt недоступен: execute не бросает, промпт не отправлен, деградация в логе", async () => {
    const { context, commands, prompts } = createCommandContext({ withPrompt: false });
    const cleanup = await setupWithoutNativeTools(context);
    try {
      const command = commands.entries.find((candidate) => candidate.name === "memory-inventory");
      if (command === undefined) throw new Error("команда memory-inventory не зарегистрирована");
      await command.execute({ sessionID: "sess-12345678", prompt: { text: "аргументы" } });
      expect(prompts.length).toBe(0);
      const log = await readPluginLog();
      expect(log).toContain("prompt-домен недоступен — промпт не отправлен (/memory-inventory)");
    } finally {
      await cleanup();
    }
  });

  test("ошибка session.prompt: execute не бросает, ошибка в логе", async () => {
    const { context, commands, prompts } = createCommandContext();
    context.session.prompt = async () => {
      throw new Error("prompt сломан");
    };
    const cleanup = await setupWithoutNativeTools(context);
    try {
      const command = commands.entries.find(
        (candidate) => candidate.name === "check-memory-health",
      );
      if (command === undefined) throw new Error("команда check-memory-health не зарегистрирована");
      await command.execute({ sessionID: "sess-12345678", prompt: { text: "аргументы" } });
      expect(prompts.length).toBe(0);
      const log = await readPluginLog();
      expect(log).toContain("/check-memory-health — ошибка отправки промпта");
    } finally {
      await cleanup();
    }
  });

  test("execute без prompt.text (несовпадающий хост): не бросает, деградация в логе", async () => {
    const { context, commands, prompts } = createCommandContext();
    const cleanup = await setupWithoutNativeTools(context);
    try {
      const command = commands.entries.find((candidate) => candidate.name === "memory-inventory");
      if (command === undefined) throw new Error("команда memory-inventory не зарегистрирована");
      await command.execute({ sessionID: "sess-12345678" } as CommandInvocation);
      expect(prompts.length).toBe(0);
      const log = await readPluginLog();
      expect(log).toContain("/memory-inventory — неверная форма вызова: нет prompt.text");
    } finally {
      await cleanup();
    }
  });

  test("ошибка command.transform: setup продолжается, context-hook и навыки зарегистрированы", async () => {
    const { context, skills, hooks, commands } = createCommandContext();
    context.command = {
      transform: () => Promise.reject(new Error("transform сломан")),
    };
    const cleanup = await setupWithoutNativeTools(context);
    try {
      expect(commands.entries.length).toBe(0);
      expect(hooks.calls).toBe(1);
      expect(skills.length).toBe(2);
      const log = await readPluginLog();
      expect(log).toContain("ошибка регистрации команд — пропуск");
    } finally {
      await cleanup();
    }
  });
});

describe("renderCommandTemplate", () => {
  test("заменяет все вхождения $ARGUMENTS на текст пользователя", () => {
    expect(renderCommandTemplate("Run skill: $ARGUMENTS (was $ARGUMENTS)", "fix all")).toBe(
      "Run skill: fix all (was fix all)",
    );
  });

  test("без маркера текст дописывается в конец шаблона", () => {
    const result = renderCommandTemplate("Run the skill", "fix all");
    expect(result).not.toContain("$ARGUMENTS");
    expect(result.startsWith("Run the skill")).toBe(true);
    expect(result.endsWith("fix all")).toBe(true);
  });

  test("пустые аргументы: метка «User arguments: » вырезается, без висячего хвоста", () => {
    expect(renderCommandTemplate("Run the `skill` skill. User arguments: $ARGUMENTS", "")).toBe(
      "Run the `skill` skill.",
    );
    expect(renderCommandTemplate("Run skill: $ARGUMENTS", "")).toBe("Run skill:");
  });

  test("аргументы с replace-паттернами ($&, $$) передаются дословно", () => {
    const args = "fix $& and $$ and $' x";
    expect(renderCommandTemplate("Run skill: $ARGUMENTS", args)).toBe(`Run skill: ${args}`);
  });
});
