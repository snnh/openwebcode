# 更新日志

本文记录 OpenWebCode 从首次公开版本 `v0.1.0` 到当前版本的用户可感知变化。日期以 Git 标签发布日期为准。

## [1.21.1] - 2026-12-16

### 新功能

- **标准预设询问倾向（四档）**：标准风格预设新增 `askTendency`——频繁询问（应问尽问 · 能问就问）、用户优先（出现问题、歧义或多方案先问，不擅自替用户决定，并避免过度防御）、自主操作（保持既有自主风格）、许愿式编程（仅缺少凭据/权限/必要输入等硬阻塞时询问，其余自行决策并交付完整可验证结果）。支持 `askTendencyPrompt` 自定义倾向风格段（仅替换风格段，通用约束仍由核心追加，不添加标题）；预设编辑器仅在标准风格下显示倾向选择、自定义文本域与恢复默认，预览显示倾向与自定义状态；覆盖未填写字段时继承内置默认。
- **Timeline 调度与读取增强**：`timeline_pull` 按有效优先级（显式优先级或沿父链继承）排序，新增 `total`、`next`（work / recheck-blocked / paused / done / plan）与跨树优先级桶；无活动树时返回 `next: "plan"`；`timeline_read` 支持 `report` / `annotation` 单读，任务结果附带 `effectivePriority` 与 `openAnnotations`；上下文摘要按优先级展示开放叶子、评论读取指引与进度提醒。
- **`ask_user` 批量问答与跳过**：一次调用可合并为一张批量问答卡提交，题目支持可选 `id`（缺省自动生成并回传）、长度校验与结构化结果（id/type/answer/selected/custom）；交互卡新增显式「跳过」（返回 `skipped`，不视为确认或授权），确认题「否」与「跳过」分离；选项说明独立行展示、推荐项 `(Recommended)` / `（推荐）` 高亮、其他输入自动勾选、键盘提交与失败后保留答案/显示错误。

### 变更

- **标准预设提示词重写**：合并精简既有段落，补充复用现有模式、检查失败修根因、报告未运行检查等约束，吸收 DSH 经验（不重复后台任务工作、阻塞仅表示具体依赖，不添加限制 subagent 的提示词）；标准风格不再固定询问策略，由询问倾向动态段承载。
- **Plan 模式提示词**：对话中的同意不结束 plan mode；计划须决策完整（目标/成功标准、按子系统分组、API/schema/数据流、边界/失败/测试/验收/假设）；`exit_plan_mode` 作为该响应唯一且最后的工具调用；拒绝后按反馈修正重提，评审不可用或中止时保持 plan mode 并由用户手动切换。
- **设置 → 提示词页重做**：按「作用域与生效顺序 / 身份与基线 / 追加指令 / 命令与压缩提示词」分组；明确 Agent 预设优先于提示词覆盖、本页身份/基线覆盖主要对经典模式生效；区分展示内置标准预设基线与内置经典基线（PI），新增前往 Agent 预设编辑默认提示词的入口、保存/恢复按钮状态与未保存提示；`/api/prompt` 增加内置标准预设身份与基线字段。
- **Timeline / ask_user 工具描述与指引**：重写工具首句与生命周期指引，补齐优先级继承、关闭前检查、评论读取、委派回流与批量操作说明；同步 `help/usage.md`、`help/faq.md`、`help/development.md`。

### 修复

- **标准预设能力动态段被清空**：预设 `productSections` 整体覆盖曾把标准风格的核心能力段（询问倾向、Timeline、并行子代理等）清空；标准风格现保留这些动态段，并改用倾向段替代通用 `ask_user` 指引避免冲突。
- **时间线任务编辑权重输入框过大**：编辑表单的权重输入框曾因纵向 flex 容器中的 `flex-basis` 被拉成高方块；现拆分为横向/纵向规则并固定控件高度。
- **新建 blocked / paused / retired 任务带备注仍被拒绝**：`requireNote` 在新建任务分支未检查传入 `note`，现已允许附带说明的新建任务。
- **设置提示词页旧说明**：修正默认使用标准预设后仍以「内置 Pi 基线」为中心、未说明预设优先级的过时文案。

## [1.21.0] - 2026-12-15

### 新功能

- **`@snnh/llm-api` 0.4.1 适配**：依赖升级到 `1ef5cef`（v0.4.1）。模型目录可声明 OpenAI `service_tier` 白名单、Responses `reasoning.mode`（standard/pro）、音频输入模态与 persistent reasoning/background 能力；输入区模型弹层新增服务层级、Pro 推理模式与「持续思考（24h）」开关，配置按会话持久化并在下一轮生效。OpenAI Chat/Responses 请求会按模型声明透传 `service_tier` / `reasoning.mode`；`read_media` 支持音频（wav/mp3/m4a 等），按端点能力投递为 Chat `input_audio`、Responses `input_audio` 或 Gemini `inlineData`，Anthropic 明确拒绝。持续思考走 `llm.responses.create/wait` 后台生命周期（自动注入 clock 与 24h deadline），与 effort/Pro mode 互斥；后台任务以「background」活动标签展示，完成后再回放最终文本/思考/工具调用。`done` 事件补带上游实际 `service_tier`。
- **标准 Agent 预设（默认）**：新增 `standard` 内置预设并设为默认（旧空值自动迁移为标准，显式 `classic` 仍保留经典）。标准提示词 + 工具白名单：`bash` 为主，保留 `read_file`/`read_media`/`git_commit`、联网、交互、子代理、后台任务、技能、Swarm、cron 与 Timeline 条件工具，排除写入/编辑/搜索/测试/git 状态与 diff/repo map/code search/todo_write 等内置工具；标准形态不输出 `Prompt version` 尾注；`projectContext: first-turn` 首轮注入 `CLAUDE.md`/`AGENTS.md` 与全局 memory 完整内容，后续只列工作区 `CLAUDE.md`/`AGENTS.md` 路径，项目 `.owc/memory.md` 不注入也不列路径。
- **Pi 拟态预设**：新增 `pi` 内置预设（对齐 Pi 1.10.0，UA `pi/1.10.0`）：提示词与工具形态映射为 `bash`/`read`/`write`/`edit`/`read_image`，`edit` 支持 `edits[]` 原子批量替换（针对原始文件唯一/非重叠校验后以 `expectedSha256` 一次写回）；`/compact` 使用 Pi 英文六段摘要格式，压缩校验、用户指令累积与记忆沉淀同时兼容中英文格式。
- **Timeline 任务树（实验性）**：新增官方 `timeline` 扩展（默认启用、默认与 `todo_write` 并存，`allowTodo` 默认 true；标准预设通过白名单排除 `todo_write`）。启用后 Agent 通过 `timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_read` 维护跨轮任务树与加权进度；底部面板新增「时间线」页签，主区标签条右端显示「时间线 · 进度」chip（展开看摘要并打开面板；有任务树时取代 Todo chip；`autoOpenPanel` 默认关闭），工具更新后在对话内显示进度卡。计划按会话持久化到 `timeline.json`，支持建树、选树、删除树、任务修订历史与优先级；底部面板可直接新增根/子任务，在任务详情中调整标题、状态、优先级与权重，并移除任务（默认隐藏、保留修订历史）；支持编辑任务树标题/描述、报告历史整理，以及包含历史/评论/报告的完整 JSON 导出与覆盖导入；配置快速模型后可在面板中手动生成 Markdown 进度报告，也可按 `reportIntervalMinutes` 在 run 结束后节流生成自动报告；任务级/任务树级评论与 Agent 回复（`timeline_reply`）会进入下一轮上下文。

### 变更

- **全局界面美观化调优**：参考 NextAPI 与 HarmonyOS 人机交互/响应式规范统一视觉基础——画布与卡面分层、卡片细边+轻阴影、克制圆角（4/6/8/12）与胶囊只用于状态/计数，按钮收敛为主/次/幽灵/低调危险四档，输入框与下拉统一高度/焦点环，状态标签、空态/加载/错误统一版式；底部面板移除与页签重复的视觉标题，时间线头部合并任务树选择、更新时间、已移除开关与新建/任务/报告操作，导出/导入/删除任务树收进「更多」菜单，空态只保留单一主操作并优化摘要卡/任务列表/内联表单，其他面板统一空态、指标卡与列表样式；设置页改为分组卡片导航（图标块+标题+说明）与卡片化分区，保留移动端列表→详情钻取；工作台顶栏、侧栏、消息流、Composer、模型弹层、对话框与 Toast 统一间距、圆角、阴影与按钮层级；新增时间线/单箭头图标并统一动作按钮图标尺寸；按 HarmonyOS 断点补充 600/840/1440 档布局、横向窗口（高宽比 <0.8）收紧、移动端安全区与触屏 ≥40px 命中区；桌面活动栏与侧栏共用同一导航表面、去掉内部色差并收细分隔线，窄桌面覆盖侧栏与移动端抽屉的投影降到浮层统一档（新增 `--shadow-overlay`），下拉菜单/模型与时间线弹层/Toast 统一为 12px 圆角、细边与同一投影并沿用导航选中色，设置页左侧导航分组去掉卡片投影，模态对话框与只读浮层统一边框色。
- **时间线面板权重输入收紧**：权重数字框改为 60px 紧凑宽、桌面 28px 高（触屏保留 40px 命中高度）、字号与内边距对齐小号控件，不再在工具栏/任务表单中显得过大。
- **界面与交互优化**：时间线 chip 支持 Esc 关闭并还焦；无快速模型时禁用生成报告并给出设置入口，讨论角标只统计整体未解决评论，已解决评论可重新打开，导入前展示当前与导入文件的树/任务数量并明确「覆盖导入」，更新历史标注最近/总数。模型弹层改为对话框语义（打开聚焦当前模型、方向键/Home/End 移动、Esc 还焦、触控命中区放大、窄屏最高 72vh），持续思考（24h）开启时锁定思考开关/档位/Pro 模式并说明原因，会话配置已知 400 错误本地化；交互卡/计划批准卡提交中防连点并显示状态、失败可重试，待回答区通过 assertive live region 播报；Esc 关闭窄屏抽屉、侧栏菜单、搜索/重命名或下拉时不再同时中断运行中的会话。前缀复用分档改为 ≥90% 默认、80–90% 警告、<80% 危险并补读屏口径；预设编辑器保存时回传未编辑字段，提示词形态支持经典/精简/标准三态并可显式清空 aliases/工具白名单，放弃未保存修改前确认。欢迎页安全垂直居中、会话搜索条打开时为消息顶部预留空间、空态最近会话显示相对时间与短模型名、重置布局同时清理顶栏折叠与待回答记忆、子代理标签/设置导航/侧栏菜单/底部面板补齐键盘与触控交互、工具组区分未配对结果、运行队列隐藏空分组等。

### 修复

- **时间线自动报告在任务全部完成后停止调用模型**：此前自动报告只检查活动树存在且含非已移除任务，任务树 100% 完成后每次 run 结束只要超过 `reportIntervalMinutes` 仍会调用快速模型生成报告；现在活动树全部任务完成（`treeMeasure.status === "done"`）时跳过自动报告，重新打开任务或新增未完成任务后恢复，手动「报告」不受影响；扩展配置说明同步更新。
- **安全边界与权限自动放行加固**：只读 bash 自动放行拦截 `git grep -O/--open-files-in-pager/--paginate`、`sort --compress-program/-T` 与 `uniq IN OUT` 等可执行外部命令/写文件的形态；会话导入剥离 `snapshotBackend` 与 `kind=local`（避免任意 ZFS 数据集操作或无沙盒全盘根）；`/api/exec` 要求会话存在且 cwd 与会话一致，并忽略客户端 `shellPath`/`shellBackend`；`compact-vault` 归档写入改走逐段 symlink 拒绝的原子写；汇率与模型/价目目录请求接入 SSRF 网关与响应体上限；分享口令要求 6–128 位、访问令牌带 7 天有效期与随机 nonce、口令校验限制并发；loopback + 显式访问令牌下同源请求自动放行；TOTP 登录与分享口令限流在反代后取 `X-Forwarded-For` 最后一跳（首跳可伪造）并校验为合法 IP，修复锁定期满后的立即重锁；聊天 Python 缺少 bwrap/Job Object 时 fail-closed；更新检查 `html_url` 仅接受 http(s)；`provider-connection-test` 拒绝云元数据/链路本地地址；安装脚本 Node SHASUMS 校验失败一律中止、更新改为 staging+备份原子替换、测试钩子需显式开启；`owc.cmd` 引号化路径与 `NODE_OPTIONS`，Docker 默认仅绑定宿主回环。
- **安全审查修复（批次 1）**：聊天 Python 沙盒的 `meta.cwd` 在会话目录外改为只读绑定；`pythonLibraries` 在配置保存与环境创建两处走包名/版本白名单（拒绝 flag/URL/路径），uv 子进程改用最小环境；git-shadow 子进程改用最小环境并禁用全局/系统 git 配置与 `core.fsmonitor`；MCP HTTP 不再自动跟随重定向（防 302 带走配置凭据）；媒体/聊天图片/模型与价目目录/汇率出站接入 undici DNS 拦截器固定解析结果，闭合 DNS 重绑定 TOCTOU；core PTY master fd 设置 `FD_CLOEXEC`，子进程不再继承其他会话终端；agent-runner 只把 `core.ready/exit/error` 生命周期事件发布到 EventBus，不再跨会话广播 `pty.*`/`exec.output`；未知 5xx 错误响应脱敏为 `Internal server error`；`/api/remote-access` 与令牌再生成响应补 `Cache-Control: no-store`。
- **子代理显示与运行时修复（批次 2）**：server 侧按会话维护最近 100 条子代理运行快照并新增 `GET /api/sessions/:id/subagents`，前端在页面挂载/刷新/WS resync 后水合 `live-store`（终态优先、字段取更完整值、尊重隐藏集合），并为仍在运行的子代理自动补建主区标签（不抢焦点）；修复 bash jobControl 轮询不复查 `signal.aborted`（取消后仍等到命令结束）、`RunControl` 入队上限先查后插的并发超限（改为同一 mutate 临界区原子判定）、`getRun` 在写盘失败时向上抛 500、子代理转录 prune 按 snapshot mtime 误删长跑中任务（运行中任务集合兜底 + journal mtime 取较大值）、诊断记录无界增长（每会话保留最近 20 份）、Toast 计时器被每次渲染的新 `onDismiss` 重置、event-router 合并重取定时器在装配卸载时不清理、`streamBuffer.finish()` 冲刷全部会话干扰其他会话（现可按会话冲刷）、消息内容块/工具组按 index 作 key 的串位、textarea 自适应高度不随旋转/侧栏开合重算，以及 core 收到坏帧提前退出时跳过 `owc_rpc_release_sessions()` 导致 Windows 会话 bind link/AppContainer 授权残留。
- **界面细节与加固（批次 4）**：对齐 core 上限——索引 watch 轮询按 `maxWatchEvents`（128）取事件，watch 失败时调用 `fs.watch.cancel` 释放槽位，批量脏路径按 `fs.statMany` 128 条 / 256 KiB 分批请求；诊断 `job.output` 限 128 且诊断/SCM 输出统一按桥接缓冲上限保留尾部并标记截断；第三方扩展 manifest 的 `routes[].timeoutMs` 正确透传并校验为安全整数；`/api/events` 增加并发连接上限（默认 32），回放帧计入发送背压，Chat SSE 增加每会话 8 / 全局 64 连接上限；前端设置页搜索框 Esc 只清空搜索不再关闭设置对话框，底部面板错误边界标签随语言切换，上下文面板拆分加载失败与空态并提供重试，复制反馈定时器去重并在卸载时清理，英文界面修正文件错误与服务商列表中的中文标点，分组重命名输入框不再嵌套在折叠按钮内。
- **运行与客户端修复**：消息队列崩溃后回退 `consuming` 并修复 `requestId` 幂等复用已终结项；交互卡在 run 结束/abort/重启后取消孤儿 pending；用量报表缓存键避免区间碰撞且重写改为原子写；repo-map 扫描缓存校验 cwd；索引增量刷新随工作区释放中止；Windows 策略比较兼容大小写/分隔符；前端修复 Ctrl+S/Ctrl+\ 双触发、`/compact <参数>` 成功路径正则、权限卡错误静默、Overlay 焦点被父重渲抢回、Ctrl+F 抢占 Monaco/聊天模式、消息卡 memo 被工具索引引用击穿、拖拽尺寸每帧写 localStorage、消息列表实时子代理 O(n×m)、目录浏览器/聊天模式错误态、批量删除误报成功、错误边界复制与语言混排、登录页格式校验、分享图片路径编码等。
- **core 执行器修复**：`json_size` 边界转换 UB；`configure_policy` 归一化 deny/read/write/allow/readOnly 根；符号提取 O(符号数×文件长度) 降为单次扫描；grep 子串匹配与节点预算优化；`fs.write` 保留既有文件权限并随机化临时名；`fs.list` 倍增扩容；`index.extract` 失败路径不丢已生成输出；PTY 不再执行环境变量 `SHELL`；修正 `rpc.c` 非 ASCII 注释与残留死代码。
- **回环判定与探活加固**：`127.0.0.1.evil.example` 之类的 DNS rebinding 域名不再被 `startsWith("127.")` 误判为回环；`/api/health` 与 TOTP 门禁口径一致，免 Bearer 供容器探活（仍只返回 `{status:"ok"}`）。
- **项目/会话文件禁止 symlink 逃逸**：`AGENTS.md`、`.owc/memory.md`、提示词覆盖、技能/代理/命令、聊天 `read_file`/图片与 Python 临时目录统一拒绝路径上的符号链接；记忆沉淀与图片上传改走 no-follow 安全写入并限制大小。
- **重连与导入/任务边界**：EventBus 在重启游标回退、历史开头/尾部缺失时正确要求 resync；后台任务按会话校验归属并使用完整 UUID；会话导入拒绝文件系统根 cwd、净化保留前缀与重复消息 id。
- **有界缓存与损坏恢复**：MCP stdio 行缓冲、SCM 读缓存、MCP 按 cwd 缓存、压缩转录与 artifact 读取均加上限；cron.json 非法日期/表达式逐条跳过而不阻断启动；损坏的聊天助手文件先备份再重建。
- **自动压缩水位与安全网**：水位现在计入 system prompt、工具 schema、repo map 与扩展改写后的消息，避免“显示 70% 实际已溢出”；同一 run 允许按新增消息 token 继续压缩（最多 3 次），无可压区段会发出明确事件而不是静默跳过；最近消息保护改为按 token 预算，compact-vault 启用时也保护本轮触发消息，失败/无变更回退核心 Compactor。压缩与溢出恢复不再占用模型 turn，避免在 maxTurns 边界把请求直接打成失败。
- **HTTP API 跨站防护**：无认证 loopback 与 token 模式下，`/api/**` 统一校验 Origin / `Sec-Fetch-Site`，补上只校验 Host 无法覆盖的 CSRF 面；分享只读路由保持可用。
- **有界输出与限流**：filtered-proxy 启动阶段 stdout 限制 256 KiB 并处理 core ring 截断；search job stdout 限制 8 MiB；分享口令失败表增加 TTL/容量上限；聊天图片读取前检查 10 MiB 上限。
- **依赖与前端加固**：升级 `ws` 8.23.2、`glob` 14.0.9、`dompurify` 3.5.1（生产 `npm audit` 清零）；CSP 增加 `worker-src`、`object-src`、`base-uri`、`form-action`；补充高亮 HTML 转义回归测试；SSE 完成刷新合并并发请求，消息比较避免对整段 base64 做 JSON 序列化。

### 性能与内存

- **性能热路径与缓存收敛（批次 3）**：`SettingsService.effective()` 按覆盖快照缓存并在设置更新后失效，工具授权与每轮配置读取不再反复重建整份配置/解析权限规则；子代理运行转录改为 `subagent.progress` / `subagent.finished` 事件即时失效查询（5s 轮询仅作事件缺失/断连兜底）；上下文条目与缓存断点摘要一次构建消息摘要表，消除「条目 × 消息」嵌套扫描；消息列表「本轮产出文件」聚合改为就地追加，单轮大量写入由 O(F²) 降为 O(F)；`useAutosizeTextarea` 拆分监听器/ResizeObserver 挂载与内容高度计算，击键不再重建观察器；Timeline 视图缓存增加 64 会话 LRU 上限并在会话归档/删除时释放，索引 watch 轮询增加重入保护避免 core 繁忙时 RPC 在 stdio 队列叠加；移除 server 侧无调用方的 `fs.hash` / `hashFile` 转发封装（core `fs.hash` 协议测试保留）。
- **v1.21.0 性能与资源消耗复测（2026-12-15）**：在发布候选 `cafa0d2` 上以固定数据集重跑 15 个基准场景全部通过（Linux x86-64 / 16 vCPU / 12 GB RAM / Node 24.24.0 / Chromium 159，本地非沙箱，非 CI 门禁）——浏览器 5,000 消息长会话首屏 **34 ms**、滚动 p50 **59.88 fps**、输入回显 **29.8 ms**、堆 **36.09 → 36.13 MiB**（滚动增长 0.12%）；5,000 消息长会话 `load.p50` **0.39 ms** / 冷加载 **20.4 ms**、分页 p50 **0.41 ms**、追加刷新 p50 **0.53 ms**，上下文增量构建 **0.83 ms**（全量 7.51 ms，**9.05×** 加速，滚动驱逐 1.03 ms）；10 万文件索引冷加载 **217.7 ms**、首次查询 **292 ms**、查询最差 p95 **14.8 ms**；多工具 **8,476 events/s**、慢客户端断连 **1.47 ms** / 正常客户端吞吐 **15.91 MiB/s**；16 个长会话 balanced 堆 **86.19 MB** / RSS **238.6 MB**，memory 堆 **61.72 MB** / RSS **243.0 MB**（清缓存 + GC 后堆回落至约 **14.1 MB**，RSS 保持高水位）；60 秒空转 CPU 无客户端 **72 ms（0.12%）**、1 个空闲 WS **78 ms（0.13%）**，活跃 Timeout 前后均为 0；Web 入口 JS **405.2 KiB**（gzip 131.9 KiB / br 121.3 KiB）、主 CSS **224.7 KiB**（gzip 36.1 KiB / br 34.9 KiB），133 个 JS chunk 均在体积预算内。与 `cc64dcf` 同日复测相比，除长历史 `load.p95` / `page.p50` 的亚毫秒抖动（+0.22 / +0.13 ms）外，事件/构建/索引/浏览器指标均在 15% 阈值内或改善；详细数据见 README「性能与资源占用」与 `help/usage.md`「性能与资源消耗」。
- **服务端热路径**：OpenAI 兼容 tool_call 配对从 O(N×M) 线性查找改为游标顺序扫描；SSE 解析按游标推进事件边界并避免逐 chunk 全量字节测量/重切；子代理转录改为「基快照 + 运行期增量 journal 追加」，终态写完整快照并清理 journal，长任务转录写入由 O(n²) 降为 O(n)（路由透明合并，兼容截断半行）；公开分享查找增加 shareId→会话索引，不再每个请求全盘读取 chat meta。
- **core 执行器**：`fs.readBase64` 直接写入最终 JSON 缓冲区（省去 base64 中间串与二次 `snprintf` 复制）；Windows 目录列表 realloc 改为倍增扩容（与 POSIX 对齐）。

### 工程

- **浏览器基准可换 Chromium**：`scripts/bench/browser/bench-browser-render.mjs` 支持 `OWC_CHROMIUM_PATH` 指向已安装的 Chromium/Chrome 可执行文件，解决 Playwright 缓存浏览器版本与依赖包不匹配时基准无法启动的问题；`scripts/bench/README.md` 同步补充说明。
- **开发/沙盒 Node 基线**：仓库根新增 `.nvmrc`（Node 24.24.0）。项目最低支持版本仍为 24.22.1，`engines`、CI 与安装器不变；nvm/fnm 用户在仓库根执行 `nvm use` / `fnm use` 即可使用 24.24.0。文档补充推荐 uv 0.13.15（宿主命令，仅记录、不做硬校验）。

## [1.20.5] - 2026-12-13

### 变更

- **新增前缀复用率**：顶栏与上下文面板新增独立「前缀」读数，按「本轮缓存读取 ÷ 上一轮总输入」计算（上一轮 10K、本轮命中 10K 即 100%），用来判断上一轮上下文是否被下一轮完整接住；与现有缓存命中率（本轮命中 ÷ 本轮总输入）并存。Provider 未回报缓存字段时按本地上下文前缀估算并标注「估算」，悬浮可看命中/上一轮输入明细；OpenAI 兼容端点（如 DeepSeek）返回的顶层 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 现已补读为真实 cacheRead。

## [1.20.4] - 2026-12-12

### 变更

- **Agent 拟态预设对齐上游 2026-12**：五档内置拟态预设同步到当前上游版本——Claude Code `2.1.346`（按当前公开 CLI 行为重写身份/Harness/协作与任务段，新增 AskUserQuestion、Skill、TaskOutput、TaskStop 工具名）、Kimi Code `2.10.0`（agent-core-v2 模板新增用户可见回复规则、子代理调用约束与更完整的交付验证段）、ZCode `4.0.0`（按开源仓库 v4.0.0 更新身份行、Dynamic Behavior / Context Management / Finishing Work / Memory Notes，默认隐藏 Glob/Grep、搜索走 Bash）、Codex `0.177.3`（系统提示词同步 `rust-v0.177.3`，仅保留 OWC 可执行形态适配）、DSH Minimal `0.2.2-rc.5`（极简模式首轮改为 `bash` + `read_image` 双工具，文件编辑走 bash）；各档 User-Agent 同步更新。

## [1.20.3] - 2026-12-08

### 修复

- **新建会话对话框无法上下滑动**：字段区此前用 `<fieldset>` 当滚动容器，Chromium 不会为它建立滚动区（`overflow: auto` 不生效、`scrollTop` 恒为 0），内容溢出到「取消 / 创建」操作栏下方且手指滑不动。改为普通 `div` 滚动区，禁用态由 `inert` 承担；对话框高度上限同时补 `dvh`，避免移动端被浏览器工具栏挡住。
- **嵌套对话框一次 Esc 关掉两层**：目录浏览器嵌在「新建会话」里、确认框嵌在设置里时，React 合成 cancel/close 会沿组件树冒泡到外层 `<dialog>`——按一次 Esc 会连新建会话表单一起关掉（输入丢失），或在设置里退出整个设置页。内层对话框现在拦截 cancel/close 传播，只关闭自身。

## [1.20.2] - 2026-12-08

### 修复

- **对话里的异常空行**：消息卡此前用 `content-visibility: auto` + `contain-intrinsic-size: auto 240px` 省布局，被跳过的那一帧按 240px 估值占位——一条 90px 的消息会凭空多出 150px 空白，首屏批量挂载和流式输出时最明显，滚动高度也随之虚高。现在消息卡始终按真实内容布局（长会话首次布局约 20ms/300 条，分页后每页 ~50 条约 4ms）；会话列表行高度统一，仍保留该优化。
- **待回答卡与对话的接缝**：待回答区有卡时补分隔线与向上的轻投影，「对话结束 / 待回答开始」有了物理边界；中间滚动时被视口切到的那一行改为渐隐（上 24 / 下 24，移动端 12 / 24），不再出现「最后一行被卡片盖住半截」的观感。卡头与底部操作行的吸顶条也补了分隔线与 10px 卡底色渐隐，滚到任意位置都不会露出一排被切开的半截字。
- **选择卡片空间**：移动端待回答区上限由「可用高度一半」提到 65%（对话区保底 160 → 120px，桌面仍是一半 / 200px）。390×844 实测待回答区 259 → 337px，六项选项可一次看全；窄屏软键盘弹出时仍保留最小可用高度，容器内滚不挤压 Composer。
- **权限卡内的复选框被撑满整行**：`.permission-card input` 未限定类型，`width: 100%` 把「对所有会话生效」的 checkbox（以及卡内任何 radio）拉成整行居中，选项被挤成竖排；改为只作用于文本输入。
- **会话行「更多」菜单被裁**：会话行用 `content-visibility: auto` 省绘制，行内展开的下拉会被 paint containment 裁掉、点击还会穿透到下一行；展开时对该行放行。
- **「回到底部」浮钮**：收成右下角浮钮（不再长期占一整行高度），可见期间只给滚动区补底部内边距；待回答区出现时上移 8px 避让接缝。

### 变更

- **移动端顶栏与底栏收紧（仅 ≤768px）**：顶栏 83 → 53px（标题行 44 → 36、路径/状态行 40 → 24、行距与内边距同步收紧，字号与信息一条不删），「主对话 / 终端 / 子代理」标签条 38 → 33px，底栏标签行与状态行各收 2~4px 留白；390×844 净腾出约 35px 给对话区。

## [1.20.1] - 2026-12-08

### 安全

- **API 鉴权问题（重要）**：带 token / TOTP 的部署此前存在可绕过鉴权的路径编码问题，未授权即可访问受保护接口（含设置写入与远程同步触发）。现按匹配到的路由统一判定，编码路径与正常路径同权校验；未注册的 `/api/*` 也先返回 401，不再暴露路由是否存在。影响所有启用 token / TOTP 的部署（含默认 docker-compose）；回环无认证模式不受影响。
- **远程目录/价目同步的 SSRF 防护**：同步地址改为走联网抓取同一套出站网关（字面量与 DNS 双重校验、重定向逐跳复验），内网/回环/链路本地/云元数据地址在发请求前即被拒绝。
- **目录浏览的符号链接逃逸**：`/api/browse` 的根目录约束改在 `realpath` 之后比较，目录符号链接不再能列出根外内容。

### 修复

