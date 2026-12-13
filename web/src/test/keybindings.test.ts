import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_KEYBINDINGS, buildWhenContext, dispatchKeybinding, mergeKeybindings, registerBuiltinCommands, resolveWhenContext, type CommandActions, type Keybinding, type WhenContext } from "../app/commands";
import { uiStore } from "../app/ui-store";
import { sessionStore } from "../app/session-store";

/**
 * 快捷键分发：when 上下文必须按键时求值。
 * 回归点：App 曾用 useMemo 固化 whenContext（只依赖 composerSendable/sessions.data），
 * 会话选中 / 运行态变化 / 对话框开合后快照过期，Ctrl+P、Ctrl+F、Esc 中断等静默失效。
 */
const actions = (): CommandActions => ({
  showCommands: vi.fn(), quickOpen: vi.fn(), toggleSidebar: vi.fn(), toggleBottomPanel: vi.fn(), showView: vi.fn(),
  openSettings: vi.fn(), newSession: vi.fn(), importSession: vi.fn(), deleteCurrentSession: vi.fn(), sendDraft: vi.fn(),
  abortRun: vi.fn(), toggleTheme: vi.fn(), focusComposer: vi.fn(), nextSession: vi.fn(), previousSession: vi.fn(),
  showKeyboardShortcuts: vi.fn(), cycleZone: vi.fn(), showNotifications: vi.fn(), saveEditorFile: vi.fn(),
  toggleEditorSplit: vi.fn(), diffAcceptHunk: vi.fn(), diffRejectHunk: vi.fn(), findInConversation: vi.fn(),
});

const key = (key: string, extra: Partial<Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "target" | "defaultPrevented">> = {}) =>
  ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: null, defaultPrevented: false, ...extra });

const bindingsFor = (command: string): readonly Keybinding[] => DEFAULT_KEYBINDINGS.filter((binding) => binding.command === command);

let current = actions();
let cleanupCommands: (() => void) | undefined;

beforeEach(() => {
  current = actions();
  cleanupCommands = registerBuiltinCommands(() => current);
  uiStore.set({ sessionId: undefined, paletteOpen: false, settingsOpen: false, newSessionOpen: false, quickOpen: false, deleteTarget: undefined });
  sessionStore.set({ agentStates: {}, watermarks: {}, usages: {}, previousUsages: {}, runFailures: {}, problemsBadges: {}, pendingPermissions: [] });
});

afterEach(() => {
  cleanupCommands?.();
  cleanupCommands = undefined;
});

describe("dispatchKeybinding", () => {
  it("getter 形态的上下文按键时求值：会话选中后立即可用", () => {
    const context = (): WhenContext => buildWhenContext({ composerSendable: false, multipleSessions: false });
    expect(dispatchKeybinding(key("p", { ctrlKey: true }), bindingsFor("workbench.action.quickOpen"), context)).toBeUndefined();
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    expect(dispatchKeybinding(key("p", { ctrlKey: true }), bindingsFor("workbench.action.quickOpen"), context)?.command).toBe("workbench.action.quickOpen");
    expect(current.quickOpen).toHaveBeenCalledTimes(1);
  });

  it("运行态变化后 Esc 中断立即可用（静态快照会过期）", () => {
    const snapshot = { ...buildWhenContext({ composerSendable: false, multipleSessions: false }) };
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    expect(dispatchKeybinding(key("Escape"), bindingsFor("session.abort"), snapshot)).toBeUndefined();
    sessionStore.set({ ...sessionStore.get(), agentStates: { s1: "streaming" } });
    const live = (): WhenContext => buildWhenContext({ composerSendable: false, multipleSessions: false });
    expect(dispatchKeybinding(key("Escape"), bindingsFor("session.abort"), live)?.command).toBe("session.abort");
    expect(current.abortRun).toHaveBeenCalledTimes(1);
  });

  it("对话框打开时 Ctrl+F 不触发，关闭后恢复", () => {
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    const live = (): WhenContext => buildWhenContext({ composerSendable: false, multipleSessions: false });
    expect(dispatchKeybinding(key("f", { ctrlKey: true }), bindingsFor("workbench.action.findInConversation"), live)?.command).toBe("workbench.action.findInConversation");
    uiStore.set({ ...uiStore.get(), settingsOpen: true });
    expect(dispatchKeybinding(key("f", { ctrlKey: true }), bindingsFor("workbench.action.findInConversation"), live)).toBeUndefined();
  });

  it("Ctrl+F 为 global：Composer 聚焦时也生效；非 global 键位仍不抢输入框", () => {
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    const input = document.createElement("textarea");
    const live = (): WhenContext => buildWhenContext({ composerSendable: true, multipleSessions: false });
    expect(dispatchKeybinding(key("f", { ctrlKey: true, target: input }), bindingsFor("workbench.action.findInConversation"), live)?.command).toBe("workbench.action.findInConversation");
    expect(dispatchKeybinding(key("Escape", { target: input }), bindingsFor("session.abort"), live)).toBeUndefined();
    expect(dispatchKeybinding(key("l", { ctrlKey: true, target: input }), bindingsFor("workbench.action.focusComposer"), live)).toBeUndefined();
  });

  it("defaultPrevented 的事件不再分发（组件已处理）", () => {
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    const live = (): WhenContext => buildWhenContext({ composerSendable: false, multipleSessions: false });
    expect(dispatchKeybinding(key("p", { ctrlKey: true, defaultPrevented: true }), bindingsFor("workbench.action.quickOpen"), live)).toBeUndefined();
  });

  it("键位覆盖：null 解除绑定后不再分发", () => {
    uiStore.set({ ...uiStore.get(), sessionId: "s1" });
    const live = (): WhenContext => buildWhenContext({ composerSendable: false, multipleSessions: false });
    const merged = mergeKeybindings(DEFAULT_KEYBINDINGS, { "workbench.action.quickOpen": null });
    expect(dispatchKeybinding(key("p", { ctrlKey: true }), merged, live)).toBeUndefined();
  });
});

describe("resolveWhenContext", () => {
  it("静态快照原样返回，getter 调用一次", () => {
    const snapshot: WhenContext = { sessionActive: true };
    expect(resolveWhenContext(snapshot)).toBe(snapshot);
    const getter = vi.fn(() => ({ sessionActive: false }));
    expect(resolveWhenContext(getter)).toEqual({ sessionActive: false });
    expect(getter).toHaveBeenCalledTimes(1);
  });
});
