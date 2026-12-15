import type { ReactElement } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { Icon } from "../components/Icon";
import type { SandboxCapability, SandboxMode } from "../lib/contracts";
import { qk, useSessionQuery } from "../app/queries";
import { useI18n } from "../i18n";

const SANDBOX_MODE_LABELS: Record<SandboxMode, [string, string]> = {
  appcontainer: ["应用容器（AppContainer）", "AppContainer"],
  wsb: ["Windows Sandbox", "Windows Sandbox"],
  jobobject: ["兼容模式（Job Object）", "Compatibility (Job Object)"],
  landlock: ["强制模式（Landlock）", "Enforced (Landlock)"],
  bubblewrap: ["隔离模式（bubblewrap）", "Isolated (bubblewrap)"],
  off: ["关闭", "Off"],
};

const CAPABILITY_LABELS: Record<SandboxCapability, [string, string]> = {
  enforced: ["已强制", "Enforced"],
  partial: ["部分生效", "Partial"],
  advisory: ["仅提示", "Advisory"],
};

const CAPABILITY_PILL_CLASS: Record<SandboxCapability, string> = {
  enforced: "ok",
  partial: "amber",
  advisory: "danger",
};
const POLICY_SOURCE_LABELS: Record<string, [string, string]> = {
  default: ["默认策略", "Default"],
  session: ["会话策略", "Session"],
  global: ["全局设置", "Global"],
  "credential-git": ["Git 身份配置", "Git identity"],
  "credential-git-token": ["Git 令牌", "Git tokens"],
  "credential-ssh": ["SSH 凭据", "SSH credentials"],
  "toolchain-node": ["Node 工具链", "Node toolchain"],
  "toolchain-python": ["Python 工具链", "Python toolchain"],
  "filtered-proxy": ["代理 sidecar", "Proxy sidecar"],
};

const POLICY_FIELD_LABELS: Record<string, [string, string]> = {
  readRoots: ["读取根", "Read root"],
  writeRoots: ["写入根", "Write root"],
  denyPaths: ["拒绝路径", "Denied path"],
  allowPaths: ["读写放行", "Writable path"],
  readOnlyPaths: ["只读挂载", "Read-only mount"],
  bindLinks: ["目录绑定", "Bind link"],
  network: ["网络", "Network"],
  mode: ["模式", "Mode"],
  jobMemoryMB: ["内存上限", "Memory cap"],
  jobMaxProcesses: ["进程上限", "Process cap"],
};