- **快捷键 when 条件过期**：快捷键分发与命令面板的 when 上下文改为按键/打开时实时求值，修复进页面后 Ctrl+P、Ctrl+Shift+G 要先在输入框打字才生效，以及运行中 Esc 中断、对话框开合相关条件失灵的问题；Ctrl+F 会话内搜索改为全局键位（输入框聚焦时也生效，并屏蔽浏览器原生查找）。
- **权限卡抢焦点**：权限卡展开时不再把焦点移到「允许一次」，避免正在输入时一个空格/回车变成批准；读屏仍由 `alertdialog` 播报，键盘用户经 Tab / F6 进入（待回答区加入 F6 区域轮换）。
- **待回答区高度**：上限回到「可用高度的一半 + 对话区保底 200px（移动端 160px）」，收起的卡压成单行（权限卡留「允许一次 / 拒绝」，交互卡「回答」，计划审批「查看」）；同时修复首帧详情未到时 `--pending-zone-max` 从未写入、待回答区退回 60vh 兜底的问题。
- **工具调用与结果配对**：历史消息里工具结果按 `toolCallId` 跨消息并入调用行（行尾显示结果摘要，展开先看结果、再看可读化入参），不再出现孤立的「执行结果」行与「执行过程 · 思考」空组；失败仍整组标红。
- **流式与浮层**：流式光标不再落在工具行之后变成孤立方块；「回到底部」改为占位安全条，不再压住右下角消息；实时活动条去掉边框（此前像禁用的输入框）；子代理线程页头改为「子代理 N 项 + 完成/失败/运行中计数 + 模型短名」。
- **会话列表**：第二行由 `provider · 完整模型 id`（恒被截断）改为「相对时间 · 短模型名」，hover/聚焦时换成完整工作目录；置顶会话单独成区并带图标。
- **新建会话**：未配置 Provider 时对话框顶部显示空态与「前往配置」主按钮，下方表单整体禁用。
- **退出登录与 Cookie 清理**：登出同时清除远程访问 `owc_access_token` 与 TOTP 票据 cookie，避免前端回到登录页后又被有效 token 自动带回已认证状态。
- **Chat 读取与分页边界**：会话详情缺省只返回 meta（需要全量消息的调用方显式传 `?includeMessages=1`）；分支会话分页沿 `parentId` 读取活动链并缓存 id，不再每次分页整表投影旧分支；会话尾页的注入消息计数改为索引增量维护。
- **Chat 运行超时**：新增可配置的 `chatRunTimeoutMs`（默认 30 分钟，0 = 不限）总时长兜底，超时中止 run 并保留已生成内容；设置页位于「上下文与运行」，环境变量 `OWC_CHAT_RUN_TIMEOUT_MS`。
- **会话列表实时状态**：工作台会话行将 `attention` 与 `agentState` 合并为一条原始值快照订阅并 memo 状态组件，减少大列表订阅与无效重渲。
- **服务端重启后网页不再实时更新**：事件流全局 `seq` 每次启动从 0 重来，而客户端的会话级高水位只在页面生命周期内累加，重启后新事件全被当重复丢弃。现在收到 `resync.required` 时把全局游标对齐到服务端 `latestSeq` 并清空会话游标，重连既不触发二次 resync 也不重复回放。
- **面板与时间线**：底部面板拖拽柄静止态是一条游离短线，改为默认不可见、悬停/聚焦时整条上缘亮起（与侧栏宽度拖拽柄一致）并补 `title` 提示；时间线与检查点改用相对时间（绝对时间进 `title`，保留 `<time>` 机器可读时间），行不再被长日期挤到换行。
- **禁用主按钮对比度**：`.btn.primary` 禁用态不再走全局 0.55 透明度，改为中性底 + 三级文本，文字对比度从 2.5–4.4:1 提升到 5.1–5.8:1（亮/暗 × 默认/彩色强调色），与「发送」按钮的禁用态保持同一套写法。
- **主按钮焦点环**：填充按钮的焦点环改用中性色，不再与按钮底色同色叠成「加粗了一圈边框」。
- **子代理标签与计数**：swarm 标签补首项任务摘要（此前同项数的两次 swarm 标签只差序号）；组头「完成 / 失败 / 运行中」计数之间补仅读屏可见的分隔符，不再连读成「完成 0运行中 1」。

### 工程

- **浮空 Promise**：`agent-runner` 中 29 处未等待的 `this.state(...)` 显式加 `void`，避免后续重构把「当前靠内部 catch 兜住」的状态写盘失败变成未处理拒绝（Node 24 会直接退出进程）。
- **技术债清理**：抽出 `net-guard.ts` 后 `web-tools.ts` 只再导出；删除 `perf-sampler` 的无引用导出 `isSamplerActive` 与 `.perf-legend`/`.perf-section`/`.subagent-tab-hint`/`.chat-mode-placeholder` 等无引用 CSS；`web/knip.json` 不再忽略 `perf-sampler.ts`（该忽略项掩盖了上面的死导出）。
- **设计 token 守卫**：新增 `web/scripts/check-tokens.mjs` 并接入 `npm run build`，拦截未定义的 `var(--x)` 与 token 文件外的 CSS 裸色值；清理 `--bg-hover`/`--radius-m`/`--mono-font`/`--success`/`--accent-strong` 等旧 token 与裸色值，子代理状态色与二维码底色移入 token 层。
- **`GET /api/sessions/:id/run`**：无 run 时返回 200 `null`（原 404），打开会话不再在控制台留报错；web 契约、事件路由与 `contracts-check` 同步。
- **`@snnh/llm-api` 升级到 0.3.1**：依赖固定到 `bb5b0d4`。rawBody 请求迁移到 `RawBodyChatRequest`，保留 provider id 兼容映射；补充 `RATE_LIMITED`、`QUOTA_EXHAUSTED`、`INVALID_TOOL_ARGUMENTS` 错误映射，并继续以 `done.stopReason="error"` 表达截断流；截断的工具参数按流中断重试，额度耗尽单独归类为不可重试 `quota`。

## [1.20.0] - 2026-12-05

### 新功能

- **百度 AI 搜索适配官方 2026.09/10 更新**：`baidu` 联网服务商新增查询改写（`query_policy.enable_rewrite`）、网页时间范围（`search_recency_filter`）、安全搜索（`safe_search`）、指定站点（`search_filter.match.site`，最多 100 个）、屏蔽站点（`block_websites`，最多 20 个）与城市（`search_filter.geo.city`）配置；`chunks_per_doc` 在 turbo/pro 版下发（1–3），`top_k` 按官方上限 50 收敛；旗舰版返回的 `rerank_score` / `authority_score` 以 `rerankScore` / `authorityScore` 随网页结果输出。设置页「联网服务 → 百度 AI 搜索」可直接配置这些选项，旧配置保持兼容；响应解析继续只取网页结果并清理摘要控制字符。

### 性能与内存

- **Provider 事件流式折叠**：新增 `streamProviderTurn` / `ProviderTurnAccumulator`，事件到达即折叠为消息块，不再为整轮保留 `ProviderEvent[]`；agent、子 Agent、Chat 与 fast-model 全部迁移，重试/fallback 通过 reset 丢弃上一 attempt 增量。
- **多会话内存收敛**：共享 core / WSB / 后台任务 RSS 统一登记进内存预算与 `/api/metrics`；索引按运行模式执行空闲/容量/字节淘汰，二级压缩释放索引与已结束后台任务；后台任务输出/完成态按模式限流，并接入 core 生命周期与总输出预算。
- **Web 缓存与面板归因**：按会话限制 query / 分页 / 实时状态缓存，限制子代理标签、隐藏标识、swarm 合成状态、转录渲染窗口与 WS seq 表；性能面板补充 core 进程、索引、后台输出与会话/上下文缓存归因。

### 修复

- **设置页标题重复与层级**：去掉页头下方重复的页签标题；单分组页签隐藏组标题，仅保留访问链接、两步验证、安装扩展、汇率、系统与存储等真实子分区，恢复「页头 → 子分区 → 字段」的层级。
- **窄桌面与移动布局**：769–1100px 保留活动栏，侧栏改为默认收起的覆盖式抽屉，抽屉打开时活动栏仍可切换视图；移动端工作台抽屉补标题栏与关闭按钮。底部面板把可滚动标签与右侧状态/折叠分离，窄屏状态靠右，折叠钮不再遮挡状态项。
- **新建会话与对话设置**：新建会话固定标题和操作栏、只让字段区滚动，初始焦点回到工作目录，长模型名与安全说明可换行；Chat 设置补标题与关闭按钮，移动端标签和下拉改为上下排布，保存失败显示具体原因，工具名与状态模式本地化。
- **窄屏表格与触控**：模型服务商表在手机改卡片，编辑/删除不再藏在横向滚动外；会话操作、消息操作、设置开关与面板折叠等触控目标扩大，长标题、作者名、文件预览路径和时间线节点可正确收缩或换行。
- **设置可访问性**：布尔设置改为 `role="switch"` 并补完整可访问名与开关状态；语言、货币、思考力度、快照、日志清理、代理、联网、Python/Node 环境等枚举值提供中英文标签。
- **交互细节**：模型服务商与联网服务商的新增表单默认折叠，快捷键页在手机改为逐条卡片，Chat 空态「换一批」改为整行动作；移动端底部模型名最多显示两行，Chat 设置开关扩大触控命中区；769–1100px 顶栏默认收起，保留一键展开。

## [1.19.1] - 2026-11-26

### 修复

- **Linux arm64 发布门禁**：v1.19.0 的 release 流水线在 linux x64 / arm64 的 core `bwrap` / `filtered` 测试中失败，原因是 POSIX `RLIMIT_NPROC` 按真实 UID 计数，而托管 runner 用户已拥有超过默认 64 个进程，沙盒内 `fork` 被拒绝。测试现为隔离用例显式请求 `jobMaxProcesses: 4096`，不再把宿主进程数当作沙盒能力；运行时默认值与产品行为不变。v1.19.0 tag 保留，但因发布门禁未通过未产出 Release；本版本仅修正测试门禁。

## [1.19.0] - 2026-11-26

> 升级提示：git-shadow 检查点创建要求 Git ≥ 2.25；server 的 `@snnh/llm-api` 已固定到 `5e72a35`。

### 新功能

- **Google Gemini 原生协议**：模型服务商新增 `gemini-generate-content` 接口，直接走 `generateContent` / `streamGenerateContent?alt=sse`，支持 `contents/parts`、`systemInstruction`、function calling、thinkingConfig、usage、模型发现与连接测试；请求/回放保留 Gemini `thoughtSignature` 与 `functionCall.id`（文本、思考、工具调用分别落盘并在多轮工具调用中原样回传），工具结果图片/视频以 `inlineData` 投递。当前不映射 Gemini 内置 Google Search（`serverWebSearch` 与其他非 Responses 接口一样忽略），`deferLoading` 标记不生效，显式 prompt cache 断点不适用（依赖端点自动缓存）。设置页新增「Google Gemini（原生）」预设，Base URL 默认可填到 `/v1beta`，API Key 使用 `x-goog-api-key`。

### 修复

- **快照回退与传输优化**：git-shadow 回退改用 `read-tree --reset`，会删除检查点之后新增、已被后续检查点跟踪的文件（旧实现只更新目标树中存在的路径，新增文件会残留）；回退前暂存 deny 文件，恢复后写回当前内容，回退前已缺失的 deny 文件不会从旧快照“复活”，deny 暂存改用 `lstat` 不跟随符号链接，并校验父目录真实路径仍在工作区内；字面 `contextExcludes` 文件不再被 `clean` 误删；后来加入排除的已跟踪路径仍受快照回退影响，使用/FAQ 文档已标注。检查点创建把全部扫描路径经 stdin 一次交给 `git add --pathspec-from-file`，大仓库不再按 200 文件拆成数百次 git 进程；同时禁用影子仓库的提交签名与全局 hooks。`GET/POST /checkpoints`、恢复响应与 `checkpoint.*` WS 事件只下发检查点摘要，不再重复传输账本副本；diff 采集设置 1/4 MiB 上限，避免超大 diff 撑爆内存。git-shadow 读取损坏的 `checkpoints.json` 现在显式失败，不再静默当成空列表；删除最后一个检查点时一并移除影子仓库，托管差分链能力声明 `supportsDelete: false`，时间线隐藏不支持的删除操作。

### 工程

- **Git 最低版本**：git-shadow 检查点创建使用 `git add --pathspec-from-file`，明确要求 Git ≥ 2.25；README、开发/使用文档与打包文档已同步，低于该版本会在创建检查点时失败。
- **快照采集输出有界化**：git-shadow 回退的 `git clean` 改为静默，git 子进程 stderr 限长 64 KiB，无 core 的 fallback 扫描与生产扫描共用深度/节点预算；`truncateLines` 改为流式计数，不再为超大 diff 建整行数组；diff 的 stat 与全文两次只读 git 调用并行执行。
- **`@snnh/llm-api` 同步**：依赖固定到 `5e72a35`，带上游新增的原生 Gemini `generateContent`、thought signature 字段与 preset 更新；OWC 同步暴露 Gemini 原生接口，原有 Anthropic Messages / OpenAI Chat Completions / OpenAI Responses 请求路径与行为不变。

## [1.18.0] - 2026-11-22

### 修复

- **快照创建/回滚可靠性**：overlayfs 回滚先把当前 upper 复制备份，再交给 core 在 running-job 检查后 unmount/重建；Node 不再先卸载，core 的运行任务门禁因此实际生效。core restore 失败时用备份再走一次 core restore 回滚，恢复也失败则保留 backup 并报错，不删除可能仍挂载的活数据。qcow2 换叶把 umount 也纳入恢复路径，失败时重连旧叶子、删除新 child，避免工作区停在未挂载状态；`checkpoints.json` 改为原子写。检查点开始记录创建时的 `activeLeafId`，完整回滚截断消息后回到当时的活动分支（旧检查点缺字段时保持原行为；损坏的 activeLeafId 只丢字段，不丢整个检查点），并在动文件前预检消息数/叶子（损坏尾行不再误拒旧检查点）。所有后端的完整/仅文件回滚都要求先关闭用户终端；overlayfs 与 VHDX/qcow2 创建也检查终端，终端占用或正在打开时返回 409 `snapshot_terminal_open`。手动回滚在所有后端、镜像盘手动创建在换叶前自动回收持久 shell，托管工作区的自动快照遇到终端、镜像盘遇到持久 shell 则跳过并提示一次。普通会话变更（shell、编辑器保存、checkout/retry、clear/compact、上传、删除）与快照 create/restore 共用 per-session 互斥，避免回滚期间继续追加消息或写工作区；PTY 关闭按实际 owner core 路由，关闭失败时保留占用登记。回收持久 shell 后若仍检测到 PTY 占用（close 失败或记录丢失），镜像盘创建/换叶与回滚返回 409 `snapshot_pty_open`，不会带着旧 cwd 继续卸载；创建检查点时悬挂的 `activeLeafId` 统一回退到现存末条，避免写出必然被预检拒绝的检查点；`truncateMessages` 改为先写 meta 再写消息、消息写失败时回滚 meta，降低两次原子写之间崩溃留下悬空活动叶的风险。

### 移除

- **dsh 兼容模式下线**：移除独立端口 SPA 托管、dsh 插件加载与工具钩子桥、`dshCompatEnabled`/`dshPort`/`dshUiPath` 设置及对应环境变量、活动栏入口和 `GET /api/dsh/status`；兼容层源码、测试、vendor 抓取脚本与用户文档归档到 `attic/dsh-compat/`（附恢复清单），不再参与构建、测试与发布。`dsh-sync` 扩展与 `dsh-minimal` 拟态不受影响。旧部署可显式执行 `--purge-dsh-compat` 或 `node scripts/purge-dsh-compat.mjs` 清理受管 vendor、`dsh-plugins`、`dsh.json` 与残留设置；自选 `dshUiPath` 目录只提示、不删除。

### 重构

- **LLM 调用层统一到 `@snnh/llm-api`**：Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 生产装配不再直接调用三家 SDK/SSE 客户端，认证、超时、流分帧、usage 与错误分类统一走 `@snnh/llm-api`；OWC 侧保留既有协议请求体纯函数（工具配对、prompt cache 断点、Responses 原始 reasoning/web_search 回放）与事件映射；旧直连类只留作请求体构造/回归夹具，不再注册。库同步扩展了 `rawBody`/动态 headers/systemSuffix、Responses 服务端联网搜索与完整 reasoning item/text item 签名事件、SSE 事件上限、idle 超时按 data 事件重置和 fetch 注入；生产 Provider 仍由 `ProviderRegistry` 按默认并发 3 包装，重试仍收口在 `collectProviderTurn`。

### 新功能

- **子代理标签页实时消息流**：子代理转录改为运行中按轮次/工具批次原子刷新，主区子代理标签页以与主对话一致的形态展示「任务 → 子代理正文/思考 → 工具调用 → 工具结果」，运行中自动跟随最新输出，终态保留结论与「复制结论」入口（结论已在消息流中完整展示时不重复摘要）；swarm 组内可逐成员切换查看。

## [1.17.1] - 2026-11-14

### 修复

- **Windows denyPaths e2e 发布门禁误报**：`cmd.exe` 的 `echo` 重定向失败时仍可能返回 0，旧断言据此误判为沙盒写入成功；改为直接核对宿主侧占位文件与 hooks 配置内容未被改写。1.17.0 的 Windows 发布门禁因此未产出制品，本版本仅修正测试断言，运行时行为与 1.17.0 相同。

## [1.17.0] - 2026-11-14

### 权限与沙盒

- **权限判定收敛为单策略引擎**：工具能力表统一计划模式只读性、免批判定、allow_always 规则作用域与调度分类；判定顺序固定为「显式规则 → 追加高危工具 → git_commit → yolo → bash 三档 → 档位工具表」，消除 coordinator/runner 两套表漂移。
- **新建会话默认智能审核 `review`**：读取、write_file/edit_file 与内部工具自动放行；bash 与 test_runner 分机器/模型/人工三档；MCP/扩展工具默认人工；git_commit 始终人工。存量未设置档位的会话仍按 `ask` 兜底。
- **全局权限设置**：设置 → 会话默认新增全局放行规则（`tool` 或 `tool|参数前缀`，最多 32 条）、追加高危命令与工具；权限卡「总是允许」二次确认时可勾选对所有会话生效。显式规则仍可覆盖高危分类。
- **本机会话沙盒可选**：可在 `关闭` 与 Landlock/bubblewrap 等本机沙盒档之间切换（WSB 除外）；开沙盒后读写根收敛到 HOME，关闭后恢复文件系统根，HOME 外路径人工门只在关闭时生效。
- **Git/GitHub 凭据默认最小化**：仅默认只读挂载身份配置；`.git-credentials`、`.config/git/credentials`、`.config/gh` 改为会话级「Git 令牌」开关，`.ssh` 继续由「SSH 凭据」单独开启；修复创建会话时忽略 `sshCredentials` 的问题。
- **Landlock 与项目级执行配置互斥**：开启「信任项目级执行配置」时，创建/切换到 Landlock 会在配置期拒绝并提示改用 bubblewrap 或关闭信任设置。
- **沙盒能力预检与有效策略透出**：创建/切换会话时预检 bubblewrap 与 Landlock 能力（旧 core 未上报时放行，明确不可用时拒绝）；沙盒面板展示有效策略来源与因 core 上限未下发的自动挂载项。core `core.ping` 新增 `features.landlock`。

### 新功能

- **工具定义支持 `deferLoading`**：Anthropic Messages 接口会把该标记序列化为 `defer_loading`，让端点按需加载工具定义；MCP server、扩展工具、dsh 插件与 Agent 预设别名都可声明，别名默认继承源工具并允许显式 `false` 覆盖。全部工具都延迟时本地直接返回 `invalid_request`；延迟工具不带 `cache_control`，缓存断点落到最后一个非延迟工具；OpenAI 接口忽略该标记，不影响既有请求体。

### 修复

- **Windows AppContainer 缺失 deny 路径占位与 fail closed**：与 bubblewrap 的修复对齐——写根内缺失的 `denyPaths` 会先创建仅当前用户可访问的受限占位（保护 DACL，不含 AppContainer 包 SID），再执行 ACL strip；占位创建或 strip 失败都会拒绝启动，避免沙盒内进程创建 `.owc/hooks.json`、`.owc/mcp.json` 等宿主执行入口后由宿主加载。写根之外的缺失路径仍不创建。
- **filtered 代理只读挂载进入有效策略来源**：Windows `filtered` 网络档的 sidecar 运行时目录现在会在首个 `session.configure` 前创建，并由有效策略 builder 优先加入只读层，沙盒面板标注为 `filtered-proxy`；超过 core 上限时按优先级丢弃其他只读项，而不是静默挤掉代理目录。
- **窄屏底部面板标签顺序**：≤560px 展开「更多」后，第二行标签内联在状态行之前，避免状态行把两组标签隔开。
- **Hooks 子进程 stdin 的 EPIPE 不再冒泡**：钩子命令不读 stdin 就退出时，写入错误只忽略，不再产生未处理异常。

## [1.16.1] - 2026-11-04

### 修复

- **上下文百分比改为窗口占比**：顶栏、Context 面板与底部状态统一按 `estimatedTokens / contextWindow` 展示，69k/512k 显示 13%；工作预算占比仅保留在悬浮提示中，自动压缩阈值仍按工作预算计算。
- **压缩状态不再写死 85%**：自动压缩阈值可配置（50–100），Provider 溢出恢复也会触发自动压缩；压缩检查点徽标与提示改为「自动 / 手动」，不再显示固定 85%。
- **移动端面板标签条**：「更多标签」改用省略号，与面板开合的 chevron 区分，消除两个向上箭头并排的歧义。
- **命令超时不再有隐藏硬上限**：core 删除 `exec.run` / `job.start` 的 120 秒默认值与 10 分钟钳制；新增 `execTimeoutMs` 设置（默认 30 分钟，`0` = 不限，热生效），前台 bash、后台 bash、持久 shell、`test_runner`、git 操作与 `/api/exec` 共用；core RPC 等待自动取该值 + 10 秒，`0` 时不设定时器。
- **后台任务继承前台沙盒策略**：修复后台 bash 绕过 `CoreRouter.policyFor` 导致 `sandboxMode=off` 的会话仍被强制启用沙盒（默认 4GB 内存 / 64 进程）的问题；后台任务现在与前台一致地应用 off、资源限制与工具链挂载。`filtered` 网络会话因独立 core 无法挂载 sidecar 代理，后台 bash 会明确报错而不是静默失败。
- **资源限制优先级修正**：全局 `jobObjectMemoryMB` / `jobObjectMaxProcesses` 只补缺省，不再覆盖显式 per-call 限制（例如 chat Python 的 512MB）；设置说明同步标注 POSIX 上同样通过 `RLIMIT_AS` / `RLIMIT_NPROC` 生效。
- **配置热生效与内部常驻任务修复**：WSB 与后台任务的 `coreRequestTimeoutMs` 改为读取当前设置，不再使用启动快照；删除 core 的 120 秒默认超时后，filtered 网络 sidecar 代理 job 不再被默认超时杀掉。

## [1.16.0] - 2026-11-03

> 本次发布合并了原 1.15.0 与 1.16.0 的全部变更；v1.15.0 未单独发版。

### 性能与资源

- **控制面不再被长命令卡住**：core `exec.run` 改为异步 worker 池（默认 8 worker、有界队列），新增 `exec.cancel`；`core.ping` 广告 `features.asyncExec`，server 启动强制要求新 core。会话 A 跑 2 秒长命令时，B 的创建/加载/发消息/文件工具 p50 从约 **1900ms 降到 0.45–1.4ms**。
- **server 执行调度器**：按会话公平轮转，默认并发 2（可设 1–8），排队不计超时，排队/运行中均可取消；`/api/metrics` 与性能面板显示运行数、排队数、最长等待和明细。
- **三档运行模式**：性能/平衡/内存，分别对应执行并发 4/2/1、缓存倍率 1.7/1.0/0.6、空闲逐出与 GC 节奏、Web 分页预算；设置热切换后立即裁剪缓存，不用重启。
- **进阶内存上限（默认关闭）**：按 server + core + 扩展宿主 RSS 计算，10% 回滞；一级清空闲缓存 + GC，二级进一步压缩并降执行并发。浏览器堆单独显示，不纳入该上限。
- **内存结构优化**：上下文视图不再逐消息/逐内容块深拷贝，无驱逐无图片时共享源消息；聊天图片 ref 内联改为写时复制，不再把 base64 写回缓存；修复 chat 会话整表缓存权重双扣/原地改写导致的负数记账。16 个长会话堆 **98.95→86.13MB（-12.9%）**，8 会话 **54.38→48.04MB（-11.7%）**。
- **Web 分页预算**：历史分页按运行模式限制单会话保留条数与全局会话数，避免开多个会话后无限累积。
- **性能面板重做**：模式切换、总内存/执行队列/会话加载/FPS 四张 KPI、内存与预算、多轮耗时汇总与折叠明细；浏览器堆、DOM 节点与长任务采样仅在面板打开时运行。
- **代码精简与空转**：删除/降级一批未引用导出与死常量；空转 60 秒 CPU 24ms（0.04%），关闭进阶上限时不再每 60 秒广播一次 `system.memory`。
- **加载与浏览器基线**：会话打开保持 100 条尾部窗口，首屏 39–52ms；Playwright 5000 消息会话滚动 59.88fps、输入回显 30.5ms、堆增长 0.1–0.3%。

### 安全

- **修复沙盒逃逸（POSIX bubblewrap deny 掩码）**：denyPaths 指向的文件不存在时，旧实现直接跳过掩码——沙盒内 agent 可在可写工作区创建同名文件（如 `.owc/hooks.json`，server 以宿主身份执行其内容），即逃逸为宿主 RCE。现在 core 会为「位于写根之内的缺失 deny 路径」创建占位文件（父链 0700、文件 0600）再挂载 /dev/null 掩码，实测沙盒内无法创建/写入/删除该路径；写根之外的缺失路径（如不存在的 `~/.ssh` 密钥）仍跳过，不会被凭空创建。副作用：默认拒绝清单（`.env`、`.owc/hooks.json`、`.owc/mcp.json`）对应的空文件会出现在工作区，属预期行为。
- **项目级执行入口配置默认不信任**：新增设置「信任项目级执行配置」（`trustProjectExecConfig`，`OWC_TRUST_PROJECT_EXEC_CONFIG`，热生效，默认关）。开启前 server 不读取工作区的 `.owc/hooks.json`（事件钩子，宿主身份执行 shell）与 `.owc/mcp.json`（MCP server 配置，可 spawn 任意命令）——克隆/下载的仓库可能自带这两个文件。跳过时每个会话收到一次 `hook.project_config_untrusted` 通知（含路径）；全局 `<数据目录>/hooks.json` 与 `<数据目录>/mcp.json` 不受影响。
- **依赖漏洞修复**：server 升级 fastify（5.12.5 → 修复 header 校验绕过 GHSA-389g-gv7q-r4x8 与 fast-uri 多条 host confusion/scheme 欺骗）、glob override 到 14.0.3（修复 GHSA-3g3m-2fjr-6pw4 与 minimatch globparts 放大）；web 移除未使用的 dompurify 直接依赖并 override 到 3.4.17（修复多条 critical advisory）、katex override 到 0.18.4（收编 rehype-katex 嵌套的 0.16.47，修复 GHSA-238p-pmpm-9mq7 原型污染绕过 trust 限制）。两层 `npm audit --omit=dev` 均为 0 漏洞。
- **Hooks 空占位文件容错**：core 为缺失 deny 路径创建的空 `.owc/hooks.json` 视为「无配置」，不再每事件刷 `hook.failed`。

### 新功能

- **Web Fetch 渠道扩充**：新增 Exa Contents、ScrapingBee、ScraperAPI、ZenRows 四个抓取渠道；Exa 由仅搜索升级为 Search + Fetch（`/contents`，默认取最新正文并限制 2 万字符）。ScrapingBee / ScraperAPI 默认渲染 JS 并直接返回 Markdown，ZenRows 使用 `mode=auto`（按需升级 JS 渲染/代理）返回 Markdown；三者均只声明 `fetch` 能力，API Key 分别按 Bearer / `api_key` / `apikey` 传递。设置页「联网服务 → 添加联网服务商」选择对应类型并填 Key，再在「网页抓取」下拉启用。
- **联网搜索新增百度 AI 搜索（千帆）**：联网服务商新增 `baidu` 类型，直接调用千帆 `/v2/ai_search/web_search`，使用千帆 API Key（Bearer 鉴权），按 `top_k` 取网页结果并归一化为标题 / 链接 / 摘要（自动清理百度摘要中的控制字符）；可选标准版（默认）、增强版 `turbo` 与旗舰版 `pro`（计费与能力不同）；增强版支持国内内容（默认）/ 国外内容 / 按 query 语言自动的 `compliance_scene` 选择，旗舰版按官方计费仅提供国内内容，标准版/旗舰版不下发 `compliance_scene`。设置页「联网服务 → 添加联网服务商」选择「百度 AI 搜索（千帆）」，填 API Key 后在「联网搜索」下拉启用即可。

### 界面与交互

- **设置页排版重做**：外观、通用、通知三个分区改为「分组卡片 + VS Code 行式字段」——卡内标签/说明在左、控件在右，宽内容独占整行，行间细分割线；窄屏自动单列，开关行保持左右两端；设置页控件桌面 32px、移动 40px，内容区最大宽度 960px。
- **表单基元统一**：下拉改用自绘箭头与统一聚焦环；checkbox/radio 统一强调色与 15px 尺寸；新增 switch 与 segmented 控件；主题/缩放/动画改为分段选择，强调色改为可选色卡 chips。
- **设置项交互**：字体检测增加添加成功提示与删除撤销；强调色 hex 非法时就地标错；桌面通知显示浏览器权限状态并可重新请求；清空通知、重置布局、删除/还原预设均改为统一确认框。
- **Agent 预设**：从扩展页移除并始终启用；卡片改为「先预览、再显式设为全局默认」；每个预设可提前编辑，内置保存为同名覆盖；类型徽标与「全局默认 / 已自定义」状态分离；UA 模拟开关迁入本页，经典模式始终使用 OWC 默认 UA；预设描述改写为更具体的说明。
- **会话顶栏重排**：桌面端默认展开（仍保留展开/收起按钮，桌面与移动分别记忆）；Agent 预设从指标行移到运行控制行（跟随全局时显示为「默认 · 预设名」），与沙盒/Shell/虚拟环境/Node 环境/快照一起按完整控件换行，选中项不再截断；导出、手动快照与中断操作固定在标题行右侧；窄桌面控制行由三行压到两行，872px 宽顶栏由约 227px 降到约 157px。
- **设置页间距回归修复**：恢复 Agent 预设卡片、强调色色卡、通知操作行与字体提示因失效间距变量丢失的内边距；动效预览不再重复渲染，窄屏快照模式占满整行。
- **侧栏顶部品牌固定**：会话侧栏左上角恢复固定「OpenWebCode」品牌标识，不再随当前会话工作区目录变化；搜索展开时仍由输入框临时占用整行。
- **侧栏多选入口合并**：原来的叉号/对号两个按钮合并为单个勾选方框按钮，激活时以强调色底色表示，再点一次退出多选。
- **Composer 模型与思考标识**：思考程度不再使用强调色胶囊，与模型名同色同字号，仅以「 · max」文本衔接。

### 界面与动效

- **设计 token 重铸**：色彩拆为语义七级 surface（canvas/card/inset/floating/subtle/hover/active）+ 三档边框，亮/暗双主题独立校色；排版收敛为 11–26 七档字号、四档行高与 400/500/600 三档字重；圆角 4–16、阴影四档、间距八档、动效时长与曲线全部 token 化，CSS 引入 `@layer tokens, base, components, utilities` 分层。
- **聊天区重做**：助手/工具消息改为左侧 72px 元信息列，用户消息去气泡化（右对齐浅底块）；复制/翻译/解析/编辑/重发/分叉收进正文下方悬停操作条；工具调用压成 28px 单行轨道，结果并入行尾；思考过程改为左轨单行摘要。
- **外观设置扩展**：「设置 → 外观」新增界面西文 / CJK / 代码字体三组选择、代码连字、界面缩放四档、动画三态（跟随系统 / 标准 / 精简），并提供四幕动画预览（弹层 / 消息 / 工具轨道 / 微交互，可播放或循环）。
- **字体探测与内嵌思源等宽**：默认只扫描**可免费商用**的字体（Noto/Source Han、Sarasa、霞鹜文楷、文泉驿、OPPO Sans、HarmonyOS Sans、MiSans、阿里巴巴普惠体、vivo Sans、HONOR Sans 等），只列出本机已安装项；Windows/macOS 自带商用字体不进入默认列表，需手动输入族名单独探测。代码字体默认改为随应用分发的「思源等宽（Noto Sans Mono 拉丁子集，约 32KB）」；中文代码回退系统等宽。「系统默认」直接使用操作系统字体，不受免费商用筛选影响。用户添加的字体持久化在本机浏览器，并标注可用性。
- **动效体系**：100/160/240/360/500ms 五档时长 + standard/enter/exit/spring 四条曲线；引入 motion（LazyMotion + domAnimation），动画预览已用真实进出与高度动画；主题切换做一次性 240ms 颜色过渡；`prefers-reduced-motion` 全局兜底保留，「精简」模式下预览即时切变。弹层与消息列表的库级编排仍在推进。
- **组件统一**：顶栏环境控件改为无边框 chip + 组间竖线；空态改单列居中；侧栏 240–420px 可拖拽、两行会话行、hover 才显示操作；面板标签与文件树统一 VS Code 行语法；composer 发送态、工具栏 chip 与思考档位胶囊重绘；终端与 Monaco 配色对齐新色板。底部双状态栏已合并为一条（会话状态嵌入面板标签条右侧，桌面显示模型/成本/窗口，窄屏隐藏模式/成本/窗口并保留状态文案与模型名）；顶栏桌面两行结构完成。代码字体切换现即时作用于 Monaco 与已打开的终端。

