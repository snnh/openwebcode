import type { FastifyInstance } from "fastify";
import { ContextManager, type BudgetUpdate } from "../context/context-manager.js";
import { pickSegmentBoundary } from "../context/context-ledger-ops.js";
import type { Currency } from "../context/model-profile.js";
import { parseDecimalToScaled } from "../cost/exchange-rate.js";
import type { IndexManager } from "../index/index-manager.js";
import { updateEvictionPolicy, type ContextPolicyUpdate } from "../extensions/context-saver/index.js";
import { IndexBuildingError, IndexUnavailableError } from "../index/index-manager.js";
import { errorMessage } from "../error-utils.js";
import {
  THINKING_MODES, EFFORT_LEVELS, REASONING_MODES, SERVICE_TIER,
  type SessionConfigBody, type BudgetBody,
} from "./route-context.js";
import type { RouteContext } from "./route-context.js";
import { validateSandboxRuntime } from "../sandbox/preflight.js";

export function registerSessionContextRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { dependencies } = ctx;
  const { core, sessions, agent, events, providers } = dependencies;
  const {
    profileOf, getPreferences, configuredSessions,
    validateSandboxMode, validateSandboxNetwork, validateToolNameList, normalizeFallbackModels,
  } = ctx;


  app.get<{ Params: { id: string } }>("/api/sessions/:id/skills", async (request, reply) => {
    const session = await sessions.getMeta(request.params.id);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    const skills = dependencies.skills ? await dependencies.skills.listFor(session.cwd) : [];
    return { skills: skills.map(({ name, description, source }) => ({ name, description, source })) };
  });


  app.put<{ Params: { id: string }; Body: SessionConfigBody }>("/api/sessions/:id/config", async (request, reply) => {
    const session = await sessions.getMeta(request.params.id);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    // 运行中允许热切「每轮实时读取」的字段：权限类（permissionMode/reviewModel，由
    // authorizeTool 每次工具调用实时读取）+ 模型类（provider/model/thinking/effort，主循环
    // 每个 turn 重新 sessions.get 后现读，故下一次 provider 请求即生效，见 agent-runner 的
    // effectiveProvider/effectiveModel）。其余配置（agentMode/沙盒/环境/工具白名单等）会改变
    // 本轮的工具面或执行策略，仍须空闲时改。
    const running = agent.isRunning(request.params.id);
    if (running) {
      const RUNTIME_CONFIG_KEYS = new Set(["permissionMode", "reviewModel", "provider", "model", "thinking", "effort", "serviceTier", "reasoningMode", "persistentReasoning"]);
      const keys = Object.keys(request.body ?? {});
      if (keys.some((key) => !RUNTIME_CONFIG_KEYS.has(key))) {
        return reply.code(409).send({ error: "Session is running; update its config when it is idle" });
      }
    }
    const provider = request.body?.provider ?? session.provider;
    const model = request.body?.model ?? session.model;
    if (!providers.get(provider)) return reply.code(400).send({ error: `Provider ${provider} is not configured` });
    if (typeof model !== "string" || !model) return reply.code(400).send({ error: "model must be a non-empty string" });
    const profile = profileOf(model, provider);
    if (profile.capabilities.decision === true) {
      return reply.code(400).send({ error: `Model ${model} is a decision model and cannot be used for chat sessions` });
    }
    const thinkingExplicit = Boolean(request.body && Object.prototype.hasOwnProperty.call(request.body, "thinking"));
    const effortExplicit = Boolean(request.body && Object.prototype.hasOwnProperty.call(request.body, "effort"));
    const requestedThinking = thinkingExplicit ? request.body.thinking ?? undefined : session.thinking;
    const requestedEffort = effortExplicit ? request.body.effort ?? undefined : session.effort;
    const serviceTierExplicit = Boolean(request.body && Object.prototype.hasOwnProperty.call(request.body, "serviceTier"));
    const reasoningModeExplicit = Boolean(request.body && Object.prototype.hasOwnProperty.call(request.body, "reasoningMode"));
    const requestedServiceTier = serviceTierExplicit ? request.body.serviceTier ?? undefined : session.serviceTier;
    const requestedReasoningMode = reasoningModeExplicit ? request.body.reasoningMode ?? undefined : session.reasoningMode;
    const persistentReasoningExplicit = Boolean(request.body && Object.prototype.hasOwnProperty.call(request.body, "persistentReasoning"));
    const requestedPersistentReasoning = persistentReasoningExplicit ? request.body.persistentReasoning === true : session.persistentReasoning === true;
    // 能力数组为空 = 未声明：放行全部合法枚举（新模型默认支持思考，UI 全开可选）；
    // 数组非空 = 已声明：维持白名单 400。非法枚举值一律 400。
    const thinkingDeclared = profile.capabilities.thinking.length > 0;
    const effortDeclared = profile.capabilities.effort.length > 0;
    if (requestedThinking !== undefined && !THINKING_MODES.includes(requestedThinking)) {
      return reply.code(400).send({ error: `Unknown thinking mode ${requestedThinking}` });
    }
    if (requestedEffort !== undefined && !EFFORT_LEVELS.includes(requestedEffort)) {
      return reply.code(400).send({ error: `Unknown effort level ${requestedEffort}` });
    }
    if (thinkingExplicit && requestedThinking !== undefined && thinkingDeclared && !profile.capabilities.thinking.includes(requestedThinking)) {
      return reply.code(400).send({ error: `Model ${model} does not support thinking mode ${requestedThinking}` });
    }
    if (effortExplicit && requestedEffort !== undefined && effortDeclared && !profile.capabilities.effort.includes(requestedEffort)) {
      return reply.code(400).send({ error: `Model ${model} does not support effort ${requestedEffort}` });
    }
    // service_tier / reasoning.mode 是 @snnh/llm-api 0.4 的 OpenAI 协议能力：必须由模型目录
    // 显式声明；未声明或端点协议不匹配时拒绝显式请求，继承值则静默清除（切换到不支持模型）。
    const providerInterface = providers.get(provider)?.interfaceType;
    if (requestedServiceTier !== undefined && (typeof requestedServiceTier !== "string" || !SERVICE_TIER.test(requestedServiceTier))) {
      return reply.code(400).send({ error: "serviceTier must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}" });
    }
    const declaredServiceTiers = profile.capabilities.serviceTiers ?? [];
    if (serviceTierExplicit && requestedServiceTier !== undefined) {
      if (providerInterface !== "openai-responses" && providerInterface !== "openai-chat-completions") {
        return reply.code(400).send({ error: `Provider ${provider} does not support serviceTier` });
      }
      if (!declaredServiceTiers.includes(requestedServiceTier)) {
        return reply.code(400).send({ error: `Model ${model} does not declare serviceTier ${requestedServiceTier}` });
      }
    }
    if (requestedReasoningMode !== undefined && !(REASONING_MODES as readonly string[]).includes(requestedReasoningMode)) {
      return reply.code(400).send({ error: "reasoningMode must be standard or pro" });
    }
    const declaredReasoningModes = profile.capabilities.reasoningModes ?? [];
    if (reasoningModeExplicit && requestedReasoningMode !== undefined) {
      if (providerInterface !== "openai-responses") {
        return reply.code(400).send({ error: `Provider ${provider} does not support reasoningMode` });
      }
      if (!declaredReasoningModes.includes(requestedReasoningMode)) {
        return reply.code(400).send({ error: `Model ${model} does not declare reasoningMode ${requestedReasoningMode}` });
      }
    }
    if (request.body && request.body.persistentReasoning !== undefined && request.body.persistentReasoning !== null && typeof request.body.persistentReasoning !== "boolean") {
      return reply.code(400).send({ error: "persistentReasoning must be a boolean" });
    }
    if (persistentReasoningExplicit && requestedPersistentReasoning) {
      if (providerInterface !== "openai-responses") {
        return reply.code(400).send({ error: `Provider ${provider} does not support persistentReasoning` });
      }
      if (profile.capabilities.persistentReasoning !== true) {
        return reply.code(400).send({ error: `Model ${model} does not declare persistentReasoning` });
      }
    }
    if (requestedPersistentReasoning && providerInterface === "openai-responses" && profile.capabilities.persistentReasoning === true) {
      // 持续思考走 Responses beta 的 24h deadline，库明确禁止与 effort / Pro mode 同时使用；
      // 用户在 UI 打开时会在同一请求清空这两个值，API 调用方也须显式清除。
      // 继承值在切到不支持该能力的模型时静默清除，不在此处阻断模型切换。
      if (requestedEffort !== undefined) {
        return reply.code(400).send({ error: "persistentReasoning cannot be combined with effort" });
      }
      if (requestedReasoningMode === "pro") {
        return reply.code(400).send({ error: "persistentReasoning cannot be combined with reasoningMode pro" });
      }
    }
    // A model/provider switch is atomic from the UI's perspective.  Preserve
    // compatible inherited reasoning settings, and automatically clear stale
    // values that the target profile cannot accept.  Explicit invalid values
    // remain a 400 above so callers still receive useful validation feedback.
    // 未声明（空数组）视为全部兼容，继承值保留。
    const thinking = requestedThinking !== undefined && (!thinkingDeclared || profile.capabilities.thinking.includes(requestedThinking))
      ? requestedThinking
      : undefined;
    const effort = requestedEffort !== undefined && (!effortDeclared || profile.capabilities.effort.includes(requestedEffort))
      ? requestedEffort
      : undefined;
    const serviceTierSupported = providerInterface === "openai-responses" || providerInterface === "openai-chat-completions";
    const serviceTier = serviceTierSupported && requestedServiceTier !== undefined && declaredServiceTiers.includes(requestedServiceTier)
      ? requestedServiceTier
      : undefined;
    const reasoningMode = providerInterface === "openai-responses" && requestedReasoningMode !== undefined && declaredReasoningModes.includes(requestedReasoningMode)
      ? requestedReasoningMode
      : undefined;
    const persistentReasoning = providerInterface === "openai-responses" && requestedPersistentReasoning && profile.capabilities.persistentReasoning === true
      ? true
      : undefined;
    const agentMode = request.body && "agentMode" in request.body ? request.body.agentMode ?? undefined : session.agentMode;
    if (agentMode !== undefined && !["plan", "code", "goal"].includes(agentMode)) {
      return reply.code(400).send({ error: 'agentMode must be "plan", "code", or "goal"' });
    }
    const snapshotMode = request.body && "snapshotMode" in request.body ? request.body.snapshotMode ?? undefined : session.snapshotMode;
    if (snapshotMode !== undefined && !["auto", "manual"].includes(snapshotMode)) {
      return reply.code(400).send({ error: 'snapshotMode must be "auto" or "manual"' });
    }
    const shellBackend = request.body && "shellBackend" in request.body ? request.body.shellBackend ?? undefined : session.shellBackend;
    if (shellBackend !== undefined && !["default", "pwsh", "bash", "cmd"].includes(shellBackend)) {
      return reply.code(400).send({ error: 'shellBackend must be "default", "pwsh", "bash", or "cmd"' });
    }
    const pythonEnv = request.body && "pythonEnv" in request.body ? request.body.pythonEnv ?? undefined : session.pythonEnv;
    if (pythonEnv !== undefined && !["global", "uv-workspace", "uv-config"].includes(pythonEnv)) {
      return reply.code(400).send({ error: 'pythonEnv must be "global", "uv-workspace", or "uv-config"' });
    }
    const nodeEnv = request.body && "nodeEnv" in request.body ? request.body.nodeEnv ?? undefined : session.nodeEnv;
    if (nodeEnv !== undefined && !["global", "project", "fnm", "nvm"].includes(nodeEnv)) {
      return reply.code(400).send({ error: 'nodeEnv must be "global", "project", "fnm", or "nvm"' });
    }
    // Agent 预设（会话级覆盖）：空串清除；非空必须是已知预设 id 或 classic
    // 旧客户端仍可能发 persona：等价于 preset（旧字段仅在显式提供 preset 时被清理）
    const preset = request.body && "preset" in request.body
      ? request.body.preset ?? undefined
      : request.body && "persona" in request.body
        ? request.body.persona ?? undefined
        : session.preset;
    if (preset !== undefined) {
      if (typeof preset !== "string") return reply.code(400).send({ error: "preset must be a string" });
      const trimmed = preset.trim();
      if (trimmed && trimmed !== "classic" && dependencies.extensions) {
        const known = (await dependencies.extensions.listAgentPresets()).presets;
        if (!known.some((item) => item.id === trimmed)) return reply.code(400).send({ error: `unknown preset "${trimmed}"` });
      }
    }
    // 并行子代理开关：布尔校验；显式 false 与未设置等价（关闭）
    const swarmEnabled = request.body && "swarmEnabled" in request.body ? request.body.swarmEnabled ?? undefined : session.swarmEnabled;
    if (swarmEnabled !== undefined && typeof swarmEnabled !== "boolean") {
      return reply.code(400).send({ error: "swarmEnabled must be a boolean" });
    }
    // ~/.ssh 沙盒只读挂载开关：布尔校验；显式 false 与未设置等价（不挂载）
    const sshCredentials = request.body && "sshCredentials" in request.body ? request.body.sshCredentials ?? undefined : session.sshCredentials;
    if (sshCredentials !== undefined && typeof sshCredentials !== "boolean") {
      return reply.code(400).send({ error: "sshCredentials must be a boolean" });
    }
    // git/gh 令牌沙盒只读挂载开关：默认关闭，显式 true 才挂载
    const gitCredentials = request.body && "gitCredentials" in request.body ? request.body.gitCredentials ?? undefined : session.gitCredentials;
    if (gitCredentials !== undefined && typeof gitCredentials !== "boolean") {
      return reply.code(400).send({ error: "gitCredentials must be a boolean" });
    }
    // 会话级工具白名单/黑名单：缺省保持不变；null 或空数组清除；未知名静默忽略（过滤时无效果）
    const toolsAllow = request.body && "toolsAllow" in request.body ? request.body.toolsAllow ?? undefined : session.toolsAllow;
    const toolsAllowError = validateToolNameList(toolsAllow, "toolsAllow");
    if (toolsAllowError) return reply.code(400).send({ error: toolsAllowError });
    const toolsDeny = request.body && "toolsDeny" in request.body ? request.body.toolsDeny ?? undefined : session.toolsDeny;
    const toolsDenyError = validateToolNameList(toolsDeny, "toolsDeny");
    if (toolsDenyError) return reply.code(400).send({ error: toolsDenyError });
    // 备选模型链：缺省保持不变；null 或空数组清除；按生效主模型归一化（去重/剔除同主模型项）
    const fallbackModelsRaw = request.body && "fallbackModels" in request.body ? request.body.fallbackModels ?? undefined : session.fallbackModels;
    const fallbackResult = normalizeFallbackModels(fallbackModelsRaw, { provider, model });
    if (fallbackResult.error) return reply.code(400).send({ error: fallbackResult.error });
    const fallbackModels = fallbackResult.entries;
    // 会话级扩展状态补丁：key 必须是已安装的扩展 id，value 为 JSON 对象（整体替换）或 null（清除）
    const extensionState = request.body && "extensionState" in request.body ? request.body.extensionState : undefined;
    if (extensionState !== undefined) {
      if (!extensionState || typeof extensionState !== "object" || Array.isArray(extensionState)) {
        return reply.code(400).send({ error: "extensionState must be an object keyed by extension id" });
      }
      for (const [extensionId, value] of Object.entries(extensionState)) {
        if (!dependencies.extensions?.hasExtension(extensionId)) return reply.code(400).send({ error: `unknown extension "${extensionId}"` });
        if (value !== null && (!value || typeof value !== "object" || Array.isArray(value))) {
          return reply.code(400).send({ error: `extensionState["${extensionId}"] must be a JSON object or null` });
        }
      }
    }
    const permissionMode = request.body?.permissionMode ?? session.permissionMode ?? "ask";
    if (!["ask", "acceptEdits", "review", "yolo"].includes(permissionMode)) return reply.code(400).send({ error: "permissionMode must be ask, acceptEdits, review, or yolo" });
    // review 模式的审核模型来源：仅显式提供时更新（无清除语义）
    const reviewModel = request.body && "reviewModel" in request.body ? request.body.reviewModel ?? undefined : session.reviewModel;
    if (reviewModel !== undefined && !["fast", "main"].includes(reviewModel)) {
      return reply.code(400).send({ error: 'reviewModel must be "fast" or "main"' });
    }
    const touchesSandbox = Boolean(request.body && ("sandboxMode" in request.body || "setupScript" in request.body));
    if (touchesSandbox) {
      const sandboxModeError = validateSandboxMode(request.body?.sandboxMode);
      if (sandboxModeError) return reply.code(400).send({ error: sandboxModeError });
      if (request.body?.sandboxMode !== undefined) {
        const sandboxRuntimeError = await validateSandboxRuntime(request.body.sandboxMode, core);
        if (sandboxRuntimeError) return reply.code(400).send({ error: sandboxRuntimeError });
      }
      if (request.body?.setupScript !== undefined && typeof request.body.setupScript !== "string") {
        return reply.code(400).send({ error: "setupScript must be a string" });
      }
      // 本机会话可主动切沙盒（fs/命令根随之收敛到 HOME）；WSB 的 VM 挂载语义不适用于 HOME。
      if (session.kind === "local") {
        if (request.body?.sandboxMode === "wsb") return reply.code(400).send({ error: "本机会话不支持 Windows Sandbox" });
        if (request.body?.setupScript !== undefined) return reply.code(400).send({ error: "本机会话不支持 setupScript" });
      }
    }
    // 网络策略补丁独立于 sandboxMode（network-only 更新不清除既有 sandboxMode）
    const sandboxNetwork = request.body?.network;
    if (sandboxNetwork !== undefined) {
      const networkError = validateSandboxNetwork(sandboxNetwork);
      if (networkError) return reply.code(400).send({ error: networkError });
    }
    // filtered 依赖同 AppContainer 包内 sidecar 代理，wsb 模式下无此形态，组合拒绝
    const effectiveSandboxMode = request.body?.sandboxMode ?? session.sandboxMode;
    const effectiveNetwork = sandboxNetwork ?? session.sandbox?.network;
    if (effectiveNetwork === "filtered" && effectiveSandboxMode === "wsb") {
      return reply.code(400).send({ error: "network filtered 不支持 wsb 沙盒模式" });
    }
    // 沙盒策略或 python/node 运行环境变更需要回收持久 shell（pty 在旧沙盒策略下打开、
    // 环境激活命令只在建壳时注入一次）。遇在途 shell 命令（!cmd 执行中/等审批）默认 409，
    // 由前端二次确认后带 force:true 重发；强制路径回收时让在途命令立即报错结算。
    const recycleShells = touchesSandbox || sandboxNetwork !== undefined || pythonEnv !== session.pythonEnv || nodeEnv !== session.nodeEnv || Boolean(sshCredentials) !== Boolean(session.sshCredentials) || Boolean(gitCredentials) !== Boolean(session.gitCredentials);
    if (request.body?.force !== undefined && typeof request.body.force !== "boolean") {
      return reply.code(400).send({ error: "force must be a boolean" });
    }
    if (recycleShells && request.body?.force !== true && agent.isShellPending?.(request.params.id)) {
      return reply.code(409).send({ code: "SHELL_PENDING", error: "A shell command is pending or running in this session; resend with force: true to interrupt it and apply the change" });
    }
    if ((touchesSandbox || sandboxNetwork !== undefined) && session.sandboxMode === "wsb") {
      // WSB 的启动脚本/模式/网络只在虚拟机启动时生效，切换前先释放旧实例。
      await core.release?.(session.id);
    }
    await sessions.updateConfig(request.params.id, { provider, model, ...(thinking ? { thinking } : {}), ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}), ...(reasoningMode ? { reasoningMode } : {}), ...(persistentReasoning ? { persistentReasoning: true } : {}), ...(agentMode ? { agentMode } : {}), ...(snapshotMode ? { snapshotMode } : {}), ...(shellBackend ? { shellBackend } : {}), ...(pythonEnv ? { pythonEnv } : {}), ...(nodeEnv ? { nodeEnv } : {}), ...(preset !== undefined ? { preset: preset.trim() } : {}), ...(swarmEnabled === true ? { swarmEnabled: true } : {}), ...(sshCredentials === true ? { sshCredentials: true } : {}), ...(gitCredentials === true ? { gitCredentials: true } : {}), ...(reviewModel ? { reviewModel } : {}), ...(toolsAllow?.length ? { toolsAllow } : {}), ...(toolsDeny?.length ? { toolsDeny } : {}), ...(fallbackModels?.length ? { fallbackModels } : {}) });
    // 运行中热切主模型：主循环每 turn 现读会话配置，但 fallback 覆盖会遮蔽新主模型，
    // 这里打标让下一轮先丢弃覆盖（见 AgentRunner.resetModelFallbackOverride）。
    // 仅模型/provider 变化触发；只改 thinking/effort 时保留在途的 fallback 覆盖。
    if (running && (provider !== session.provider || model !== session.model)) {
      agent.resetModelFallbackOverride?.(request.params.id);
    }
    let updated = await sessions.updatePermissions(request.params.id, permissionMode, session.permissionRules ?? []);
    // 运行中热切权限档：按新档结算挂起的权限请求（新档下无需审批的自动放行）
    if (running) await agent.reconcilePermissions?.(request.params.id);
    if (extensionState !== undefined) {
      updated = await sessions.updateExtensionState(request.params.id, extensionState);
    }
    if (touchesSandbox) {
      updated = await sessions.updateSandboxMode(request.params.id, request.body?.sandboxMode, request.body?.setupScript);
      configuredSessions.delete(session.id);
    }
    if (sandboxNetwork !== undefined) {
      updated = await sessions.updateSandboxNetwork(request.params.id, sandboxNetwork);
      configuredSessions.delete(session.id);
    }
    // nodeEnv 变化会改变与选择绑定的沙盒工具链挂载（readOnlyPaths）：下次工具调用需重新 configure
    if (nodeEnv !== session.nodeEnv) configuredSessions.delete(session.id);
    // sshCredentials / gitCredentials 变化会改变 HOME 只读挂载：下次工具调用需重新 configure
    if (Boolean(sshCredentials) !== Boolean(session.sshCredentials) || Boolean(gitCredentials) !== Boolean(session.gitCredentials)) configuredSessions.delete(session.id);
    // 沙盒策略或 python/node 运行环境变更：回收该会话的持久 shell（下条 bash 透明重建，
    // 按新策略开壳并激活新环境，uv venv 懒创建也在此时触发）。在途命令已被上方守卫拦截，
    // force 路径由 disposeSession 立即报错结算。测试注入的简版 agent 可能未实现该方法。
    if (recycleShells) {
      await agent.disposePersistentShells?.(session.id).catch(() => undefined);
    }
    events.publish({ source: "session", type: "session.config_updated", sessionId: session.id, payload: updated });
    return updated;
  });

  /** 会话执行级别透出：最近一次 configureSession 时 core 上报的 sandboxCapability/sandboxReason；无记录返回空对象。 */
  app.get<{ Params: { id: string } }>("/api/sessions/:id/sandbox-status", async (request, reply) => {
    const session = await sessions.getMeta(request.params.id);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    const status = core.sandboxStatusFor?.(request.params.id);
    const effective = core.effectivePolicyForSession?.(request.params.id);
    if (!status) return {};
    return {
      sandboxCapability: status.capability,
      ...(status.reason !== undefined ? { sandboxReason: status.reason } : {}),
      ...(effective ? { effectivePolicy: { entries: effective.entries, dropped: effective.dropped } } : {}),
    };
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id/context", async (request, reply) => {
    const manager = new ContextManager(sessions.contextRoot(request.params.id));
    // 活动段加载：前端每轮工具事件都会刷新本视图（400ms 合并），整表 buildView 在大会话上
    // 每次 60MB 解析 + 百 MB 级瞬时分配（分配采样实证）——段输入产出的 stats/ledger 与整表等价
    //（buildView 段模式语义，见 test/active-segment.test.ts 逐字节等价断言）。
    const ledgerForBoundary = await manager.load();
    const session = await sessions.getActive(request.params.id, pickSegmentBoundary(ledgerForBoundary));
    if (!session) return reply.code(404).send({ error: "Session not found" });
    // 选择性上下文是 context-saver 扩展能力：扩展关闭时与 agent 循环一致传空（面板数据 = 实际注入）
    const saverOn = !dependencies.extensions || dependencies.extensions.isEnabled("context-saver");
    const selection = saverOn
      ? { pins: session.contextPins ?? [], excludes: session.contextExcludes ?? [] }
      : { pins: [] as string[], excludes: [] as string[] };
    const view = await manager.buildView(
      session.messages,
      { selection, ...(session.segmentBoundary ? { segmentBoundary: session.segmentBoundary } : {}) },
    );
    const prefs = getPreferences();
    // 响应不含消息体（view.messages）：前端面板只消费 stats/ledger/selection/preferences
    // （消息摘要取自会话详情查询），长会话逐轮全量消息体的序列化与传输纯属浪费（P3）。
    const { messages: _omittedMessages, ...viewWithoutMessages } = view;
    return { ...viewWithoutMessages, selection, preferences: { language: prefs.language, currency: prefs.currency, currencyLabel: prefs.currency === "CNY" ? "RMB" : "USD" } };
  });

  app.put<{ Params: { id: string }; Body: BudgetBody }>("/api/sessions/:id/context/budget", async (request, reply) => {
    if (!(await sessions.getMeta(request.params.id))) return reply.code(404).send({ error: "Session not found" });
    if (agent.isRunning(request.params.id)) {
      return reply.code(409).send({ error: "Session is running; update its budget when it is idle" });
    }
    const tokenValue = request.body?.maxSessionTokens;
    if (tokenValue !== null && tokenValue !== undefined && (!Number.isSafeInteger(tokenValue) || tokenValue < 1)) {
      return reply.code(400).send({ error: "maxSessionTokens must be a positive integer or null" });
    }
    let costValue: { currency: Currency; microUnits: string } | undefined;
    const requestedCost = request.body?.maxSessionCost;
    if (requestedCost !== null && requestedCost !== undefined) {
      const requestedCurrency = requestedCost.currency === "RMB" ? "CNY" : requestedCost.currency ?? getPreferences().currency;
      if (!requestedCost || typeof requestedCost.amount !== "string" || !["USD", "CNY"].includes(requestedCurrency)) {
        return reply.code(400).send({ error: "maxSessionCost must contain amount string and optional USD, CNY, or RMB currency, or null" });
      }
      try {
        costValue = {
          currency: requestedCurrency,
          microUnits: parseDecimalToScaled(requestedCost.amount, 1_000_000n).toString(),
        };
      } catch (error) {
        return reply.code(400).send({ error: errorMessage(error) });
      }
    }
    const manager = new ContextManager(sessions.contextRoot(request.params.id));
    const update: BudgetUpdate = {};
    if (request.body && "maxSessionTokens" in request.body) update.maxSessionTokens = tokenValue ?? undefined;
    if (request.body && "maxSessionCost" in request.body) update.maxSessionCost = costValue;
    const ledger = await manager.updateBudget(update);
    events.publish({ source: "session", type: "context.budget_updated", sessionId: request.params.id, payload: await manager.budgetStatus() });
    return ledger;
  });
  app.put<{ Params: { id: string }; Body: ContextPolicyUpdate }>("/api/sessions/:id/context/policy", async (request, reply) => {
    if (!(await sessions.getMeta(request.params.id))) return reply.code(404).send({ error: "Session not found" });
    // 驱逐策略是 context-saver 扩展能力：宿主存在且扩展被禁用时拒绝（宿主缺省按默认开启处理，与 agent 循环一致）
    if (dependencies.extensions && !dependencies.extensions.isEnabled("context-saver")) return reply.code(409).send({ error: "context-saver extension is disabled" });
    if (agent.isRunning(request.params.id)) return reply.code(409).send({ error: "Session is running; update context policy when it is idle" });
    try {
      const manager = new ContextManager(sessions.contextRoot(request.params.id));
      const ledger = await updateEvictionPolicy(manager, request.body ?? {});
      events.publish({ source: "session", type: "context.policy_updated", sessionId: request.params.id, payload: ledger.policy });
      return ledger;
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });
  app.put<{ Params: { id: string }; Body: { pins?: string[]; excludes?: string[] } }>("/api/sessions/:id/context/selection", async (request, reply) => {
    if (!(await sessions.getMeta(request.params.id))) return reply.code(404).send({ error: "Session not found" });
    // 选择性上下文（pin/排除）是 context-saver 扩展能力：扩展禁用时拒绝
    if (dependencies.extensions && !dependencies.extensions.isEnabled("context-saver")) return reply.code(409).send({ error: "context-saver extension is disabled" });
    if (agent.isRunning(request.params.id)) return reply.code(409).send({ error: "Session is running; update context selection when it is idle" });
    try {
      const meta = await sessions.updateContextSelection(request.params.id, { pins: request.body?.pins, excludes: request.body?.excludes });
      const selection = { pins: meta.contextPins ?? [], excludes: meta.contextExcludes ?? [] };
      events.publish({ source: "session", type: "context.selection_updated", sessionId: request.params.id, payload: selection });
      return selection;
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });
  app.put<{ Params: { id: string }; Body: { enabled?: boolean; budget?: number | null } }>("/api/sessions/:id/context/repo-map", async (request, reply) => {
    if (!(await sessions.getMeta(request.params.id))) return reply.code(404).send({ error: "Session not found" });
    if (agent.isRunning(request.params.id)) return reply.code(409).send({ error: "Session is running; update repo map settings when it is idle" });
    if (request.body?.enabled !== undefined && typeof request.body.enabled !== "boolean") {
      return reply.code(400).send({ error: "enabled must be a boolean" });
    }
    if (request.body?.budget !== undefined && request.body.budget !== null && (!Number.isSafeInteger(request.body.budget) || request.body.budget < 64 || request.body.budget > 100_000)) {
      return reply.code(400).send({ error: "budget must be an integer between 64 and 100000, or null" });
    }
    try {
      const meta = await sessions.updateRepoMapSettings(request.params.id, {
        enabled: request.body?.enabled,
        budget: request.body?.budget ?? undefined,
      });
      const settings = { enabled: meta.repoMapEnabled === true, budget: meta.repoMapBudget ?? 2048 };
      events.publish({ source: "session", type: "context.repo_map_updated", sessionId: request.params.id, payload: settings });
      return settings;
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });
  // ---- 符号索引（0.4.0 Phase 2 §7.2）：状态 / 显式重建（job，可取消）/ 符号查询 ----
  // 索引只是加速缓存：未建或损坏时 symbols 查询返回 409 并引导显式重建，绝不自动触发。
  const requireIndexManager = (): IndexManager | undefined => dependencies.indexManager;
  app.get<{ Querystring: { sessionId?: string } }>("/api/workspaces/index/status", async (request, reply) => {
    const indexManager = requireIndexManager();
    if (!indexManager) return reply.code(501).send({ error: "Symbol index is not enabled" });
    const sessionId = request.query.sessionId;
    if (!sessionId) return reply.code(400).send({ error: "sessionId query parameter is required" });
    const session = await sessions.getMeta(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    return indexManager.status(sessionId, session.cwd);
  });
  app.post<{ Body: { sessionId?: string } }>("/api/workspaces/index/rebuild", async (request, reply) => {
    const indexManager = requireIndexManager();
    if (!indexManager) return reply.code(501).send({ error: "Symbol index is not enabled" });
    const sessionId = request.body?.sessionId;
    if (!sessionId) return reply.code(400).send({ error: "sessionId is required" });
    const session = await sessions.getMeta(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    try {
      const { jobId } = await indexManager.rebuild(sessionId, session.cwd);
      return reply.code(202).send({ accepted: true, jobId });
    } catch (error) {
      if (error instanceof IndexBuildingError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });
  app.post<{ Body: { sessionId?: string } }>("/api/workspaces/index/rebuild/cancel", async (request, reply) => {
    const indexManager = requireIndexManager();
    if (!indexManager) return reply.code(501).send({ error: "Symbol index is not enabled" });
    const sessionId = request.body?.sessionId;
    if (!sessionId) return reply.code(400).send({ error: "sessionId is required" });
    const session = await sessions.getMeta(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    const cancelled = await indexManager.cancel(sessionId, session.cwd);
    if (!cancelled) return reply.code(409).send({ error: "No index rebuild is running for this workspace" });
    return { accepted: true };
  });
  app.get<{ Querystring: { sessionId?: string; q?: string; kind?: string; limit?: string; file?: string } }>("/api/workspaces/symbols", async (request, reply) => {
    const indexManager = requireIndexManager();
    if (!indexManager) return reply.code(501).send({ error: "Symbol index is not enabled" });
    const sessionId = request.query.sessionId;
    if (!sessionId) return reply.code(400).send({ error: "sessionId query parameter is required" });
    const session = await sessions.getMeta(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    const query = request.query.q?.trim() ?? "";
    const kind = request.query.kind?.trim() || undefined;
    const file = request.query.file?.trim() || undefined;
    const parsedLimit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200)) {
      return reply.code(400).send({ error: "limit must be an integer between 1 and 200" });
    }
    try {
      // file 参数（编辑器面包屑，0.5.0 Phase 1a）：按文件精确取符号，与 q 互斥、优先生效
      const symbols = file
        ? await indexManager.symbolsInFile(session.cwd, file)
        : query
          ? await indexManager.searchSymbols(session.cwd, query, { ...(kind ? { kind } : {}), ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}) })
          : [];
      const status = await indexManager.status(sessionId, session.cwd);
      return { symbols, indexStatus: status.status };
    } catch (error) {
      if (error instanceof IndexUnavailableError) return reply.code(409).send({ error: error.message, code: error.code });
      throw error;
    }
  });
  // @ 文件补全供数（0.4.0 Phase 2 §5.2）：索引文件清单搜索；与 complete-path 实时 glob 互补，
  // 索引未建/损坏时 409 INDEX_UNAVAILABLE，前端据此回退 complete-path，用户无感。
  app.get<{ Querystring: { sessionId?: string; q?: string; limit?: string } }>("/api/workspaces/files", async (request, reply) => {
    const indexManager = requireIndexManager();
    if (!indexManager) return reply.code(501).send({ error: "Symbol index is not enabled" });
    const sessionId = request.query.sessionId;
    if (!sessionId) return reply.code(400).send({ error: "sessionId query parameter is required" });
    const session = await sessions.getMeta(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    const query = request.query.q?.trim() ?? "";
    const parsedLimit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200)) {
      return reply.code(400).send({ error: "limit must be an integer between 1 and 200" });
    }
    try {
      const files = query
        ? await indexManager.searchFiles(session.cwd, query, { ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}) })
        : [];
      const status = await indexManager.status(sessionId, session.cwd);
      return { files, indexStatus: status.status };
    } catch (error) {
      if (error instanceof IndexUnavailableError) return reply.code(409).send({ error: error.message, code: error.code });
      throw error;
    }
  });
}
