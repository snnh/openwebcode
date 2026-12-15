<div align="center">
  <img src="./assets/icon.png" alt="OpenWebCode" width="96">
  <h1>OpenWebCode</h1>
  <p><strong>自托管的 AI 编码工作台，在浏览器里读代码、跑测试、审查改动。</strong></p>
  <p>
    <a href="https://github.com/snnh/openwebcode/releases/latest"><img src="https://img.shields.io/github/v/release/snnh/openwebcode" alt="最新版本"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 许可证"></a>
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Docker-informational" alt="Windows、Linux 和 Docker">
  </p>
  <p>简体中文 · <a href="./README.en.md">English</a></p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#权限与沙盒">权限与沙盒</a> ·
    <a href="#快照与托管工作区">快照回滚</a> ·
    <a href="#headless-cli">CLI</a> ·
    <a href="#文档">文档</a>
  </p>
</div>

把 OpenWebCode 装在存放代码的电脑或服务器上，接入你选择的模型，就能让 Agent 在真实仓库里定位问题、修改文件并运行测试。**任务在服务端执行，关闭浏览器不会中断 Agent 任务。** 只要服务仍在运行，你就能重新打开会话查看结果；配置[远程访问](./help/usage.md#远程访问与局域网)后，还能用手机跟进进度、审批操作。

想先看方案？用 `plan` 只读调研。准备动手时，再批准执行、查看 Git 差异。如果改动不合适，可以只恢复文件，保留对话继续尝试。

## 快速开始

已有服务？直接跳到[第一个任务](#第一个任务)。新安装请选择以下一种方式。Windows x64、Linux x64 / arm64 发行包和 Docker 镜像已内置 Node.js。另需准备一个可用的模型接口，建议选支持工具调用的模型。

下文介绍主分支功能，可能包含尚未发布的改动。发行版差异见[更新日志](./CHANGELOG.md)。

### Windows 10 / 11 · x64

1. 从 [最新发行版](https://github.com/snnh/openwebcode/releases/latest) 下载 `openwebcode-<version>-windows-x64.msi`，以管理员权限安装。
2. 保持勾选 **Launch OpenWebCode**，安装完成后会自动打开浏览器。以后可用桌面快捷方式，或在新终端运行 `owc`。
3. 如未自动打开，访问 <http://127.0.0.1:3210>。未将启动器加入 `PATH` 时，可运行安装目录下的 `bin\owc.cmd`。

### Linux · x64 / arm64 / loongarch64

预编译包需要 glibc ≥ 2.38；龙芯 `loongarch64` 还需系统安装 Node.js ≥ 24.22.1。默认沙盒需要 `bubblewrap` 和可用的非特权用户命名空间。

以普通用户运行[在线安装脚本](./packaging/install-online.sh)，自动选择架构并安装最新稳定版：

```sh
curl -fsSL https://raw.githubusercontent.com/snnh/openwebcode/main/packaging/install-online.sh | bash
```

安装后运行 `~/.local/bin/owc`，保持进程运行，打开 <http://127.0.0.1:3210>。如已启用并启动 systemd 服务，无需再手动启动。

也可从 [Releases](https://github.com/snnh/openwebcode/releases) 下载对应的 `tar.gz`，按 `SHA256SUMS.txt` 校验后解压，运行 `./install.sh`。自定义路径、无人值守安装和开机自启见[安装器选项](./help/usage.md#linux-安装器交互与自动化)。

### Docker · Linux amd64 / arm64

在仓库根目录使用 [Docker Compose](./docker-compose.yml)。**要编辑宿主机上的项目，请先配置工作区挂载**：将 Compose 中注释的 `./workspace` 替换为项目路径，启用该挂载和 `OWC_WORKSPACE`。入口脚本会调整挂载目录顶层的属主。默认仅持久化 `/data`，不会自动挂载源码。

```sh
docker compose up -d
docker compose logs -f openwebcode
```

看到 `访问链接` 后按 `Ctrl+C` 退出日志，容器仍在后台运行。默认只向宿主机开放端口；在宿主机浏览器中访问 `http://127.0.0.1:3210/?token=<令牌>`，用日志中的令牌替换占位符。**不要分享带令牌的链接或日志。** 新建会话时选择容器内的 `/workspace`。

<details>
<summary>不使用 Compose：直接运行镜像</summary>

以下命令启动空工作区。如需编辑现有项目，在镜像名前加上 `-v /项目绝对路径:/workspace:rw`，并确保容器用户 `node` 有相应权限。

```sh
docker run -d --name openwebcode --restart unless-stopped \
  -p 127.0.0.1:3210:3210 -v openwebcode-data:/data \
  ghcr.io/snnh/openwebcode:latest
docker logs -f openwebcode
```

宿主机限制用户命名空间或挂载操作时，`bubblewrap` 会拒绝执行命令，不会自动降低隔离级别。详见[容器沙盒限制](./packaging/README.md#沙盒能力边界)。

</details>

### 第一个任务

1. **接入模型**：打开 **设置 → 模型目录 → 添加模型服务商**，选择接口类型，填写 Base URL 和所需的 API Key。测试连接，启用并保存服务商，再刷新列表或手动添加模型。
2. **选择仓库**：点击侧栏 **+**，选择服务端上的项目目录、模型和默认沙盒。若希望每次写入前都确认，权限选 `ask`。
3. **先读再改**：在输入框切换到 `plan`，试试下面的任务。收到方案后，核对文件路径和测试命令，再决定是否批准执行。

> 找到这个项目的测试入口，选一个缺少边界测试的函数。列出函数位置、建议的测试用例和运行命令，先不要改文件。

连接失败或没有可选模型？先看[模型与服务商排查](./help/faq.md#模型与服务商)。如果页面能打开但命令运行失败，检查[沙盒要求](#权限与沙盒)。

## 核心功能

| 想做什么 | 在工作台里怎么做 |
|---|---|
| 定位问题、验证修复 | 搜索文件和符号，在持久 Shell 中运行构建与测试。通过 Problems 面板定位失败，在源代码管理面板审查差异、暂存和提交。 |
| 尝试不同方案 | `code` 直接执行，`plan` 先调研再审批，`goal` 按目标自评并自动续跑。也可从历史消息分叉，分别尝试两种实现。 |
| 跟进长任务 | 让子代理并行调研，或开启 Swarm 协作。用时间线（实验性）查看任务、阻塞项和进度，留言补充要求，导出任务树或用快速模型生成报告。 |
| 切换模型 | 运行中切换模型，下一轮生效。可配置最多 3 个备选模型，另指定快速模型处理摘要、标题等任务。 |
| 控制上下文和花费 | 查看 Token 分布、缓存命中和 USD/CNY 费用估算。长日志按需取回，接近窗口上限时自动压缩上下文。 |
| 保存和复用结果 | 分组、归档会话，导出 HTML、Markdown 或 JSONL。可选的 [Chat 模式](./help/usage.md#chat-模式)有独立的会话和权限状态。 |

原生支持 **Anthropic Messages、OpenAI Chat Completions、OpenAI Responses** 和 **Google Gemini `generateContent`**，也可接入 DeepSeek、Qwen、Ollama 等提供的兼容端点。工具调用、图片、音频、推理与联网能力取决于具体模型和协议。详见[模型与成本](./help/usage.md#模型与成本)和[联网配置](./help/usage.md#联网代理与离线模式)。

### 输入框速查

| 输入 | 用途 |
|---|---|
| `@README.md` | 将工作区文件加入消息，输入 `@` 可补全路径。 |
| `!git status` | 在会话中执行命令，沿用 `bash` 工具的审批和沙盒规则。 |
| `/init` | 分析项目并生成或更新根目录的 `AGENTS.md`。 |
| `/compact` · `/compact tools` | 使用快速模型生成摘要，或按规则精简工具结果。 |
| `/clear` | 清空模型当前可见的上下文，保留会话历史。 |
| `/help` | 查看快捷键。 |

运行中发送的文字会在下一轮加入上下文，不中断当前操作。更多用法见[输入框](./help/usage.md#输入框)和[运行中操作](./help/usage.md#运行中操作)。

## 权限与沙盒

**权限决定哪些操作需要你批准，沙盒限制命令能访问的文件和网络。** 两者独立。新建工作区会话默认使用 `review`，它会自动放行文件编辑。

| 权限 | 默认处理方式 |
|---|---|
| `ask` | 写入文件、执行命令前询问。 |
| `acceptEdits` | 自动批准文件编辑，执行命令仍需确认。 |
| `review` | 自动批准读取和编辑；命令和测试按规则、审核模型或人工审批处理。MCP 和扩展工具默认需确认。 |
| `yolo` | 自动批准常规操作，不关闭沙盒。`git_commit` 默认仍需确认，`plan` 方案仍需审批。 |

- **Windows** 默认使用 AppContainer。Windows Sandbox 可为每个会话提供独立虚拟机；Job Object 只限制资源，不隔离文件或网络。
- **Linux / Docker** 默认使用 bubblewrap，环境不支持时拒绝执行。可显式改用 Landlock，但其命令层不强制执行 `denyPaths`，禁网仅覆盖 TCP 且需要 ABI 4。
- **项目配置**：默认不信任仓库中的 `.owc/hooks.json` 和 `.owc/mcp.json`。克隆陌生仓库后，先审查配置再启用。

> [!WARNING]
> **本机会话默认不启用沙盒，远程终端始终在沙盒外以服务端账户运行。** 远程终端与输入框的 `!` 命令不同，启用它需要 TOTP 和明确的回环或局域网监听地址。非回环监听需要访问令牌；远程使用请限制访问范围，配置 HTTPS 反向代理，并考虑开启 TOTP。参阅[远程访问](./help/usage.md#远程访问与局域网)和[远程终端](./help/usage.md#远程终端)。

**自托管不等于离线。** 会话保存在服务端，发送给外部模型的上下文可能包含源码和工具输出。离线模式不会阻止模型、联网工具或 MCP 发起请求。API Key 明文保存在数据目录的 `provider-profiles.json`，请保护好该目录和备份。

## 快照与托管工作区

普通工作区默认在发送用户消息前自动创建检查点，也可切换为手动模式。**回滚前先关闭会话终端**，再按需要选择：

- **仅文件**：恢复工作区，保留后续对话，适合让 Agent 根据失败记录重试。
- **完整回滚**：同时恢复文件和会话分支，截断检查点之后的消息。

Linux 自动探测 btrfs、ZFS、overlayfs，Windows 探测 ReFS，均可回退到 `git-shadow`（Git ≥ 2.25）。托管工作区还支持 VHDX 和 qcow2 差分磁盘。本机会话不支持快照；托管工作区有终端打开时可能跳过自动检查点。操作前请确认检查点存在，重要代码另做备份。详见[回滚限制](./help/faq.md#上下文与快照)。

## Headless CLI

`owc run` 连接已启动且已配置模型的服务端，默认地址为 `http://127.0.0.1:3210`。在项目目录另开终端，运行一次仓库分析：

```sh
owc run "找出测试入口和运行命令，列出依据的文件路径" --read-only --json
```

`--read-only` 只限制内置工具，不限制 MCP 或扩展工具，也不能替代沙盒。`--json` 每行输出一个 JSON 事件（NDJSON）。退出码：`0` 完成，`1` 参数、连接或执行错误，`2` 遇到需要审批的操作且未指定 `--yolo`。

<details>
<summary>会话、模型、工具限制与远程调用</summary>

- 默认新建会话，工作目录为当前目录；`--cwd` 可指定服务端上的绝对路径。`--session ID` 复用已有会话，不会重新应用新建会话的工具或模型配置。
- `--provider ID` 和 `--model ID` 指定模型，`--fallback-models` 接受最多 3 个以逗号分隔的 `provider/model`。
- `--tools` 指定允许的内置工具，与 `--read-only` 互斥。`--exclude-tools` 排除指定工具。`--yolo` 会自动批准权限请求，只用于受信任的自动化任务。
- `--server URL` 指定服务端；启用令牌认证时设置环境变量 `OWC_ACCESS_TOKEN`。完整选项见 `owc run --help` 和[工具限制](./help/usage.md#工具限制与只读模式)。

</details>

## 扩展与 MCP

在 **设置 → 扩展** 中管理上下文、Agent 预设、PDF 转图片、时间线和 [dsh 同步](./help/dsh-sync.md)等官方扩展。也可把团队常用流程放在项目的 `.owc/` 目录：

| 路径 | 用途 |
|---|---|
| `.owc/skills/<name>/SKILL.md` | 定义可复用的技能。 |
| `.owc/commands/*.md` | 创建 `/命令名` 模板。 |
| `.owc/agents/*.md` | 配置子代理的指令、工具和模型角色。 |
| `.owc/hooks.json` · `.owc/mcp.json` | 配置事件钩子与 MCP 服务，需显式信任项目配置。 |

第三方扩展以服务端账户运行，安装前请审查源码。参见[扩展配置与模板](./help/usage.md#自定义扩展点)和[示例扩展](./examples/extensions/demo/)。

## 性能与资源占用（v1.21.0）

以下为 **v1.21.0 开发版**的[基准测试](./scripts/bench/)结果，不代表模型响应速度。硬件、消息量和扩展配置都会影响结果。

### 不同使用情况的内存占用

| 使用情况 | 会话数 | 每会话消息数 | 会话缓存 | 进程内存 |
|---|---:|---:|---:|---:|
| 单个长会话 | 1 | 5,000 | 10 MB | 88 MB |
| 8 个长会话 | 8 | 5,000 | 80 MB | 154 MB |
| 16 个长会话（默认平衡模式） | 16 | 5,000 | 160 MB | 245 MB |
| 16 个长会话（省内存模式） | 16 | 5,000 | 110 MB | 245 MB |

*进程内存包含运行时预留空间，释放缓存后不会立即下降；省内存模式主要降低会话缓存、索引与后台任务开销。*

### 响应速度与加载

| 项目 | 条件 | 指标 | 结果 |
|---|---|---:|---:|
| 打开长会话 | 5,000 条消息 | 首屏 | 0.05 秒 |
| 滚动消息流 | 5,000 条消息 | 帧率 | 约 60 帧/秒 |
| 输入文字 | 5,000 条消息 | 回显延迟 | 0.03 秒 |
| 翻看历史 | 5,000 条消息 | 每页耗时 | 0.3 毫秒 |
| 新增消息 | 1 条 | 上下文更新 | 0.8 毫秒 |
| 大仓库索引 | 10 万文件 | 冷加载 | 0.22 秒 |
| 大仓库查询 | 10 万文件 | 各查询中最高的 p95 | 15 毫秒 |
| 首次打开页面 | 页面入口 | 脚本体积（gzip） | 130 KB |
| 首次打开页面 | 页面入口 | 样式体积（gzip） | 36 KB |
| 页面空闲 | 60 秒 | CPU 时间 | 0.08 秒 |

*测试环境：Linux / 16 核 CPU / 12 GB 内存 / Chromium 159。首次打开页面后，编辑器与终端等重型功能按需加载。运行模式与性能面板说明见 [性能与资源消耗](./help/usage.md#性能与资源消耗)。*

## 数据、备份与升级

显式设置 `OWC_DATA_DIR` 可指定数据目录。使用默认安装选项时：

| 安装方式 | 默认数据位置 | 升级 | 卸载或停止 |
|---|---|---|---|
| Windows | `%USERPROFILE%\openwebcode` | 覆盖安装新版 MSI | 设置 → 应用 |
| Linux 用户级 | `$XDG_DATA_HOME/openwebcode`，未设置时为 `~/.local/share/openwebcode` | 重跑安装脚本 | `~/.local/bin/owc-uninstall` |
| Linux 系统级 | `/var/lib/openwebcode` | 重跑系统级安装脚本 | `/usr/local/bin/owc-uninstall` |
| Docker Compose | 命名卷挂载到 `/data` | `docker compose pull && docker compose up -d` | `docker compose down` |

**升级前先停服备份**：复制数据目录、`server-settings.json` 所在的设置目录和工作区源码。托管工作区还依赖数据目录中的镜像或 overlay 状态。上表中的卸载或停止方式默认保留持久化数据。详见[配置文件位置](./help/usage.md#配置文件位置)与[更新检查](./help/usage.md#版本号与更新检查)。

## 架构与源码构建

[Web 前端](./web/)（React + Vite）通过 HTTP / WebSocket 连接 [Node.js 服务端](./server/)（Fastify）。服务端负责模型调用、权限、会话和快照，通过标准输入输出上的 JSON-RPC 调用 [C11 执行器](./core/) `owc-exec`，后者负责文件操作、命令、终端和沙盒。`owc run` 也通过服务端 API 工作。

<details>
<summary>从源码构建并启动（Linux）</summary>

准备 Node.js ≥ 24.22.1 与 npm（开发版本见 [.nvmrc](./.nvmrc)）、Git ≥ 2.25、CMake ≥ 3.19、C11 编译器、Python 3 和 bubblewrap。从仓库根目录执行，根目录没有 `package.json`：

```sh
cmake -S core -B build -DCMAKE_BUILD_TYPE=Debug
cmake --build build
npm --prefix server ci && npm --prefix server run build
npm --prefix web ci && npm --prefix web run build
OWC_CORE_PATH="$PWD/build/owc-exec" node server/dist/index.js
```

打开 <http://127.0.0.1:3210>。服务端直接提供 `web/dist` 中的静态文件。若要热更新前端、在 Windows 构建或运行测试，参阅[开发指南](./help/development.md#构建与测试)。

</details>

## 文档

- [使用指南](./help/usage.md) · [工作台与快捷键](./help/usage.md#工作台布局与快捷键) · [移动端与 PWA](./help/usage.md#移动端与-pwa) · [定时任务](./help/usage.md#定时任务cron)
- [常见问题](./help/faq.md) · [故障排查](./help/faq.md#故障排查) · [安装与部署](./packaging/README.md)
- [开发指南](./help/development.md) · [扩展示例](./examples/extensions/demo/) · [更新日志](./CHANGELOG.md) · [反馈问题](https://github.com/snnh/openwebcode/issues)

## 赞助

OpenWebCode 是个人维护的开源项目。如果它为你节省了时间，欢迎[赞助项目](./donate.md)，支持持续开发：

<img src="./assets/donate-wechat.png" alt="微信赞赏码" width="240">

## 特别感谢

- 感谢 **DeepSeek、Kimi-K3、Qwen** 在本项目开发过程中的辅助。
- 感谢社区群友提供的宝贵灵感与反馈。
- 默认的**标准**预设由 OpenWebCode 自行维护，并感谢 **dsh**（DeepSeek Harness）提供的灵感；经典模式的提示词基线段落改编自 [pi-agent](https://github.com/earendil-works/pi)（MIT）。内置拟态预设包含改编自 Kimi Code、DeepSeek Harness、OpenAI Codex、ZCode 与 Pi 的提示词，版权和许可证见[第三方声明](./server/src/extensions/agent-presets/THIRD_PARTY_NOTICES.md)。
- 感谢 [@Shyliuli](https://github.com/Shyliuli) 协助完成龙芯（loongarch64）版本适配与测试。

## 许可证

本项目基于 [Apache-2.0](./LICENSE) 协议开源。