### 修复

- **界面缩放真正生效**：字号 token/正文改为按 `--ui-scale` 计算，并同步 Monaco、diff 与已打开终端；不再只改根字号而文字纹丝不动。
- **下拉箭头恢复**：`.input` 不再用 `background` 简写覆盖全局 select 的背景图，所有带 `input` 类的下拉重新显示自绘箭头与右侧留白。
- **字体回退修正**：界面西文/CJK 两段栈不再各自以 `sans-serif` 提前终止，CJK 选择能落到显式字体；自定义等宽字体回退 `monospace`，删除自定义字体时同步把三组选择重置为系统默认。
- **动效去重**：Toast 与移动导航移除与 Motion 冲突的 CSS `animation`；“精简动效”下不再出现双重/强制动画。
- **布局与可访问性**：修复搜索关闭按钮图标错位与焦点归还、时间线「继续/分叉」按钮丢失样式、工具结果字符数重复、扩展勾选框与文字贴死、开关行标签不可点、窄屏面板标签省略等问题；Toast 与移动导航不再双重动画，移动导航不再抢焦点。
- **预设与会话头**：切换预设时编辑草稿不再串到另一个预设；会话头“默认 · 预设名”显示全局默认，而不是当前会话的覆盖值。
- **项目级执行配置**：`hook.project_config_untrusted` 现在进入通知中心并可跳转“设置 → 服务信息”；未信任 `hooks.json` 的检测改为限大小读取，避免超大文件反复占用 IO。
- **安全加固**：bwrap 占位文件创建改用 `openat(O_NOFOLLOW)` 逐级进入写根，项目自带的 `.owc` 符号链接不能再把宿主侧写入带出工作区；server 读取项目 `.owc/hooks.json`、`.owc/mcp.json` 时也拒绝符号链接路径。终端 ANSI 黑/白在亮色主题下不再反色。
- **细节修正**：目录浏览「选择此目录」恢复主按钮样式；侧栏顶部快捷新建按钮改用独立可访问名称，读屏可区分两个新建入口。
- 清理已失效的排版/字体扫描 CSS、`--radius-m` 未定义回退、`ExtensionInfo.availablePresets` 死契约与过期注释。

## [1.14.0]

### 新功能

- **「环境模拟」升级为「Agent 预设」，默认启用**：系统提示词与工具集在四种预设之间切换，全部同级平铺展示，分类只作徽标。
  - **经典模式**（默认，零侵入）：OWC 原有提示词框架与全量工具，不落盘、不覆盖任何内容。
  - **精简模式**（`minimal`，OWC 原生，不是 DSH 拟态）：身份行 + 一句话基线 + 3 条工作纪律 + 2 条沟通 + 2 条安全边界 + 自定义指令 + cwd 尾注；工具走白名单——`bash` 必选，`read_file`/`edit_file` 与联网/媒体/`ask_user` 默认开，Git/代码分析/子代理与后台任务/工作流默认关，扩展与 MCP 工具默认不注入；`read_artifact` 随驱逐/截断占位自动注入（plan 模式与经典/拟态一致：计划批准卡支持批准、编辑后批准、拒绝附意见）；工作区约定文件只列路径、全局 memory 照常注入内容。
  - **拟态**：原 env-sim 的 `claude-code`/`kimi-code`/`zcode`/`codex`/`dsh-minimal` 五档预设整体迁移，提示词、工具形态、`/init` 与 `/compact` 拟态、首轮工具、UA 模拟行为不变。
  - **自定义**：复制内置后修改或从空白创建；工具名按服务端目录严格校验（未知名字直接 400）。
  - 两层选择：设置 →「Agent 预设」页签设全局默认，会话顶栏下拉单独覆盖（含「经典模式（本会话）」强制回经典）；优先级为**会话级 `preset` > 全局 `preset` > 经典模式**。
- **工具形态新增白名单与描述覆盖**：预设支持 `allowedBuiltIns`（硬上限，优先于 `hideBuiltIns`）、`toolDescriptions`（逐工具描述覆盖）与 `externalTools`（是否允许扩展/MCP 工具进入工具表）。
- **精简模式工具编辑器**：设置页可按组开关工具、逐个勾选，`bash` 固定必选；扩展配置表单只保留「默认预设」下拉，编辑与预览集中在 Agent 预设页签。
- **扩展拆分为 hostless**：`agent-presets`/`owc-eval`/`session-format-upgrade` 在 server 侧执行，启用它们不再拉起 Extension Host 子进程。
- **兼容与迁移**：旧 `env-sim` 扩展配置键（`enabled`/`config.persona`）自动迁移为 `agent-presets`/`config.preset`；会话级 `SessionMeta.persona`、`extensionState["env-sim"].persona` 读取时回退，新写入统一落到 `SessionMeta.preset` 并清理旧字段；数据目录 `<数据目录>/env-sim/personas/` 迁移到 `<数据目录>/agent-presets/presets/`，旧路径保留 `env-sim/personas` 目录链接供外部脚本与分享文档继续使用。
- **REST**：`GET/POST /api/extensions/agent-presets/presets`、`GET/DELETE /api/extensions/agent-presets/presets/:id`、`GET /api/extensions/agent-presets/tools`；`PUT /api/sessions/:id/config` 接受 `preset`（`classic` 强制经典，空串清除），会话详情返回 `activePreset`。

### 性能与资源

- **冷启动更快（V8 编译缓存）**：入口首条 import 开启 `module.enableCompileCache()`，编译产物按源码哈希写到 `<数据目录>/cache/compile`（数据目录未知时用 `$XDG_CACHE_HOME/openwebcode` 或 `~/.cache/openwebcode`，Windows 用 `%LOCALAPPDATA%`；**不落 /tmp**，`OWC_COMPILE_CACHE=0` 关闭）。**缓存会及时清理**：启动时比对构建版本标记，版本变了整体清空（旧字节码按源码哈希寻址，跨版本永不命中）；运行期每小时按「14 天未用 / 32MB 上限」逐出最旧条目（实测一次版本切换释放 642 个文件 / 1.87MB）。**清理前做安全校验**：只处理 `cache/compile` 或 `openwebcode/compile-cache` 布局、自身不是符号链接、不是文件系统根/HOME 的目录；目录里没有 owc 写入的构建标记时首轮只写标记、**一个文件都不删**；删除前逐个 `lstat`，跳过符号链接并校验仍在目录内。实测同一数据目录热启动 335ms → 287ms（约 -14%，磁盘慢的机器/容器更明显），缓存约 3.2MB，首次冷启动多付约 25ms。
- **启动初始化并行**：会话、定价、汇率、更新检查四步只读各自的快照文件，改为一次 `Promise.all` 并发等待；`core.start()` 与 TOTP 凭据加载同理并行。启动日志新增一行 `[boot] ready in <n>ms (node <版本>, compile-cache <状态>)`，便于定位冷启动回归。
- **大帧 RPC 少一次整块拷贝**：`FrameDecoder` 在「帧完整落在首块内」时直接交出该块或其前缀视图，32MB 级的 `fs.readBase64` / `index.scan` 不再先分配再复制；跨块拼接仍走原有一次性复制，避免视图长期持有底层缓冲。
- **会话列表不再逐会话读盘**：`checkRecoveryTail` 按 size+mtime+ctime 指纹缓存（上限 256 条，写路径经 `invalidateMessageIndex` 一并失效）。`GET /api/sessions` 在大会话目录下不再为每个会话 `open + 读最多 256KB 尾窗口`。
- **web 首屏与升级流量**：React/React DOM 与 React Query 拆为独立 vendor chunk（`vendor-react` 193.8KB、`vendor-query` 35.9KB），入口 chunk 520.9KB → 277.5KB；发版后重复访问的框架代码继续命中长缓存，首屏总字节不变。构建目标提到 ES2022（不再为 ES2020 降级可选链/类字段）。
- 说明：dsh 运行时 / eval / anthropic SDK 的懒加载经 `probe.mjs modcost` 实测边际仅约 5MB、且与 app 模块共享依赖没有启动时间差，本轮不做（结论记在此处，避免重复评估）。
- **扩展宿主关掉最后一个扩展后立即回收**：延迟启动的对称面——此前禁用最后一个扩展后宿主仍常驻（实测约 100MB）；现在没有启用扩展（且未开 dsh 兼容模式）时关闭宿主，重新启用再按需拉起。顺带整理扩展子系统：manifest 校验、私有存储、会话导入、模型/服务商通道拆为独立模块；宿主钩子顺序改为注册时缓存，且没有启用处理器的空钩子不再每轮经 IPC 序列化完整上下文（大上下文收益更明显）；dsh 转换里重复的 JSON 收窄与时间戳工具收敛到一处。

- **设置 → 服务信息新增「清理缓存」按钮**：手动删除 V8 编译缓存，删除前弹确认框说明「只影响启动速度、可安全重建」，完成后提示清理的文件数与释放空间；服务端执行同一套安全校验（目录布局、非符号链接、构建标记），校验不过返回 skipped、不删任何文件。

### 工程

- **Node.js 最低版本提升到 24.22.1（破坏性变更）**：`engines.node`、CI、Docker 镜像、发行包内置 Node、`install.sh` 校验统一为 Node 24 的最新小版本。低于该版本时服务端启动会打印警告（不退出），安装器与 `npm engines` 为硬门禁。升级方式：`nvm install 24.22.1 && nvm use 24.22.1`，或用发行包自带的 Node（不复制系统 node）。
- **安装器会帮用户升级 Node，而不是直接失败**：新增 `--upgrade-node`——系统 Node.js 过低时优先用 `nvm` 安装 24.22.1（只安装、不改默认版本），没有 nvm 时下载官方发行包（校验 `SHASUMS256.txt`，下载与解压在安装前缀内的临时目录完成）解到 `<prefix>/lib/openwebcode/node` 自包含使用，不动系统 Node，卸载随安装目录删除；包内自带 Node 时旧系统 Node 直接自动改用包内运行时，安装不再因版本不足中断。最终仍不满足才报错，并打印 nvm/fnm/发行版三条升级指引。
- **安装器测试不再可能误停宿主服务**：`packaging/test-install.sh` 默认用退出码 1 的 `systemctl` 桩，并把 systemd unit 目录指向测试工作区（宿主上正在运行 openwebcode 时直接跑测试会把自己停掉）；需要真实验证 systemd 时显式设 `OWC_INSTALL_TEST_REAL_SYSTEMCTL=1`。顺带修正 `install-online.sh` 的 `arm64` 架构别名。
- 跟进 Node 24 运行时能力：`module.enableCompileCache()`、`import.meta.dirname`、`Promise.withResolvers`、`Error.isError`、TypeScript `target` 提到 ES2024；dsh-sync 的 zstd 提示从「Node ≥22.15」改为最低支持版本 24.22.1（最低版本必然提供，不再作为可选性门槛）。

### 界面

- **侧栏操作收敛**：会话项只常驻「置顶」与「更多」（⋯）两个入口，重命名、导出分享页、归档/取消归档、移动到分组、删除收进同一个菜单；菜单支持 Esc 关闭并回焦、点击别处关闭，贴近窗口底部时自动向上展开。「新建会话」升为侧栏底部主按钮独占一行，次级入口（本机会话、主题、设置）另起一行。
- **会话顶栏分层**：标题与工作目录为主信息，token/费用、上下文水位、缓存命中降为次级文本，不再用竖线串联；展开区按「运行环境」「会话操作」分组，中等宽度窗口（769–1100px）标题独占首行、指标换行显示，手机上配置项保留「沙盒 / Shell / 虚拟环境 / Node 环境 / 快照」文字标签。
- **统一内容轴**：消息、工具卡、待回答卡与输入卡共用同一内容列（最宽 960px，助手正文 800px 阅读宽度）并居中，宽屏下不再一边贴左一边铺满。
- **空态改版**：「主卡片 + 最近会话」双列布局并垂直居中，窄窗口自动单列。
- 说明：手机端输入区的结构与操作位置保持不变（发送键仍在工具栏右端）。

## [1.13.0]

### 新功能

- **dsh 同步扩展：与 dsh（DeepSeek Harness）数据目录双向手动同步模型配置与会话**（官方扩展，默认关闭，设置 → 扩展启用）。新增底部面板「dsh 同步」页签：环境状态条（数据目录/profile/zstd 能力/dsh 运行态）+ 模型配置区块 + 会话区块，均为「先预览差异、再逐项勾选、后执行」，两个区块各有独立方向开关，执行后给出结构化报告（已应用/未执行/警告/未映射字段/丢弃事件计数）。
  - **模型配置双向**：读写 dsh `profiles/<profile>/cordis.patch.yml` 的 `llm-service-lite` 段（CST 保注释改写，写前自动备份为 `*.owc-sync-backup-<时间戳>`）；导入时解析 `apiKeyEnv` 环境变量值内联进 owc，导出时生成 `OWC_SYNC_*_API_KEY` 环境变量引用、**不写明文**（owc 侧只回脱敏视图，扩展全程拿不到真实 Key）；dsh `models[]` 导入为 owc 模型目录 manual 层条目（provider 配置两侧已一致但模型目录缺条目时，该条目仍可单独勾选补模型），两侧对不上的字段统一计入「未映射字段」。
  - **会话双向**：dsh `session.v3.jsonl.zstd` ↔ owc 会话，保真映射、导入后可继续对话；读支持 v3/v4 代际（dsh 当前代际为 v4）、写仍为 v3（dsh 加载时自动迁移；更低代际提示先在 dsh 中打开一次升级格式，更高代际提示升级扩展）；`compaction/summary` 映射为 owc 压缩锚点、`compaction/prune` 丢弃并计数；图片附件按 sha256 内容寻址读写；导出产物通过 dsh 官方 `restoreReleasedV3Artifact` 与 `session-format-catalog` 的完整加载路径（v3→v4 迁移 + v4 校验）校验，且**只新建 dsh 会话目录、永不覆盖**已有会话；导出前按会话 provider/model 做补全（缺 model 取该服务商目录默认模型、缺 provider 取 owc 当前默认），补不出来的会话带原因跳过——dsh 当前代际要求 assistant 消息的模型归属非空，写出空归属的文件 dsh 会拒绝加载。导入按工作目录分组、缺 cwd 的会话需先选本机目录；重复导入可选「覆盖更新 / 新建副本」（映射表持久化）。**导出只取会话的活动路径**（owc 是消息树，分叉/重试留下的离路径历史不会混进 dsh 会话），工具历史按 dsh 的事件形态清洗与修复（多结果拆分、孤儿/重复/跨回合迟到的结果丢弃并计入警告；中断回合里没有结果的工具调用补 dsh 官方认的「工具未启动」修复事件），写盘前整份跑一遍 dsh 结构校验，不合格按 skipped 报原因而不是写出 dsh 拒收的文件。
  - **子代理会话**：父子会话转录双向嵌套映射（导入按「子代理调用与子会话的出现顺序一致」做时序配对启发式）；导出报告 applied 项含「子会话 N 个」徽标，个别子代理转录导出失败时追加黄色警示行（不影响父会话导出）。
  - **凭据与安全**：默认关闭，仅在你点「预览/执行」时才读写 dsh 目录文件，直读直写、不依赖 dsh 在线；改写 patch.yml 前自动备份，探测到 dsh 运行中给出警告（写回需重启 dsh 生效）；会话压缩读写依赖 Node ≥22.15 的 zstd 能力，不可用时执行按钮禁用并说明原因（模型配置同步不受影响）；会话同步按每批 ≤20 条分批提交，中途失败时已完成部分如实展示并标记「可能部分生效」、预览自动刷新，避免大批量单次请求超时后状态不明。
  - 使用说明见 [`help/dsh-sync.md`](./help/dsh-sync.md)（英文 [`help/dsh-sync.en.md`](./help/dsh-sync.en.md)）。

## [1.12.4]

### 修复

- **并行工具调用的批次仍会撞上同一工具调用两份结果（1.12.3 未盖住的那条路径）**：模型一次并行发起 8 个 `Read` 时，结果被逐条落盘，而 Anthropic 协议映射在第一条结果落盘时就给「还没到的兄弟调用」补了占位结果，随后各条真结果再各发一次——同一个工具调用出现两份结果，整轮被端点拒绝（`each tool_use must have a single result`），该会话此后无法继续。现在同一并行批次的结果合并为一条消息、占位只在批次末尾补，且与真结果共用同一去重表。用真实会话历史回归验证：映射结果由「1 条含 8 份重复结果的消息 + 7 条重复消息」变为「1 条含 8 份唯一结果的消息」。

## [1.12.3]

### 修复

- **同一工具调用出现两份结果时整轮请求被拒（400）**：会话历史里若一个工具调用对应了两份结果（上游网关复读同一次调用、中断补写与真实结果并存、导入的旧会话等），下一次请求会被端点直接拒收——Anthropic 协议报 `each tool_use must have a single result. Found multiple tool_result blocks`，OpenAI 系报重复 `tool_call_id`，该会话此后无法继续对话。现在从源头收敛：同一次模型响应内重复的调用 id 只执行一次、只落盘一份结果（并在日志留痕）；回放层三个 provider 统一「一个调用 id 只下发一个结果」（此前 Anthropic 协议是唯一漏掉该去重的路径）。

### dsh 兼容模式

- **跟进上游 0.2.0-rc.2**：插件 58 → 64，前端与协议按新版对齐（会话列表新增 `agentAvailable` 与 `projections.kind`、工作区基线与置顶会话、设置命名空间 `autoGenerate` 等新版必填字段；工具声明的 `projectContent`/`deferLoading`、审批提示的本地化文案已支持）。
- **抓取脚本加固**：修掉旧缓存导致插件静默降级到远古版本（曾实测落到 `0.0.1-rc.1`）、旧版前端静态资源残留、以及上游标注为非桌面端停用的插件被误挂载（遥测类插件不再进入页面）。

## [1.12.2]

### 性能与资源

- **服务端内存继续收口（多会话长跑不再只涨不跌）**：排查确认 1GB 级 RSS 的大头是上下文视图的静态缓存——它每轮存一份活动路径消息的完整克隆，此前只按条数淘汰、没有字节预算也不随空闲释放，打开过的会话一直驻留。现在视图/账本缓存都按堆字节记账（累计上限 128MB / 64MB）、空闲 10 分钟自动释放，删除或归档会话立即清掉。
- **full GC 真正生效了**：此前手动 GC 依赖启动参数 `--expose-gc`，直接 `node` 启动或旧安装脚本下这些钩子全部静默失效；现在运行时自动兜底，不再依赖启动环境。触发时机也不再只看「有没有缓存逐出」——热机时 V8 空闲页同样需要归还，每 5 分钟兜底一次。新增 RSS 看门狗：超过 1536MB 先自动 GC，压不下去才在日志里提醒（`OWC_RSS_WATCHDOG_MB` 可调，设 0 关闭）。
- **长会话账本瘦身**：`read_file` 驱逐条目的头尾摘录只保留最近 2000 条，更早的降级为占位符（条目本体与统计保留，视图展示不受影响）。
- **并发大会话的 OOM 防线**：运行中的会话缓存是钉住不动的，多个大会话同时跑时此前累计驻留没有上限；现在越过 768MB 会逐出最旧的钉住缓存——代价是该会话下一轮重新解析一次，总比整个进程崩掉强。
- **小缓存收口**：技能/子代理的目录扫描缓存限 64 个目录按 LRU 逐出（此前每个访问过的项目目录常驻一份全文）。
- **新安装的运行参数更省内存**：Linux 注入 `--max-old-space-size=2048`（V8 到点积极回收而不是按物理内存躺平）与 `MALLOC_ARENA_MAX=2`（glibc 空闲页及时还给系统）；Windows 启动脚本补齐 `NODE_OPTIONS`；扩展宿主进程限 512MB 堆。已有部署重跑安装脚本或手动加环境变量即可生效。

## [1.12.1]

### 修复

- **待批准权限时页面白屏崩溃**：权限确认卡此前渲染在界面动作上下文之外，一旦出现（任何需要你确认的命令都会触发）即抛错并卸载整棵界面，表现为白屏。现在所有待回答卡都在动作上下文覆盖范围内，并补上全局错误边界（单点渲染错误只降级该区域，不再整页消失）与前端分块加载失败的自动恢复。
- **移动端一批显示问题（12 项）**：核心是 iOS Safari 的软键盘——键盘弹出时只缩「可视视口」不改布局视口，输入框此前整体落到键盘之下、无法输入；现在外壳高度跟随可视视口，输入框始终贴在键盘上缘。其余：顶栏/断线横幅/侧栏抽屉/全屏浮层补刘海与 Home 指示条安全区（此前被状态栏遮挡）；消息流滚到顶不再触发下拉刷新（此前会重载页面、丢草稿）；点按按钮不再灰闪、双击不再误缩放；输入区配置弹层在键盘弹出时不再被遮挡；`ask_user` 等待回答卡在窄屏下选项与按钮完整可见（此前被裁掉）。
- **标签条与「主对话」标签消失**：标签条此前只在有子代理/终端/任务清单时渲染，而任务清单只存内存、服务重启即空——重启后连「主对话」标签一起消失。现在标签条常驻（主对话标签始终在），任务清单落盘跨重启存活（`/clear` 同步清空）。
- **性能面板内存按来源拆分**：内存占用改为「总占用 / server 主线程 / C core / 扩展宿主」四项分别显示，直接看出是谁在占。

### 性能与资源

- **服务端内存（大会话）**：agent 每轮此前把整份 `messages.jsonl` 解析两次（实测 60 MB 会话单次约百 MB 级堆），现在只加载「`/clear` 或压缩锚点之后」的活动段——实测同会话整表 +101 MB / 255 ms → 段 +27 MB / 133 ms，且分段视图与整表视图逐字节等价（有测试锚定）。`/context` 面板接口同口径改造（它是前端每轮刷新都会拉的接口，此前是重启后 RSS 冲到 900 MB 的主要来源）。配套在三个峰值时点（启动完成 / 每轮结束 / 空闲清扫）触发 full GC，V8 空闲页及时归还：启动后 RSS 从稳定 900 MB+ 收敛到 400 MB 级，且不再「只涨不跌」。
- **常驻缓存按堆字节记账 + 空闲释放**：会话消息/索引缓存此前只限条数不限字节，现在按实测堆占用计权，超限按 LRU 逐出、空闲自动释放；扩展宿主延迟到首个扩展启用时才启动（未用扩展的部署省一个常驻进程）。
- **请求与渲染成本**：Provider 请求体跨重试复用——失败重试与降级切换不再重复构建整个请求（大会话下每个 attempt 少一次完整序列化）；前端把一轮内的多次详情/上下文重取合并为 400ms 一次、设置弹窗改为打开时才下载对应分块、Shiki 高亮缓存按体积封顶（此前峰值可达数十 MB）、错误提示不再 6 秒后自动消失。

### 工程

- 新增内存诊断探针 `scripts/bench/memory/probe.mjs`：驻留（GC 前后对比）、分配热点采样、GC 后堆快照 top、模块加载成本差分、活动段与整表加载对比——本次排查中用于定位「整表解析」与「空闲页未归还」两类问题。

## [1.12.0]

### 新功能

- **纯图片/附件消息可直接发送**：只贴图或只挂 PDF/文件（不写文字）时发送按钮可用。正文由服务端落占位文本（`[Image]` / `[Image ×2]` / `[File: 名称]`），**会话文件格式（`messages.jsonl`）不变**；历史里能看出这条「只有图/附件」，会话标题取该占位而不是空白。顺带修掉两处相关缺陷：① 空正文块不再下发给 provider（部分端点会以 400 拒收空 text part，历史遗留的空块也会被跳过）；② 会话标题派生跳过 `[Attachment …]` 附件引用块，此前「附件 + 正文」消息的标题会取附件正文的前 80 字符。REST 校验收紧为「正文非空，或必须带 images/attachments」，两者皆空仍返回 400。
- **运行中可直接更换模型与思考档**：输入区的模型弹层此前在运行中被禁用（服务端对 `PUT /api/sessions/:id/config` 的模型类字段一律 409）。现在模型（含跨服务商）与思考开关/强度都可在运行中随时切换：不打断在途请求，主循环下一轮现读新配置即生效，提示条写明「下一轮生效」；若此刻正跑在限流降级的备选模型上，切换会放弃该降级、直接回到新选的主模型。会话的 agent 模式、沙盒、环境等仍须空闲时改（仍返回 409）。

### 会话与界面

- **会话组织：手工分组、归档、多选批量**：会话列表可按手工标签组整理（会话项上的文件夹按钮移动/移出/新建分组，组头可折叠、重命名、删除——删组只把会话送回「未分组」），分组与归档状态存服务端会话 meta（换浏览器一致，`PATCH /api/sessions/:id` 新增 `group`/`archived`）。**归档**把会话移出默认列表、进底部默认收起的「已归档」区，并顺带释放它占用的常驻资源（该 cwd 的索引内存与文件监听、repo map 扫描缓存；索引文件仍在磁盘，下次访问自动重建），不删历史/快照/artifacts，发送消息即自动撤销归档；出于安全考虑**有活动就拒绝归档**（运行中的 run、仍在跑的后台任务、开着的终端都返回「先停掉再归档」）。列表顶部「多选」按钮支持批量删除（二次确认列出标题）、归档、置顶；批量归档自动跳过仍在运行的会话并提示。搜索现在也能命中分组名。

### 修复与优化

- **常驻资源会自己收敛（前端内存 + 服务端索引/监听）**：① 前端「向上翻页加载的更早消息」此前按会话**永久保留**（只在 resync/删除会话时清），会话开得多且各自翻过历史后标签页越用越重——现在单会话最多保留 2000 条（约 20 页，超出从视图释放最旧；翻页游标与消息数组解耦、保留已加载的最早一条，`hasMore` 只由服务端响应决定，因此可继续向前翻且不会重复请求已释放区段），并且只保留最近用过的 10 个会话的分页缓存（LRU，超出的整体释放）。② 服务端的符号索引工作区（内存索引 + 文件监听）此前按 cwd 常驻且**没有淘汰**，打开过的项目越多占得越多——现在空闲 30 分钟自动释放、同时最多保留 8 个（每 5 分钟清扫一次；索引文件留在磁盘，下次访问自动重建，索引内容与语义不变），归档会话即时释放；顺带修掉 repo map 扫描缓存按会话累积的泄漏（会话删除时未清理）。
- **待回答卡不再被截断、可收起（ask_user / 权限确认 / 计划批准 / 运行队列）**：这四类「等你操作」的方块渲染在消息列表之外、输入框之上，此前既没有高度上限也不能收起——主列（`.wb-main`）本身 `overflow: hidden` 且不滚动，所以卡片一高（多选项、长计划、带参数预览的权限卡），底部（选项/`提交回答`）连同**输入框一起被裁掉，且没有任何方式滚到它**。现在四类共用同一个「待回答区」：卡片内容区限高（可用高度一半 / 60vh / 扣掉列表保底与顶栏输入框，三者取小）+ 卡内滚动；消息列表保底约 120px（约 3 行上下文）；输入框不再被挤走。同时加入**手风琴 + 收起记忆**：同时只展开队列最早的一张（权限确认在前，因为它卡住本轮运行），其余收成一行摘要（`待回答` 标记 + 主操作按钮，已选项可直接提交）；点卡头三角收起/展开，收起状态按卡片记在 sessionStorage（本会话切标签、刷新都不丢），新出现的卡默认展开；新卡出现时消息列表自动滚到底。权限卡因此改由 ChatView 的待回答区渲染（此前在消息流里），它的位置从「随对话滚动」变成「固定在输入框上方」，不会再被新消息顶走。
- **subagent 显示：一眼分清是哪一个、看得到模型、完成后好回顾**：主区子代理标签改名为 `#序号 · 代理名 · 任务摘要`（序号＝本会话内该次派生的发生顺序，同名 `explore` 靠序号 + 摘要区分；swarm 为 `#n Swarm ×N 项`），固定按发生顺序排列，当前标签会自动滚入视野，行尾新增「全部 ⋯」下拉列全并可直接跳转；**没有子代理时整条标签栏不再渲染**（此前常驻 34px；有任务清单 chip 时保留该行），子代理完成后标签留在原位显示完成/失败点待手动关闭。子代理标签页里每个运行行与组头都标出**实际生效的模型**（此前只有展开卡片里能看到，这是「看不出选了什么模型」的原因——数据本来就在 `subagent.started` 里），角色徽标也补到运行行上；已完成条目默认显示**结论摘要 + 「复制结论」**，回顾产出不必逐项展开转录；消息轨道的子代理卡片展开后新增「在标签中打开」入口；侧栏子代理面板新增状态筛选（全部/运行中/完成/失败）。
- **子代理列表按批次收敛，`/clear` 一并清空**：模型开始新一批派生（新一轮 run 的首次 `subagent`/`spawn_swarm`）时，上一批**已结束**的子代理从标签栏与面板移除（仍在运行的不动，避免并行场景丢掉监控入口）；`/clear` 清空上下文时该会话的子代理运行、标签与面板条目整体清空（消息推导的历史条目按 taskId/toolCallId 一起过滤）。两种情况下对话消息里的工具卡都保留，随时仍可回看结果。
- **首屏不再预下载 Monaco（省约 4 MB）**：`vite.config.ts` 的 `manualChunks` 用对象形式时，Vite 的 `__vitePreload` helper（所有懒加载 chunk 的静态依赖）会被并进 monaco chunk，导致入口与 MarkdownImpl/各面板都静态引用它，`index.html` 里因此出现 4 MB 的 `modulepreload`——页面一打开就下一遍全量编辑器。现在改为函数形式：preload helper 单独成 chunk（约 1 KB），Monaco 及其语言模式保持按需懒加载。首屏因此少下约 4.0 MB JS（gzip 约 1.0 MB）+ 162 KB Monaco CSS（gzip 25 KB）。新增构建守卫：`index.html` 里 modulepreload 的 JS 必须落在入口预算内，这类回归会被 `npm run build` 直接挡下。
- **代码高亮成本护栏 + 编辑器预热**：Shiki 在渲染线程同步执行（实测约 5ms/KB，2000 行 ≈ 265ms），此前打开大文件预览或大工具卡会卡住界面。现在超过 60k 字符的内容直接渲染纯文本并提示（仍可复制/在编辑器中打开），高亮结果在 `startTransition` 中提交（先显示可交互的纯文本再替换）；悬停/聚焦「在编辑器中打开」会提前预热 Monaco chunk。顺带把侧栏文件预览的查询键与编辑器/浮层统一（`file-content`），预览过再打开编辑器不再重复取数；写事件标脏也覆盖已打开的预览/编辑器内容。
- **文件树加载变快、不再静默丢条目**：侧栏「文件」视图的目录查询与文件预览此前 `staleTime=0`，每次展开/折叠、切回视图都会重新请求一次 `fs.list`（虽然缓存内容仍即时可见）。现在目录/预览读查询带 10s 客户端缓存，排序结果按目录条目记忆化（父组件因选中文件重渲染时不再重复 O(n log n) 排序）。同时修掉一个静默缺陷：core 单目录最多返回 256 个条目，超出部分此前既不显示也无提示（用户会以为文件不存在）——现在列表末尾给出「条目过多，仅列出前一部分」并指引用 Quick Open 或 `@` 搜索（行为已在 `docs/protocol.md` 注明）。写类事件（工具写文件、编辑器保存、run 结束）会把 SCM 与文件树一起标脏，并在静默 400ms 后**合并重取一次**：连续写文件不再让 git status 与目录请求成倍放大，界面上仍是自动刷新。
- **源代码管理面板加载变快**：每次打开/切回 SCM 标签、切会话、每次文件写入事件都会重跑 `git status`（大仓库一次全树扫描，且此前每次读取都多跑一次 `rev-parse` 探针、diff 三次）。现在服务端读路径加了 1.5s TTL 缓存与并发去重（同一时刻的重复请求共享一次 git 调用），仓库探针改为 10s 缓存、`status` 直接按 `git status` 的失败信息判定「不是仓库」而省掉一次进程；任何写入（工具写文件、编辑器保存、提交/暂存、run 结束）都通过 `scm.updated` 事件立即失效缓存，不会看到旧状态。前端给 SCM 读查询加了 10s `staleTime`（此前全局 staleTime=0，切回标签必重拉），run 终态补一次失效以覆盖 `bash` 等不经 `scm.updated` 的工作树改动。
- **列表排序不再随机器语言环境漂移**：分组名、文件名、诊断路径与扩展的模型标签此前用系统默认 locale 比较（中文环境按拼音、`C`/英文 locale 按码点，同一份数据在不同机器上顺序不同，CI 与本地结果甚至相反）。现在四处统一走固定口径 `Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" })`（拼音、数字感知、忽略大小写），顺序在任何环境下一致。
- **会话项右侧的悬浮操作区不再吞点击**：会话行右侧的归档/删除等按钮容器此前覆盖标题右侧整片空白并拦截点击（点在标题右侧空白处无效，也容易误触归档/删除），现在容器 `pointer-events: none`、按钮自身仍可点，标题整行恢复命中。
- **会话顶栏操作行的分隔竖线不再被按钮边框框住**：`|` 分隔此前是按钮自身的行内内容，落在「中断」/「手动快照」的边框之内；现在改在按钮框外绘制（不占布局宽度，跟随按钮折行），桌面与手机端间距与其它分隔保持一致。

