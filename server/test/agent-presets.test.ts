/** Agent 预设：数据目录迁移与旧路径兼容链接、预设 CRUD/工具名校验、精简模式的提示词与工具形态、会话级覆盖。 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_PRESETS, getPreset, listPresets, presetsDir, resolvePreset, saveUserPreset } from "../src/extensions/agent-presets/index.js";
import { ExtensionManager } from "../src/extensions/extension-manager.js";
import { applyToolShaping } from "../src/agent/tool-schemas.js";
import { buildSystemPrompt } from "../src/agent/prompts/prompt-builder.js";
import { MemorySectionBuilder } from "../src/agent/memory-section.js";
import { buildServer } from "../src/app.js";
import type { AgentRunner } from "../src/agent/agent-runner.js";
import type { CoreClient } from "../src/core-client.js";
import { PricingCatalog } from "../src/cost/pricing-catalog.js";
import { EventBus } from "../src/events/event-bus.js";
import { ProviderRegistry } from "../src/providers/provider.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { tempRoot } from "./helpers/temp-roots.js";

async function root(): Promise<string> {
  return tempRoot("owc-agent-presets-");
}

describe("Agent 预设：数据目录迁移与旧路径兼容", () => {
  it("env-sim/personas 迁到 agent-presets/presets，旧路径留符号链接；旧配置键 persona 迁移为 preset", async () => {
    const dataDir = await root();
    await mkdir(path.join(dataDir, "env-sim", "personas"), { recursive: true });
    await writeFile(path.join(dataDir, "env-sim", "personas", "shared.json"), JSON.stringify({
      id: "shared", name: "Shared", identity: "You are shared.", basePrompt: "Shared baseline.",
    }));
    await mkdir(path.join(dataDir, "extensions"), { recursive: true });
    await writeFile(path.join(dataDir, "extensions", "extensions.json"), JSON.stringify({
      version: 1,
      extensions: {
        "env-sim": { enabled: true, config: { persona: "shared" } },
        // 其余默认启用的扩展需要扩展宿主；只留 agent-presets 验证 hostless
        "context-saver": { enabled: false },
        "attention-optimizer": { enabled: false },
        "pdf-to-image": { enabled: false },
      },
    }));

    const presets = await listPresets(dataDir);
    expect(presets.map((preset) => preset.id)).toEqual(expect.arrayContaining(["minimal", "shared"]));
    expect(await readFile(path.join(dataDir, "agent-presets", "presets", "shared.json"), "utf8")).toContain("Shared baseline");
    // 旧路径保留目录链接，短期兼容外部脚本与分享路径
    expect((await stat(path.join(dataDir, "env-sim"))).isDirectory()).toBe(true);
    expect((await stat(path.join(dataDir, "env-sim", "personas", "shared.json"))).isFile()).toBe(true);

    const manager = new ExtensionManager(dataDir);
    await manager.initialize();
    try {
      const extension = manager.list().find((item) => item.id === "agent-presets");
      expect(extension).toMatchObject({ enabled: true, status: "running", config: { preset: "shared" } });
      // 旧键必须清掉：configSchema 是 additionalProperties:false，留着会让配置表单回存被 400 拒绝
      expect(extension?.config).not.toHaveProperty("persona");
      // 默认启用但 server 侧执行：不拉起扩展宿主
      expect(await manager.hostMemory()).toBeNull();
    } finally {
      await manager.close();
    }
  });
});

describe("Agent 预设：标准模式", () => {
  it("内置 standard 为默认预设：标准提示词、白名单工具与 first-turn 项目上下文", async () => {
    const dataDir = await root();
    const standard = BUILTIN_PRESETS.find((preset) => preset.id === "standard");
    expect(standard).toMatchObject({
      name: "标准",
      category: "standard",
      promptStyle: "standard",
      projectContext: "first-turn",
      externalTools: true,
      askTendency: "autonomous",
      identity: "You are an AI agent powered by OpenWebCode.",
    });
    expect(standard?.allowedBuiltIns).toEqual(expect.arrayContaining([
      "bash", "read_file", "read_media", "git_commit", "web_search", "web_fetch",
      "ask_user", "subagent", "task_output", "task_stop", "load_skill",
      "spawn_swarm", "cron_create", "cron_list", "cron_delete",
      "timeline_tree", "timeline_tasks", "timeline_pull", "timeline_read", "timeline_reply",
    ]));
    expect(standard?.allowedBuiltIns).not.toEqual(expect.arrayContaining([
      "write_file", "edit_file", "glob", "grep", "test_runner", "git_status", "git_diff",
      "repo_map", "code_search", "todo_write", "remember",
    ]));
    expect(standard?.basePrompt).toContain("The repository and the conversation are the source of truth.");
    expect(standard?.basePrompt).toContain("Use read_media when an image, video, or audio file is part of the task.");
    expect(standard?.basePrompt).toContain("use timeline_tree and timeline_tasks");
    expect(standard?.basePrompt).toContain("show file paths as `path:line` when useful.");
    expect(standard?.basePrompt).toContain("Prefer direct, simple solutions; prefer existing functions and patterns over new machinery.");
    expect(standard?.basePrompt).toContain("do not duplicate a running background job's work");
    expect(standard?.basePrompt).not.toContain("Ask the user only when the answer materially changes the work");

    await expect(listPresets(dataDir)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "standard", name: "标准", category: "standard", builtin: true }),
    ]));
    // 未设置 / 空串默认落到标准预设；显式 classic 才回退经典
    await expect(resolvePreset(dataDir, {})).resolves.toMatchObject({ id: "standard" });
    await expect(resolvePreset(dataDir, { preset: "" })).resolves.toMatchObject({ id: "standard" });
    await expect(resolvePreset(dataDir, { preset: "classic" })).resolves.toBeNull();
    await expect(resolvePreset(dataDir, { preset: "standard" }, () => undefined, "classic")).resolves.toBeNull();

    // 标准形态不追加 Prompt version，但保留 cwd、工具目录、项目上下文与安全边界。
    const prompt = buildSystemPrompt({
      cwd: "/work/demo",
      tools: [{ name: "bash", description: "Run a command.", inputSchema: { type: "object" } }],
      identity: standard!.identity,
      basePromptOverride: standard!.basePrompt,
      standard: true,
      projectContext: [{ path: "workspace instructions and memory", content: "## AGENTS.md\nFollow rules." }],
      finalConstraints: ["## Safety boundary\n- Stay within the workspace."],
      customAppend: "Be concise.",
    });
    expect(prompt.startsWith("You are an AI agent powered by OpenWebCode.")).toBe(true);
    expect(prompt).toContain("The repository and the conversation are the source of truth.");
    expect(prompt).toContain("Available tools: one-line summary");
    expect(prompt).toContain("<project_context>");
    expect(prompt).toContain("## Safety boundary");
    expect(prompt).toContain("<custom_instructions>");
    expect(prompt).toContain("Current working directory: /work/demo");
    expect(prompt).not.toContain("Prompt version:");
    expect(prompt).not.toContain("Work discipline");
  });

  it("standard 白名单裁剪内置工具，并实现 first-turn 项目上下文与项目 memory 隔离", async () => {
    const dataDir = await root();
    const standard = BUILTIN_PRESETS.find((preset) => preset.id === "standard")!;
    const tools = [
      { name: "bash", description: "Run a command.", inputSchema: { type: "object" } },
      { name: "read_file", description: "Read a file.", inputSchema: { type: "object" } },
      { name: "write_file", description: "Write a file.", inputSchema: { type: "object" } },
      { name: "todo_write", description: "Todos.", inputSchema: { type: "object" } },
      { name: "timeline_tree", description: "Tree.", inputSchema: { type: "object" } },
    ];
    const shaped = applyToolShaping(tools, {
      allowedBuiltIns: new Set(standard.allowedBuiltIns),
      hideBuiltIns: new Set(standard.hideBuiltIns),
      toolDescriptions: new Map(),
      aliases: new Map(),
      externalTools: standard.externalTools,
    });
    expect(shaped.tools.map((tool) => tool.name)).toEqual(["bash", "read_file", "timeline_tree"]);

    const cwd = path.join(dataDir, "work");
    await mkdir(path.join(cwd, ".owc"), { recursive: true });
    await writeFile(path.join(cwd, "CLAUDE.md"), "CLAUDE LOCAL CONTENT\n");
    await writeFile(path.join(cwd, "AGENTS.md"), "AGENTS LOCAL CONTENT\n");
    await writeFile(path.join(cwd, ".owc", "memory.md"), "PROJECT MEMORY SECRET\n");
    await writeFile(path.join(dataDir, "memory.md"), "GLOBAL MEMORY CONTENT\n");
    const memory = new MemorySectionBuilder(dataDir);
    const first = await memory.build(cwd, "first-turn", { firstTurn: true });
    expect(first).toContain("CLAUDE LOCAL CONTENT");
    expect(first).toContain("AGENTS LOCAL CONTENT");
    expect(first).toContain("GLOBAL MEMORY CONTENT");
    expect(first).not.toContain("PROJECT MEMORY SECRET");
    expect(first).not.toContain(".owc/memory.md");
    const later = await memory.build(cwd, "first-turn", { firstTurn: false });
    expect(later).toContain("- CLAUDE.md");
    expect(later).toContain("- AGENTS.md");
    expect(later).not.toContain("CLAUDE LOCAL CONTENT");
    expect(later).not.toContain("AGENTS LOCAL CONTENT");
    expect(later).not.toContain("GLOBAL MEMORY CONTENT");
    expect(later).not.toContain(".owc/memory.md");
  });
});

describe("Agent 预设：Pi 拟态", () => {
  it("内置 pi 预设提供 Pi 1.10.0 提示词、工具形态与英文压缩格式", async () => {
    const dataDir = await root();
    const pi = BUILTIN_PRESETS.find((preset) => preset.id === "pi");
    expect(pi).toMatchObject({
      id: "pi",
      name: "Pi",
      category: "mimicry",
      userAgent: "pi/1.10.0",
      identity: "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
    });
    expect(pi?.basePrompt).toContain("Use edit for targeted changes.");
    expect(pi?.compactOverviewPrompt).toContain("## Goal");
    expect(pi?.compactOverviewPrompt).toContain("## Constraints & Preferences");
    expect(pi?.compactOverviewPrompt).toContain("## Critical Context");
    expect(pi?.hideBuiltIns).toEqual(expect.arrayContaining(["glob", "grep", "web_search", "subagent", "todo_write", "timeline_tree"]));
    expect(pi?.hideBuiltIns).not.toEqual(expect.arrayContaining(["bash", "read_file", "write_file", "edit_file", "read_media"]));
    expect(pi?.aliases.map((alias) => alias.as)).toEqual(["bash", "read", "write", "edit", "read_image"]);

    const builtIns = ["bash", "read_file", "write_file", "edit_file", "read_media", "glob", "web_search"].map((name) => ({
      name,
      description: `${name} original`,
      inputSchema: { type: "object" },
    }));
    const shaped = applyToolShaping(builtIns, {
      hideBuiltIns: new Set(pi!.hideBuiltIns),
      toolDescriptions: new Map(),
      aliases: new Map(pi!.aliases.map((alias) => [alias.as, { from: alias.from, ...(alias.description ? { description: alias.description } : {}), ...(alias.inputSchema ? { inputSchema: alias.inputSchema } : {}), ...(alias.argMap ? { argMap: alias.argMap } : {}) }])),
    });
    expect(shaped.tools.map((tool) => tool.name)).toEqual(["bash", "read", "write", "edit", "read_image"]);
    const editTool = shaped.tools.find((tool) => tool.name === "edit");
    expect(editTool?.inputSchema).toMatchObject({
      required: ["path", "edits"],
      properties: { edits: { type: "array", items: { required: ["oldText", "newText"] } } },
    });

    // ExtensionManager 允许同名别名覆盖（bash -> bash）并应用 Pi 的隐藏清单与提示词。
    await mkdir(path.join(dataDir, "extensions"), { recursive: true });
    await writeFile(path.join(dataDir, "extensions", "extensions.json"), JSON.stringify({
      version: 1,
      extensions: {
        "agent-presets": { enabled: true, config: { preset: "pi" } },
        "context-saver": { enabled: false }, "attention-optimizer": { enabled: false },
        "content-lens": { enabled: false }, "pdf-to-image": { enabled: false },
        "owc-eval": { enabled: false }, "session-format-upgrade": { enabled: false },
        "compact-vault": { enabled: false }, "vision-tools": { enabled: false },
        "timeline": { enabled: false }, "dsh-sync": { enabled: false },
      },
    }));
    const extensions = new ExtensionManager(dataDir);
    await extensions.initialize();
    try {
      const active = await extensions.activeToolShaping(builtIns.map((tool) => tool.name));
      expect(active?.aliases.get("bash")).toMatchObject({ from: "bash" });
      expect(active?.aliases.has("edit")).toBe(true);
      expect(active?.hideBuiltIns.has("glob")).toBe(true);
      const transformed = await extensions.transformPrompt({ sessionId: "s", cwd: dataDir, identity: "", basePrompt: "", productSections: [] });
      expect(transformed).toMatchObject({ identity: pi!.identity, basePromptOverride: pi!.basePrompt, productSections: [] });
    } finally {
      await extensions.close();
    }
  });
});

describe("Agent 预设：精简模式", () => {
  it("内置 minimal 走白名单与精简提示词；未知名与 classic 不启用任何形态", async () => {
    const dataDir = await root();
    const minimal = BUILTIN_PRESETS.find((preset) => preset.id === "minimal");
    expect(minimal).toMatchObject({ promptStyle: "minimal", projectContext: "paths", externalTools: false });
    expect(minimal?.allowedBuiltIns).toEqual(expect.arrayContaining(["bash", "read_file", "edit_file"]));
    expect(minimal?.allowedBuiltIns).not.toEqual(expect.arrayContaining(["write_file", "glob", "grep"]));

    await expect(listPresets(dataDir)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "minimal", name: "精简模式", category: "minimal", builtin: true }),
    ]));
    await expect(resolvePreset(dataDir, { preset: "minimal" })).resolves.toMatchObject({ id: "minimal" });
    // 会话级 classic 覆盖全局预设
    await expect(resolvePreset(dataDir, { preset: "minimal" }, () => undefined, "classic")).resolves.toBeNull();
    await expect(resolvePreset(dataDir, { preset: "nope" })).resolves.toBeNull();
  });

  it("工具形态别名继承源工具的 deferLoading，并允许别名显式覆盖", async () => {
    const tools = [{ name: "bash", description: "Run a command.", inputSchema: { type: "object" }, deferLoading: true }];
    const inherited = applyToolShaping(tools, {
      hideBuiltIns: new Set(),
      toolDescriptions: new Map(),
      aliases: new Map([["shell", { from: "bash" }]]),
    });
    expect(inherited.tools[0]).toMatchObject({ name: "shell", deferLoading: true });
    const overridden = applyToolShaping(tools, {
      hideBuiltIns: new Set(),
      toolDescriptions: new Map(),
      aliases: new Map([["shell", { from: "bash", deferLoading: false }]]),
    });
    expect(overridden.tools[0]).toMatchObject({ name: "shell", deferLoading: false });

    // 预设文件解析必须保留显式 false，否则无法覆盖源工具的 true
    const dataDir = await root();
    await mkdir(path.join(dataDir, "agent-presets", "presets"), { recursive: true });
    await writeFile(path.join(dataDir, "agent-presets", "presets", "alias-false.json"), JSON.stringify({
      id: "alias-false",
      name: "Alias false",
      identity: "",
      basePrompt: "Baseline.",
      aliases: [{ from: "bash", as: "shell", deferLoading: false }],
    }));
    const parsed = await resolvePreset(dataDir, { preset: "alias-false" });
    expect(parsed?.aliases[0]).toMatchObject({ from: "bash", as: "shell", deferLoading: false });
  });

  it("工具形态按白名单裁剪并关闭扩展/MCP 工具；精简提示词不渲染经典框架", () => {
    const tools = [
      { name: "bash", description: "Run a command.", inputSchema: { type: "object" } },
      { name: "read_file", description: "Read a file.", inputSchema: { type: "object" } },
      { name: "write_file", description: "Write a file.", inputSchema: { type: "object" } },
      { name: "glob", description: "List files.", inputSchema: { type: "object" } },
    ];
    const shaped = applyToolShaping(tools, {
      allowedBuiltIns: new Set(["bash", "read_file"]),
      hideBuiltIns: new Set(),
      toolDescriptions: new Map([["bash", "Execute a shell command."]]),
      aliases: new Map(),
      externalTools: false,
    });
    expect(shaped.tools.map((tool) => tool.name)).toEqual(["bash", "read_file"]);
    expect(shaped.tools[0]?.description).toBe("Execute a shell command.");

    const prompt = buildSystemPrompt({
      cwd: "/work/demo",
      tools: shaped.tools,
      minimal: true,
      identity: "You are a coding assistant.",
      basePromptOverride: "You are an expert coding assistant.",
      finalConstraints: ["## Safety boundary\n- Stay within the workspace."],
    });
    expect(prompt.startsWith("You are a coding assistant.")).toBe(true);
    expect(prompt).toContain("Work discipline");
    // 安全边界由核心追加：精简形态也带，预设不可移除
    expect(prompt).toContain("## Safety boundary");
    expect(prompt).toContain("Current working directory: /work/demo");
    // 精简形态：经典框架的段落与版本尾注都不出现
    expect(prompt).not.toContain("## Work discipline");
    expect(prompt).not.toContain("Prompt version:");
    // 预设的额外段落（productSections / 技能目录）在精简形态仍然生效
    const withSections = buildSystemPrompt({
      cwd: "/work/demo",
      tools: shaped.tools,
      minimal: true,
      productSections: ["## Extra guidance\n- Keep it."],
      skillsSection: "Available skills:\n- demo: Demo skill",
    });
    expect(withSections).toContain("## Extra guidance");
    expect(withSections).toContain("Available skills");
  });
});

describe("Agent 预设 REST", () => {
  it("清单/详情/保存/删除与工具目录；非法工具名 400；会话级 preset 校验与生效标识", async () => {
    const dataDir = await root();
    const sessions = new SessionStore(path.join(dataDir, "sessions"));
    await sessions.initialize();
    const pricing = new PricingCatalog(path.join(dataDir, "pricing.json"));
    await pricing.initialize();
    const providers = new ProviderRegistry();
    providers.register({ name: "anthropic", async *streamChat() { yield { type: "done", stopReason: "end_turn" }; } });
    // 存量空 preset 视为未设置，加载时迁移为标准预设。
    await mkdir(path.join(dataDir, "extensions"), { recursive: true });
    await writeFile(path.join(dataDir, "extensions", "extensions.json"), JSON.stringify({
      version: 1,
      extensions: { "agent-presets": { enabled: true, config: { preset: "" } } },
    }));
    const extensions = new ExtensionManager(dataDir);
    await extensions.initialize();
    const app = await buildServer({
      core: {} as CoreClient,
      sessions,
      agent: { isRunning: () => false } as unknown as AgentRunner,
      events: new EventBus(),
      providers,
      pricing,
      extensions,
    });
    try {
      const list = await app.inject({ method: "GET", url: "/api/extensions/agent-presets/presets" });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({ directory: path.join(dataDir, "agent-presets", "presets"), enabled: true, config: { preset: "standard" } });
      const detail = await app.inject({ method: "GET", url: "/api/extensions/agent-presets/presets/minimal" });
      expect(detail.json()).toMatchObject({ id: "minimal", builtin: true, promptStyle: "minimal" });
      const standardDetail = await app.inject({ method: "GET", url: "/api/extensions/agent-presets/presets/standard" });
      expect(standardDetail.json()).toMatchObject({ id: "standard", category: "standard", builtin: true, promptStyle: "standard", projectContext: "first-turn" });
      const transformed = await extensions.transformPrompt({ sessionId: "s", cwd: dataDir, identity: "", basePrompt: "", productSections: [] });
      expect(transformed).toMatchObject({
        promptStyle: "standard",
        projectContext: "first-turn",
        askTendency: "autonomous",
        identity: "You are an AI agent powered by OpenWebCode.",
      });
      const tools = await app.inject({ method: "GET", url: "/api/extensions/agent-presets/tools" });
      expect(tools.json().tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["bash", "edit_file"]));

      const saved = await app.inject({ method: "POST", url: "/api/extensions/agent-presets/presets", payload: {
        id: "mine", name: "Mine", identity: "You are mine.", basePrompt: "Baseline.", promptStyle: "minimal", allowedBuiltIns: ["bash", "read_file"],
      } });
      expect(saved.statusCode).toBe(201);
      expect(saved.json()).toMatchObject({ id: "mine", category: "custom", builtin: false });
      expect(await getPreset(dataDir, "mine")).toMatchObject({ allowedBuiltIns: ["bash", "read_file"] });
      const bad = await app.inject({ method: "POST", url: "/api/extensions/agent-presets/presets", payload: {
        id: "bad", name: "Bad", identity: "x", basePrompt: "y", allowedBuiltIns: ["not_a_tool"],
      } });
      expect(bad.statusCode).toBe(400);
      const noBash = await app.inject({ method: "POST", url: "/api/extensions/agent-presets/presets", payload: {
        id: "nobash", name: "No bash", identity: "x", basePrompt: "y", promptStyle: "minimal", allowedBuiltIns: ["read_file"],
      } });
      expect(noBash.statusCode).toBe(400);
      expect((await app.inject({ method: "DELETE", url: "/api/extensions/agent-presets/presets/mine" })).statusCode).toBe(200);

      const session = await sessions.create({ cwd: dataDir, provider: "anthropic", model: "m" });
      const put = (payload: Record<string, unknown>) => app.inject({ method: "PUT", url: `/api/sessions/${session.id}/config`, payload });
      expect((await put({ preset: "minimal" })).statusCode).toBe(200);
      expect(await sessions.getMeta(session.id)).toMatchObject({ preset: "minimal" });
      expect((await put({ preset: "nope" })).statusCode).toBe(400);
      expect((await put({ preset: "classic" })).statusCode).toBe(200);
      expect(await sessions.getMeta(session.id)).toMatchObject({ preset: "classic" });
      const detailResponse = await app.inject({ method: "GET", url: `/api/sessions/${session.id}` });
      expect(detailResponse.json()).toMatchObject({ preset: "classic", activePreset: null });
      await put({ preset: "minimal" });
      const active = await app.inject({ method: "GET", url: `/api/sessions/${session.id}` });
      expect(active.json()).toMatchObject({ activePreset: { id: "minimal", name: "精简模式", category: "minimal" } });
      // 会话头走 limit 分页分支，同样要带生效预设
      const tail = await app.inject({ method: "GET", url: `/api/sessions/${session.id}?limit=10` });
      expect(tail.json()).toMatchObject({ activePreset: { id: "minimal" } });
      // 清空回到跟随全局默认
      await put({ preset: "" });
      expect(await sessions.getMeta(session.id)).not.toHaveProperty("preset");
    } finally {
      await app.close();
      await extensions.close();
    }
  });
});

describe("Agent 预设：内置覆盖的显式清空语义", () => {
  it("显式 aliases: [] 清空内置别名；旧覆盖文件缺 aliases 键仍继承内置；classic 可取消精简白名单", async () => {
    const dataDir = await root();
    const pi = BUILTIN_PRESETS.find((preset) => preset.id === "pi")!;
    await saveUserPreset(dataDir, { ...pi, aliases: [] });
    const piDetail = await getPreset(dataDir, "pi");
    expect(piDetail?.overridden).toBe(true);
    expect(piDetail?.aliases).toEqual([]);

    // 旧格式覆盖文件（没有 aliases 字段）仍继承内置别名，不能被显式清空语义误伤。
    const claudeCode = BUILTIN_PRESETS.find((preset) => preset.id === "claude-code")!;
    await writeFile(path.join(presetsDir(dataDir), "claude-code.json"), JSON.stringify({
      id: "claude-code", name: "My Claude Code", identity: "You are Claude Code.", basePrompt: "Custom baseline.",
    }));
    const merged = await getPreset(dataDir, "claude-code");
    expect(merged?.aliases).toEqual(claudeCode.aliases);
    expect(merged?.name).toBe("My Claude Code");

    // 编辑内置 minimal 并取消精简形态：promptStyle classic + allowedBuiltIns [] 必须可以保存并覆盖内置白名单。
    const minimal = BUILTIN_PRESETS.find((preset) => preset.id === "minimal")!;
    await expect(saveUserPreset(dataDir, { ...minimal, promptStyle: "classic", allowedBuiltIns: [] })).resolves.toMatchObject({
      promptStyle: "classic", allowedBuiltIns: [],
    });
    const minimalDetail = await getPreset(dataDir, "minimal");
    expect(minimalDetail?.promptStyle).toBe("classic");
    expect(minimalDetail?.allowedBuiltIns).toEqual([]);
    // 但未声明 promptStyle 仍按 minimal 校验，必须保留 bash。
    await expect(saveUserPreset(dataDir, { ...minimal, ...{ promptStyle: undefined }, allowedBuiltIns: ["read_file"] })).rejects.toThrow("must keep \"bash\"");
  });
});


describe("Agent 预设：询问倾向字段", () => {
  it("standard 风格预设保存/读取 askTendency 与自定义倾向提示词；旧覆盖继承内置默认", async () => {
    const dataDir = await root();
    const standard = BUILTIN_PRESETS.find((preset) => preset.id === "standard")!;
    await saveUserPreset(dataDir, {
      ...standard,
      askTendency: "wishful",
      askTendencyPrompt: "CUSTOM ASK STYLE",
    });
    expect(await getPreset(dataDir, "standard")).toMatchObject({
      askTendency: "wishful",
      askTendencyPrompt: "CUSTOM ASK STYLE",
    });

    // 旧覆盖文件没有 askTendency 字段：继承内置 standard 的 autonomous。
    await writeFile(path.join(presetsDir(dataDir), "standard.json"), JSON.stringify({
      id: "standard", name: "Old override", identity: "You are custom.", basePrompt: "Custom baseline.",
    }));
    expect(await getPreset(dataDir, "standard")).toMatchObject({ askTendency: "autonomous" });

    await expect(saveUserPreset(dataDir, {
      ...standard,
      askTendency: "frequent",
      askTendencyPrompt: "x".repeat(4001),
    })).rejects.toThrow(/askTendencyPrompt exceeds 4000 characters/);
  });
});
