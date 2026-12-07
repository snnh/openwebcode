// 聊天模式全局 UI 状态：Python 沙盒运行态、消息运行态等按会话键控的轻量状态。
// 由 chat-mode 组件的 SSE 事件处理写入，组件经 useStore 订阅。
import { createStore } from "./store";

/** Python 沙盒状态：对齐 server python_status SSE 事件（preparing/ready/error），idle 为未初始化。 */
type ChatPythonStatus = "idle" | "preparing" | "ready" | "error";

interface ChatModeState {
  /** 按会话键控的 Python 沙盒状态；默认视为 idle。 */
  pythonStatus: Record<string, ChatPythonStatus>;
  /** 按会话键控的消息运行态（connected/delta/done/stopped/error 事件驱动）；默认 false。 */
  running: Record<string, boolean>;
}

export const chatModeStore = createStore<ChatModeState>({ pythonStatus: {}, running: {} });

export const chatMode = {
  setPythonStatus(sessionId: string, status: ChatPythonStatus): void {
    chatModeStore.set((previous) => ({
      pythonStatus: { ...previous.pythonStatus, [sessionId]: status },
    }));
  },
  setRunning(sessionId: string, running: boolean): void {
    chatModeStore.set((previous) => ({
      running: { ...previous.running, [sessionId]: running },
    }));
  },
  /** 删除会话：清掉按会话键控的运行态/Python 状态，避免删除后条目常驻。 */
  removeSession(sessionId: string): void {
    chatModeStore.set((previous) => {
      if (!(sessionId in previous.running) && !(sessionId in previous.pythonStatus)) return {};
      const running = { ...previous.running };
      const pythonStatus = { ...previous.pythonStatus };
      delete running[sessionId];
      delete pythonStatus[sessionId];
      return { running, pythonStatus };
    });
  },
};