### 性能与资源

- **静态资源与 API 响应传输量下降一个量级**：WebUI 的文本资产（JS/CSS/HTML/SVG）在构建期产出 Brotli 同伴文件（`dist` 131 个文件 16.7 MB → 3.5 MB，省 79%），服务端优先直发同伴、客户端不支持或同伴缺失时自动回落原文件，运行期零压缩 CPU；带内容散列的资源改 `immutable` 强缓存（此前每次访问都要 304 重验，129 个 chunk 一轮刷新就是 129 次往返），入口与清单文件保持每次重验以免拿到已删除的 chunk。API 的 JSON 响应启用 br/gzip（阈值 1 KB）——会话详情这类含长消息正文的响应实测 8 KB+ → 330 B。
- **多会话长跑内存收敛（服务端）**：会话消息整表缓存此前只限会话条数（32 个）不限字节，工具结果多的大会话单条缓存可达数百 MB，多会话来回切换会持续堆叠——现在按 `messages.jsonl` 字节计权重，单会话超过 32 MB 不驻留、累计超过 256 MB 按 LRU 逐出最旧（内存对象通常为文件字节的 2-3 倍，估算零额外 CPU）；会话删除时释放事件总线里的按会话序列记账（此前随「历史上创建过的会话数」单调增长）；后台任务的未读提示按会话设上限（未读取时不再无限攒字符串）。
- **测试套件分层精简重写（工程侧）**：按「冻结契约 + 分层精炼」重写测试，去掉样式/类名与 mock 调用计数断言、整份对象逐字比对、跨文件重复覆盖，同构用例合并为表驱动：总行数 27.2k → 16.7k、用例 948 → 441（core 的协议 fixture、路径策略与沙盒 deny 矩阵全冻）。RPC 帧语义、provider 请求体形状、会话迁移、快照回滚、账本与安全门禁等契约锚点逐项核查保留。

### 安全

- **图源抓取的 SSRF 网关补齐 DNS 复查**：chat 模式的 vision 图源（URL 由模型给出）此前只校验 IP 字面量，`域名解析到 127.0.0.1/内网` 的图源可绕过——现在与其它抓取通道一致，逐跳（含起始）做 DNS 解析复查，且校验先于请求发出。
- **在线更新的版本号加 semver 白名单**：release tag 派生的版本号会拼进更新包文件名、下载目录与 Windows 安装命令行，被污染的更新元数据此前可用 `../` 越出 updater 目录或在 `cmd.exe` 命令串里注入命令（SHA256SUMS 与资产同源，只能证明一致性）；现在非 semver 形状一律拒绝。
- **WebUI 安全响应头补齐**：新增 `frame-ancestors 'none'` 与 `X-Frame-Options: DENY`（此前页面可被任意站点 iframe 嵌入做点击劫持）、`Referrer-Policy: no-referrer`（`?token=` 引导链接跳外站时不再把访问令牌带进 Referer）。
- **反代 HTTPS 场景的 cookie 补 `Secure`**：经 TLS 反代访问（`X-Forwarded-Proto: https`）时，访问令牌与 TOTP 票据 cookie 带上 `Secure`；明文 HTTP 下不加（加了浏览器不回传，本地直连会无法登录）。
- **chat 分享口令改为 scrypt 加盐派生**：分享口令此前存无盐的单轮 SHA-256（`meta.json` 一旦被备份/同步/误提交，弱口令可离线暴破），现在用 scrypt（内存硬）+ 每口令独立盐，存储为自描述串 `scrypt$<salt>$<hash>`，校验走常时比较；旧格式哈希一律判为不匹配，**已有分享需要重新设置口令**（不提供迁移）。
- **补全路径的 glob 元字符净化**：会话文件补全此前把用户输入直接拼进 core 的 glob 模式，输入 `*` 会退化成把整个工作区列一遍；现在按字面匹配。

## [1.12.0-beta2]

### 新功能

- **dsh 兼容模式（实验，默认关闭）**：在独立端口（默认 3211）托管 dsh（DeepSeek Harness）官方 Web 界面，并把 owc 的会话/事件/审批投影成 dsh 的协议，让 dsh 生态插件直接跑在 owc 上。开启方式：设置 → 通用 → 「启用 dsh 兼容模式」，活动栏底部出现 `layers` 图标，点击在新标签打开。会话、模型配置、权限模式与主工作台共用同一套状态，agent 循环、上下文账本、工具执行、流式、快照与索引仍全部走 owc 自有实现——翻译层只做投影，不引入第二套状态机。
  - **插件面**：把插件包放进 `<数据目录>/dsh-plugins/` 即被识别（启用态与配置在 `<数据目录>/dsh.json`，缺省全部启用）；插件注册的工具以 `ext__dsh-<插件id>__<工具>` 注入 owc 工具表并被 agent 调用，走同一套权限与沙盒门禁；支持 `tools/pre-execute`（放行 / 拒绝 / 取消；`ask` 降级为放行 + 审计日志）与 `tools/post-execute`（改结果 / 否决）钩子；兼容探测只放行 cordis / schemastery / dsh-tools 三个垫片包，插件依赖其它 `@deepseek-ai/*` 运行期包时如实报 `incompatible`；加载计划跟随模式开关（关闭即下发空计划、卸载插件并回滚工具），扩展宿主崩溃重启后自动重放。
  - **协议面**：会话列表 / 新建 / 打开（快照 + 增量 + 助手流式）/ 向前翻页、发消息（`queue` / `steer`）/ 中断 / 队列编辑、审批与提问回路（`$events` 逻辑流 + `$events/result` 应答）、工作区视图、历史图片回读；未实现的端点（设置、凭据、终端、工作区写操作等）返回明确错误而不是假数据。
  - **托管与桥接**：自渲染 index 并注入 boot graph（按需分块、`rev` 校验）、`/plugins` 支持单文件与包内分块回源；随包发布 `owc-dsh-bridge` 插件提供「返回 Workbench」入口与 `/dsh-owc/status` 事实端点；dsh 端口复用主端口访问令牌（同 host cookie，`?token=` 换 HttpOnly cookie）。
  - **边界**：dsh 插件（Host 与 Client 入口）与 v1 扩展同档——**可信代码（≈ yolo），不经沙盒与权限确认链**，界面如实展示隔离状态；插件拿不到 core 通道、数据目录与原始 API Key。默认关闭，关闭时进程内零常驻（端口不监听、不加载 vendor、不建事件桥）。
  - **版本与产物**：协议翻译层钉死 dsh **0.1.6-alpha.2**；vendor（前端 dist + 58 个插件 bundle）由 `scripts/fetch-dsh-web.mjs` 按依赖闭包抓取，发布包与镜像内置、源码构建需自行执行一次；许可随产物携带 `THIRD_PARTY_NOTICES.md` 与各包 LICENSE。设置 `dshUiPath` 指向自选 UI 目录时按「尽力兼容」对待，不提供维护承诺。
  - 详见 [help/dsh-compat.md](./help/dsh-compat.md)。

### 安全

- **依赖安全审计归零**：server 生产依赖 1 high + 1 moderate → 0（fastify 升级修 schema 校验绕过与 `X-Forwarded-*` 伪造、fast-uri 升级修 SSRF/主机混淆、vitest 系列修 `@vitest/mocker` 路径穿越）；web 生产依赖 1 moderate → 0（对 monaco 精确 pin 的 dompurify 走包级覆盖修 XSS / hook 污染）。
- **dsh 回跳 URL 不再携带令牌**：dsh UI 的「返回 Workbench」在已带访问令牌 cookie 时省略 `?token=` 参数（凭据不写进 URL 与浏览器历史），仅无 cookie 的直接探测路径才回带兜底。

### 修复与优化

- **dsh 兼容模式的安全与稳定性补强**（对照 AGENTS.md 边界逐条复核后修复）：
  - **独立端口补齐 Host/Origin 校验**：回环免鉴权部署下，非回环 Host 的请求一律 403、WS 升级要求回环 `Origin`（此前新端口没有主端口已有的 DNS rebinding / 跨站 WS 防护，任意网页可借 rebind 读写会话并自行应答审批）；静态资源同口径受 Host 门禁约束。
  - **TOTP 门禁覆盖 dsh 端口**：启用全局 TOTP 后，无有效票据的请求在 index/API/WS 三处都 401（此前第二因子可经该端口绕过）。
  - **访问令牌改为请求期读取**：轮换令牌后 dsh 端口立即认新拒旧（此前在构建时快照，轮换后撤销不生效且新令牌被拒）。
  - **补齐 WS 背压与单连接流上限**：待发超 4 MiB / 1000 条按慢客户端 1013 断开；单连接逻辑流上限 32（超限 `open` 回 `gateway/bad-request`）。
  - **修「关闭态仍常驻监听」竞态**：`apply` 期间设置变化会让期望态与实际实例错位、此后端口永不关闭；现按进入时捕获的键落账 + 收敛循环重算，并改为「先监听成功再关旧实例」（改端口填错不再让 dsh 整体掉线）。未监听原因（缺 vendor / 非回环无令牌 / 监听失败）如实记录并经 `GET /api/dsh/status` 供 Web 入口提示。
  - **请求体上限 300 MiB → 32 MiB**（大附件仍走专门通路）；`/index.html` 也走自渲染并在关闭态 503；公开前缀判定先做 URL 规范化；补 `X-Content-Type-Options: nosniff`。
- **dsh 协议翻译层对齐上游码表与语义**：`session/prompt` 按 `requestId` 幂等（重发不重复起轮，与上游 `hasPromptRequest` 同语义）；参数类错误改用码表内的 `gateway/bad-request`，附件类错误改用 `session/attachment-invalid{reason}`（此前用的码不在 vendor `RemoteErrorDetailsMap` 里，客户端只能走通用展示）；`session/selectModel` 的 `reasoningEffort` 在模型未声明档位时也按全局合法枚举校验（此前可写入任意字符串使会话不可运行）；`session/page` 的 `throughSeq` 缺失如实报参数错误；`session/create` 与 REST 创建路径共用同一份默认套用（`defaultSnapshotMode`/`snapshotBackend`）并触发 `SessionStart` 钩子。
- **dsh 流式与列表投影的性能/一致性**：`session/follow` 的 delta 改串行链（异步 IIFE 完成顺序不受控会换序），turn/step 按回合缓存（此前每个 delta 全量重派生会话记录，长会话 CPU 随历史增长）；图片尺寸/字节共用一次 base64 解码；`session.created/updated` 的摘要改单会话投影（此前每个会话事件全量重跑列表，近似 O(N²) 读盘）；发送循环期间到达的事件改脏标记尾随重跑（此前直接丢弃，客户端要重连才补齐）。

- **修复 dsh 兼容模式开启时的启动崩溃**：dsh 运行期早于访问令牌解析构造，`const` 的暂时性死区直接让进程以 `ReferenceError` 退出（且即便不崩，端口也会拿到空令牌退化成免鉴权）。现在运行期与首次启停排在令牌解析之后，并加守卫：非回环监听且拿不到令牌时如实拒绝启动该端口，不裸开鉴权。
- **修复 dsh 插件加载计划从未下发**：此前加载计划只在测试路径触发，真实进程不会加载任何 dsh 插件；现在启动按模式开关下发，开关热切换即时生效，宿主启动期间的并发同步会先等宿主初始化落地（避免加载计划被清空）。
- **修复 dsh 切换模型后主工作台不刷新**：`session/selectModel` 落盘后补发 `session.config_updated`（与 REST、agent-runner 切 build 同一可见性链路）；dsh 新建会话的默认模型改为「可路由兜底」——settings.defaultModel 指向未配置凭据的服务商时回落到首个可路由模型（此前会建出一个一运行就报 provider 未配置的会话）。
- **补齐 dsh 模型面与插件清单**：dsh UI 的模型选择器此前报 `gateway/method-unavailable: 未实现端点：session/modelCatalog`、设置页「插件」报「暂时无法读取插件」。现在 `session/modelCatalog`（按服务商分组的模型目录 + 部署默认 + 可路由服务商）与 `session/selectModel`（空闲时切模型，校验口径与主工作台一致）落地，并新增会话 `modelSelection` 投影——它正是 dsh `ModelDirectory` resolve 的前提（缺它时 composer 的模型座位一直为空）；`pluginInventory/list` 只读投影 `<dataDir>/dsh-plugins` 的插件与启停状态（不宣称可管理）。顺带修掉一个主路径缺陷：从 dsh UI 新建的会话此前没写 provider/model（无法运行），现在按主工作台同一套默认（`settings.defaultModel` + 校验过的 `defaultEffort`）补齐。
- **修复 dsh SPA 因「未挂载插件」整体起不来**：vendor 的插件 roster 此前按依赖闭包全量装载，把只作为依赖存在、官方并未挂载的包（`dsh-client-ui-directory-picker-{browse,native}`）也当插件激活——browse 在启动自检里 `entry did not activate: failed`，dsh UI 直接落到「Failed to load plugins」错误页。现在按官方挂载规则筛选（`cordis.patch.yml` 名单 ∪ 被其它插件 `inject`/`external` 引用的依赖行），插件数 60 → 58，并加回归用例（inject 目标必须在图中或由 shell 静态播种、未挂载包不得进图）。
- **修复 dsh UI vendor 漏装关键插件**：roster 改按依赖闭包（`dependencies` + `peerDependencies`）推导，修掉提供 WS 连接与 `ctx.remote` 的 `@deepseek-ai/dsh-api-gateway` 等包漏装导致的 SPA 启动阻断（插件 56 → 60）；新增 boot 完整性测试守住启动级不变量（bundle 存在且自注册 id 一致、external 目标在图中、注入行覆盖每条 batch）。
- **修复 dsh 兼容模式「根本没法正常对话」的四处协议口径错误**（浏览器实测发现，逐条用 vendor 客户端的真实校验代码补了回归）：
  - 打开任意会话即报「历史加载失败」：记录 seq 此前从 **1** 起，而 vendor 客户端的日志游标约定空窗口为 `-1`、连续性判定为 `next === prev + 1`，因此首帧校验必然失败。现在 seq 从 **0** 起、空会话 cursor 为 `-1`、`session/page` 的 `throughSeq` 改为**含端点**（断流修复路径要求页尾严格等于请求游标）。
  - 回复要点刷新才出现：回合进行中预先下发了 `step/end` + `turn/end`，assistant 消息落盘后同一 seq 位置被重新解释，客户端按 seq 去重直接把回复吞掉。现已改为 **append-only** 派生——运行中的末轮不收尾，收尾记录作为尾部追加出现，已下发记录的 seq 永不变动。
  - 会话打开后消息区崩溃（`Cannot read properties of undefined (reading 'length')`）：`assistant/message` 的 `message.source` 缺 `provider`/`model`，而 vendor 的 `messageRoute()` 直接读 `.length`；现按会话级模型归属补齐。
  - 发送请求被整轮阻塞：`session/prompt` 此前 `await` 到整轮结束（长回合/等待审批时输入框一直挂着），且 provider 错误被当成 RPC 错误抛出。现改为**不等待整轮**（与 REST 的 202 + 后台 run 同语义），失败经 `agent.error → api-session/error` 事件呈现。
- **dsh 兼容模式：回合内助手流式**：`session/follow` 现在下发 `assistant-stream` 帧（`start` / `chunk` / `end`），思考与正文在生成过程中逐字出现；帧的 revision（逐帧 +1）与 index（attempt 内密排）按 vendor 客户端校验规则生成，并在助手消息落盘时联动发出 `committed` 结算帧——已用 vendor 的 strict codec 逐帧校验 + 客户端折叠语义回归钉住（含「缺 end 帧会把回复挂住」的反向用例）。
- **dsh 兼容模式：插件页与设置页不再报错**：新增 `pluginManager/listBundles|listPlugins` 投影（此前 `managementAvailable=false` 让插件页整页显示「本部署没有可管理的 profile」）、`llm/listProviders`、`llm/listConfigurableProviders`、`settings/describe`、`credentials/describe` 只读投影（此前设置页报「加载提供方目录失败：未实现端点」）。插件列表可见、开关置灰并给出原因，安装/卸载/启停动词如实返回管理受限错误；设置面只读（`writable: false`，不泄漏密钥），写入仍回主工作台。
- **dsh 兼容模式：删除会话后侧边栏条目即时消失**（补发 `session.deleted → api-session/removed`；该事件此前根本不存在）。
- **流式投影的序列化口径统一**：`projections.asOfSeq` 在列表/控制基线与 follow/page 游标统一为「末条记录 seq」。
- 缓存命中率读数统一保留一位小数（会话顶栏、上下文面板、成本面板与悬浮明细口径一致）。
- 死代码门禁恢复：knip 存量归零（server 76 → 0）；新增 max-depth 上限（server 5、web 4）阻止新增深嵌套。

## [1.11.0]

### 新功能

- **Agent 集群协作升级（spawn_swarm）**：成员互相可见——roster 系统贴广播全员角色/模型/分工摘要，成员起止写生命周期帖；讨论板支持结构化交流——帖子带短 id 与协作 kind（finding/question/request/blocker/progress/decision）、私聊（`to=`，仅收发双方可见）、引用回复（`replyTo`）与优先级；新增 `swarm_wait` 工具——成员可一次性等待他人回复（默认等发给自己的私聊/@提及，`from=` 等指定成员且其已结束时提前返回，上限 300 秒，等待期间占用并发槽）；新增 `synthesize` 参数（默认关）——全部成员结束后以指定档位模型做一次无工具合成轮，输出结构化报告（关键发现/分歧/风险/决议/待办），失败自动回落原始结论；Board digest 升级为 kind 分组统计 + 决议/阻塞置顶；WebUI swarm 卡片逐项显示角色徽标与模型名，并实时展示合成轮「汇总」行。

## [1.10.6]

### 安全

- **Chat 模式鉴权对齐**：移除 chat 对话路由的局域网免认证通道，与 code 模式统一走访问令牌鉴权，消除局域网内未认证调用模型与工具的通道。
- **沙盒凭据边界收紧**：`~/.ssh` 移出沙盒默认只读挂载，改为会话级显式开关（新建会话对话框/沙盒面板可开）；core 进程环境白名单显式剔除 `OWC_ACCESS_TOKEN`，环境变量注入的访问令牌不再泄漏给沙盒内命令。
- **只读命令自动放行白名单收敛**：移除可被滥用于读取任意文件/执行写操作的条目，未知命令回到人工确认。
- **denyPaths 强化**：POSIX 侧在路径解析后复核 deny 命中（防硬链接/绑定挂载绕过文本前缀匹配）；Windows 侧词法层拒绝 NTFS 备用数据流（`file:stream`）路径。
- **WSB 回连加固**：回连握手改用一次性令牌，监听地址按配置 hostIp 绑定。
- **扩展宿主环境白名单**：扩展子进程只继承最小环境集；`/api/exec` 不再接受 network 覆盖参数。
- **core 健壮性**：手写 JSON 解析器增加节点数量与重复键预算，抵御复杂度型拒绝服务；长任务回复缓冲超限截断。

### 修复与优化

- 修复 Markdown 围栏代码块语言标识未透传导致的 shiki 高亮失效；外部图片引用增加降泄漏处理。
- Web 草稿持久化改存 sessionStorage（刷新不丢、关闭标签页即清除），旧 localStorage 残留草稿自动清理。
- 上下文构建：驱逐条目改片段级缓存失效，长会话每轮不再全量重建视图（配套基准纳入发布门槛）。
- 索引监视事件改定向增量刷新，消除去抖窗口内的全盘重扫。
- 流式订阅下沉到消息卡片级，消除流式期间顶层逐帧连带重渲染。
- `/api/sessions/:id/context` 响应不再携带全量消息体；bash 工具输出累积增加字节上限；RPC 帧解码改分块累积，消除大帧 O(n²) 拷贝。

## [1.10.5]

### 修复与优化

- 内置工具参数异名容错：模型误用其他产品的参数名（如 `bash` 的 `command`、文件工具的 `file_path`、`edit_file` 的 `old_string`/`new_string`/`replace_all`、后台任务的 `task_id`）时自动归一为规范参数名再执行，权限判定与确认卡片同步生效；参数仍缺失或非法时报错改为可诊断信息（点名缺失参数、期望形态与实收键），未知工具名单独报错，不再笼统返回 "Unsupported or invalid tool call"。

## [1.10.4]

### 修复与优化

- 优化 OpenAI 兼容 Provider：可关闭流式 `include_usage`，细分网关网络错误，并增强重试退避抖动。
- 修复 Responses 与 Chat 工具调用回放中的孤儿调用和工具输出标识不一致，保留 Responses 原始 `fc_*` item id，减少兼容网关 400 错误。
- 会话格式升级扩展新增孤儿工具调用清理步骤，减少旧会话在严格端点上的回放失败。

## [1.10.3]

### 变更

- **提示词组装重构**：plan/goal 引导与当前日期改为按需的上下文注入消息（kimi-code 式：user 角色、`<system-reminder>` 包裹、消息 id 前缀 `inj:`、UI 与服务端可见接口过滤不可见）——plan 按 2/5 个 assistant 轮次稀疏/全量节奏刷新、goal 每用户消息下发、日期仅在跨日变化时注入（A2）；稳定 system 前缀跨模式、跨日字节不变，上下文缓存连续性更好；`read_artifact` 默认不注册，自动驱逐开启或视图出现 artifact 引用时按轮放行（toolsDeny 与首轮极简形态兼容），工具目录相应精简。

### 新增

- **环境模拟 0.1.6**：内置五档预设对齐上游当前版本（2026-09）——kimi-code 0.36.0 → 0.40.1（改用默认引擎 agent-core-v2 的系统提示词模板：Communicating / Tool use / Coding / Risky actions / Delivering work / Context management / Environment / Project information 小节，移除旧版 Research / Ultimate Reminders 等段落）；Codex 0.147.0 → 0.153.2（系统提示词切到现行 `codex-rs/models-manager/prompt.md`：新增 Personality / AGENTS.md spec / Preamble / Planning / Ambition vs. precision 等小节，apply_patch 与审批表述按 OWC 可执行形态适配）；Claude Code 2.1.232 → 2.1.260；ZCode 3.7.7 → 3.10.1（GLM-5.3 时代，Memory 小节按官方文档更新为逐轮后台萃取 + `MEMORY.md` 索引自动载入的项目级记忆）；DSH 0.1.0-rc.6 → 0.1.2-rc.1（persona 与工具描述上游未变，仅版本同步）。各档拟态 User-Agent 值同步更新。
- **环境模拟 0.1.7**：两档预设改为按真逆向原文复刻——① zcode 按 ZCode Desktop 3.10.1 内置 agent 运行时逆向重写（Linux AppImage `resources/glm/zcode.cjs`，`.node-bundle-meta` source `apps/zcode-cli/packages/cli/dist/zcode.cjs`，运行时版本 0.13.3）：身份行改为官方 CLI 前缀「You are ZCode, an interactive coding agent」+ role 行；`# Harness` 规则（含「mid-conversation system turns」新版表述）、Communicating with the user / Coding style / Dynamic behavior / Context management / Memory / Session guidance 小节逐节对齐运行时 ContextBuilder 各构造器原文（Memory 为完整 canonical 指令：frontmatter 四类型、feedback/project 附 Why/How to apply、`MEMORY.md` 单行索引与召回经 `<system-reminder>` 注入需先验证再引用）；Environment Info / System Context(git) / Skills / Request User Context（`# agentsMd`）/ `# currentDate` 等动态节由宿主按会话注入，不复制；桌面专属 `::code-comment` 渲染指令（ZCode Desktop Context 节）不适用 OWC 故省略。② claude-code 按社区逆向的 Claude Code CLI 系统提示词重写（gist.github.com/agokrani，2026-08-19 更新，2.1.x 时代 CLI 主提示词形态）：身份行对齐官方「You are Claude Code, Anthropic's official CLI for Claude.」，Tone and style / Proactiveness / Following conventions / Code style / Task Management / Doing tasks / Tool usage policy / Code References 各节逐字保留；三处 OWC 适配（/help 与 anthropic 反馈句改通用、正文尾部 dump 作者仓库的运行时 git 快照样例裁剪、粘贴断行规整）。

## [1.10.2]

### 变更

- **子代理默认走模型审核（review）**：主循环派发的 `subagent` / `spawn_swarm` 成员，其内部工具调用（写文件、bash 等）不再逐个弹人工确认，先由审核模型判断——判 LOW 直接放行（记 `permission.reviewed` 审计事件）；快速审核模型未配置、判 HIGH 或审核失败仍转人工；`git_commit` 恒人工。主 agent 权限模式切到 `yolo` 时子代理同步 `yolo`（只跳确认、不扩沙盒）。手动启动的子代理仍随会话权限档（该路径后续计划归档）。
- **同一消息的多个 subagent 调用可并行执行**：原来逐个串行；「子代理并行数」（设置 → 上下文与运行，`OWC_SUB_AGENT_CONCURRENCY`，1–16，默认 2，热生效）决定同一条消息全为 subagent 调用时的同时运行数量（1 = 逐条串行），结果仍按原调用顺序落盘；只限并发数，调用一个不少。spawn_swarm 成员并发改为独立设置「spawn_swarm 并发成员数」（`OWC_SPAWN_SWARM_CONCURRENCY`，2–16，默认 4，热生效），默认值不变。

### 新增

- **快速模型超时设置项 `fastModelTimeoutMs`**（设置 → 模型选择 →「快速模型超时（毫秒）」，环境变量 `OWC_FAST_MODEL_TIMEOUT_MS`，范围 1000–900000，默认 60000，**热生效**）：快速模型的单次尝试超时不再固定 60 秒，慢速思考型快速模型可调大（调大后压缩/内容透镜的失败判定相应放宽；超时仍按失败重试，最多 2 次尝试）。作用于上下文压缩、内容透镜、fast 角色子代理等所有快速模型通道。
- **出站 User-Agent 可自定义**（设置 → 通用，`OWC_USER_AGENT`，热生效）：联网搜索/抓取、模型 API、MCP 等全部出站请求改用自定义 UA，留空用官方默认；更新检查与更新下载仍走官方 UA；env-sim 模拟开启时优先于自定义值。
- **「允许来源列表」补进远程访问页**（对应 `OWC_ALLOWED_ORIGINS`，重启生效）：限定浏览器来源，留空放行与访问地址同源的请求。
- **模型服务商流空闲超时可配置**（设置 → 模型目录，对应 `OWC_PROVIDER_STREAM_IDLE_MS`）：0 = 关闭 idle 超时，留空用服务商内置默认；下次注册（重启或服务商配置变更）生效。此前仅靠环境变量配置的运行时参数至此都有设置页入口。

## [1.10.1]

### 新增

- **新增 `read_media` 工具**：支持视觉输入的模型可读取工作区本地或公共 URL 的图片与视频（图片 png/jpeg/webp/gif；视频 mp4/quicktime/webm/avi/flv/mp2t/mpeg/3gp 等，仅 OpenAI 兼容 provider 且模型声明 `video` 输入模态时可用）。媒体类型按文件魔数识别（扩展名仅作裸流视频兜底），URL 走与 web_fetch 相同的 SSRF 防护链；图片约 5 MB / 视频 20 MiB 上限，超限报错并指引压缩后重试。工具仅在当前模型声明图片/视频输入模态时注入，描述随能力生成。视频支持模型元数据：kimi-k2.6/k2.7/k3、qwen3-vl/qwen-vl-*、ernie-4.5-vl/ernie-5.0 系列（其余可在模型目录手动声明）。

### 修复

- **二次压缩不再丢失第一轮摘要**：同会话的后续压缩会携带既有摘要求模型合并保留要点（规则降级路径同样拼接），视图不再因新压缩记录覆盖而丢失前次要点。
- **运行中强制压缩补当前轮保护**：压缩区段不包含本轮触发用户消息，边界对齐不拆分 tool_call/tool_result 配对批次（消除 provider 配对修复静默丢弃的工具结果）。
- **压缩水位口径修正**：「工作预算」改为上下文窗口扣除系统侧占用（系统提示/工具 schema/repo map）与输出预留（窗口 1/8），小窗口模型不再触发过晚直接 400。
- **Provider 上下文溢出一次性安全恢复**：捕获明确的 context-length 类 400 时自动强制压缩一次并重试（事件带 `reason:"overflow_recovery"`），仍溢出则以可行动错误收尾。
- **水位 100 = 关闭阈值型强制压缩**（建议水位仍为 −15 个百分点）；溢出恢复不受此开关影响。
- **压缩记录锚定消息 id**：按活动路径消息 id 定位压缩边界（旧记录回退索引）；分叉/编辑到边界以下时不再误隐藏未总结的新分支内容。
- **「正在压缩上下文」转圈不消失自愈**：run 终态、会话刷新、服务端无活跃 run 对账时清除残留的运行中压缩占位。

