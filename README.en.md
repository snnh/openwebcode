<div align="center">
  <img src="./assets/icon.png" alt="OpenWebCode" width="96">
  <h1>OpenWebCode</h1>
  <p><strong>A self-hosted AI coding workbench. Explore code, run tests, and review changes in your browser.</strong></p>
  <p>
    <a href="https://github.com/snnh/openwebcode/releases/latest"><img src="https://img.shields.io/github/v/release/snnh/openwebcode" alt="Latest release"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 license"></a>
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Docker-informational" alt="Windows, Linux, and Docker">
  </p>
  <p>English · <a href="./README.md">简体中文</a></p>
  <p>
    <a href="#quick-start">Quick start</a> ·
    <a href="#core-features">Core features</a> ·
    <a href="#permissions-and-sandboxing">Permissions &amp; sandboxing</a> ·
    <a href="#snapshots-and-managed-workspaces">Rollback</a> ·
    <a href="#headless-cli">CLI</a> ·
    <a href="#documentation">Documentation</a>
  </p>
</div>

Install OpenWebCode on the machine that holds your code, connect a model, and ask the agent to track down a bug, edit files, and run tests in your repository. **Closing the browser doesn't stop a running agent task.** As long as the server is running, you can reopen the session to check the results. Set up [remote access](./help/usage.md#远程访问与局域网) to follow progress and approve actions from your phone.

Want to see the approach first? Start in `plan` mode for a read-only investigation. Approve the plan when you're ready, then review the Git diff. If the fix doesn't work, restore just the files and keep the conversation for the next attempt.

## Quick start

