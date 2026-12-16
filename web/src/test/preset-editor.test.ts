import { describe, expect, it } from "vitest";
import { buildPresetInput, type PresetDraft } from "../settings/sections/agent-presets";
import type { PresetDetail } from "../lib/contracts";

const source: PresetDetail = {
  id: "pi",
  name: "Pi",
  description: "Pi preset",
  category: "mimicry",
  builtin: true,
  overridden: true,
  identity: "You are pi.",
  basePrompt: "Base prompt.",
  productSections: ["products"],
  hideBuiltIns: ["glob", "grep"],
  allowedBuiltIns: ["bash", "read_file"],
  promptStyle: "standard",
  projectContext: "first-turn",
  externalTools: true,
  aliases: [{ from: "read_file", as: "read" }],
  toolDescriptions: { bash: "Run a command" },
  firstTurnOnlyTools: ["bash"],
  userAgent: "pi/1.10.0",
};

const draft: PresetDraft = {
  id: "pi-copy",
  name: "Pi copy",
  description: "Copied",
  identity: "You are pi.",
  basePrompt: "Base prompt.",
  initPrompt: "",
  compactOverviewPrompt: "",
  compactToolcallsPrompt: "",
  aliasesText: "[]",
  promptStyle: "classic",
};

describe("预设编辑器提交体", () => {
  it("原样回传 source 中未编辑的字段，并显式清空 classic 的 allowedBuiltIns 与 aliases", () => {
    const body = buildPresetInput(source, draft, { aliases: [], allowedBuiltIns: ["read_file"], externalTools: false });
    expect(body).toMatchObject({
      id: "pi-copy",
      name: "Pi copy",
      description: "Copied",
      category: "mimicry",
      productSections: ["products"],
      hideBuiltIns: ["glob", "grep"],
      projectContext: "first-turn",
      externalTools: false,
      aliases: [],
      allowedBuiltIns: [],
      promptStyle: "classic",
      toolDescriptions: { bash: "Run a command" },
      firstTurnOnlyTools: ["bash"],
      userAgent: "pi/1.10.0",
    });
  });

  it("minimal/standard 形态保证 bash 在白名单；externalTools 无条件提交", () => {
    const minimal = buildPresetInput(undefined, { ...draft, id: "custom", name: "Custom", promptStyle: "minimal" }, { aliases: [], allowedBuiltIns: ["read_file"], externalTools: false });
    expect(minimal.allowedBuiltIns).toEqual(["bash", "read_file"]);
    expect(minimal.externalTools).toBe(false);
    const standard = buildPresetInput(source, { ...draft, promptStyle: "standard" }, { aliases: [], allowedBuiltIns: ["timeline_read"], externalTools: true });
    expect(standard.allowedBuiltIns).toEqual(["bash", "timeline_read"]);
    expect(standard.externalTools).toBe(true);
    expect(standard.productSections).toEqual(["products"]);
    expect(standard.askTendency).toBe("autonomous");
    expect(standard.askTendencyPrompt).toBeUndefined();
  });

  it("仅 standard 风格提交 askTendency 与自定义倾向风格提示词", () => {
    const standard = buildPresetInput(source, {
      ...draft,
      promptStyle: "standard",
      askTendency: "wishful",
      askTendencyPrompt: "CUSTOM STYLE",
    }, { aliases: [], allowedBuiltIns: ["ask_user"], externalTools: true });
    expect(standard).toMatchObject({ askTendency: "wishful", askTendencyPrompt: "CUSTOM STYLE" });

    const minimal = buildPresetInput(source, {
      ...draft,
      promptStyle: "minimal",
      askTendency: "frequent",
      askTendencyPrompt: "IGNORED",
    }, { aliases: [], allowedBuiltIns: ["read_file"], externalTools: true });
    expect(minimal).not.toHaveProperty("askTendency");
    expect(minimal).not.toHaveProperty("askTendencyPrompt");

    const cleared = buildPresetInput(source, {
      ...draft,
      promptStyle: "standard",
      askTendency: "user-first",
      askTendencyPrompt: "   ",
    }, { aliases: [], allowedBuiltIns: ["ask_user"], externalTools: true });
    expect(cleared).toMatchObject({ askTendency: "user-first" });
    expect(cleared).not.toHaveProperty("askTendencyPrompt");
  });
});