## [1.10.0] - 2026-08-31

### 变更

- **Windows 默认沙盒模式切换为 AppContainer**（真文件隔离）：Job Object 降为显式兼容档。**存量 Windows 会话保持其创建时的 Job Object 档位**（首次加载时一次性迁移标记，避免旧版「显式选 jobobject 也按缺省存储」的记录被静默改判；可手动切换 AppContainer）；新建会话默认 AppContainer。AppContainer 进程创建失败不再静默降级为 Job Object，而是明确报错并引导显式切换 Job Object 兼容模式；AppContainer 不可用的环境（受限企业策略等）请显式选择 Job Object。
- **Linux 默认沙盒模式切换为 bubblewrap-only**：bubblewrap 不可用时不再自动回落 Landlock，默认档命令将明确报错，提示安装 bubblewrap（如 `apt install bubblewrap`）或将会话沙盒模式显式切换为 Landlock 兼容档（更弱：denyPaths 不经命令层强制）。无 bwrap 的容器 / 禁止非特权 userns 的内核环境需按此调整。
- **denyPaths 对沙盒内命令生效**：`.env`、`.owc/hooks.json`、`.owc/mcp.json` 等会话 deny 路径不再可被沙盒内命令改写——Windows 在沙盒授权时剥离 deny 路径上沙盒包身份的 ACL 项（实测 AppContainer 下 DENY ACE 对包身份无效，故采用剥离），命令结束后还原；Linux（bubblewrap）走 mount mask；显式 Landlock 档无法表达该语义，能力如实上报 partial。残余空洞如实说明：deny 路径尚不存在时无法预设防护（沙盒内命令可创建同名文件，自下一命令起被 deny 覆盖）；deny 路径为符号链接时保护落在目标上，链接本体可删除重建。
- **Windows 写根为 junction/symlink 时沙盒授权改为拒绝**（fail-closed，与文件工具层行为对齐），请使用真实路径作为会话工作目录。
- **沙盒路径配额上调**：会话 `allowPaths` / `readOnlyPaths` 上限由 16 条提升至 32 条（denyPaths 保持 16）。
- **core 进程环境变量改为跨平台白名单**：仅放行 PATH / HOME / USER / LOGNAME / SHELL / LANG / LC_* / TERM / TMPDIR / 代理变量 / SSL_CERT_FILE / NODE_EXTRA_CA_CERTS / OWC_*（Windows 另有 SystemRoot / TEMP / TMP / LOCALAPPDATA / USERPROFILE / HOMEDRIVE / HOMEPATH / APPDATA——后四项是 git 等工具定位 `~` 的路径变量，与凭据只读放行配套），避免 API Key 等环境凭据被沙盒内命令读取外传；依赖自定义环境变量注入的工作流可能需补充白名单。
- **Windows AppContainer 档（含默认档）下 git 凭据与工具链可用**：宿主 `~/.gitconfig`、`.git-credentials`、`.config/git`、`.config/gh`、`.ssh` 及 fnm / nvm / uv 工具链目录并入只读/允许路径，沙盒内 `git push` / `gh` / `npm` 不再因凭据或工具链不可见而失败。

### 修复

- **bubblewrap 下 deny 路径不存在时不再向命令 stderr 刷警告**：默认 deny 路径（如 `.env`）通常不存在，此前每条命令都会混入 `bwrap deny path skipped` 输出，现已消除。
- **POSIX 命令子进程 stdin 改为 /dev/null**：修复沙盒命令抢读 RPC 管道导致会话间数据串读 / 主循环异常退出的问题。

## [1.9.11] - 2026-08-30

### 新增

- **性能面板「内存占用」统计**：监控开关开启时展示 node 主进程（RSS / 堆）、core 进程与扩展宿主的实时内存占用；来源不可用时显示「—」（旧版 core 二进制自动降级，不影响其它指标）。数据经 `/api/metrics` 按需拉取，面板关闭时零开销，默认每 5 秒刷新。
- **core 新增 `core.stats` RPC**：返回当前进程内存（Linux `VmRSS` / Windows `WorkingSetSize`），作为性能面板与诊断的内存数据源；server 侧按方法存在性降级，可与旧版执行器混跑。

### 修复

- **`core.stats` 查询超时保护**：内存统计查询显式 5s 超时，core 未启动/僵死时 `/api/metrics` 快速降级为「不可用」，不再被默认 130s 超时拖挂（前端 5s 轮询不堆积请求）。

## [1.9.10] - 2026-08-27

### 修复

- **`fs.scan` 空页堆溢出（远程可达）**：目录为空或 `cursor` 正好等于条目总数时，分页应答跳过条目循环，收尾后缀被写到仅 13 字节的头部缓冲之外（越界写约 20 字节）。改为先按实际长度扩容再写入，并补 Python 协议回归用例。
- **core 增量 JSON 构建统一**：`fs.stat_many`/`fs.scan`/`fs.watch_poll`/`fs.grep`/`fs.list`/`job.output` 六处「先量长度 → realloc → 写入」的手写模式收敛为 `json_appendf` 辅助函数，并统一处理 `vsnprintf` 负返回值（负长度不再被转成 `size_t`）；分配失败时缓冲区保持有效由调用方释放。
- **入队反馈可靠性**：发送成功且进入队列时主动失效队列查询——Steering 队列卡片不再只依赖 WS `queue.queued` 事件，事件延迟或丢失时同样可靠出现。
- **移除多余入队 toast**：队列卡片就在输入栏上方且已标注「下一轮纠偏 / 完成后续跑」与序号，不再重复弹提示。
- **下线遗留 `/steering` 接口**：`GET /api/sessions/:id/steering` 与 `DELETE /api/sessions/:id/steering/:steeringId` 已被 `/queue` 系列取代，连同前端未被调用的 helper 与测试 mock 一并删除。
- **「完成后续跑」英文文案统一**为 `Run after`（此前发送按钮与队列卡片不一致）。

## [1.9.9] - 2026-08-24

### 优化

- **系统提示词与工具描述全面精简**：
  - 工具目录改为每工具一句话摘要（超长截断，完整规则与参数以工具定义为准），每轮系统提示词净减约 600-900 token。
  - plan 模式两个分支明确「写/执行工具仍列出但会被拒」，减少只读阶段的无效写工具调用。
  - goal 模式段英语化，并融合 KimiCode /goal 自主推进语义（内部计划、子步骤间不暂停确认、不重问可从代码库回答的问题、不可恢复阻塞才停下报告）。
  - 子代理任务引导自包含化：subagent/spawn_swarm 工具描述与子代理目录段明确「子代理看不到当前对话、项目约定文件与会话状态」，需读取的文件须在任务提示词中显式列出；explore/general 子代理系统提示词收紧。
  - remember 描述改为「仅用户明确要求记住时才使用」，不再预设默认 scope（project/global 按事实性质选择）。
  - bash 描述删除 shell 例句与「sandbox-native」断言，新增「沙盒开启时部分命令可能不可用，优先使用工作区内路径」提示。
  - ask_user/read_file/edit_file/glob/grep/test_runner/task_output 描述精简去重；Pi 基线、Work discipline、Communication、swarm 段措辞收紧。

## [1.9.7] - 2026-08-22

### 修复

- **OpenAI Responses 回放与流式收尾加固**：
  - 工具调用聚合改用稳定键（端点未携带 item_id 时按输出槽位索引聚合）：同一工具调用的多次增量不再被拆成多条 `tool_call`（旧实现按调用计数派生键，随增量变化而错位）。
  - 流结束未收到 `completed`/`incomplete` 终态但已有文本产出时按正常结束处理：只发 `[DONE]` 的兼容端点不再被误判为错误并触发重试/报错。
  - 会话格式升级与消息追加串行化：升级执行期间会话若有消息写入，排队而非整表覆盖（此前并发下升级可能覆盖运行中追加的消息）。
  - 流内失败按错误码**前缀**判定可重试：`rate_limit_exceeded` 等变体码与 `server_error`/`overloaded` 前缀码均正确走重试（此前精确匹配把这些高频码判为不可重试）。
  - `output_item.done` 权威文本与流式累积不一致时不再重发完整文本：端点重复下发增量导致流式文本重复错乱的问题消除，收尾统一以权威文本为准。
- **思考开关语义修正（effort_only 模型）**：官方 OpenAI gpt/o 系等 `thinkingStyle=effort_only` 模型，思考开关只表达启用/关闭——开启即下发默认强度档（取模型声明档位的中位值，未声明时取五档兜底中位），不再发送语义相左的 `thinking:"enabled"`；选择具体强度档同样只带 effort 参数。

### 优化

- **升级备份保留最近 3 份**：会话格式升级产生的 `messages.jsonl.upgrade-*` 备份不再无限占用磁盘（回滚只需最近一份），清理失败不阻断升级。
- 回放签名派生助手统一（rs_/msg_ 同一实现）、`function_call` 派生 id 空尾兜底、诊断留痕按 provider 键控（多模型目录下不再漏报/串报）。
- 测试侧：模型目录具体窗口值改为区间与行为断言、min tokens 与重试次数引实现常量、重复用例逐条核查（均保留——覆盖点不同）。

## [1.9.8] - 2026-08-23

### 新增功能

- **任务清单移入会话标签栏右端**：会话主区标签栏（主对话/终端/子代理）右端新增「任务清单 · x/y」折叠 chip——默认折叠、点击展开下拉清单（完成项划线、进行中高亮），不再嵌入消息流顶部占位；任务清单随 run 结束**保留**（下一轮任务开始时整组替换），停止回复后仍可随时查看。

### 优化

- **窄屏（≤768px）会话头行距收紧**：第二行（cwd/状态/展开钮）上移 10px，行1 44px 触达盒与桌面端布局不变。
- **Composer 控制条布局重构**：
  - 窄屏（≤768px）控制条单行化：附件/权限模式/对话模式/模型选择器与发送按钮同行，不再折成两行；空间不足时只有模型名收缩省略，其余按钮保持刚性，互不重叠（修复此前菜单盒子可被压至小于内容、nowrap 文字溢出盖住右侧按钮的重叠问题）。
  - 权限/模式/模型三个菜单按钮移除箭头图标，省出的空间用于运行中行为选择——由 popover 弹层改为「补充｜续跑」分段单选控件常驻直接点选（默认「补充」，即插入正在运行的回合）。
  - 模型按钮只显模型名（去掉 provider 前缀，完整模型名在底部状态栏展示）；思考程度徽标（如「· max」）始终完整显示，收缩截断只作用于模型名。
  - 运行中「发送将进入 Steering 队列」提示文本与脉动圆点移除——运行状态统一由会话头指示。
- **`/clear` 同步清空任务清单**：清空上下文后旧任务对模型与 UI 均已失效，内存态任务清单一并清空并广播空清单事件，标签栏 chip 同步消失；后续 `todo_write` 从空开始。

## [1.9.6] - 2026-08-22

### 修复

- **DeepSeek Responses 并行工具调用回放 400 问题解决**（`reasoning_text must be passed back`）：同一 assistant 轮内并行多个 `function_call` 时，回放按 `fc1,fco1,fc2,fco2` 逐对排列发送，DeepSeek 服务端按「归并到相邻 assistant 消息」解析输入，会把逐对排列拆成多条**虚拟 assistant 轮**，第二条起没有归属的 reasoning item → 立即 400。现改为**并行 `function_call` 全前置**（`fc…fc → fco…fco`），服务端正确归并为一条轮次，与单条 reasoning 配对。真机验证：失败会话（clear 后多轮并行工具）原布局 400、全前置布局 200；单工具轮两种排列等价不受影响。
- **思考强度滑块按模型声明显示，未声明不默认声明 ultra**：模型未声明 `effort` 子集时滑块兜底档位由「低/中/高/极高/max/ultra」六档改为「低/中/高/极高/max」五档（`ultra` 仅当模型目录显式声明后出现，如 glm-5 系）；仅声明思考开关而未声明强度（如 deepseek-reasoner）的模型不再显示强度滑块——所有模型按「声明什么显示什么」呈现，不再用默认集冒充声明。

### 新增功能

- **模型能力体系引入思考方式（thinkingStyle）与视觉/窗口元数据**：新增 `thinkingStyle` 能力声明（thinking / enable_thinking / effort_only / fixed / extended / adaptive），按模型族设内置默认（deepseek/glm/kimi-k2.6=thinking、qwen=enable_thinking、kimi-k3/gpt/o 系=effort_only、kimi-for-coding/glm-5.3=fixed、claude 4.5 及以前=extended、4.6+/国产=adaptive），agent 主循环/子代理/chat 模式按此分发各端点思考参数 key；模型名含 vision/`-vl-` 等标记默认声明图片输入能力（用户目录显式声明仍优先）；更新内置元数据（deepseek 1M、glm-5.x 1M 含 `[1m]` 后缀与 ultra 档、kimi-k3 1M、gemini 1M 多模态等）。推理参数（thinking/effort）改为**用户优先、不设限透传**，仅做全局枚举校验，不再按模型能力白名单过滤。

### 优化

- **官方扩展会话格式升级（session-format-upgrade）v0.1.0 → v0.1.1**：描述同步当前行为——并行工具调用回放修复在 provider 层直接生效，旧会话无需升级即可续跑；扩展仅用于为严格端点补齐回放字段（thinking signature / tool_call itemId / textSignature）。
- **文案「缺省」统一为「默认」**：web 端界面文案与代码注释中的「缺省」全部改为「默认」，统一术语。

## [1.9.5] - 2026-08-21

### 修复

- **模型能力以用户声明优先，不再被内置兜底覆盖**：模型目录存在同 id、多 provider 条目时（如同一模型同时被聚合网关与官方端点拉取），能力判定此前按目录合并顺序取最先出现的自动拉取条目，其保守兜底能力（无图像输入）会盖过用户在模型目录里显式声明的能力。现按声明优先级解析：**用户手动声明（manual）> 远程同步（synced）> 自动拉取（api）> 内置元数据**；`list()` 展示层不变（不同 provider 的同 id 条目仍全部列出）。
- **上传图片门禁按会话 provider 精确判定**：会话带图消息的能力检查改用 `get(model, provider)`，与前端模型选择口径一致；此前无 provider 查询可能命中其他 provider 的同 id 条目，误报「模型 X 不支持图片输入」。
- **扩展宿主 `models.getCapabilities` 同步修复**：vision-tools 等扩展查询主模型视觉能力时改经模型注册表解析（未命中回落静态元数据），不再因内置兜底误判主模型不支持视觉而降级图片为文字描述。

## [1.9.4] - 2026-08-21

### 修复

- **DeepSeek Responses 思维链回放 400 问题解决**（`reasoning_text must be passed back`）：官方规则要求带 `tools` 的请求中历史 `reasoning_text` 必须完整回传，且 reasoning item 须置于其归属的 assistant 消息**之前**（plain-text content 合并进相邻 assistant 消息）。此前「文本先行、reasoning 逐 function_call 前置」的布局全部错位，端点立即 400。现按规范序回放：逐 thinking 块合并 reasoning_text → 完整 message item（`textSignature` 还原 id/phase）→ 逐 function_call + output；多工具调用轮不再逐调用重复 reasoning；缺同源 thinking 素材的轮不再补占位（真机验证均不需要）；仅当输入最后一条是 assistant 消息且无任何 thinking 素材时补诚实占位（该场景端点直接 400）。

### 新增功能

- **服务端联网搜索回放（web_search_call）**：模型服务端执行搜索（`web_search` 工具）的完整 item（id/status/action）随 assistant 消息持久化，回放时按官方文档「Pass back as-is」原样回传，服务端自动恢复搜索结果；UI 以「联网搜索」标签展示。此前搜索过程仅实时展示、不落盘，多轮续跑时搜索结果上下文丢失。

### 优化

- **模型元数据**：`responsesEncryptedReplay`（加密思维链回放）默认关闭——此前 gpt/o 系内置条目默认开启，现改为默认 false（官方 OpenAI 模型如需加密回放可在模型目录 UI 手动开启）；DeepSeek 模型补充 `thinking:["enabled","disabled"]` 与 `effort:["low","medium","high","xhigh","max"]` 能力声明（与官方文档一致）。
- **思考开关生效**：DeepSeek 模型 `thinking=disabled` 现映射为 `reasoning.effort:"none"`（官方文档：none 禁用思考模式）；Chat Completions 路径同步补 `thinking:{"type":...}` 映射。此前该开关对 Responses 路径完全无效。
## [1.9.3] - 2026-08-20

### 新增功能

- **模型能力「加密思维链回放」（responsesEncryptedReplay）**：官方 OpenAI Responses 的无状态多轮回放——请求侧按需发送 `include:["reasoning.encrypted_content"]`，历史 reasoning item 原样回放（`rs_` id / `encrypted_content` / summary），assistant 文本以完整 message item 回放（`textSignature` 还原 id/phase），`function_call` 条件性携带原生 `fc_` id；Azure 在 `output_item.done` 缺失密文时由终态响应回填。gpt/o 系模型默认开启、其余模型族默认关闭，模型目录 UI 可手动配置（与思维链回传开关同款交互）。
- **思考强度新增 minimal 档**：仅作为能力/配置声明与 UI 选项（模型目录可手动勾选、会话可手动选择），不写入任何模型族默认；选中后按原样透传 `reasoning_effort` / `reasoning.effort`（Anthropic 端点因枚举不含 minimal，回落 low 透传）。
- **会话格式升级新增「responses-text-signature」步骤**：为旧会话文本块固化 v1 message id 签名（官方 OpenAI Responses message item 回放的前置字段）；与既有思维链回放字段步骤一样幂等、升级前自动备份。

### 优化

- **OpenAI Responses provider 按 DeepSeek Harness（dsh）同口径全面对齐**：`store:false` 服务端无状态；`max_output_tokens` 显式设置时下限 16；user 消息统一 parts 数组并保持原始块序（`input_image` 带 `detail:"auto"`）；refusal 文本以正文增量转发；reasoning summary 分段以空行拼接；message `output_item.done` 以权威文本兜底并新增 `text_end` 收尾事件（文本块持久化 v1 textSignature）；usage 上报 `cache_write_tokens` 且输入 token 按 `max(0, input − cached − cacheWrite)` 钳制（不再因 cached>input 抛错）。DeepSeek 纯文本回放路径（每条 function_call 前紧邻 reasoning、无 item id、缺素材占位）保持不变。

### 修复

- 官方 OpenAI Responses 加密思维链多轮回放缺 `encrypted_content` / message id 的结构性问题（此前仅 DeepSeek 纯文本路径完整可用）。
- 端点只发 `output_item.done` 不发 `output_text.delta` 时正文丢失的问题（现以权威文本补齐增量并收尾）。

## [1.9.2] - 2026-08-20

### 新增功能

- **会话格式升级官方扩展**（默认停用）：启用后在 设置 → 扩展 →「会话格式升级」卡片内一键「升级全部旧会话」——把旧会话消息升级为最新格式（OpenAI Responses 思维链回放字段），修复 DeepSeek 思维模式工具续轮 400 的历史数据问题。升级仅补缺失字段、不改变消息内容；升级前自动备份可回滚；触发即锁（升级期间对应会话不可使用，消息/重发返回 409）；运行中的会话自动跳过；幂等可重复触发。升级框架支持注册多个升级步骤，未来其他格式升级（压缩/账本等）在扩展域新增步骤即可，主应用零改动。

### 修复

- **OpenAI Responses 思维链回传结构性加固**（DeepSeek 思维模式工具续轮 400 问题）：此前 `reasoning` item 与 `function_call` 回放时丢失原始 item id（`rs_*`/`fc_*`），端点校验 reasoning↔function_call 配对时判定思维链未完整回传。现在流式端捕获 reasoning item 完整原始结构（含 id）随 thinking 块持久化、`function_call` 原始 `fc_` id 随 tool_call 块持久化，回放时原样还原；旧会话/导入历史在回放端自动走派生 id 兼容路径（与升级固化产出一致），缺素材 tool_call 保留占位 reasoning 兜底。

## [1.9.1] - 2026-08-20

### 修复

- **OpenAI Responses 思维链回传顺序与缺素材兜底**：修正 `toResponsesInput` 把 reasoning item 排在 assistant 文本消息之后导致的 DeepSeek 工具续轮 400（`reasoning_text` 未回传）；无同源 thinking 素材的历史/导入 tool_call 补诚实占位 reasoning item，避免裸 `function_call` 被端点拒绝。

## [1.9.0] - 2026-08-19

### 新增功能

- **自定义键位**：设置 → 快捷键支持点击录制自定义组合键（冲突检测拒绝保存、逐行恢复默认、整体重置全部）；命令面板与快捷键速查展示实际生效的键位（自定义覆盖即时生效）。键位覆盖存浏览器本地（`owc-keybindings`），不同设备互不影响。
- **快照 diff 全面支持 hunk 级恢复**：此前仅 git-shadow 后端提供完整 unified diff，其余后端（btrfs/zfs/refs/overlayfs）只有变更摘要。现在所有后端统一经 git 产出完整 unified diff——Web diff 视图的 hunk 接受/拒绝（「恢复到此 hunk」）在全部快照后端可用；超大文件、遍历超预算或系统无 git 时如实降级为摘要。
- **Windows 文件监听语义对齐**：目录监听由单事件轮询升级为 `ReadDirectoryChangesW`——逐路径事件、去重/折叠/overflow/limit 语义与 Linux 一致，deny 路径内的变更不再误触发索引重建。

### 变更

- **子代理工具重命名 `spawn_task` → `subagent`**：LLM 工具名与界面描述统一为 `subagent`（中文「子代理」）；旧会话 `toolsAllow`/`toolsDeny` 配置与历史消息中的旧名等价兼容（不改写历史）；swarm（并行集群）保持 `spawn_swarm` 与「Swarm」字样不变。

## [1.8.3] - 2026-08-18

### 新增功能

- **压缩输出上限可设置**：新增设置「压缩输出上限（tokens）」`compactMaxTokens`（1024–256000 整数，默认 65536，热生效；环境变量 `OWC_COMPACT_MAX_TOKENS`，越界启动即报错）。上下文压缩调用快速模型的输出上限从写死 2048 改为读该设置——思考型模型的推理消耗输出预算，需要更大余量。位置：设置 → 上下文。

### 修复

- **快速模型「返回为空」集中治理**：思考型模型把输出预算全部用于推理时正文增量为空、停止原因为 max_tokens，此前直接报错。现在正文为空且 max_tokens 停止时自动翻倍预算重试一次，仍为空但推理通道有内容时回退使用推理文本；上下文压缩、权限审核、内容透镜与扩展模型通道全部受益。
- **压缩输出防复述校验**：快速模型偶尔直接复述待压缩对话原文（既不瘦身、又白白推进压缩点使其无法重压）。现在对输出做格式校验（转录角色标记 / 概览小节 / 占位行比例 / 长度兜底），不合格自动带原因纠偏重试一次；仍不合格或快速模型彻底失败时，水位强制压缩自动降级为规则截断照常完成（安全网不再中断），手动 `/compact` 维持报错提示。
- **压缩后窗口占用立即刷新**：手动压缩（及 `/clear`、驱逐、恢复）成功后，会话头部与上下文面板的窗口占用立即按新数值刷新，不再等下一轮对话。

## [1.8.2] - 2026-08-17

### 新增功能

- **本机会话**（侧栏「终端」图标一键创建）：会话目录固定为用户家目录（HOME），沙盒固定 `关闭`，命令直接以 server 身份在宿主机执行——适合管理本机文件/服务。文件工具访问 HOME 之外的路径必须经人工允许（每次或「总是允许」按目录前缀记入会话规则，HOME 内按普通权限模式处理）；本机会话不做快照、不能切换沙盒模式、不支持托管工作区。
- **子代理默认走平衡档**：主代理派发子代理（`spawn_task`/`spawn_swarm`）未指定 `role` 时默认使用「平衡」档（此前回落会话当前模型），显式角色与回落链不变。

### 界面调整

- **移动端断点收窄到 768px**：平板竖屏（768–1024px，3:2 / 16:10）恢复桌面三栏布局（活动栏 + 侧栏 + 主区、桌面顶栏与底部面板）；仅手机（≤768px）走移动单列布局。chat 模式（ChatGPT 风格对话页）补齐手机端适配：侧栏变覆盖式抽屉（遮罩/Esc 关闭、焦点循环与归还、选中会话自动收起）、触屏会话菜单与消息操作按钮常显、输入框 16px 防 iOS 聚焦自动放大、触控目标 40–44px、安全区适配。
- **对话框手机端修复**：命令面板/QuickOpen/新建会话/确认框输入框手机端 16px 防 iOS 自动放大；通用浮层底部留出 Home 指示条安全区；确认按钮行与新建会话的目录绑定/备选模型行窄屏允许换行；AskUser/Plan 审批/权限确认卡的按钮行窄屏换行收边。

### 修复

- **配置变更不再误杀终端**：会话沙盒/环境配置未实际变化时的例行重配（agent 每轮启动、文件浏览）不再回收持久 shell 与人类终端；策略实际变化才走原有清理。配置变更遇在途 `!cmd` 默认返回 409，前端弹「中断 shell 命令」二次确认后强制应用。
- **会话沙盒/环境切换即刻生效**：变更沙盒模式/初始化脚本/网络/Python/Node 环境时回收该会话持久 shell（旧 pty 在旧策略下打开，不回收则切换不生效），下条 bash 透明重建；`pty.open` 修正为遵循会话沙盒关闭语义。
- **非本机环境安装只落进环境目录**：nodeEnv `fnm`/`nvm` 与 pythonEnv `uv-config` 的 venv 从只读挂载层移到读写层并严格限定环境自身目录——沙盒内 `npm i -g` / `pip install` 只写该目录，系统树只读；顺带修复 `uv-config` venv 在 POSIX 沙盒内不可见导致的静默失效。
- **新建会话备选模型行防横滚**：超长模型名（如 `claude-opus-4-1（anthropic）`）的 select 在极窄屏省略号截断，不再撑出对话框横向滚动条。

## [1.8.1] - 2026-08-16

### 新增功能

- **用量日志清理可配置**：`usage-events.jsonl`（成本报表数据源）支持按策略定期清理——设置 → 服务信息新增「用量日志清理模式」（默认 off 不清理，保持历史行为）与「用量日志保留天数」（1–3650，默认 365，对应环境变量 `OWC_USAGE_LOG_CLEANUP_MODE` / `OWC_USAGE_LOG_RETENTION_DAYS`）。四种模式：`deleted-after-days`（仅已删除会话的事件保留超过指定天数后清理，未删除会话全部保留）/ `all-after-days`（所有事件超过指定天数后清理，不分会话）/ `deleted-immediate-live-timeout`（已删除会话的事件立即清理，未删除超过指定天数后清理）/ `deleted-immediate-only`（已删除会话的事件立即清理，未删除不清理）。会话是否删除按 `<数据目录>/sessions/<id>` 目录存在性判定；清理在启动时 + 每小时执行一次（与存储 GC 同节奏），保存设置立即生效一次。

### 官方扩展

- **环境模拟 0.1.5**：DSH 极简模式预设的 basePrompt 在原文基础上追加人称约定（The personal pronoun is us/we.），其余 persona 提示词与工具形态保持 DSH 原文复刻不变。

## [1.8.0] - 2026-08-15

### 官方扩展

- **内置预设支持自定义覆盖与还原**：env-sim 预设解析改为用户目录优先——在 `<业务数据目录>/env-sim/personas/` 放入与内置同 id（`claude-code`/`kimi-code`/`zcode`/`codex`/`dsh-minimal`）的预设 JSON 即覆盖该内置，只覆盖填写的字段、工具形态/命令拟态等其余部分自动继承内置；UI 中覆盖项显示「已自定义」标记，可一键「还原内置预设」。自制预设的分享机制不变。

- **context-manager 改名 context-saver（0.3.0）**：官方扩展「上下文管理器」更名为「上下文节省」（Context Saver），职责更聚焦。持久化状态自动迁移：extensions.json 旧键配置原样继承，会话 extensionState 写路径归一，无需手动处理。
- **驱逐/条目/选择性上下文归入扩展且可开关**：滚动驱逐（自动/手动）、上下文条目管理（恢复/固定/再逐出/查看原文）与选择性上下文（pin/排除路径）整体迁入 context-saver（服务端实现位于 `server/src/extensions/context-saver/`），随扩展启停。停用后：agent 循环不再自动驱逐、read_artifact 驱逐联动不生效、pin/排除不参与上下文组装，上下文面板中驱逐策略/选择性上下文/上下文条目三段隐藏，相关 REST 端点返回 409。

### 新增功能

- **压缩独立为核心功能**：水位强制自动压缩与 `/compact` 手动压缩、预算上限、cache 断点不再随扩展开关——核心安全网始终生效；驱逐占位/摘录的渲染也留在核心视图组装（buildView 需渲染既有 evicted 条目）。
- **自动压缩水位可设置**：新增设置「自动压缩水位」`compactionThresholdPercent`（50–95 整数，默认 85，热生效；环境变量 `OWC_COMPACTION_THRESHOLD_PERCENT`，越界启动即报错）。强制压缩水位取该值，建议压缩水位为该值 −15 个百分点；会话头部窗口占用的黄/红告警线随动。位置：设置 → 上下文。
- **上下文窗口五分类段归因**：按段 token 归因改为 system（系统提示词，repoMap 归因于此）/ input（输入）/ toolCalls（工具调用）/ output（正式输出）/ other（其它：thinking 块、压缩摘要头）五分类；上下文面板「上下文窗口」堆叠条与「按段 token 归因」同步按新分类展示（旧分类键废弃，契约直接替换）。

### 界面调整

- **设置页重排**：新增「上下文」页签（AI 与服务组：自动压缩水位、单条消息/子代理最大轮次）；默认思考力度/快照方式/快照后端归入「会话默认」页签；「通用」页签收窄为语言/货币/Chat 模式（区标题改「语言、货币与模式」）；离线模式移入「联网服务」页签。
- **上下文面板拆分**：驱逐策略、选择性上下文、上下文条目三段仅在 context-saver 扩展启用时渲染；手动压缩按钮与压缩信息并入核心「压缩」区、始终显示；预算、cache 断点、用量、成本留在核心面板。

## [1.7.9] - 2026-08-15

### 修复

- **环境模拟 0.1.4**：修复 DSH 极简模式预设中 `str_replace_editor` 无法调用的问题——描述原文中的 view/create/insert 命令说明诱导模型传入 `command` 等参数，经别名翻译透传后被执行层参数白名单拒绝；描述已裁剪为可执行的 str_replace 形态（保留 old_str 唯一性等操作指导），并新增端到端测试验证参数翻译后正常执行。

## [1.7.8] - 2026-08-15

### 新增功能

- **上下文默认驱逐策略调整**：默认保留最近轮数 2→10、回写预算 20,000→64,000——默认保留更多工具结果全文，驱逐后恢复被逐出内容的预算更宽裕（会话级策略可在上下文面板调整；已有自定义策略的会话不受影响）。

### 官方扩展

- **环境模拟 0.1.3**：新增 DSH（DeepSeek Harness）极简模式预设——persona 提示词与 bash、str_replace_editor 双工具的描述、参数形态复刻自 MIT 开源包 `@deepseek-ai/dsh@0.1.0-rc.6`（`config/agent-presets/minimal/agent.cordis.yml`，Copyright (c) 2026 DeepSeek；str_replace_editor 仅暴露 OWC 可执行的 str_replace 参数形态）；首轮仅注入双工具，第二轮起注入保留工具（read_artifact 在自动驱逐开启时由组装层强制放行）；隐藏 OWC 专属文件、git、后台与定时工具（git 操作由模型经 bash 自行处理），保留 web 搜索、待办、子代理与技能工具。