Already running a server? Skip to [your first task](#your-first-task). Otherwise, choose one installation method. The Windows x64 and Linux x64 / arm64 packages and the Docker image include Node.js. You'll also need a model endpoint, preferably one that supports tool calls.

This guide covers the main branch, including features that may not be in the latest release. See the [changelog](./CHANGELOG.md) for version details.

### Windows 10 / 11 · x64

1. Download `openwebcode-<version>-windows-x64.msi` from the [latest release](https://github.com/snnh/openwebcode/releases/latest) and install it with administrator privileges.
2. Leave **Launch OpenWebCode** checked to open the browser when setup finishes. Next time, use the desktop shortcut or run `owc` in a new terminal.
3. If the browser doesn't open, visit <http://127.0.0.1:3210>. If you skipped the `PATH` option, run `bin\owc.cmd` from the installation directory.

### Linux · x64 / arm64 / loongarch64

Prebuilt packages require glibc ≥ 2.38. On `loongarch64`, install Node.js ≥ 24.22.1 separately. The default sandbox requires `bubblewrap` and support for unprivileged user namespaces.

Run the [online installer](./packaging/install-online.sh) as a regular user. It selects the latest stable release for your architecture:

```sh
curl -fsSL https://raw.githubusercontent.com/snnh/openwebcode/main/packaging/install-online.sh | bash
```

Start `~/.local/bin/owc`, leave it running, and open <http://127.0.0.1:3210>. Skip the manual start if the systemd service is already running.

Alternatively, download the matching `tar.gz` from [Releases](https://github.com/snnh/openwebcode/releases), verify it against `SHA256SUMS.txt`, extract it, and run `./install.sh`. See [installer options](./packaging/README.en.md#installsh) for custom paths, unattended installs, and automatic startup.

### Docker · Linux amd64 / arm64

Run [Docker Compose](./docker-compose.yml) from the repository root. **To edit a project on the host, configure the bind mount first.** Replace `./workspace` in the commented volume entry with your project path and uncomment both that entry and `OWC_WORKSPACE`. The entrypoint changes ownership of the mounted directory itself. By default only `/data` persists; no host source code is mounted.

```sh
docker compose up -d
docker compose logs -f openwebcode
```

When you see `访问链接` (access link), press `Ctrl+C` to stop following the logs. The container keeps running. The port is only published on the host's loopback interface, so open `http://127.0.0.1:3210/?token=<token>` on the host, substituting the token from the logs. **Keep the link and logs private.** Choose `/workspace` inside the container when creating a session.

<details>
<summary>Run the image without Compose</summary>

This starts with an empty workspace. To edit an existing project, add `-v /absolute/path/to/project:/workspace:rw` before the image name and make sure the container's `node` user has access.

```sh
docker run -d --name openwebcode --restart unless-stopped \
  -p 127.0.0.1:3210:3210 -v openwebcode-data:/data \
  ghcr.io/snnh/openwebcode:latest
docker logs -f openwebcode
```

If the host restricts user namespaces or mount operations, `bubblewrap` refuses to run commands rather than silently reducing isolation. See [container sandbox limits](./packaging/README.en.md#sandbox-capabilities-and-limits).

</details>

### Your first task

1. **Connect a model.** Open **Settings → Models → Add model provider**. Choose the API type, enter the base URL and any required API key, and test the connection. Enable and save the provider, then refresh the list or add a model manually.
2. **Choose a repository.** Click **+** in the sidebar, select a project directory on the server and a model, and keep the default sandbox. Choose `ask` if you want to approve each write.
3. **Investigate before editing.** Switch to `plan` in the composer and try the prompt below. Check the paths and test commands in the plan before approving it.

> Find out how this project runs tests. Pick a function that lacks an edge-case test. Show me its location, the test cases you'd add, and the command to run them. Don't edit files yet.

Can't connect or see any models? Check the [provider FAQ](./help/faq.md#模型与服务商). If the UI works but commands fail, check the [sandbox requirements](#permissions-and-sandboxing).

## Core features

| Task | How it works |
|---|---|
| Diagnose and verify a fix | Search files and symbols, build and test in a persistent shell, inspect failures in Problems, then review diffs, stage files, and commit in Source Control. |
| Explore alternatives | Use `code` for direct execution, `plan` for approval before edits, or `goal` to keep working toward a target. Fork a conversation to try two implementations. |
| Track long tasks | Delegate parallel research to sub-agents or enable Swarm. Use Timeline (experimental) to check progress and blockers, leave comments, export the task tree, or generate reports with a fast model. |
| Switch models | Change models for the next turn without interrupting a request. Configure up to three fallbacks and a separate fast model for summaries and titles. |
| Manage context and costs | Inspect token usage, cache hits, and estimated costs in USD or CNY. Retrieve long logs on demand and compact context automatically near the window limit. |
| Reuse results | Group or archive sessions and export HTML, Markdown, or JSONL. Optional [Chat mode](./help/usage.md#chat-模式) keeps its own sessions and permissions. |

OpenWebCode supports **Anthropic Messages**, **OpenAI Chat Completions**, **OpenAI Responses**, **Google Gemini `generateContent`**, and compatible endpoints such as those offered by DeepSeek, Qwen, and Ollama. Tool calls, images, audio, reasoning, and web access depend on the model and protocol. See [models and costs](./help/usage.md#模型与成本) and [web access](./help/usage.md#联网代理与离线模式).

### Composer shortcuts

| Input | Action |
|---|---|
| `@README.md` | Include a workspace file in your message. Type `@` for path completion. |
| `!git status` | Run a command under the same approval and sandbox rules as the `bash` tool. |
| `/init` | Analyze the project and create or update `AGENTS.md` at its root. |
| `/compact` · `/compact tools` | Summarize with the fast model or condense tool results using rules. |
| `/clear` | Clear the context visible to the model without deleting session history. |
| `/help` | Show keyboard shortcuts. |

Text sent during a run joins the next turn without interrupting the current operation. See the [composer guide](./help/usage.md#输入框) and [controls during a run](./help/usage.md#运行中操作).

## Permissions and sandboxing

**Permissions decide which actions need approval. The sandbox limits file and network access for commands.** These are independent controls. New workspace sessions default to `review`, which allows file edits automatically.

| Mode | Default behavior |
|---|---|
| `ask` | Ask before writing files or running commands. |
| `acceptEdits` | Allow file edits automatically but ask before running commands. |
| `review` | Allow reads and edits. Route commands and tests through rules, a review model, or human approval. MCP and extension tools require confirmation by default. |
| `yolo` | Approve routine operations automatically without disabling the sandbox. `git_commit` still requires confirmation by default, and `plan` still requires approval. |

- **Windows** defaults to AppContainer. Windows Sandbox provides a separate VM per session. Job Object only limits resources; it doesn't isolate files or the network.
- **Linux / Docker** defaults to bubblewrap and refuses to run commands if isolation is unavailable. Landlock is an explicit alternative, but it doesn't enforce `denyPaths` for commands. Network denial covers only TCP and requires ABI 4.
- **Project configuration**: the workbench ignores `.owc/hooks.json` and `.owc/mcp.json` by default. Review them before trusting a newly cloned project.

> [!WARNING]
> **Local sessions start without a sandbox by default. The remote terminal always runs outside the sandbox as the server account.** Unlike `!` in the composer, the remote terminal requires TOTP and a specific loopback or LAN address. Off-loopback listeners require an access token. Restrict remote access, put an HTTPS reverse proxy in front of the server, and consider enabling TOTP. See [remote access](./help/usage.md#远程访问与局域网) and [remote terminal](./help/usage.md#远程终端).

**Self-hosted doesn't mean offline.** Sessions live on your server, but context sent to external models may include source code and tool output. Offline mode doesn't block model, web tool, or MCP requests. API keys are stored in plaintext in `provider-profiles.json`. Protect the data directory and its backups.

## Snapshots and managed workspaces

By default, workspace sessions create a checkpoint before each user message. You can switch to manual checkpoints. **Close the session terminal before rolling back**, then choose:

- **Files only**: restore the workspace and keep the conversation so the agent can learn from the failed attempt.
- **Full rollback**: restore files and the active conversation branch, discarding messages after the checkpoint.

Linux probes btrfs, ZFS, and overlayfs; Windows probes ReFS. Both can fall back to `git-shadow` (Git ≥ 2.25). Managed workspaces also support VHDX and qcow2 differencing disks. Local sessions don't support snapshots, and managed workspaces may skip automatic checkpoints while a terminal is open. Check that a snapshot exists and back up important code separately. See [rollback limits](./help/faq.md#上下文与快照).

## Headless CLI

`owc run` connects to a **running server with a configured model**, by default at `http://127.0.0.1:3210`. Open a second terminal in your project directory and try a repository analysis:

```sh
owc run "Find the test entry points and commands. Cite the files that define them." --read-only --json
```

`--read-only` limits built-in tools only. It doesn't restrict MCP or extension tools or replace the sandbox. `--json` emits one JSON event per line (NDJSON). Exit codes: `0` for completion, `1` for an argument, connection, or execution error, and `2` for an approval request without `--yolo`.

<details>
<summary>Sessions, models, tool limits, and remote servers</summary>

- By default the CLI creates a session in the current directory. Use `--cwd` for an absolute path on the server. `--session ID` resumes an existing session without applying new-session tool or model settings.
- Select a model with `--provider ID` and `--model ID`. `--fallback-models` accepts up to three comma-separated `provider/model` entries.
- `--tools` selects allowed built-in tools and conflicts with `--read-only`. Use `--exclude-tools` to exclude specific tools. `--yolo` automatically approves permission requests; reserve it for trusted automation.
- Set `--server URL` for a remote server and `OWC_ACCESS_TOKEN` for token authentication. See `owc run --help` and [tool restrictions](./help/usage.md#工具限制与只读模式) for details.

</details>

## Extensions and MCP

Manage official extensions in **Settings → Extensions**, including context management, agent presets, PDF conversion, Timeline, and [dsh sync](./help/dsh-sync.en.md). Share team workflows through the project's `.owc/` directory:

| Path | Purpose |
|---|---|
| `.owc/skills/<name>/SKILL.md` | Define a reusable skill. |
| `.owc/commands/*.md` | Create a `/command` template. |
| `.owc/agents/*.md` | Set instructions, tools, and model roles for sub-agents. |
| `.owc/hooks.json` · `.owc/mcp.json` | Configure event hooks and MCP servers. Requires explicit trust in project configuration. |

Third-party extensions run as the server account. Review their source before installation. See [configuration and templates](./help/usage.md#自定义扩展点) and the [example extension](./examples/extensions/demo/).

## Performance and resource usage (v1.21.0)

These [benchmarks](./scripts/bench/) cover a **v1.21.0 development build**, not model response times. Results vary with hardware, session size, and extensions.

### Memory usage by scenario

| Scenario | Sessions | Messages / session | Session cache | Process memory |
|---|---:|---:|---:|---:|
| Single long session | 1 | 5,000 | 10 MB | 88 MB |
| Eight long sessions | 8 | 5,000 | 80 MB | 154 MB |
| Sixteen long sessions (default Balanced) | 16 | 5,000 | 160 MB | 245 MB |
| Sixteen long sessions (Memory mode) | 16 | 5,000 | 110 MB | 245 MB |

*Process memory includes reserved runtime space and does not drop immediately after caches are released; Memory mode mainly reduces session cache, index, and background task overhead.*

### Responsiveness and load

| Task | Condition | Metric | Result |
|---|---|---:|---:|
| Open a long session | 5,000 messages | First screen | 0.05 s |
| Scroll messages | 5,000 messages | Frame rate | about 60 fps |
| Type text | 5,000 messages | Echo latency | 0.03 s |
| Page back | 5,000 messages | Per page | 0.3 ms |
| Add a message | 1 message | Context update | 0.8 ms |
| Repository index | 100k files | Cold load | 0.22 s |
| Repository query | 100k files | Highest p95 across queries | 15 ms |
| First page load | Entry | Script (gzip) | 130 KB |
| First page load | Entry | CSS (gzip) | 36 KB |
| Idle page | 60 s | CPU time | 0.08 s |

*Test machine: Linux / 16 vCPU / 12 GB RAM / Chromium 159. The editor and terminal load on demand after first paint. Runtime modes and the Performance panel are documented in the [performance guide](./help/usage.md#性能与资源消耗).*

## Data, backups, and upgrades

Set `OWC_DATA_DIR` to choose a data directory. With the default installation options:

| Installation | Default data location | Upgrade | Uninstall or stop |
|---|---|---|---|
| Windows | `%USERPROFILE%\openwebcode` | Install the new MSI over the old version | Settings → Apps |
| Linux, per user | `$XDG_DATA_HOME/openwebcode`, or `~/.local/share/openwebcode` if unset | Rerun the installer | `~/.local/bin/owc-uninstall` |
| Linux, system-wide | `/var/lib/openwebcode` | Rerun the system installer | `/usr/local/bin/owc-uninstall` |
| Docker Compose | Named volume mounted at `/data` | `docker compose pull && docker compose up -d` | `docker compose down` |

**Before upgrading, stop the server and back up** the data directory, the settings directory containing `server-settings.json`, and your source tree. Managed workspaces also depend on disk images or overlay state in the data directory. The uninstall and stop methods above keep persistent data by default. See [configuration paths](./help/usage.md#配置文件位置) and [update checks](./help/usage.md#版本号与更新检查).

## Architecture and source builds

The [web client](./web/) (React + Vite) connects to the [Node.js server](./server/) (Fastify) over HTTP and WebSocket. The server manages model requests, permissions, sessions, and snapshots. It calls the [C11 executor](./core/), `owc-exec`, over JSON-RPC on stdio for file operations, commands, terminals, and sandboxing. `owc run` uses the same server API.

<details>
<summary>Build and run from source on Linux</summary>

Install Node.js ≥ 24.22.1 with npm (see [.nvmrc](./.nvmrc) for the development version), Git ≥ 2.25, CMake ≥ 3.19, a C11 compiler, Python 3, and bubblewrap. Run these commands from the repository root, which has no `package.json`:

```sh
cmake -S core -B build -DCMAKE_BUILD_TYPE=Debug
cmake --build build
npm --prefix server ci && npm --prefix server run build
npm --prefix web ci && npm --prefix web run build
OWC_CORE_PATH="$PWD/build/owc-exec" node server/dist/index.js
```

Open <http://127.0.0.1:3210>. The frontend loads directly from `web/dist` via the Node.js server. For frontend hot reload, Windows builds, and tests, see the [development guide](./help/development.md#构建与测试).

</details>

## Documentation

- [Installation and deployment](./packaging/README.en.md) · [dsh sync](./help/dsh-sync.en.md) · [Example extension](./examples/extensions/demo/) · [Report an issue](https://github.com/snnh/openwebcode/issues)
- [User guide](./help/usage.md) · [Workbench and shortcuts](./help/usage.md#工作台布局与快捷键) · [Mobile and PWA](./help/usage.md#移动端与-pwa) · [Scheduled tasks](./help/usage.md#定时任务cron) (Chinese)
- [FAQ](./help/faq.md) · [Troubleshooting](./help/faq.md#故障排查) · [Development guide](./help/development.md) · [Changelog](./CHANGELOG.md) (Chinese)

## Sponsor

OpenWebCode is maintained by one developer. If it saves you time, consider [supporting the project](./donate.md):

<img src="./assets/donate-wechat.png" alt="WeChat donation QR code" width="240">

## Acknowledgments

- Thanks to **DeepSeek, Kimi-K3, and Qwen** for assisting during development.
- Thanks to community members for their valuable inspiration and feedback.
- The default **standard** preset is maintained by OpenWebCode, with inspiration from **dsh** (DeepSeek Harness). The classic prompt baseline is adapted from [pi-agent](https://github.com/earendil-works/pi) (MIT). Mimicry presets include prompt text adapted from Kimi Code, DeepSeek Harness, OpenAI Codex, ZCode, and Pi; see the [third-party notices](./server/src/extensions/agent-presets/THIRD_PARTY_NOTICES.md) for copyright and license details.
- Thanks to [@Shyliuli](https://github.com/Shyliuli) for helping adapt and test the Loongson (loongarch64) build.

## License

This project is open source under [Apache-2.0](./LICENSE).
