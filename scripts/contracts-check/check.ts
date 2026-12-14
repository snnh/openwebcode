/**
 * 跨层契约一致性检查（类型级，编译期校验）：
 * `import type` 服务端真值类型，断言与 web 端契约的结构兼容性，防止
 * server 演进后 web 契约再次窄化。运行时无操作（全部为类型断言），
 * 由 `tsc --noEmit` 承担实际校验。
 *
 * 方向约定：
 * - 输出（server → web，如 PresetDetail）：`ServerType extends WebType`
 * - 输入（web → server，如 PresetInput）：`WebType extends ServerType`
 * 方向写反会把「web 过窄」误判为通过。
 */
import type { PresetAlias as ServerPresetAlias, PresetDetail as ServerPresetDetail, AgentPreset as ServerAgentPreset } from "../../server/src/extensions/agent-presets/types.js";
import type { ExtensionPermission as ServerExtensionPermission } from "../../server/src/extensions/types.js";
import type { PresetAlias, PresetDetail, PresetInput } from "../../web/src/lib/contracts/session";
import type { TimelineView as ServerTimelineView, TimelineReceipt as ServerTimelineReceipt, TimelineReport as ServerTimelineReport, TimelineAnnotation as ServerTimelineAnnotation } from "../../server/src/timeline/types.js";
import type { TimelineView, TimelineReceipt, TimelineReport, TimelineAnnotation } from "../../web/src/lib/contracts/timeline";
import type { ExtensionPermission } from "../../web/src/lib/contracts/extension";

type Expect<T extends true> = T;

// ── agent-presets：输出方向（server 详情可展示为 web 详情） ──
type _presetDetail = Expect<ServerPresetDetail extends PresetDetail ? true : false>;
// ── agent-presets：输入方向（web 提交体字段集 ⊂ 服务端模型字段，类型兼容；端点接受松散 body，运行时宽松解析） ──
type _presetInput = Expect<PresetInput extends Partial<ServerAgentPreset> ? true : false>;
// ── agent-presets：别名双向一致（web 表单透传 aliases，json 文本框直接使用） ──
type _alias_out = Expect<ServerPresetAlias extends PresetAlias ? true : false>;
type _alias_in = Expect<PresetAlias extends ServerPresetAlias ? true : false>;

// ── Timeline：输出方向（server 投影可展示为 web 投影；回执同构） ──
type _timeline_view = Expect<ServerTimelineView extends TimelineView ? true : false>;
type _timeline_receipt = Expect<ServerTimelineReceipt extends TimelineReceipt ? true : false>;
type _timeline_report = Expect<ServerTimelineReport extends TimelineReport ? true : false>;
type _timeline_annotation = Expect<ServerTimelineAnnotation extends TimelineAnnotation ? true : false>;

// ── extension：输出方向（server 权限联合是 web 联合的子集） ──
type _permission = Expect<ServerExtensionPermission extends ExtensionPermission ? true : false>;

// ── metrics 内存统计：输出方向（server memory 结构可展示为 web 结构） ──
// 独立类型文件（metrics-types.ts）零运行时依赖，避免把 provider 图拖进 ES2022-only 环境
import type { MemoryStats as ServerMemoryStats } from "../../server/src/routes/metrics-types.js";
import type { MemoryStats as WebMemoryStats } from "../../web/src/lib/contracts/misc";
type _memory_stats = Expect<ServerMemoryStats extends WebMemoryStats ? true : false>;

// ── 缓存清理结果：输出方向（server 结构可展示为 web 结构） ──
import type { CompileCacheSweepResult } from "../../server/src/compile-cache.js";
import type { CacheClearResult } from "../../web/src/lib/contracts/misc";
type _cache_clear = Expect<CompileCacheSweepResult extends CacheClearResult ? true : false>;

// ── scm 写操作返回（服务端 service.ts stage/unstage/discard 均返回 Promise<{ok:true}>） ──
import type { ScmService } from "../../server/src/scm/service.js";
type _scm_stage = Expect<Awaited<ReturnType<ScmService["stage"]>> extends { ok: true } ? true : false>;
type _scm_unstage = Expect<Awaited<ReturnType<ScmService["unstage"]>> extends { ok: true } ? true : false>;
type _scm_discard = Expect<Awaited<ReturnType<ScmService["discard"]>> extends { ok: true } ? true : false>;

// 校验入口：tsc 通过即所有断言成立；运行时仅占位（web 契约来自类型层，无需执行）。
export const contractsCheck = true;