## [1.7.7] - 2026-08-14

### 新增功能

- **子代理轮次上限可调**：`spawn_task` / `spawn_swarm` 新增可选 `maxTurns` 参数（1–1000，swarm 支持调用级与逐项双重覆盖），主模型可按任务复杂度按次指定；未指定时使用设置页新增的「子代理最大轮次」（服务设置 → 语言与货币，默认 100，热生效）。内置 explore / general 子代理默认轮次由 15 / 40 统一提升为 100，与设置默认一致。
- **子代理结论上限提升**：结论硬截断上限由 2000 字符提升至 64000 字符（防单条结论撑爆主上下文的保护线，正常结论远小于此值），长任务的完整结论可进入主上下文。

## [1.7.6] - 2026-08-14

### 内部重构

- **代码结构整理**：Web 类型契约按域拆分（`contracts.ts` → `lib/contracts/` 16 个域文件，barrel 保持 import 面不变）；服务端上下文管理拆分出类型（`context-types.ts`）与纯函数（`context-ledger-ops.ts`），Agent 运行器工具别名/参数归一逻辑收编至 `agent/tool-alias.ts`，并收敛拆分后的导出面。均为行为不变的结构调整，无用户可感知变化。
- **测试精简**：server/web 测试合并同构用例、收敛辅助设施与 setup、修复脆弱断言，全量通过率不变。
- **文档整理**：AGENTS.md 合并历史版本要点并压缩至约 180 行；`help/development.md` 等文档与代码结构同步。

## [1.7.5] - 2026-08-13

### 新增功能

- **环境模拟支持出站 User-Agent 模拟**：环境模拟扩展新增「模拟出站 User-Agent」开关（默认关闭，需手动开启）。开启后，出站 HTTP 请求（联网工具、模型服务商、MCP、模型目录与定价同步等）的 User-Agent 自动使用所选预设的拟态值（内置预设如 `claude-code/2.1.232`、`codex/0.147.0`；用户自定义预设也可携带 `userAgent` 字段）；关闭开关、禁用扩展或未选预设时恢复默认 `owc/openwebcode{version}`。仅跟随扩展全局预设，会话级 persona 覆盖不影响全局出站请求；更新检查与在线更新链路始终使用官方 UA，不参与模拟。
- **移动端对话栏布局优化**：窄屏（≤480px）下对话栏功能行由三行压缩为两行——第一行放附件、模型审核、对话模式与模型选择器，第二行放「运行中 · 发送将进入 Steering 队列」提示与发送按钮，减少输入区垂直占用。

### 官方扩展

- **环境模拟 0.1.2**：新增「模拟出站 User-Agent」开关与预设 `userAgent` 字段。

## [1.7.4] - 2026-08-13

### 新增功能

- **Docker 安装方式**：仓库根目录新增 `Dockerfile`、`docker-compose.yml` 与 `.dockerignore`，`docker compose up -d` 一条命令即可部署（或 `docker run` 等价启动）。发布镜像托管于 GitHub Container Registry（`ghcr.io/snnh/openwebcode`），推送 `v*` tag 时由新增的 `docker.yml` 工作流自动构建 linux/amd64、linux/arm64 多架构镜像（稳定版另打 `latest`；也支持手动 `workflow_dispatch` 重建——输入 tag 构建该 tag，留空则构建当前分支，便于打包问题修复后无需移动已发布 tag）。镜像基于 Debian 13（`node:24-trixie`），按发行版 staging 契约组装运行树并以非特权用户运行：数据目录用命名卷持久化，非回环监听自动生成访问令牌并把带 token 的访问链接打印到容器日志；Landlock 沙盒开箱即用，bubblewrap 命名空间隔离在 compose 放开 `seccomp=unconfined` 后启用（不可用时 core 自动降级，属设计内行为）；容器内不做原地自更新，升级即拉新镜像。详细说明见 [`packaging/README.md`](./packaging/README.md) 的「Docker 镜像」一节。

## [1.7.3] - 2026-08-13

### 新增功能

- **Chat 模式展示思考过程**：模型思考内容不再被隐藏——流式期间思考增量实时显示在「正在思考」折叠区（live 态，随输出滚动），回答完成后沉降为历史消息内的「思考过程」折叠块（默认收起，点击展开）；DeepSeek/Claude 等思维模型可完整查看推理过程，刷新后依然可展开回看。历史与流式均复用工作台同款折叠组件与样式。
- **Chat 模式纯图片消息**：粘贴/选择图片后不输入文字也可直接发送（vision「贴图即问」）——发送按钮与消息接口放宽为「有内容即可」（图片块即内容），消息体只含图片块；纯图片消息不派生会话标题（保持默认），不参与文本去重。
- **Chat 模式空态建议一键直达**：首页建议行点击直接发送（自动建会话后即发），不再仅注入草稿；「生成图片」「搜索网页」等引导语即点即答，原有「换一批」轮转不变。

### 修复

- **思维链回传缺失导致 OpenAI Responses 400（reasoning_text must be passed back）**：DeepSeek 等思维模式端点强制历史中每个工具调用前回传完整推理文本。子代理（spawn_task/spawn_swarm）与 Chat 模式此前丢弃 thinking 增量，思考从不进入对话历史，第二轮工具调用必现 400、子代理秒挂。现两处均把 thinking_delta/thinking_end 累积为带 provider 标记的 thinking 块随 assistant 消息落盘，下一轮自动携带回传素材；回传开启但历史缺素材时 stderr 留痕一次（每进程限频）便于诊断调用方丢弃增量。

### 官方扩展

- **上下文档案库 0.1.1 / 环境模拟 0.1.1 / 视觉工具 0.2.1**：补齐此前扩展代码变更未同步的版本号（档案库 1.7.1 思考适配；环境模拟 kimi-code 预设更新与工具别名多别名支持；视觉工具 1.7.2 后 /clear 编号表清空修复）。

## [1.7.2] - 2026-08-13

### 新增功能

- **视觉工具扩展新增 `toolCall` 工作模式**：图片不再预先生成完整描述，而是以 `[图片 #N]` 占位符注入上下文，并注册 `describe_image` 工具——主模型按需向视觉模型提问，省主模型 token、图片内容按需获取；占位符编号会话内稳定（跨轮/扩展 Host 重启不变，持久化于扩展 storage），回复按「图片内容 + 提问」哈希缓存。配套新增扩展 API `context.readImageFile`（经 core 沙盒读取工作区 png/jpeg/webp/gif 图片，≤5MB）；`describe_image` 的结果永不驱逐（新增工具结果驱逐白名单，自动/手动驱逐均跳过），避免图片关键上下文被清掉破坏任务连续性；Composer 侧主模型不支持视觉时，只要视觉工具扩展启用且配置了视觉模型即可添加图片。默认仍为 `describe` 模式，`toolCall` 在扩展设置中切换。

### 界面与体验

- **`ask_user` 选择题支持自定义「其他」回答**：单选/多选问题末尾自动附加「其他」选项，后面紧跟输入框——选中「其他」并输入文本后，该文本作为该题答案返回给 agent（空输入不可提交）；确认/自由文本题型与原有选项回答协议不变。

## [1.7.1] - 2026-08-12

### 新增功能

- **新增「视觉工具」官方扩展**：主模型不支持视觉时，自动把会话图片逐张交给配置的视觉模型生成描述，以文本块替换图片注入上下文（支持视觉的主模型、未配置、无图片时均不干预）；描述按图片内容哈希缓存（可关），单图失败降级为占位文本不阻断对话；配置项全部在扩展设置中：视觉模型（模型选择器下拉，仅列出已启用服务商中支持图片输入的模型）、描述提示词、思考（默认开）、输出上限（默认不限制）、缓存开关。

### 修复

- **压缩档案馆适配思考模型**：快速模型正文落在思考通道（思考型模型思考链耗尽输出上限）时不再报「快速模型返回为空」——档案库 Pass 1/Pass 2 优先走快速模型链路，空返回时自动直连 provider 流收集思考文本兜底；整理输出上限（maxTokens）从写死的 2048 移到扩展设置「整理输出上限（tokens）」，默认不限制（端点默认），思考型模型可在扩展配置中手动调大；recall_memory 召回输出上限默认 1500 → 4096。
- **`/clear` 分隔线在存在分支/重新生成的会话中位置提早**：清空边界同时以「最后一条活动路径消息 id」锚定（ledger 新增 `uptoMessageId`），REST 上下文视图与消息流分隔线按消息 id 精确定位，不再因离路径消息穿插而把分隔线提早插入、残留尾部消息；分隔线固定在清空时刻，之后的新消息显示在其下方（不贴底、不随新消息移动），旧账本（无 id 字段）自动回退原逻辑。
- **只读探查命令自动放行**：bash 工具（含 `!` shell 快捷命令）执行纯只读探查链（`cd`、`echo`、`head`、`ls`、`find`、`grep`、`git status` 等白名单命令经 `&&` / `|` / `;` 组合，无重定向、无命令替换）时不再弹权限卡，直接执行；词法级判定保守——含写重定向、`$()`/反引号、`find -exec`、`sed -i`、`git push` 等任何写形态仍照常人工批准，放行不改变沙盒与路径策略。

## [1.7.0] - 2026-08-12

### 界面与体验

- **缓存率与成本显示优化**：顶栏缓存读数标注累计/本轮口径并按命中率分档着色（<30% 红、30–60% 黄），成本对未定价 tokens 标 `*`；上下文面板新增「已驱逐 N tokens（M 条工具结果）」读数；成本面板新增「缓存命中」与「缓存节省」摘要卡（按定价目录价差估算，不完整标 `*`），按日/按会话明细表加「命中%」列并支持组级分页（默认 10 组/页），数字列右对齐、表头吸顶、窄面板横向滚动。
- **上下文压缩在消息流中留下常驻检查点行**：`/compact` 与 85% 水位强制压缩开始时出现「正在压缩上下文」活动行，完成后原位沉降为折叠检查点行——模式徽标（档案库/概览/工具调用）+ 手动/强制标注 + 被压缩条数与约 token 估算；带摘要的记录可展开查看摘要（Markdown 渲染）与指令清单，无摘要保持可见不可展开；压缩失败转为常驻错误行（可关闭）。账本新增压缩历史（封顶 20 条）与被替换段 token 估算，刷新后多次压缩逐条还原（旧账本读取不受影响）；`clear` 边界覆盖的过期记录不再渲染。Context 面板的压缩区补「被替换段估算」一行。
- **`/clear` 分隔线升级**：清空点渲染为「横线 + 图标 + 文案 + 横线」的分隔形态（原虚线顶边近乎不可见），悬停可见清空时间，与压缩检查点行同视觉族。
- **切换到 yolo 需过风险确认**：权限弹层选「完全自主」先弹确认对话框（明确「只跳过确认、不解除或扩大沙盒」），勾选「我已了解风险」后才生效；其余三档维持即选即生效。
- **theme-color 跟随主题**：浏览器/PWA 工具栏配色随明暗主题切换；滚动条改为悬停显现（拇指静止透明，容器悬停或键盘聚焦时显现，不再常驻占色）。
- **后台任务弹层增强**：运行中任务排前（先启动在前）并逐秒跳动耗时，已结束任务按结束时间倒序排后并弱化显示；Esc/点击外部关闭并还焦徽标按钮。
- **本轮产出文件行**：一轮中 write_file/edit_file 触及的文件在该轮末尾汇总为一行（按路径去重、标注写入/编辑），点击直接在编辑器分栏打开；工具调用卡展开区补同款文件路径链接。
- **Chat 模式体验优化**：侧栏会话列表加搜索框（按标题过滤）；消息区补「回到底部」浮钮；纯文本 user 消息支持「编辑重发」（就地编辑后长出新分支，旧分支保留，新增 `POST /api/chat/sessions/:id/messages/:messageId/edit`）；首页空态建议扩充为 6 条并支持「换一批」轮转。

### 性能

- 顶栏/底栏/状态栏的上下文数据改为切片订阅，账本无关字段变化不再触发重渲；后台任务查询改为事件驱动（新增 task.started 事件即时刷新徽标），轮询收敛为活跃 5s / 空闲 30s；成本报表表格分页后 DOM 规模封顶，不再随会话数膨胀。
- 内存驻留收紧：成本报表聚合缓存改为 LRU 封顶（8 份，此前 from/to 自由区间组合可无限增长）；前端查询缓存 GC 由 5 分钟收紧到 2 分钟，会话详情/上下文视图等大 payload 切走后更快释放。

### 修复

- **快照扫描改用 core 有界原语并统一路径策略**：git-shadow 检查点创建时的工作区扫描改走 core 的 `index.scan`（C 侧有界递归，排除在原生层完成），不再由 Node 直接遍历工作区——扫描与文件工具共用同一路径策略，会话 deny 路径（默认含 `.env`、`.owc/hooks.json`、`.owc/mcp.json`）不再被复制进影子仓库，恢复检查点时这些路径同样受到保护（`git clean` 不会删除快照未捕获的 deny 文件）；会话「上下文排除」配置（contextExcludes）现在同时作用于快照，与 repo map / 索引同一份用户配置。

## [1.6.7] - 2026-08-11

### 界面与体验

- 上下文压缩全程有反馈：手动压缩（`/compact`、Context 面板按钮）与 85% 水位强制压缩开始时即提示「正在压缩上下文…」（档案库 / 概览 / 工具调用模式与是否强制均标注）；`/compact` 没有可压缩区段时提示具体原因（此前完全静默）；压缩请求进行中忽略输入框的重复提交，避免二次压缩或与 agent 运行并发写账本。

### 修复

- **compact-vault（上下文档案库）扩展不生效**：生产装配遗漏——档案库压缩服务未注入 HTTP 层，手动 `/compact`（斜杠命令与面板按钮）始终回落默认概览压缩；85% 水位强制自动压缩此前也永远走概览压缩（覆盖档案库索引、后续消息不再归档），现与手动压缩统一走档案库路径；仅启用档案库（无压缩器）时 `/compact` 斜杠命令误报 503 的问题一并修复。
- **沙盒内找不到 node / npm（node 经 nvm / fnm 安装时）**：沙盒只挂载系统树与会话工作区，宿主 PATH 继承了但工具链目录不可见，表现为 `npm: command not found`。现在只读挂载与 Node 环境选择绑定——`global` 解析宿主 PATH 上实际生效的 node/npm 工具链根目录（跟随软链）；`nvm` 挂载 `$NVM_DIR`（nvm.sh 与全部版本）；`fnm` 挂载 fnm 安装目录；`project` 不变（`node_modules/.bin` 本就在工作区内）。挂载只读且对文件工具不可见，Node 环境切换后下次工具调用自动按新选择重配；同时修复 filtered 网络档覆盖只读挂载列表、导致 git 凭据与工具链挂载丢失的问题。

## [1.6.6] - 2026-08-11

### 界面与体验

- **env-sim 环境模拟预设更新**：`kimi-code` 按官方开源仓库（kimi-cli）重写——身份行与官方一致，语言跟随、提示词与工具使用、编码准则、上下文管理等小节全面对齐，`/init` 提示词取自官方 init 命令模板；`zcode` 按逆向分析修正——身份行、安全边界与 Harness 规则、记忆 / 动态行为 / 上下文管理 / 会话引导小节重写，工具面补齐 TodoWrite / Agent / Task / Skill / WebSearch / WebFetch / AskUserQuestion / TaskOutput / TaskStop / CronCreate 等；`codex` 补充 Plan tool 与 Presenting your work 小节，`apply_patch` 改用 Codex 参数形态，移除 list_files / search 别名并隐藏 glob / grep（对齐真实 Codex 无独立文件搜索工具、搜索走 shell），新增 request_user_input。

### 修复

- env-sim `zcode` 预设的 `Task` 工具实际不可见：同一内置工具（spawn_task）注册 `Agent` 与 `Task` 两个别名时，第二个别名在工具清单构建中被静默丢弃，模型调用 `Task` 报未知工具；别名引擎改为支持同源多别名（首个别名原位重命名、其余克隆追加），两个名称均可正常下发与执行。
- env-sim 预设三处工具描述与实现不符：`kimi-code` 的 TodoList 声称可省略参数读取当前清单（内置实现缺参会报错，描述已修正并补必填）；Agent 描述引用不存在的子代理类型 `coder`（显式选择会报 Unknown sub-agent，改为 explore / general）；Read 声称支持负数行偏移从文件末尾读取（底层不支持，描述已移除该承诺）。

## [1.6.5] - 2026-08-11

### 性能与内存

- **agent 主循环热路径瘦身**：每轮上下文账本的内存分配降低约 92%（轮内共享账本句柄，全量克隆 6→1、落盘 2→1）；上下文驱逐事件不再向所有客户端广播含文件摘录的完整条目列表，长会话流式期间的事件带宽与内存占用显著下降。
- **chat 模式消息缓存**：发送消息、翻页、分支等操作不再每次全量读取解析会话文件（含内嵌图片的会话文件可达数十 MB），命中缓存后近乎零开销。
- **大仓库索引查询提速约 2 倍**：10 万文件规模下符号/文件模糊查询 p95 从 35-44ms 降至 18-22ms（@ 引用补全、快捷打开、code_search 更跟手）；会话列表打开大量会话时不再重复全量扫描消息文件。
- **前端渲染**：输入框每次击键不再触发整页重渲染；长会话流式输出期间历史消息与图片不再逐帧重建，滚动与输入更顺滑。
- **首屏与安装包体积**：聊天模式 / 工作台 / 分享页按需加载，首屏脚本从 542KB 降至 475KB；数学公式字体只保留 woff2 格式，分发包减小约 700KB。

### 修复

- chat 模式输入框在中文输入法组词过程中按 Enter 确认候选会误把消息发出去。

## [1.6.4] - 2026-08-10

### 新增功能

- **模型服务商预设**：添加模型服务商表单顶部新增预设下拉，内置 12 个知名供应商（OpenAI、Anthropic、OpenRouter、DeepSeek、Moonshot (Kimi)、Kimi Coding Plan、智谱 GLM、GLM Coding Plan、阿里云百炼、腾讯云、百度千帆、Ollama），选中后自动填充服务商名称、接口类型与 Base URL（Kimi / GLM Coding Plan 为订阅制编程套餐专用端点，须使用套餐独立 API Key），用户只需填入 API Key 即可保存使用。预设仅出现在添加模式，编辑既有服务商不受影响。

### 界面与体验

- 手动压缩上下文时（压缩工具调用 / 概览压缩），按钮即时显示「压缩中…」并禁用两个压缩按钮防止重复触发，压缩完成或失败后恢复；此前压缩期间仅按钮置灰、无任何进行中反馈。

### 修复

- OpenAI 兼容 / Anthropic 接口在会话历史含孤儿工具结果（`!` 快捷命令输出、中断未落盘的结果、压缩边界残留）时整轮 400（`tool_call_id is not found` / `unexpected tool_use_id`）：工具调用与结果现在强制配对——中断缺失的结果补占位、无对应调用的游离结果丢弃、重复调用 id 去重。
- `/clear` 清空上下文后，存在过分支 / 重新生成的会话后续所有消息（含图片）都进不了模型视图（模型自称「没有收到用户消息」）：清空边界改用活动路径长度计算，此前越界的边界会把之后的新消息一并清出。已受影响的会话升级后再执行一次 `/clear` 即可恢复。
- `git_commit` 工具在沙盒会话中报 `could not read log file`：提交信息文件从数据目录移到工作区 `.git/` 内（沙盒只挂载工作区，数据目录沙盒内不可读），不进 git status、无残留。
- Linux 沙盒（bubblewrap / Landlock）内 `git push` / `gh` 取不到宿主凭据、挂起交互提示表现为卡死：宿主 `~/.gitconfig`、`~/.git-credentials`、`~/.config/git`、`~/.config/gh`、`~/.ssh` 中实际存在的项以只读挂载进沙盒；仅沙盒内进程可读，文件工具不可见。

## [1.6.3] - 2026-08-10

### 界面与体验

- 新建会话对话框新增**目录浏览选择**：工作目录输入框旁加「浏览…」按钮，点击弹出目录浏览器浮层，支持面包屑导航（可跳回任意层级）、目录列表（文件灰显仅作定位参考、符号链接标记但不跟随），选定后回填路径。
- 目录浏览范围受**可信根**限制：默认用户家目录，可通过 `server-settings.json` 的 `browseRoots` 字段或环境变量 `OWC_BROWSE_ROOTS` 配置（热生效，每行/分隔符一个绝对路径，最多 16 个）；服务端严格校验路径不越界，手动输入仅校验存在性。

## [1.6.2] - 2026-08-10

### 界面与体验

- 模型定价页面新增**条目编辑**：表格每行新增「编辑」按钮，点击后该条目数据回填到表单（价格自动从 micro-units 转回每百万 tokens 单价），修改后保存即更新。添加与编辑共用统一表单，标题与按钮文案随模式切换；编辑/添加进行中禁用其余行的操作按钮以防误触。
- 模型定价页面新增**模型选择器**：provider 与 model 输入框绑定 `<datalist>` 自动补全，选项来自模型目录（`/api/models`）；model 列表按已选 provider 过滤。仍可自由输入目录外的模型，补全仅为建议。
- 重构定价条目校验逻辑为共享 `parseFormPrices()`，添加与编辑路径复用同一套校验与 micro-units 转换。

## [1.6.1] - 2026-08-09

### 界面与体验

- Chat 模式界面对齐 ChatGPT：空态首页居中问候 + 居中输入框 + 建议行（生成图片 / 撰写或编辑 / 搜索网页，点击注入引导文本并聚焦），首页直发自动建会话；用户消息右对齐气泡、助手消息通栏平铺；复制 / 重新生成改图标键（悬停显现，复制带勾选反馈）；工具调用与结果按 id 配对为可折叠卡片（默认收起，失败标红）；运行中新增「思考中」三点动画与工具活动提示。
- Chat 侧栏：会话按 今天 / 昨天 / 过去 7 天 / 更早 分组；三点菜单悬停显现；「工作台」入口移至侧栏底部（侧栏折叠时主区头部保留图标键）。
- 工作台「聊天」入口从右下角浮动按钮移入活动栏底部（帮助 / 通知 / 设置之上），移动端导航菜单同步。

### 修复

- 手动「立即检查」更新在更新检查开关关闭时不生效（`updateCheckEnabled` 默认关，手动检查被周期开关误伤）。
- Chat 模式：收起侧栏后残留 260px 空列；发送消息后自己的问题要等回复结束才显示；运行中无输出期间（工具循环 / 模型思考）界面无任何反馈。

## [1.6.0] - 2026-08-09

### 新增功能

- **Chat 模式**：ChatGPT 风格的纯对话模式，与编码工作台并存（默认关闭，设置 → 通用中开启）。可折叠会话栏 + 居中消息流 + 底部输入框；独立会话存储，支持会话树（分支 / fork / 回溯 / 重新生成）；助手预设把系统提示词、模型覆盖、生成参数（temperature/topP/maxTokens/推理档）、预置消息与工具清单打包成可一键切换的角色；只读分享——生成短链公开页，可设访问密码，随时撤销。
- **Chat 工具扩展**（默认全关，逐个开启）：time / calculate、web_search / web_fetch、image_gen / vision、python / read_file / write_file / show 共 10 个工具按 4 类分组。Python 在独立沙盒执行：uv 管理的环境预装 numpy/pandas/matplotlib/sympy/scipy/Pillow（不可额外装包），Linux 用 bubblewrap 全隔离（禁网），Windows 经 Job Object 进程树约束（无网络/文件系统隔离，界面如实标注）；matplotlib 图直接内联回对话。
- **媒体能力**：image_gen 走 OpenAI 兼容图像接口（可选画面比例），vision 可分析对话中的图片、会话文件或网页图片（可选推理档）；两者使用的能力模型在 chat 设置中按模型能力声明挑选，主模型本身能看图/出图时对应工具开关自动隐藏。输入框支持粘贴/选择图片上传（小图内嵌、大图落盘引用）。
- **搜索/抓取服务商扩充**：新增 Bing、SearXNG、Exa、LinkUp、Bocha、Firecrawl，chat 与编码工作台共用同一套配置，改动热生效。

### 界面与体验

- Chat 模式局域网内免令牌直接对话（`chat.json` 的 `lanUnauthenticated: false` 可关闭）；改配置、进工作台始终需要令牌。

### 破坏性变更

- 模型目录移除 `maxOutput` 字段：上下文可用预算不再预留输出缓冲（水位百分比本身已留余量）。旧目录文件中的该字段读取时静默忽略、保存时自动剔除；需要限制输出长度时，用服务商的**自定义请求体**（如 `{"max_tokens": 8192}`）下发。

## [1.5.0] - 2026-08-08

### 新增功能

- compact-vault 官方扩展（默认关）：启用后 `/compact` 切换为档案库式压缩——完整上下文归档到会话 `compact/` 目录（内容全保留），快速模型整理生成目录式索引注入主模型；主模型可按 key 经 `recall_memory` 工具召回对应片段。归档分块大小、保留尾部消息数、召回上限均可在扩展配置中调整。
- 扩展配置从 JSON 编辑全面升级为类型化表单：枚举下拉、整数（min/max/step）、布尔开关、嵌套分组与「键=值」字典编辑，每个字段带说明文字；英文界面字段文案同步翻译。第三方扩展在 manifest 声明 `configSchema` 即可获得同样表单（子集说明见开发指南「写扩展」一节）。

### 界面与体验

- WebUI 全量重写：自研 store（useSyncExternalStore）+ 集中式 WS 事件路由替代逐组件订阅；命令体系（命令面板 / 快捷键 / 托盘菜单）合一为注册表；设置对话框零 props 化、各分区自取数据；样式按域拆分十一份样式表。
- 聊天长列表改为 `content-visibility` 免虚拟化渲染 + rAF 流式合批，滚动系统重写——修复上滚查看历史时闪白屏或被拽回底部的问题，超长会话滚动与跟底更稳。
- 修复移动端会话底部空白条、消息卡片视觉重叠；修复窄屏下底部面板与聊天区文字叠印。
- 设置页窄屏适配：外观强调色等横向排布自动换行，模型目录 / 服务商 / 定价等宽表格在面板内横向滑动，不再右侧截断。
- 无可配置项的扩展（如评测 Harness）不再显示无意义的 JSON 编辑区。

### 修复

- ask_user 交互在 run abort 竞态下永久挂起：中断与超时现在能正确回收挂起的提问，agent 不再卡在等待回答状态。

### 文档

- FAQ 增加分组目录（65 条问答全量锚点链接），与 usage.md 目录样式一致。

## [1.4.0] - 2026-08-06

### 新增功能

- Linux 沙盒默认后端切换为 bubblewrap（mount/net namespace 隔离），无 bwrap 环境自动回落 Landlock 并如实上报 `partial` 与原因；`sandbox.mode` 可显式强制 `landlock` / `bubblewrap`（POSIX 限定）。
- Windows 新增 `filtered` 网络档：业务进程无网络 capability，经沙盒内 sidecar 代理出网；域名 deny 清单（`sandboxProxyDenyList`）保存即热生效。
- 会话级 Python 环境（global / uv-workspace / uv-config）与 Node 环境（global / project / fnm / nvm）：解释器与版本管理器可用性懒检测，bash 工具自动注入激活片段，会话头部可随时切换，设置 → 服务信息可配全局默认。
- 会话级备选模型链（fallback，最多 3 个）：主模型遇可恢复错误（限流 / 过载 / 超时 / 流中断）重试耗尽后自动切换备选继续本轮；401/400 等不可恢复错误不切换；子代理不继承。CLI 对应 `--fallback-models`。
- 工具限制与只读模式：新建会话可配工具白名单 / 黑名单；CLI `owc run --tools` / `--exclude-tools` / `--read-only`。
- 离线模式（设置 → 通用，`OWC_OFFLINE`，热生效）：关闭 server 自身周期性出站（更新检测、远程目录/定价同步、汇率刷新）；模型 API、联网工具、MCP 不受影响。
- bash 工具注入会话元数据环境变量：`OWC_SESSION_ID` / `OWC_WORKSPACE` / `OWC_SANDBOX_MODE` / `OWC_AGENT_MODE`。

### 界面与体验

- 会话头部统一重排：会话环境（沙盒 / 终端 / 快照 / Python / Node）改为图标化选择器，信息行单行紧凑排布，窄屏与移动端布局同步适配。
- 模型目录表格：窄屏可横向滑动；删除「来源」列；能力/思考/力度合并为单列，思考按「仅开关 / 强度调节（档位）/ 自适应」描述；操作列前置、删除改垃圾桶图标；双击进入编辑自动滚动到表单。

### 修复

- 模型链路与运行时专项审计（两批 20+ 项）：compactor 分叉会话索引错位、provider 错误体截断与 SSE 8MiB 上限、限流器预占并发、CJK token 加权、后台任务 TTL 驱逐、hook 内置名冲突、core 协商失败可重试、pty 回放时序等。
- core：grep / 搜索文本截断回退到 UTF-8 字符边界，不再截出半个多字节序列；JSON 解析拒绝重复键对象（-32700 parse error），不再静默保留首个值。
- TOTP 登录锁定到期后失败计数不清零（攻击者无法每轮锁定换满 5 次尝试）；MCP HTTP/SSE 响应体 8MiB 上限与非 JSON 明确报错；MCP 连接被空闲回收时给可重试的友好错误；task_output 阻塞轮询挂 abort 即时唤醒。

### CI

- 全部工作流 `npm ci --ignore-scripts`；新增每周依赖审计（audit.yml，`--audit-level=high`）。
- server 测试文件按模块合并精简 149 → 117。

### 文档

- README 中英双语重写（hero + badges、一行式特性要点、最短快速开始）。
- help 使用帮助 / FAQ / 开发指南全部重写并逐条对照代码核实（usage 补 Python/Node 环境、离线模式、备选模型、工具限制等新功能；FAQ 新增 5 条；开发指南修正 workflow 数量、探测链入口等过时内容）。
- packaging README 双语对齐：英文版从摘要补齐为完整内容，install.sh 全选项表逐行对照脚本。

## [1.3.8] - 2026-08-04

### 修复

- 思维链回传摆放修正：reasoning item 改为**每个 function_call 前各放一条**——DeepSeek 思维模式要求每个工具调用都有紧邻的完整思维链，function_call_output 会打断关联链，1.3.7 只在 assistant 消息前放一条，多工具调用轮仍必 400「The `reasoning_text` in the thinking mode must be passed back to the API」（摆放规则经真实端点探针逐项验证）。
- 思维链回传被能力声明关闭且历史含同源 thinking 块时，server 日志留一行提示（此前该配置下 DeepSeek 必 400 但无任何可诊断线索）。

### 文档

- 出站代理补充：systemd 服务不继承登录 shell 的代理环境变量（env 模式等于直连，更新检测失败最常见原因）；仅支持 http/https 代理（socks5 拒绝）；低于 1.2.0 无代理支持时的自举更新方法。

## [1.3.7] - 2026-08-04

### 修复

- OpenAI Responses 接口遵循模型目录「思维链回传」设置：开启时历史同源 thinking 块以 reasoning item（`reasoning_text` 明文）回传——DeepSeek 思维模式（如 deepseek-v4-flash）强制要求回传，此前第二轮起必现 400「The `reasoning_text` in the thinking mode must be passed back to the API」；关闭或 OpenAI 官方端点（声明不回传）行为不变。