/** 沙盒面板：会话沙盒策略 + 平台能力 + 最近一次 configureSession 上报的执行级别。会话详情自取（qk.session）。 */
export function SandboxPanel({ sessionId }: { sessionId?: string | undefined }): ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const sessionQuery = useSessionQuery(sessionId);
  const session = sessionQuery.data;
  // ~/.ssh 只读挂载开关（会话级 opt-in）：变更触发服务端回收持久 shell 并重配沙盒
  const sshToggle = useMutation({
    mutationFn: (enabled: boolean) => api.updateSession(sessionId!, { sshCredentials: enabled }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.session(sessionId!) }),
  });
  const gitToggle = useMutation({
    mutationFn: (enabled: boolean) => api.updateSession(sessionId!, { gitCredentials: enabled }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.session(sessionId!) }),
  });
  const sandboxCaps = useQuery({
    queryKey: ["sandbox-capabilities"],
    queryFn: api.sandboxCapabilities,
    staleTime: 60_000,
  });
  // 执行级别：最近一次 configureSession 时 core 上报的 capability/reason；无记录显示 —
  const sandboxStatus = useQuery({
    queryKey: ["sandbox-status", sessionId],
    queryFn: () => api.sessionSandboxStatus(sessionId!),
    staleTime: 30_000,
    enabled: Boolean(session?.sandbox),
  });
  if (!sessionId || !session) return <div className="inspector-body"><div className="panel-state"><span className="panel-state-icon"><Icon name="shield" size={18} /></span><p className="panel-state-title">{t("选择会话以查看沙盒策略", "Select a session to view its sandbox policy")}</p></div></div>;
  if (!session.sandbox) return <div className="inspector-body"><div className="panel-state"><span className="panel-state-icon"><Icon name="shield" size={18} /></span><p className="panel-state-title">{t("未配置沙盒策略", "No sandbox policy is configured")}</p></div></div>;
  const { sandbox } = session;
  const enabled = (session.sandboxMode ?? "appcontainer") !== "off" && sandbox.enabled;
  const isWindows = sandboxCaps.data?.platform === undefined || sandboxCaps.data.platform === "win32";
  const mode = session.sandboxMode ?? "appcontainer";
  // 未设置（内部默认 appcontainer）在 POSIX 按 bubblewrap 显示；存量 Linux 会话 meta.sandboxMode 可能是 jobobject，显示时按 landlock 处理（兼容映射）
  const displayMode: SandboxMode = !isWindows
    ? mode === "jobobject" ? "landlock" : mode === "appcontainer" ? "bubblewrap" : mode
    : mode;
  const capability = sandboxStatus.data?.sandboxCapability;
  const effective = sandboxStatus.data?.effectivePolicy;
  const autoEntries = effective?.entries.filter((entry) => entry.source !== "default" && entry.source !== "session") ?? [];
  const dropped = effective?.dropped ?? [];
  return (
    <div className="inspector-body">
      <h2 className="sr-only">{t("沙盒策略", "Sandbox policy")}</h2>
      <dl>
        <dt>{t("模式", "Mode")}</dt>
        <dd>{t(...SANDBOX_MODE_LABELS[displayMode])}{session.kind === "local" && <span className="muted-empty"> · {enabled ? t("本机会话：命令在沙盒内执行，凭据按下方开关只读挂载", "local session: commands run inside the sandbox; credentials are mounted read-only per the toggles below") : t("本机会话：命令直接在本机执行，HOME 外文件路径需逐个允许", "local session: commands run directly on the host; file paths outside HOME require per-path approval")}</span>}</dd>
        <dt>{t("状态", "Status")}</dt>
        <dd>{enabled ? t("已启用", "Enabled") : t("已关闭", "Off")}</dd>
        <dt>{t("执行级别", "Enforcement")}</dt>
        <dd>
          {capability ? (
            <>
              <span className={`pill ${CAPABILITY_PILL_CLASS[capability]}`}>{t(...CAPABILITY_LABELS[capability])}</span>
              {sandboxStatus.data?.sandboxReason && <> <span className="muted-empty">{sandboxStatus.data.sandboxReason}</span></>}
            </>
          ) : "—"}
        </dd>
        <dt>{t("策略来源", "Policy sources")}</dt>
        <dd>
          {autoEntries.length === 0 ? t("全部来自会话或默认策略", "All from session or default policy") : (
            <ul className="sandbox-policy-list">
              {autoEntries.map((entry) => (
                <li key={`${entry.field}:${entry.value}`}>
                  <code>{entry.value}</code>
                  <span className="muted-empty">
                    {" · "}{t(...(POLICY_FIELD_LABELS[entry.field] ?? [entry.field, entry.field]))}
                    {" · "}{t(...(POLICY_SOURCE_LABELS[entry.source] ?? [entry.source, entry.source]))}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {dropped.length > 0 && (
            <p className="muted-empty dialog-hint">
              {t(`另有 ${dropped.length} 项因 core 上限未下发：`, `${dropped.length} more item(s) not applied due to core limits:`)}
              {dropped.slice(0, 3).map((entry) => ` ${entry.value}`).join("")}
              {dropped.length > 3 ? " …" : ""}
            </p>
          )}
        </dd>
        <dt>{t("网络", "Network")}</dt>
        <dd>{sandbox.network === "allow" ? t("允许", "Allowed") : sandbox.network === "filtered" ? t("代理过滤（仅 Windows）", "Filtered via proxy (Windows only)") : t("拒绝", "Denied")}</dd>
        <dt>{t("SSH 凭据", "SSH credentials")}</dt>
        <dd>
          <label className="bindlink-readonly">
            <input
              type="checkbox"
              checked={session.sshCredentials === true}
              disabled={sshToggle.isPending || !enabled}
              onChange={(event) => sshToggle.mutate(event.target.checked)}
            />
            {t("沙盒内只读挂载 ~/.ssh（SSH push 需要；默认关闭，私钥可被沙盒命令读取）", "Mount ~/.ssh read-only in the sandbox (needed for SSH push; off by default as sandboxed commands can read the keys)")}
          </label>
          {sshToggle.isError && <p className="muted-empty dialog-hint">{t("更新失败，请重试。", "Update failed; please retry.")}</p>}
        </dd>
        <dt>{t("Git 令牌", "Git tokens")}</dt>
        <dd>
          <label className="bindlink-readonly">
            <input
              type="checkbox"
              checked={session.gitCredentials === true}
              disabled={gitToggle.isPending || !enabled}
              onChange={(event) => gitToggle.mutate(event.target.checked)}
            />
            {t("沙盒内只读挂载 .git-credentials / .config/git/credentials / .config/gh（默认关闭，令牌可被沙盒命令读取）", "Mount .git-credentials / .config/git/credentials / .config/gh read-only in the sandbox (off by default as sandboxed commands can read the tokens)")}
          </label>
          {gitToggle.isError && <p className="muted-empty dialog-hint">{t("更新失败，请重试。", "Update failed; please retry.")}</p>}
        </dd>
        <dt>{t("读取根", "Read roots")}</dt>
        <dd>{sandbox.readRoots.join("\n") || "—"}</dd>
        <dt>{t("写入根", "Write roots")}</dt>
        <dd>{sandbox.writeRoots.join("\n") || "—"}</dd>
        <dt>{t("拒绝路径", "Denied paths")}</dt>
        <dd>{sandbox.denyPaths.join("\n") || "—"}</dd>
        {sandbox.bindLinks && sandbox.bindLinks.length > 0 && (
          <>
            <dt>{t("目录绑定", "Bind links")}</dt>
            <dd>{sandbox.bindLinks.map((link) => `${link.virtPath} ← ${link.backingPath}${link.readOnly ? t("（只读）", " (read-only)") : ""}`).join("\n")}</dd>
          </>
        )}
      </dl>
    </div>
  );
}