## [1.3.6] - 2026-08-04

### 修复

- agent bash 持久 shell 不再被分页器挂死：pty 是 TTY，`git log`/`gh` 等会启动 less 等待交互导致命令挂到超时（典型表现：工具调用几十秒无返回）。三种 shell（bash/pwsh/cmd）启动时统一置 `PAGER=cat`、`GIT_PAGER=cat`；人类真终端不受影响。
- 持久 shell 输出清洗对齐 pi：剥离控制字符与 Unicode Format 字符（防二进制垃圾进入上下文），`\r` 统一归一（进度条覆写帧直接拼接，不再残留回车控制符）。

## [1.3.5] - 2026-08-04

### 界面与体验

- 通知中心与快捷键速查并入设置：活动栏铃铛与 `Shift+?`/`/help` 现在打开设置的「通知」/「快捷键」页签，不再使用独立弹层；通知页签进入即全部已读（角标清零），列表交互不变。
- 默认端口统一为 **3210**（launcher 脚本、安装器默认值、`owc run` 默认服务地址、Vite 开发代理此前为 3000，与 server 兜底 3210 不一致）；`OWC_PORT` 覆盖方式不变。

### 新增功能

- 联网搜索模式可选：设置 → 联网服务新增「联网搜索模式」，`local`（默认）保持本地 `web_search` 工具经联网服务商执行；`model-api` 由模型服务商在服务端执行搜索（仅 OpenAI Responses 接口生效，如 DeepSeek 的官方搜索工具；此时本地 `web_search` 不再注入），搜索过程以实时活动形式展示。亦可用 `OWC_WEB_SEARCH_MODE` 配置。

## [1.3.0] - 2026-08-04

界面设计语言统一专项：引入可复用交互基元（弹层、确认框、徽标、输入框、折叠行、空态/错误态），全面 token 化（字号、圆角、阴影、遮罩、diff 色、z-index），并修复一批界面瑕疵与可靠性问题。

### 新增功能

- 初步添加linux版对arm和龙芯的适配

### 界面与体验

- 新增设计基元：`Overlay` 弹层组件（Esc/背板关闭、焦点循环与归还）统一命令面板、Quick Open、快捷键速查、通知中心、代码视图五个弹层；`ConfirmDialog` + `useConfirmDialog` 取代全部原生 `window.confirm`；`.pill` 徽标、`.input` 输入框、`.collapse-row` 折叠行、`.composer-popup` 建议弹层、`.muted-empty` 空态、`.panel-error` 行内错误（带 `role="alert"`）六套样式基类收敛全站重复实现。
- 视觉语言 token 化：字号半点值归入整数阶梯（新增 `--text-2xs`）、`font-weight` 统一 600、圆角收敛为 `--radius-s/--radius/--radius-l/--radius-xl` 四档、弹层阴影 `--shadow-lg` 与遮罩 `--backdrop` 按主题定义、diff 颜色（`--diff-add/del-bg/text`）亮暗分主题、z-index 归为 11 档分层变量、内容宽度 `--content-max`。
- 可访问性：键盘可见焦点补齐五处缺口（模式下拉、弹层输入、会话内搜索、工作区区域、开关控件）；次级文字 `--text-3` 两主题对比度提升至 WCAG AA 档；Unicode 字符图标（✓✗●○■ 等）全部迁入描边 SVG 图标组件，EmptyState 步骤序号改 CSS 计数器。
- 修复：快捷键 Ctrl+P 与浏览器默认冲突（`defaultPrevented` 检查）、触屏设备 hover 不可达的操作按钮兜底、通知/Toast 错误态样式、徽标在窄屏的截断、自定义强调色非法值残留（回落 graphite）、on-accent 文字色改 WCAG 对比度计算。

### 服务端修复

- 快照后端支持显式 pin zfs（此前仅 auto 探测链支持）；`defaultEffort` 存储前校验枚举，非法值（如环境变量直写）不再带进运行时。
- 中断补写失败落 stderr 留痕（不再静默，provider 400 可诊断）；OpenAI Responses 接口同一 call_id 重复的 function_call 只内联一次（避免被 API 拒绝）。

### CI 与打包

- loongarch64 交叉构建产物强制校验目标架构 ELF（防 toolchain 静默回落主机编译器）；bundled Node 哈希校验左锚加固；手动下载示例改 `<arch>` 占位。

## [1.2.0] - 2026-08-03

Linux 体验与功能专项：快照新增 overlayfs 后端（原语下沉 core C 层）、出站代理设置、安装器 systemd 更新/重装判定、沙盒能力误报修正与界面平台适配。

### 快照

- 新增 overlayfs 快照后端（Linux）：core 新增 `overlay.mount` / `overlay.checkpoint` / `overlay.restore` / `overlay.unmount` 原语（root 走内核 mount，rootless 走 fuse-overlayfs，检查点 reflink 复制优先），`core.ping` 上报 `features.overlay`。探测链变为 btrfs → zfs → overlayfs → git-shadow；ext4 用户不再只有线性成本的 git shadow。会话在 merged 视图中工作、源目录只读，改动在文件面板确认后手动同步回源（复用托管工作区同一套机制）；有运行中任务时回滚返回可读错误。

### 网络

- 新增出站代理设置：关闭 / 跟随环境变量（`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`）/ 自定义三模式，自定义支持 HTTP、HTTPS 代理与例外列表（后缀/精确/通配匹配，回环默认绕过）。作用于模型 API、联网搜索/抓取、更新检测与在线更新；界面保存热生效，代理凭据脱敏不出服务端。亦可用 `OWC_PROXY_*` 环境变量配置。

### 安装与更新（Linux）

- 安装器解析既有 systemd unit 的启动路径：同路径判定为更新（保留服务启用状态与启动器变量，一次确认），不同路径提示「切换服务 / 仅装文件 / 中止」，防止双安装抢端口；未检测到可用的 systemd 时不再询问写服务。
- 重跑 install.sh 保留启动器中已设置的端口、数据目录、监听地址与 pin 的系统 Node（命令行显式参数仍最优先）。
- 在线更新修复重启竞态：`Restart=on-failure` 下 clean exit 不拉起、`try-restart` 对已停止服务无效，此前更新后服务可能停在停止状态；同时支持系统级 unit 自动重启。`--use-system-node` 安装更新不再重复复制约 100MB 的 Node 运行时。
- 安装结束检测 `<prefix>/bin` 是否在 PATH 并给出 export 指引；新写 systemd unit 增加加固指令（`NoNewPrivileges` 等）；卸载提示 `loginctl disable-linger`。

### 沙盒与界面平台适配

- 修复 Linux 沙盒能力误报为「兼容模式（Job Object，无文件系统隔离）」——实际为 Landlock，界面与 capability 上报现已一致；界面按平台出文案：Linux 显示 Landlock 语义、隐藏 AppContainer / Windows Sandbox / Bind Link 选项与提示，shell 选择器隐藏 CMD / PowerShell。
- Landlock 强制模式新增 `/tmp`、`/dev` 读写与 `/proc`、`/sys` 只读豁免：沙盒内 mktemp、编译器中间文件、测试框架不再批量 EACCES。
- exec 的内存 / 进程数限制在 Linux 经 setrlimit 落地（此前被静默忽略）；`fs.stat` 修改时间在 Linux 提供毫秒精度。

### 安全与其他

- 数据目录 0700，服务商配置（明文 API Key）、设置文件、会话转录等敏感文件 0600（POSIX 新写入生效）；core stderr 归档 `<数据目录>/logs/core.log`（5MB 轮转，保留一代）。
- 优雅退出加固：第二次 Ctrl+C 立即强制退出、shutdown 5 秒超时兜底、POSIX 接入 SIGHUP；默认 corePath 按平台区分（修复 Linux 手动启动默认指向 `.exe`）。

## [1.1.1] - 2026-08-02

设置界面重组与提示词配置扩展：联网服务与模型选择独立成页，提示词支持全局/项目两级与更多配置面；移动端密度进一步优化。

### 界面与体验

- 移动端密度优化：零计数芯片（含「定时」）整行隐藏、会话信息条单行紧凑（过长省略号收缩）、Composer 控制行收档（长模型名省略号）、消息区侧距与 Markdown 表格降档；修复空输入框常显滚动条轨道的问题。
- 设置页签拆分：新增「模型选择」（会话默认 + 四档角色 + 快速模型）与「联网服务」（联网服务商与 search/fetch 当前配置）两个独立页签，「模型目录」保留模型服务商与目录同步。

### 提示词

- 提示词设置升级为「全局 / 当前项目」两级作用域，并新增两个配置面：**身份行**与**子代理附加指令**（连同基线覆盖、追加指令共四面）。项目级逐面覆盖全局，优先级 env-sim persona > 项目 > 全局 > 内置，保存即热生效；子代理附加指令对 explore/general/自定义子代理统一生效。

### 变更与修复

- 移除「快速模型最大输出上限」设置项：输出上限改由各任务按需指定（压缩 2048、翻译 4096、审核 256 等），不再受全局钳制；残留的用户覆盖值自动清理。
- 修复扩展私有存储在 Linux 不拒绝 `C:/` 形态路径的跨平台校验漏洞。
- 修复 core `pty.input` 在 ptyId 未找到分支的 3 字节内存泄漏（CI ASan 任务检出）。

## [1.1.0] - 2026-08-02

多模型角色与工程化专项：新增四档模型角色与会话默认模型，子代理可按任务下发到不同模型执行；SCM 与文件预览大幅增强；第三方扩展 API 面向官方扩展能力看齐；修复快照回退后无法继续等一批问题。

### 模型与服务商

- 多模型四档角色：极致（高智能）/ 平衡 / 快速 / 廉价，在「设置 → 模型选择」分别指派到任意已启用服务商的模型。`spawn_task`/`spawn_swarm` 子代理可按任务用 `role` 参数选择角色下发；自定义子代理 frontmatter 新增 `role:` 与 `provider:` 声明；用量与成本按实际生效的服务商与模型归属。
- 新增「会话默认模型」设置项：新会话默认模型不再固定取第一个服务商的第一个模型。
- 设置「模型接入」重组为「模型选择」（会话默认 + 四档角色，快速模型设置并入）与「模型目录与同步」两组。

### SCM 与文件预览

- SCM 面板支持行内 stage / unstage / discard（删除未跟踪文件需二次确认），新增提交历史区与 worktree 一键合回（冲突结构化展示）。
- agent 写文件或编辑器保存后 SCM 面板自动刷新，不再过期。
- 文件预览：超过 2000 行可「加载更多」分页续读；图片直接预览（png/jpg/gif/webp/svg/ico/bmp）；Markdown 渲染/源码双态；一键在编辑器中打开；未跟踪文件点开显示内容而非空 diff。

### 扩展

- 第三方扩展 API 面向官方扩展能力看齐：私有存储（extensions-data，单文件 1 MiB、总量 50 MiB）、REST 路由注册（`/api/ext/<id>/*`，`http:route` 权限）、模型调用通道（`model:fast` 权限）、提示词与工具塑形权限（`prompt:shape` / `tools:shaping`，不再官方独占）、会话级扩展状态（extensionState）。附 `examples/extensions/demo` 示例扩展与重写后的扩展开发文档。

### 性能与修复

- agent 的 glob/grep 工具切换到 core 四线程并行搜索 job：大仓库搜索提速且不再阻塞 core 主循环；老 core 按能力协商自动回退，工具行为不变。
- 修复快照回退后无法继续：回退进行中发消息返回 409（不再静默进队列）、回退完成后回收持久 shell、openai 系 SSE 流新增 idle 超时（默认 300 秒，仅 data 事件续命，半开连接可重试恢复；`OWC_PROVIDER_STREAM_IDLE_MS` 可调，0 关闭）。
- 修复索引重建对真实 core 必败（job.output 参数越界且输出未做 base64 解码），诊断与 SCM 的同类输出解码问题一并修复，并补充真实 core 端到端测试守住该链路。
- core 新增 `fs.readBase64`（20 MiB 上限，root-bound），为图片预览供数。
- 新增 10 万文件级索引基准，接入发布性能门禁（10 万文件/21 万符号下查询 p95 约 41ms）。

### 界面与其他

- 移动端：抽屉遮罩、紧凑顶栏、状态栏并入底部面板标签条、Popover 视口自适应、iOS 安全区适配。
- 新增 `agentMaxTurns` 设置项（1–1000，热生效，可用 `OWC_AGENT_MAX_TURNS` 覆盖）。
- 工程化：server/web 接入 ESLint 并纳入 CI 强制、依赖审计与测试覆盖率上传（非阻断）、Dependabot 周更、core 增加 clang-tidy 与 Linux ASan CI 任务、`.gitattributes` 固化换行符规则。

## [1.0.1] - 2026-08-01

安装与局域网访问体验专项：局域网访问从「手工配置三个环境变量」收敛为「改一个监听地址」，Linux 安装器补齐 root/systemd/防火墙/卸载全链路。

### 安装与局域网访问

- 非回环监听开箱可用：未显式配置时访问令牌由服务端首次启动自动生成并持久化（`<数据目录>/access-token`，0600），启动后控制台打印带令牌的一键访问链接；`OWC_ACCESS_TOKEN`（≥32 字符）仍可显式覆盖。
- 浏览器来源校验缺省同源自动放行（与访问地址同源的 origin 直接放行），不再强制手工配置 `OWC_ALLOWED_ORIGINS`；显式设置时维持严格列表。
- 设置 → 远程访问新增「访问链接」卡片：令牌 masked 展示、链接逐条复制、首条链接二维码（手机扫码即登录）；自动生成的令牌可一键重新生成，旧链接与已登录设备立即失效。
- Linux 安装器：root 系统级安装（默认 `/usr/local` + `/var/lib/openwebcode`，`--system` 显式声明）；`--with-systemd` 按 root/用户分层写 unit；`--enable-service` 立即启用并启动服务；`--lan` 一键开启局域网访问；`--open-firewall` 自动放行防火墙端口（firewalld/ufw）；局域网安装结束时直接打印访问链接。
- Linux 卸载脚本：安装时落盘 `<prefix>/bin/owc-uninstall`（发行包同附 `uninstall.sh`），停止并移除 systemd 服务、删除运行时与启动器；数据目录默认保留，`--purge-data` 一并删除，`--remove-firewall` 移除防火墙规则。
- Windows MSI 完成页新增默认勾选的「Launch OpenWebCode」：安装结束即启动服务并打开浏览器。

### 修复

- 设置对话框搜索框：通用对话框输入规则覆盖了搜索框内边距，导致搜索图标与占位文字重叠；恢复图标左侧 28px 让位。

## [1.0.0] - 2026-08-01

首个公测版本。本节为完整项目发版日志，按主题汇总 0.1.0 首个公开版本以来的全部能力；逐版本明细保留在下方各节。

### 核心能力（Agent 与会话）

- 浏览器打开即用的 AI 编码工作台：三层架构（React WebUI ─ Node 服务层 ─ C 执行器 core），Windows/Linux 原生支持，自带沙盒隔离、快照回滚与上下文管理。
- 完整 Agent 工具链：文件读写/编辑、bash、glob/grep、任务清单、长期记忆、文件引用、Shell 快捷命令、网络抓取与可插拔搜索。
- 会话树导航：任意用户消息可分叉、编辑后重发、对 assistant 回复重新生成；会话从线性历史升级为树。
- 消息记录父消息/运行/轮次归属并可在时间线查看；持久化运行队列支持查看、重排、取消与安全插队。
- `ask_user` 结构化提问：agent 运行中发起带选项的提问（单选/多选/自定义输入），回答持久化并注入后续轮次。
- 三种 agent 模式：code（默认）/plan（结构化批准流：批准/编辑后批准/拒绝三分支）/goal（主模型自评未达成自动续跑，最多 10 次）。
- 四级权限档：逐次确认 / 接受编辑 / 模型审核（review，低风险自动放行留审计、高风险转人工）/ 完全自主；权限与沙盒正交。
- 子代理体系：`spawn_task` 单任务与 `spawn_swarm` 并行集群（2-16 项、并发上限 4、逐项指定 agent）、explore 只读与 general 通用两类内置类型、实时卡片与标签页转录、共享讨论板、WebUI 手动启动。
- cron 定时任务（会话内 5 字段，持久化并注入 follow-up 队列）；Hooks 全事件与桌面通知；agent bash 持久 shell（cd/env 跨调用保持）。
- Skills、MCP（stdio + Streamable HTTP）、Hooks、自定义子代理、自定义斜杠命令与独立 Extension Host；官方扩展：PDF to Image、env-sim 环境模拟、owc-eval 评测。
- `owc run` 非交互 CLI（--json 出 NDJSON，面向 CI），中英双语帮助与版本输出。

### 上下文工程

- 上下文账本与窗口管理、两种压缩策略、选择性 pin/排除、分段 token 成本归因、Provider prompt-cache 断点。
- 工具结果滚动驱逐：lag 按轮计（默认 2）、当轮保护、豁免下限（小结果与短文件始终保留）、read_file 头 50 + 尾 50 行摘录降级、「默认节省」占位符与「超级节省」双模式，阈值会话级热调。
- 上下文窗口可视化：占用表、分段归因条、缓存命中胶囊与水位提示（建议压缩/强制压缩）。

### 模型与服务商

- 多配置服务商注册表：Anthropic Messages / OpenAI Chat Completions / OpenAI Responses 三种接口；多配置联网服务商（Jina / Brave / Tavily / Custom，Search 与 Fetch 分能力声明）。
- 模型目录：远程同步、持久化与手动编辑；能力声明覆盖思考/力度/文本图片视频输入/图片输出/工具/reasoningContent，逐模型覆盖；未声明模型默认上下文 256k，deepseek 前缀 1M。
- 思维链保留回传（reasoning_content）、服务商自定义请求体（extraBody）、输出长度默认不封顶；快速模型复用服务商配置并可独立设置思考与上限；Provider 并发控制（FIFO 排队）。

### 界面与体验

- 五区工作台（活动栏/侧栏/主区/底部面板/状态栏）、命令面板、Quick Open、统一快捷键注册表与通知中心。
- Monaco 编辑器与统一 diff：逐 hunk 接受/拒绝、保存快捷键、SHA-256 条件写（并发修改返回 409）。
- 诊断闭环 `test_runner`（Vitest/Jest、pytest、Go test、.NET test）与 Problems 面板；Git 集成（status/diff/commit、worktree）与 SCM 面板；代码库索引（core index.scan、九语言符号提取、code_search、repo_map）。
- 思考/正文/工具调用按真实顺序交织渲染，相邻工具调用合并折叠组，流式正文平滑追加；对话轮次深浅成组、层级递进，亮暗主题自适应。
- 会话管理：重命名/置顶/分页加载/导入导出（HTML/JSONL/Markdown）；首次引导三步上手、服务商测试连接、设置搜索与深链。
- 高频操作：输入历史召回、Esc 中断、代码块悬停复制、断连横幅、草稿按会话持久化、对话内搜索、Ctrl+P 快速切换模型。
- 真终端面板（core PTY：打开/输入/缩放/关闭与输出/退出通知）；Bind Link 目录绑定（Windows 11 24H2+，新建会话可视化编辑器，沙盒面板展示生效绑定）。
- 英文界面与中英双语文档（首次访问按浏览器语言选择）；移动端单列响应式与 PWA 安装。

### 安全与沙盒

- 沙盒后端：Windows AppContainer / Windows Sandbox（一会话一 VM）/ Job Object（1.0 起为 Windows 默认）/ Linux Landlock；能力状态如实上报（enforced/partial/advisory）。
- 路径策略 deny > write > read 固定优先级，文件原语 root-bound + no-follow/reparse 防护；deny 变形路径绕过、`.owc` 可信来源、会话导入清洗等安全复核结论均已固化。
- 非回环监听强制 ≥32 字符访问令牌 + 合法 origin 白名单；TOTP 全局登录（票据滑动 12h、失败锁定）；WS 握手三重校验；loopback Host 校验封 DNS rebinding 入口。
- 出站网络统一收口 Node：超时/重试/大小上限/SSRF 防护（手动重定向逐跳复验 + DNS 解析逐 IP 复验）/UA 注入/脱敏；MCP 子进程环境白名单；WebUI CSP 与 nosniff 响应头。
- 权限链加固：bash 前缀规则词边界匹配、控制字符类补 CR（封堵 cmd 拆命令绕过）；Hooks 明确等同 yolo 信任级。

### 快照与工作区

- 自动与手动检查点、时间线回滚；Btrfs/ZFS/ReFS 原生快照探测链 + git 影子仓库兜底。
- VHDX/qcow2 托管工作区（稀疏镜像盘隔离）与同步回源：三方差异预览 + 手动确认，默认只写无冲突改动，关闭/删除会话不自动覆盖源目录。

### 性能

- 会话解析 LRU 缓存（单轮总耗时 -74.9%）、流式增量 Markdown（平方级降为近线性）、EventBus 单次序列化、buildView 增量路径、索引追加只扫新增字节（p50 13.59→1.40ms）。
- core 并行 grep/glob（4 worker、确定性排序、预算/取消/no-follow 语义保留）与可取消后台作业控制。
- 实测：5000 消息 59.88fps、输入回显约 25ms、长历史缓存分页 p50 0.58ms；完整基准体系（固定 seed、真实 server + Playwright、回归 >15% 标红）。

### 发布工程

- Windows MSI（可选桌面快捷方式与 PATH）与 Linux tar.gz；`install-online.sh` 一条命令安装/升级，SHA-256 强制校验；WebUI 在线更新（MSI 覆盖 / tar 替换）。
- 四个独立 CI 工作流 + 发布流水线：测试网关、版本三方一致性校验（server/web package.json 与 CMake 基版本，含手动触发）、CHANGELOG 段落提取为发布说明、bundled Node SHASUMS 校验、MSI 数据库门禁、基准门禁（相对回归警告 / 绝对验收阻断两层）。

### 升级说明

- 从任意旧版本直接覆盖安装即可，数据目录与设置自动保留。
- Windows MSI 未做 Authenticode 签名，首次安装/升级可能被 SmartScreen 提示；发布资产（MSI/tar.gz）带 SHA256SUMS.txt，安装与在线更新流程均强制校验。

## [1.0.0-beta.5] - 未发布（已并入 1.0.0）

### 新增

- Shell 后端探测与 Git Bash 支持：Windows 默认命令后端按 `pwsh > Git Bash > cmd.exe` 探测取首个可用项（Git Bash 解析为 Git for Windows 的 bash.exe 绝对路径，排除 WSL 的 `System32\bash.exe`），Linux 按 `bash > pwsh > $SHELL`（`/bin/sh` 兜底）；会话 `shellBackend` 意图扩展为 `default/pwsh/bash/cmd`（界面仍暴露「默认 / PowerShell 7」两档）。core `exec.run`/`job.start` 新增 `shellBackend:"bash"` 与 `shellPath`（host 探测到的显式解释器路径），`core.ping` 上报 `features.shellBash`；bash 工具描述按平台与实际解释器生成（Git Bash 下提示 POSIX 语义）。
- OpenAI Responses 接口类型：模型服务商新增第三种接口（`POST {baseURL}/responses`，流式）；思维以 reasoning summary 流返回，历史思维链不回传（Responses 的思维回放依赖服务端 reasoning 机制）。
- Bind Link 目录绑定（Windows 11 24H2+）：创建会话的 REST 入参 `bindLinks`（≤16 项，`virtPath`/`backingPath`/`readOnly?`）把会话工作区内的虚拟路径透明绑定到外部真实目录，面向共享依赖缓存；创建绑定需 server 以管理员权限运行，`core.ping` 上报 `features.bindLink`，wsb 模式不支持；绑定全系统可见，会话清理时撤销，异常退出最迟重启失效。

### 界面与体验

- 思考、正文与工具调用按真实产生顺序交织渲染；相邻的连续工具调用（≥2 个）自动合并为「N 个工具调用」折叠组，组内一调用一行。
- 流式正文按增量平滑追加，长输出不再整段重排。

### 文档

- 根 README（中英）、`docs/`、`help/` 精简重写并同步本轮变化；删除空文件 `docs/review.md`。

## [1.0.0-beta.4] - 2026-07-31

### 新增

- TOTP 全局登录认证：非回环监听场景的访问控制，凭据 `totp.json`（0600），票据滑动 12h。
- core PTY RPC 与真终端面板：PTY 打开/输入/缩放/关闭与输出/退出通知，能力经 `core.ping` 上报。
- plan 模式结构化批准流：`exit_plan_mode` 提交计划，批准/编辑后批准/拒绝三分支，不经权限自动放行。
- goal 目标模式：主模型每轮自评目标达成度，未达成自动续跑（最多 10 次）。
- 模型审核权限模式（review）：低风险由审核模型自动放行，高风险转人工。
- swarm 成员共享讨论板：并行子代理经 JSONL 板面互相分享发现。
- agent bash 持久 shell：cd/env 跨调用保持（沙盒内 PTY）。
- Hooks 事件补全与桌面通知：页面失焦时权限待批/交互待答/run 终态弹系统通知。
- cron 定时任务：会话内 5 字段 cron，持久化并注入 follow-up 队列。

### 界面与体验

- 模型选择器重做：按供应商分组展开收起，底部固定区显示模型能力与思考控件；思考改为胶囊开关，强度改格子档滑动（只显示已声明档位；未声明则全部可选、切换模型不再清除继承值）。
- 模式弹层：code（默认）/plan/goal 与 Swarm 独立开关可叠加。
- 权限档文案：逐次确认/接受编辑/模型审核/完全自主。

### 模型与服务商

- 思维链保留回传：历史 thinking 块以 `reasoning_content` 回带给 OpenAI 兼容端点（同源 provider）；新增模型能力 `reasoningContent` 声明，gpt/o 系与 claude 默认关闭、其余默认开启，模型目录可逐模型覆盖。
- 服务商自定义请求体（extraBody）：每次请求浅合并自定义 JSON 字段，保留字段禁止覆盖。
- 输出长度默认不封顶：OpenAI 兼容接口不再默认发送 `max_tokens`；Anthropic 保留 API 强制默认值，可经自定义请求体覆盖。
- 未声明模型默认上下文 256k；deepseek 前缀升至 1M（DeepSeek V4）；effort 档新增 ultra。

### 变更

- Windows 默认沙盒模式改为 Job Object（兼容模式）；AppContainer 仍需在会话中显式选择，既有未指定沙盒模式的会话按新默认执行。

### 修复

- 工具结果滚动驱逐重构：lag 改为按轮计（一轮 = 一批连续工具结果）且默认 lag 1 → 2，当轮（模型尚未看到的批次）受保护不再被驱逐；新增驱逐豁免下限（<256 token 的小结果、≤10 行的文件读取始终保留）与 read_file 头 50 + 尾 50 行摘录降级；驱逐占位符改为语义摘要（工具名/大小）并指引模型用 `read_artifact` 自助恢复（原"UI restore action"指引模型无法执行）。以上阈值均可在上下文面板会话级热调。
- 新增「超级节省」驱逐模式（上下文面板/REST 可选，默认仍为「默认节省」占位符模式）：非保留轮的整轮工具过程连同思维链出视图，只留一行不可变摘要（含 artifact 恢复指引），tool_call 大参数（write_file 全文等）不再滞留上下文；回写时双侧配对自动复活。
- bash 工具调用长时间不结束：server 从 Git Bash/MSYS 环境启动时子进程 PATH 里 `usr/bin` 先于 System32，`find`/`sort` 被解析成 MSYS 版本（如 `find /c` 变递归扫盘）导致命令跑飞；现 Windows 下 core 子进程一律前置 System32 恢复内置命令语义，持久 shell 超时错误附带已捕获输出尾部供模型自我纠正。
- 全局 review 修复：权限卡悬挂、幽灵运行态、core 崩溃恢复。
- 子代理思维链回传档位按实际请求模型（modelOverride）取档。
- bash 权限规则词边界前缀匹配。
- 流式渲染改 append-only 分片与增量 Markdown 切分（长会话性能）。

## [1.0.0-beta.3] - 2026-07-29

### 界面与体验

- 会话配置控件重排：模式/模型靠左，思考/权限/高级设置靠右；模式选项缩短为「构建/计划」，模型字段弹性收缩（窄窗口文字标签自动隐藏、高级设置留图标），始终一行；≤480px 堆叠显示。

### 文档

- README 中英与使用文档语气平实化：口号式条目改直接陈述，删除重复内容。

## [1.0.0-beta.2] - 2026-07-29

### 界面与体验

- 对话轮次深浅成组：user 消息开启一轮，奇数轮 assistant/tool 消息底色加深一档与偶数轮交替；每轮首条 user 消息前间距拉开；流式输出跟随当前轮次；子代理标签页与主对话同一轮次规则。
- 层级深浅递进：奇数轮内工具/结果卡底色同步加深（错误卡保持红色）；子代理转录体加深一档，转录内消息按角色深浅交替；全部基于 CSS 变量 color-mix，亮暗主题自适应。
- 会话配置行（模式/模型/思考/权限/高级设置）整体右对齐。
- 「回到底部」按钮不再遮挡正文：滚动区底部留白加大，按钮实底加背景模糊。
- PDF 提示可关闭：关闭状态按扩展状态签名记忆（localStorage），扩展状态变化后提示自动重现。
- 消息操作按钮（复制/翻译/编辑重发/重新生成/分叉等）键盘聚焦可达、触屏常显，补显隐过渡。
- 底部面板状态条去除与头部重复的 tokens/成本显示，保留运行状态/模式/模型/上下文窗口水位。

## [1.0.0-beta.1] - 2026-07-29

首个 1.0 预览版：会话树导航与结构化提问补齐核心交互，文档全面对齐实现。

### 新增

- 会话树导航：任意一条用户消息可分叉（branch）、编辑后重发、对 assistant 回复重新生成；会话从线性历史升级为树，UI 提供分叉点切换与路径指示。
- `ask_user` 结构化提问工具：agent 运行中可向用户发起带选项的结构化提问（单选/多选/自定义输入），回答注入后续轮次。
- 消息导出增加 Markdown 格式（`session-<id>.md`），与既有 HTML/JSONL 并列，导出菜单统一入口。

### 界面与体验

- 对话内搜索：会话内按关键词定位消息并跳转。
- `Ctrl+P` 快速切换模型（循环候选列表）。

### 文档

- 用户文档全面校对：`help/usage.md` 加锚点目录并纠正 10 处与实现不符的描述；`help/development.md` 同步新模块（tool-schemas、session-tree、env-sim、设置拆分）；`help/faq.md` 修正过时答案并新增 5 条 FAQ；README 中英对齐；packaging README 补发布工程说明。

### 发布工程

- release.yml 支持预发布版本：tag 可为 `vX.Y.Z-beta.N`（`package.json` 存完整版本号，`core/CMakeLists.txt` 存数值基版本，一致性检查按基版本比对）；MSI 的 ProductVersion 保持数值、产物文件名携带完整预发布号；带预发布后缀的 Release 自动标记为 Pre-release。

### 升级说明

- 与 0.9.0 相同：Windows MSI 未做 Authenticode 签名，首次安装/升级可能被 SmartScreen 提示；发布资产（MSI/tar.gz）带 SHA256SUMS.txt，安装与在线更新流程均强制校验。

## [0.9.0] - 2026-07-29

### 新增

- 官方扩展「环境模拟」（`env-sim`）：启用并选择预设后，系统提示词切换为该产品风格（身份行 + 工作方式），内置工具以该产品的命名/描述/参数形态呈现（如 `Read`/`Bash`/`Edit`），底层仍走原工具实现与权限链。内置 `claude-code`/`kimi-code`/`zcode`/`codex` 四档预设；自制预设 JSON 放入 `<业务数据目录>/env-sim/personas/` 即可使用并与他人分享。
- 扩展 API 第二批：`prompt.beforeBuild` 钩子（身份行与基线提示词可覆盖，安全约束段仍由核心追加）；manifest `toolShaping`（仅官方扩展：隐藏/别名内置工具，别名保留原权限类别与 plan 门禁）；manifest `configSchema`（设置页渲染 typed 配置表单，server 松散校验）。
- 普通子代理 `general`：内置子代理类型注册表——`explore`（默认，只读探索，行为不变）与 `general`（通用：可读写文件、执行 bash，工具调用经与主代理相同的权限链与同配置沙盒，plan 门禁同源）；`spawn_task`/`spawn_swarm` 的 `agent` 参数与逐项派发均支持。
- WebUI 手动启动子代理：底部「子代理」面板顶部输入任务并选择类型（explore/general/自定义）即可启动，新增 `POST /api/sessions/:id/subagents`（并发上限 4）与 `GET /api/agents`；中断会话同时取消手动子代理。

### 界面与体验

- 运行活动条：对话区底部吸顶显示当前状态（思考中/执行工具/等待确认…）、已耗时长（秒级跳动）与正在执行的工具，空闲自动隐藏。
- 会话打开加载骨架屏，替代欢迎页闪烁；底部面板懒加载增加占位。
- 底部排版合并：状态栏内容（运行状态/模式/模型/token/窗口占用/成本）右移进面板页签条（桌面端），移动端保留原状态栏；去除与头部重复的工作目录显示。
- 子代理标签页与主对话同一渲染（MemoMessageCard 完整转录），低饱和状态色区分子代理标签与「对话」标签；子代理面板可直接手动启动；历史运行不再显示「0 轮」；转录 20 条折叠可展开。
- 对话轮次与层级深浅强调：assistant/tool 消息淡底色，工具卡片缩进并加左侧引导线。

### 性能

- agent 循环每轮两次全量解析消息历史改为会话级缓存（LRU 32，stat 指纹校验 + append-through）：`sessions.get()` p50 8.00→0.41ms（-94.9%），单轮总耗时 -74.9%，5000 消息会话每轮消除约万次 JSON.parse。
- 流式 Markdown 分块增量渲染：稳定块只解析一次，流式每帧仅重渲染尾部块（渲染管线不变），长回答流式主线程占用从平方级降为近线性。
- EventBus 单次序列化（扇出与驱逐复用）；ledger.json 内存缓存（每轮省 3 次原子写）；buildView 增量路径累计化（ledgerKey 惰性化、token/片段缓存、克隆复用）；`evict` 的 mkdir 提出循环；glob 排除正则按模式缓存；视图缓存加 LRU 上限。agent-loop 基准 buildView.p50 0.88→0.30ms。
- 新增 `bench-agent-loop` 基准场景，覆盖真实 agent 循环读路径（原 context-build 基准只喂内存数组，存在测量盲区）。

### 改进

- 设置对话框按页签拆分为独立组件（2038→360 行外壳）；删除死代码（initUserAgent、遗留 job 类型、parsePricingDocument）；格式化助手下沉 `lib/format.ts`；web 依赖清理（移除零引用的 zustand，`@vitejs/plugin-react` 移入 devDependencies）。

### 发布工程

- release.yml 新增 tag 与仓库版本一致性检查（`server/package.json` 与 `core/CMakeLists.txt` 不等于 tag 版本即失败）；bundled Node 下载增加官方 SHASUMS.txt 校验；Release 说明改为从 CHANGELOG 对应版本段提取（缺失或为空则阻断发布），替代自动生成。

### 升级说明

- Windows MSI 未做 Authenticode 签名，首次安装/升级可能被 SmartScreen 提示；发布资产（MSI/tar.gz）带 SHA256SUMS.txt，安装与在线更新流程均强制校验。

## [0.8.0] - 2026-07-28

### 新增

- 上下文窗口可视化：会话头部显示窗口占用 `45k/128k · 38%` 与细条（≥70% 黄、≥85% 红，按「上下文窗口 − 最大输出」的工作预算计），缓存命中胶囊 `缓存 82%`（悬停细分读取/写入/未缓存输入）；上下文面板新增「上下文窗口」区——大号占用表、按段（消息/工具结果/repoMap/压缩摘要/系统/其他）堆叠的 token 归因条与图例、本轮/累计缓存命中、水位提示（建议压缩 / 强制压缩）；状态栏显示 `窗口 N%`。数据来自实时 `context.watermark`/`context.usage` 事件，REST 兜底。
- 子代理实时卡片与 swarm 增强：`spawn_task`/`spawn_swarm` 在消息轨道渲染为实时卡片（swarm 逐项状态 pending/running/done/failed、实时轮次与工具数、生效 agent、逐项转录链接）；转录展示完整内部消息流（折叠到最近 20 轮）。服务端新增 `subagent.progress` WS 事件；`spawn_swarm` 的 items 支持 `{task, agent}` 逐项指定 agent（字符串形式仍兼容）；中断不再启动排队中的 swarm 项。
- 主窗口子代理标签页：子代理启动时在对话列顶部自动建标签（swarm 聚合成一个，不抢焦点，运行/完成/失败状态指示），标签内实时监视逐项进度并展开转录；底部「子代理」面板可对历史运行「在标签中打开」。标签按会话隔离，移动端走底部面板。
- 底部面板「子代理」标签页：会话级子代理监视——全部 `spawn_task`/`spawn_swarm` 按调用分组，swarm 聚合计数（完成/失败/运行中）、实时进度行、内联展开转录；由实时事件与消息历史共同派生，刷新后保留。
- 首次引导与测试连接：未配置服务商时空会话页显示三步快速上手（按钮深链到设置 → 模型目录）；设置对话框支持深链到指定分区；新建会话对话框的无服务商/无模型提示可点击跳转。服务商表单新增「测试连接」按钮与 `POST /api/provider-profiles/test`（openai：GET /models；anthropic：GET /v1/models?limit=1；5 秒超时），错误按认证/URL/不可达/限流分类为中文提示。
- 会话管理增强：会话重命名（双击标题或编辑按钮内联修改，清空可回落派生标题）与置顶（置顶排前），新增 `PATCH /api/sessions/:id`；删除确认改为样式化对话框（运行中会话禁用删除并提示先中断），替代原生 `window.confirm`。

### 界面与体验

- 设置重组：原「服务设置」页签解散——模型服务商/模型接入/快速模型并入「模型目录」，汇率并入「模型定价」，更新检查/执行器/存储并入「服务信息」，语言与货币并入「通用」，监听地址/端口并入「远程访问」；设置搜索与全部深链同步指向新归属。
- 高频操作五项：输入框历史召回（首行或空输入时 ↑/↓ 翻阅，自动暂存当前草稿，IME 组合中不触发）；Esc 中断运行中的 agent（不抢弹窗/对话框/权限卡/编辑器的 Esc）；代码块悬停复制按钮（触屏常显）；WebSocket 断连时显示「连接中断，正在重连…」横幅（1s 防抖）；输入框草稿按会话持久化到 localStorage（刷新恢复，删除会话时清理）。
- 错误可操作化：`agent.error` 事件携带 `kind`（authentication/permission/not_found/invalid_request/rate_limit/overloaded/network 等）与 `retryable`；运行错误卡给出可操作提示与设置深链按钮（认证/接口问题 → 模型目录），可重试的失败提供「重试」按钮（重发上一条用户消息，附件不随重试重发）；toast 改为一行摘要，不再直接展示原始 JSON。
- 更新提醒：启用更新检查且发现新版本时，通知中心出现按版本去重的提醒条目，点击跳转设置 → 服务信息。
- 设置页左侧导航新增搜索框（匹配分区/分组/字段标签，中英文）；页签切换纳入未保存更改确认（含定价 JSON 与提示词编辑）；`/help` 内置输入框命令打开快捷键速查；空会话页示例任务 chips 点击复制到剪贴板并提示。
- CLI：`owc --help` / `owc run --help` 输出中英双语帮助；参数错误退出码改为 1（退出码 2 专属权限拒绝）。

### 修复

- swarm 部分失败在刷新后全部显示为「完成」：工具结果新增 `subagentTasks` 逐项状态（taskId/序号/状态/错误），失败或中断的 spawn 调用也回填转录 id，子代理面板/标签历史不再丢失；失败子代理可展开转录。
- 子代理标签打开期间后台新消息把对话滚动位置清零；关闭的 swarm 标签被后续并发项的 `subagent.started` 重新打开。
- WebSocket 重连退避计数成功后不复位（二次断线直接 10s 起步）；其他会话的权限请求渲染进当前会话（补回归测试锁定既有防护）。
- `owc --version` / `--help` 恒显示 `0.0.0`（CLI 从未初始化版本缓存，v0.7.0 即存在）。
- 跨客户端重命名/置顶不生效（`session.updated` 被当前会话门拦死）；首条消息派生标题不发布事件。
- 设置切换页签静默丢弃未保存编辑；`updateCheckIntervalHours` 无法存 0（服务端本就支持 0=仅手动）且无上限校验；更新检查三个字段缺英文标签。

## [0.7.0] - 2026-07-27

### 新增

- `/init` 内置斜杠命令：分析当前工作区并生成/更新根目录 `AGENTS.md`（项目概述、构建与测试命令、代码组织、约定边界）；走正常 agent 流程，写文件经权限链与自动快照。
- `spawn_swarm` 并行子代理（agent 集群）：按 `prompt_template` + `{{item}}` 占位符 + `items[]` 一次派发 2–16 个只读子代理，并发上限 4、超出自动排队；单项失败不拖垮整批，结论按 `[序号/总数]` 聚合返回。单项任务仍用 `spawn_task`。
- 子代理可见性：新增 `subagent.started` / `subagent.finished` WS 事件与 `GET /api/sessions/:id/subagents/:taskId` 转录接口；`spawn_task`/`spawn_swarm` 工具结果携带转录 id，聊天中可展开「子代理转录」查看 prompt、轮次、工具与结论。
- 扩展 API 第一批：v1 扩展可 `registerTool` 注册 agent 工具（以 `ext__<扩展id>__<工具名>` 注入，与 MCP 工具共用权限链与 plan 模式拦截，单次调用 5 秒超时）、只读访问会话列表/详情（`sessions:read`）、读取上下文视图与 artifact（`context:read`）、订阅 `agent.state`/`tool.*`/`context.*`/`checkpoint.*`/`subagent.*` 事件流；能力调用按 manifest 权限逐项校验，缺权限即报错并如实标记扩展状态。

### 界面与体验

- 会话状态徽章补齐 completed/failed/aborted 中英文标签与语义色（绿/红/黄）。
- 窄屏（≤1024px）顶栏改为标题独占一行、操作区整行左对齐；「回到底部」按钮降级为纯图标并补 aria-label。
- 修复「加载更早的消息」按钮引用未定义 CSS 变量导致的透明背景；设置导航分组加分隔线；底部面板标签栏支持横向滚动、折叠按钮钉在右侧。

### 改进

- 索引符号提取下沉到 core：新增 `job.start kind:"index.extract"`（C 侧手写行匹配器，覆盖既有 9 种语言），server 索引管理器改为单次 job 批量提取，删除 JS 侧逐文件 `readFile` + 正则提取路径（`symbols.ts` 移除）；core 侧自动跳过超大/非 UTF-8/不支持扩展名的文件。

## [0.6.0] - 2026-07-27

### 新增

- 提示词修改：设置页新增「提示词」分组，可覆盖内置系统提示词基线并追加自定义指令；全局存于数据目录 `system-prompt.md` / `system-prompt-append.md`，项目级 `.owc/system-prompt.md` 覆盖全局。提示词不是安全边界，plan 模式/权限/沙箱仍由服务独立强制。
- 更新检查：设置页「更新检查」分组（默认关闭），启用后周期性查询 GitHub Releases 最新版本，结果在「服务信息」静默展示并支持手动「立即检查」与下载链接。
- WebUI 在线更新：设置页发现新版本后可一键更新——Windows 下载 MSI 后启动安装程序并退出当前服务；Linux 替换安装目录内容后自动/手动重启。启动器、systemd unit 与数据目录均保留。
- Linux 在线安装/更新脚本 `packaging/install-online.sh`：`curl | bash` 一条命令完成安装或升级，下载后先经 SHA-256 校验（失败即中止），已安装时进入更新模式替换 `lib/openwebcode/` 并保留启动器与数据目录；该脚本同时作为 release 资产发布。
- 版本号显示：设置页「服务信息」展示 Server/Core 版本与协议版本；CLI 新增 `owc --version`；新增 `GET /api/version`。
- 配置默认值拆分：安装目录 `config/defaults.json` 存放随发布更新的默认配置，数据目录 `server-settings.json` 只存用户覆盖，启动时按 env > 用户覆盖 > 安装默认自动组合；被覆盖项在安装默认变化时会提示「采纳新默认」。

### 改进

- 全部出站 HTTP 请求统一注入 `User-Agent: owc/openwebcode{version}`（LLM provider、MCP、联网工具、定价/汇率/模型目录同步、更新检查）；MCP `clientInfo` 版本号改为读取真实服务版本。
- delta 合批的占位事件不再复制累计文本，长流下每次突发减少 O(delta 数) 次对象分配。

## [0.5.2] - 2026-07-27

### 界面与体验

- 性能面板增加可持久化的实时监控开关；暂停时停止浏览器帧率采样，并暂停性能记录、服务指标和 Provider 状态轮询。
- 工作台在 1024px 以下切换为紧凑顶栏与临时侧栏抽屉，抽屉状态不再污染桌面侧栏偏好；修复窄窗口只剩活动栏、侧栏铺满页面和主区错位。
- Composer 调整为“对话在上、配置在下”：模型框收窄，思考开关与强度合并为单一选择器，次要模型能力收进高级设置，降低横向拥挤。
- 设置页重排分组和滚动边界，长扩展列表仅在内容区滚动，标题与底部操作保持稳定。

### 修复

- 安全：无认证回环模式的普通 HTTP 请求现在同样校验 loopback Host，封住 DNS rebinding 入口；启动 token 不再出现在请求日志，特殊字符 token 可安全写入并读取 HttpOnly Cookie。
- 安全：Windows 后台索引/搜索使用线程隔离的 deny 策略快照，避免并发会话串用路径规则或读取已释放内存；Linux Landlock 正确纳入显式 `allowPaths`。
- Core `session.configure` 改为事务式更新：无效配置不再破坏既有会话，也不会耗尽固定会话槽位；Windows AppContainer 能力探测改为真实创建 profile，失败时如实降级并报告 HRESULT。
- 带 `sessionId` 的 WebSocket 实时流与回放保持同一隔离语义，不再混入其他会话的 `agent.state`/`run.*`；异步发送失败会计数并移除失效连接。
- 切换到不支持当前 thinking/effort 的模型时，在同一次配置请求中清除不兼容值，避免先关思考再换模型的反直觉流程。
- 会话侧栏完整填充已保存的可调宽网格列，消除侧栏加宽后的空白槽和主工作区错位。
- 浏览器内存基准在采样前后主动回收垃圾并使用稳定低水位，避免共享 CI runner 的 GC 时机把正常内存波动误判为回归。

## [0.5.1] - 2026-07-26

### 改进

- 设置页重构为“个人偏好、AI 与服务、能力与连接、系统”四组导航；桌面端采用分组侧栏与固定内容标题，移动端切换为横向分类栏，并补充自然过渡、方向键导航和减少动态效果适配。

### 修复

- 性能基准的慢 WebSocket 客户端场景改用确定性的待发送消息队列触发背压，并为断连等待增加超时，避免 Linux runner 因 TCP 接收窗口差异永久挂起。

### 文档

- 明确 macOS 当前不受支持，避免将缺少原生沙盒后端误解为可正式运行。

## [0.5.0] - 2026-07-26

### 新增

- Monaco 编辑器与统一 diff：工具卡、Problems、SCM、Quick Open 和检查点均可打开懒加载编辑器或分栏 diff；支持逐 hunk 接受/拒绝、保存快捷键、只读/移动端降级，写回继续经过权限与 plan 门禁。
- 会话分页：首屏尾读并可向前加载历史；JSONL byte-offset/message-id 索引以 32 会话 LRU 有界缓存。
- Provider 并发控制：按 provider 设置并发上限，FIFO 排队；`GET /api/providers/stats` 暴露 active/queued/maxConcurrent。
- Core 并行 grep/glob：4 worker 搜索，结果确定性排序，并保留预算、取消、include/exclude 与 no-follow 语义。
- 性能诊断：底部面板展示渲染帧率、事件吞吐和 Turn 各阶段耗时；采样不包含消息内容、路径或模型名。
- 官方评测扩展 `owc-eval`：默认关闭；内置 3 个基础 mock-provider 示例与 1 个 0.4 回归契约任务，通过隔离工作区回放真实 AgentRunner。报告包含断言、工具轨迹、turn、token 与耗时，支持基线/候选对比和自包含 JSON 导出。

### 性能

- 活跃会话追加消息时，索引先校验旧 EOF 尾部，再只扫描新增字节；5000 消息基准的追加刷新 p50/p95 从 13.59/21.44ms 降至 1.40/1.64ms。
- 浏览器 5000 消息实测保持 59.88fps，输入回显约 25.2ms；长历史缓存分页 p50 为 0.58ms。

### 修复

- 编辑器写回增加 SHA-256 条件写；文件被并发修改时返回 409，不再静默覆盖。
- SCM 正确解析 `git status --porcelain=v1 -z` 的重命名/复制记录与特殊文件名；worktree 合并支持多提交分支，不再只 cherry-pick 单一提交。
- 取消尚在 Provider 并发队列中的请求会立即移除并拒绝，不再等到获得槽位后才响应。

### 发布工程

- Release 性能基准改为硬门禁：缺失上一 release 基线或任一可比指标回归超过 15% 都会阻断发布；首次建立基线必须显式启用 bootstrap。
- 发行产物归档基准 JSON，供下一版本直接比较。
- 手动触发 release workflow 时可显式启用 `skip_performance_tests` 跳过性能基准；默认仍执行，tag 触发不可跳过，跳过时不会生成或发布基准 JSON。

## [0.4.0] - 2026-07-25

### 新增

- 工作台重构为活动栏、侧栏、主区、底部面板和状态栏五区；新增命令面板、Quick Open、统一快捷键注册表与通知中心。
- 诊断闭环新增 `test_runner`，自动识别 Vitest/Jest、pytest、Go test 和 .NET test；统一 Problems 面板与 Shiki 只读代码视图。
- Git 集成新增 `git_status`、`git_diff`、`git_commit` 与 worktree 管理；SCM 面板展示分支、ahead/behind 和分组变更，提交始终需要确认。
- 代码库索引新增 Core `index.scan`、八种语言符号提取、`code_search` 和 `repo_map`；索引通过 Core watch 增量更新，损坏时完整重建。
- 上下文工程新增增量构建、Provider prompt-cache 断点、选择性 pin/排除和分段 token 成本归因。
- 非回环监听强制使用至少 32 字符的 `OWC_ACCESS_TOKEN`；浏览器通过 HttpOnly Cookie、CLI 通过 Bearer token 认证。
- 移动端提供单列响应式工作台与 ≥44px 交互目标；PWA manifest 支持安装到主屏，不启用不适用的离线缓存。

### 性能与稳定性

- `fs.watch.poll` 将同目录的突发事件折叠为目录级 changed 事件，降低构建目录事件风暴。
- 上下文构建复用连续 turn 的不可变前缀；事件 delta 合批并对慢客户端执行有界背压。
- 设置页新增快捷键和远程访问分区；无索引、无 Git 或功能不可用时，各面板提供明确降级状态。

## [0.3.10] - 2026-07-24

### 修复

- 安全：修复路径策略 deny 规则的绕过问题，拒绝路径及其后代不再可通过变形路径访问。
- 安全：`.owc` 目录内配置仅在可信来源下加载，避免工作区内被篡改的配置影响会话。
- 安全：事件 WebSocket 校验浏览器 `Origin`，阻止跨站页面接入本地服务。
- 安全：会话导入对数据做清洗，剔除非法或越权的字段与结构。
- 安全：MCP 服务器环境变量继承受控，不再把宿主全部环境暴露给子进程。
- 可用性：前台命令与后台任务统一遵守超时设置，避免无限挂起。
- 可用性：POSIX 子进程在取消与退出路径上完整回收，不再残留僵尸进程。
- 可用性：事件在跨会话场景下正确归属与投递。
- 可用性：统一 core 与各组件上报的版本号，消除与发行版本不一致。
- 可用性：修复 Windows 沙盒内 pwsh 工作目录回退到 `C:\` 导致相对路径命令被拒绝的问题；ACL 授权改用无子树传播的原生调用，消除大目录树上的卡顿。
- 可用性：兼容 Node.js 24。

## [0.3.8] - 2026-07-23

### 修复

- 在托管 CI 中跳过不稳定的冷启动 `pwsh` 集成测试；本地环境仍保留该真实集成覆盖，避免其偶发超时阻断发行。

## [0.3.7] - 2026-07-23

### 新增

- Tavily 联网配置同时提供 Search 与 Fetch；Fetch 使用 Tavily Extract API 提取目标页面正文。
- 快速模型直接从已启用服务商的统一模型目录选择，并可独立设置 thinking、effort 与最大输出上限。

### 变更

- 快速模型复用所选模型服务商的接口类型、Base URL 与凭据，不再维护独立服务商配置；旧的独立快速模型格式不再读取。

### 修复

- `fs.glob`、`fs.grep` 与 `fs.scan` 递归遍历时跳过 `System Volume Information` 等受保护子目录，不再因单个目录不可读而整体报 `permission denied`。

## [0.3.6] - 2026-07-23

### 新增

- 模型服务商改为可持久化的多配置注册表：每项独立选择 Anthropic Messages / OpenAI Chat Completions 接口、凭据与启用状态，并自动拉取或手动维护各自模型。
- 模型选择器合并所有已启用服务商的实际模型，统一显示为 `模型ID【服务商】`；同名模型按服务商独立存在。
- Web Search 与 Web Fetch 合并为多配置联网服务商注册表，通过能力声明分别选择当前配置；支持 Jina、Brave、Tavily 与 Custom。

### 变更

- 删除固定 Anthropic/OpenAI 与独立 Search/Fetch 的旧设置格式和环境变量入口，不执行旧格式迁移。
- 用户界面中的第二辅助模型更名为“快速模型”。

## [0.3.5] - 2026-07-23

### 新增

- 会话可在头部选择默认命令解释器或 PowerShell 7（`pwsh`）；前台命令、后台任务与 agent 工具统一遵循并持久化该选择。

### 修复

- Windows VHDX 托管工作区改为挂载到源工作目录旁的无点号目录，避免 AppContainer 无法穿越应用数据目录而导致 `cwd`、读写和列目录失败。
- AppContainer 在管理员宿主下只临时获得工作区祖先目录的穿越权限，实际读写权限仍限定在配置的工作区根目录，并在命令结束后清理。
- 修复 Core 重启后会话工作目录策略丢失所导致的 `session cwd is not configured` / `Core is not running`。
- 修复空后台输出响应缓冲区越界导致的 Core 退出与后续 `job not found`。
- VHDX 换叶与恢复统一规范化目录 access path，避免重复挂载报“requested access path is already in use”。

## [0.3.4] - 2026-07-22

### 修复

- Windows 在宿主 Job Object 不可用时，命令取消和超时会直接终止子进程，不再遗漏清理。
- Core 协议测试改用跨托管环境稳定的 Windows 命令解释器验证基础执行通道。

## [0.3.3] - 2026-07-22

### 修复

- 附件请求的测试清理会在短暂的异步收尾期间重试，避免临时会话目录偶发残留而中断发布门禁。
- Core 命令启动失败现在附带系统错误码，便于诊断受限 Windows 环境。

## [0.3.2] - 2026-07-22

### 修复

- 修复 Windows 受宿主 Job Object 限制时，关闭沙盒的命令无法启动的问题；已请求但未获得 AppContainer 的沙盒仍会安全地拒绝执行。
- Core 能力接口现在返回实际发行版本，避免与安装包版本不一致。

## [0.3.1] - 2026-07-22

### 修复

- 修复 Linux 文件系统扫描会返回平台相关目录大小的问题；目录条目现在始终报告大小为 0，与 Windows 保持一致。

## [0.3.0] - 2026-07-22

### 新增

- 会话消息现在记录父消息、运行和轮次归属，可在时间线中查看对话、工具、队列和交互事件。
- 新增持久化运行队列：可查看、重新排序、取消待执行消息，并将运行中的 follow-up 安全排入队列。
- Agent 可向界面发起结构化的选择、文本和确认交互；用户的响应会持久化并恢复到对应运行。
- 会话支持在空闲时创建仅复制对话数据的分支，避免意外复制或改写原工作区。

### 改进与修复

- 会话导入会保留消息的父级、运行和轮次关联，导入后时间线仍保持完整。
- Web 顶部状态栏与队列面板统一展示当前运行、排队项和待处理交互。

## [0.2.4] - 2026-07-22

### 新增

- Core 增加受沙盒和 16 MiB 读取预算约束的 `fs.hash`（SHA-256）接口及有界 `fs.statMany`，并由 Node Gateway 透传。
- Core 增加分页、深度和节点预算受限的 `fs.scan`，以稳定游标枚举受会话策略约束的目录树。
- Core 增加有界、可取消的 `fs.watch` 创建/轮询/取消接口；监听事件会合并并遵守会话拒绝路径策略。
- 托管工作区的源目录、挂载目录和基线扫描改用共享的 8 worker I/O 队列，同时保留 no-follow 与文件身份复验。
- 托管工作区同步预览现在返回源目录和托管目录各自的文件数、目录数与扫描字节数。
- 托管工作区同步支持安全取消：扫描与文件操作之间响应取消请求，且不打断单文件的原子替换。
- `tool.end` 事件改为固定长度摘要与 artifact 引用，不再把完整 Web、文件或后台任务结果写入 WebSocket 回放缓冲。
- Windows Core 提供可查询、可取消的后台作业控制；Agent 的长时间 bash 命令改用该通道，执行期间仍可继续对话。
- Core 的后台作业保留会话沙盒策略及额外写入路径，避免策略重配影响已启动的作业。

## [0.2.3] - 2026-07-21

### 新增

- 托管工作区在会话空闲时可从顶部直接创建**手动虚拟磁盘快照**；VHDX/qcow2 差分链检查点无需等待下一条用户消息。

### 改进与修复

- Windows Core 文件写入改为 handle-relative 的临时创建与原子替换，消除父目录在验证后被 reparse point 替换时的路径解析窗口。
- Core RPC 单帧限制统一为 32 MiB，并公开 `fs.stat` 与内部 `fs.writeBase64` 的客户端协议能力。
- 重构消息提交与自动快照流程：已接受的用户消息会优先落盘；快照、配置或非关键 Hook 失败时会保留对话，并在界面中持续显示可诊断的错误。
- 补齐异常工具调用的结果配对。兼容 Provider 即使给出错误的停止原因，也不会留下损坏的 `tool_call` 会话历史。
- 仅向模型目录中声明支持 `tools` 的模型发送工具 schema、工具提示、MCP、技能目录和后台任务通知；其他模型以普通对话方式运行。
- `web_search` 仅在搜索服务配置合法且可构造时暴露；Brave 空 API Key、非法 URL 和非 HTTP(S) 自定义端点会自动降级，不影响普通对话或 `web_fetch`。

### 升级说明

- “搜索服务可用”目前指配置有效且可构造，不会在每轮对话前进行联网健康检查；运行时网络或鉴权失败会以工具错误结果反馈给模型。

## [0.2.2] - 2026-07-21

### 改进与修复

- 恢复并加固消息发送路径：自动快照失败不再阻塞已接受的对话，界面会提示失败原因。
- Windows MSI 安装程序新增可选的“创建桌面快捷方式”和“添加到当前用户 PATH”页面；选择会在修复和升级时保留。
- 发布流水线增加 MSI Shell 集成选项校验，避免安装器界面与实际安装结果不一致。
- 修复思考内容的持久化与流式显示边界问题。

## [0.2.1] - 2026-07-21

### 新增

- 托管工作区支持**同步回源**：在“文件”面板生成三方差异预览后，由用户手动确认回写；默认只写入无冲突改动，不会在关闭或删除会话时自动覆盖源目录。

### 改进与修复

- 修复 Windows 虚拟磁盘挂载根作为工作目录时的文件访问与路径校验，继续拒绝普通 junction/symlink 逃逸。
- 改进托管工作区文件树错误反馈、后台任务输出解码与 Windows 运行稳定性。
- 强化同步回源的路径、符号链接、硬链接、文件变更与冲突校验。

## [0.2.0] - 2026-07-21

### 新增

- 新增英文界面与英文 README/打包文档；首次访问按浏览器语言选择中文或英文，并可在设置中随时切换。
- 模型目录与定价支持远程同步、持久化与手动编辑。模型能力可分别描述文本/图片/视频输入、图像输出、思考、力度与工具支持，避免把视频输入和图像输出混为一项能力。
- 新增第四个官方扩展 **PDF to Image**：Web 上传的 PDF 会先保存到工作区；扩展启用时可转换页面为图片附件，停用时则把保存路径直接引用给模型。
- Linux `install.sh` 增加交互式安装配置，可选择安装前缀、端口、数据目录、监听地址、Node.js 与用户级 systemd；脚本或 CI 可用 `--yes` 无交互执行。

### 改进与修复

- 更新应用图标、数据目录与分发体验；整理 Windows MSI 与 Linux tar.gz 的发布、安装和冒烟验证流程，补全文档与安装参数说明。
- 清理误纳入仓库的构建产物和依赖目录，完善忽略规则；内部规划文档改为仅本地维护。

## [0.1.0] - 2026-07-20

### 首次公开版本

- 提供浏览器中的 AI 编码工作台：会话管理、流式输出、Steering 队列、多 Provider（Anthropic 与 OpenAI 兼容协议）、模型目录刷新与会话内热切换。
- 提供完整的 Agent 工具链：文件读写/编辑、bash、glob/grep、任务清单、长期记忆、只读子代理、文件引用、Shell 快捷命令、网络抓取与可插拔搜索。
- 提供 Plan / Build 双模式、三级权限确认、上下文账本、压缩与恢复、token/成本预算、按会话/日期/provider 的成本报表。
- 支持自动与手动检查点、时间线回滚、Btrfs/ZFS/ReFS 原生快照探测、git 影子仓库兜底，以及 VHDX/qcow2 托管工作区。
- 提供 Windows AppContainer、Windows Sandbox、Job Object 兼容兜底与 Linux Landlock 沙盒；能力状态如实上报。
- 支持 Skills、MCP、Hooks、自定义子代理、自定义斜杠命令和独立 Extension Host，并提供官方扩展体系。
- 支持图片输入、Markdown/代码高亮/KaTeX、折叠思考内容、会话导入导出、可分享的自包含 HTML 页面和 `owc run` Headless CLI。
- 提供 Windows MSI、Linux tar.gz 安装脚本和 GitHub Actions 发布流水线。
