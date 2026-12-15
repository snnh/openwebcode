#!/bin/sh
# Portable smoke tests for packaging/install.sh. Run on Linux or Git Bash:
#   sh packaging/test-install.sh
set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)
WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/owc-install-test.XXXXXX")
trap 'rm -rf "$WORK_DIR"' EXIT HUP INT TERM

# 安全护栏：uninstall.sh 会执行 `systemctl disable --now openwebcode`。
# 在「本机正在运行 openwebcode」的机器上直接跑本测试会把宿主服务停掉（本地开发很常见）；
# 因此默认用退出码 1 的 systemctl 桩屏蔽所有服务操作，测试只校验脚本产出的文件与文案。
# 需要真实验证 systemd 行为时（CI 容器内）显式设 OWC_INSTALL_TEST_REAL_SYSTEMCTL=1。
# 同一护栏的第二层：把默认 unit 目录指到测试工作区，避免读到/写到宿主真实的 unit
# （宿主若已安装并运行 openwebcode，默认路径下就有 openwebcode.service）。
export OWC_SYSTEMD_UNIT_DIR="$WORK_DIR/default-units"
# 允许测试用 OWC_INSTALL_IS_ROOT 覆盖真实 uid 分支（install.sh/uninstall.sh 要求显式开启）
export OWC_INSTALL_TEST_HOOKS=1
mkdir -p "$OWC_SYSTEMD_UNIT_DIR"

if [ "${OWC_INSTALL_TEST_REAL_SYSTEMCTL:-0}" != 1 ]; then
    STUB_BIN="$WORK_DIR/stub-bin"
    mkdir -p "$STUB_BIN"
    printf '%s\n' '#!/bin/sh' 'exit 1' > "$STUB_BIN/systemctl"
    chmod +x "$STUB_BIN/systemctl"
    PATH="$STUB_BIN:$PATH"
    export PATH
fi

fail() {
    echo "test-install.sh: $1" >&2
    exit 1
}

make_package() {
    package_dir=$1
    mkdir -p "$package_dir/bin" "$package_dir/server/dist" "$package_dir/web/dist"
    cp "$SCRIPT_DIR/install.sh" "$package_dir/install.sh"
    cp "$SCRIPT_DIR/uninstall.sh" "$package_dir/uninstall.sh"
    cp "$SCRIPT_DIR/purge-dsh-compat.sh" "$package_dir/purge-dsh-compat.sh"
    cp "$SCRIPT_DIR/../scripts/purge-dsh-compat.mjs" "$package_dir/purge-dsh-compat.mjs"
    printf '%s\n' '#!/bin/sh' 'exit 0' > "$package_dir/bin/owc-exec"
    chmod +x "$package_dir/bin/owc-exec"
    : > "$package_dir/server/dist/index.js"
    : > "$package_dir/server/dist/cli.js"
    : > "$package_dir/web/dist/index.html"
}

PACKAGE="$WORK_DIR/package"
PREFIX="$WORK_DIR/prefix with 'quote'"
DATA_DIR="$WORK_DIR/data dir"
make_package "$PACKAGE"
mkdir -p "$PACKAGE/node/bin"
REAL_NODE=$(command -v node)
printf '%s\n' \
    '#!/bin/sh' \
    'if [ -n "${TEST_OUT:-}" ]; then' \
    '    printf "%s|%s|%s\n" "$OWC_PORT" "$OWC_DATA_DIR" "$OWC_HOST" > "$TEST_OUT"' \
    '    exit 0' \
    'fi' \
    'if [ "${1:-}" = "-p" ]; then printf "24.22.1\n"; exit 0; fi' \
    "exec \"$REAL_NODE\" \"\$@\"" \
    > "$PACKAGE/node/bin/node"
chmod +x "$PACKAGE/node/bin/node"

# stdin/stdout are redirected deliberately: no --yes-like prompt is permitted
# in non-interactive automation. The supplied options must become launcher
# defaults, including paths that require shell quoting.
HOME="$WORK_DIR/home" "$PACKAGE/install.sh" \
    --prefix "$PREFIX" --port 04312 --data-dir "$DATA_DIR" --host localhost \
    < /dev/null > "$WORK_DIR/install.out" 2>&1
! grep -q '安装配置' "$WORK_DIR/install.out" || fail "non-TTY install prompted"
[ -x "$PREFIX/bin/owc" ] || fail "launcher was not installed"
[ -d "$PREFIX/lib/openwebcode/node" ] || fail "bundled Node.js was not copied"
sh -n "$PREFIX/bin/owc"
TEST_OUT="$WORK_DIR/launcher.env" "$PREFIX/bin/owc" run ignored
IFS= read -r ACTUAL < "$WORK_DIR/launcher.env"
[ "$ACTUAL" = "4312|$DATA_DIR|localhost" ] || fail "launcher defaults were not preserved: $ACTUAL"

# ---- --purge-dsh-compat：显式清理旧兼容模式资产与用户数据 ----
CUSTOM_DSH_UI="$WORK_DIR/custom-dsh-ui"
mkdir -p "$PREFIX/lib/openwebcode/server/assets/dsh-web" \
    "$PREFIX/lib/openwebcode/server/assets/dsh-bridge" \
    "$DATA_DIR/dsh-plugins/example" "$CUSTOM_DSH_UI"
printf 'keep\n' > "$CUSTOM_DSH_UI/keep"
printf '{}\n' > "$DATA_DIR/dsh.json"
printf '{"overrides":{"dshCompatEnabled":true,"dshPort":3211,"dshUiPath":"%s","defaultLanguage":"en"}}\n' \
    "$CUSTOM_DSH_UI" > "$DATA_DIR/server-settings.json"
HOME="$WORK_DIR/home" "$PACKAGE/install.sh" \
    --prefix "$PREFIX" --data-dir "$DATA_DIR" --host localhost --purge-dsh-compat --yes \
    > "$WORK_DIR/purge.out" 2>&1
[ ! -e "$DATA_DIR/dsh-plugins" ] || fail "purge did not remove dsh-plugins"
[ ! -e "$DATA_DIR/dsh.json" ] || fail "purge did not remove dsh.json"
! grep -q 'dshCompatEnabled\|dshPort\|dshUiPath' "$DATA_DIR/server-settings.json" || \
    fail "purge did not strip dsh settings keys"
grep -q '"defaultLanguage": "en"' "$DATA_DIR/server-settings.json" || \
    fail "purge changed unrelated settings"
[ -f "$CUSTOM_DSH_UI/keep" ] || fail "purge deleted custom dshUiPath directory"
[ ! -e "$PREFIX/lib/openwebcode/server/assets/dsh-web" ] || fail "purge left dsh-web"
[ ! -e "$PREFIX/lib/openwebcode/server/assets/dsh-bridge" ] || fail "purge left dsh-bridge"

# Environment variables still override the generated defaults at run time.
TEST_OUT="$WORK_DIR/launcher.override.env" \
OWC_PORT=4999 OWC_DATA_DIR="$WORK_DIR/override" OWC_HOST=127.0.0.1 \
    "$PREFIX/bin/owc" run ignored
IFS= read -r ACTUAL < "$WORK_DIR/launcher.override.env"
[ "$ACTUAL" = "4999|$WORK_DIR/override|127.0.0.1" ] || fail "runtime override was ignored: $ACTUAL"

# A package without bundled Node.js must work with --use-system-node only after
# validating a >= 24.22.1 executable resolved from PATH, and must not copy node/.
SYSTEM_PACKAGE="$WORK_DIR/system-package"
SYSTEM_PREFIX="$WORK_DIR/system-prefix"
SYSTEM_BIN="$WORK_DIR/system-bin"
make_package "$SYSTEM_PACKAGE"
mkdir -p "$SYSTEM_BIN"
printf '%s\n' \
    '#!/bin/sh' \
    'if [ "${1:-}" = "-p" ]; then' \
    '    case "${2:-}" in' \
    '        process.versions.node) printf "24.22.1\n" ;;' \
    '        *) printf "%064d\n" 7 ;;' \
    '    esac' \
    '    exit 0' \
    'fi' \
    'exit 0' \
    > "$SYSTEM_BIN/node"
chmod +x "$SYSTEM_BIN/node"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$SYSTEM_PREFIX" --port 3001 --data-dir "$WORK_DIR/system-data" \
    --host 127.0.0.1 --use-system-node > "$WORK_DIR/system-install.out" 2>&1
[ ! -e "$SYSTEM_PREFIX/lib/openwebcode/node" ] || fail "--use-system-node copied bundled Node.js"
grep -F "OWC_NODE='$SYSTEM_BIN/node'" "$SYSTEM_PREFIX/bin/owc" >/dev/null || \
    fail "system Node.js path was not pinned in launcher"

# ---- Node.js 版本不足时的「帮助升级」----
# 1) 包内自带 Node 时，旧系统 Node 不应让安装失败：非交互直接降级到包内运行时。
OLD_BIN="$WORK_DIR/old-node-bin"
mkdir -p "$OLD_BIN"
printf '%s\n' \
    '#!/bin/sh' \
    'if [ "${1:-}" = "-p" ]; then printf "20.11.1\n"; exit 0; fi' \
    'exit 0' \
    > "$OLD_BIN/node"
chmod +x "$OLD_BIN/node"
BUNDLED_FALLBACK_PREFIX="$WORK_DIR/bundled-fallback-prefix"
PATH="$OLD_BIN:$PATH" HOME="$WORK_DIR/home" "$PACKAGE/install.sh" \
    --yes --prefix "$BUNDLED_FALLBACK_PREFIX" --port 3101 --data-dir "$WORK_DIR/bf-data" \
    --host 127.0.0.1 --use-system-node > "$WORK_DIR/bundled-fallback.out" 2>&1
[ -d "$BUNDLED_FALLBACK_PREFIX/lib/openwebcode/node" ] || \
    fail "too-old system Node.js did not fall back to the bundled runtime"
if grep -q "$OLD_BIN/node" "$BUNDLED_FALLBACK_PREFIX/bin/owc"; then
    fail "fallback launcher still pins the too-old system Node.js"
fi
grep -q '低于 24.22.1' "$WORK_DIR/bundled-fallback.out" || \
    fail "fallback did not explain the system Node.js version problem"

# 2) 包内没有 Node 且未加 --upgrade-node：给出升级指引后失败，不静默降级。
if PATH="$OLD_BIN:$PATH" HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$WORK_DIR/old-prefix" --port 3102 --data-dir "$WORK_DIR/old-data" \
    --host 127.0.0.1 --use-system-node > "$WORK_DIR/old-node.out" 2>&1; then
    fail "too-old system Node.js without --upgrade-node was accepted"
fi
grep -q -- '--upgrade-node' "$WORK_DIR/old-node.out" || \
    fail "too-old system Node.js did not point at --upgrade-node"
grep -q 'nvm install 24.22.1' "$WORK_DIR/old-node.out" || \
    fail "too-old system Node.js did not print the upgrade command"

# 3) --upgrade-node：没有 nvm 时下载官方发行包到安装目录（自包含），并做 SHASUMS 校验。
#    用桩 curl 提供本地 fixture，避免测试依赖网络。
DL_FIXTURE="$WORK_DIR/node-download-fixture"
mkdir -p "$DL_FIXTURE/node-v24.22.1-linux-x64/bin"
printf '%s\n' \
    '#!/bin/sh' \
    'if [ "${1:-}" = "-p" ]; then printf "24.22.1\n"; exit 0; fi' \
    'exit 0' \
    > "$DL_FIXTURE/node-v24.22.1-linux-x64/bin/node"
chmod +x "$DL_FIXTURE/node-v24.22.1-linux-x64/bin/node"
( cd "$DL_FIXTURE" && tar -czf node-v24.22.1-linux-x64.tar.gz node-v24.22.1-linux-x64 )
DL_SHA=$(sha256sum "$DL_FIXTURE/node-v24.22.1-linux-x64.tar.gz" | awk '{ print $1 }')
printf '%s  %s\n' "$DL_SHA" 'node-v24.22.1-linux-x64.tar.gz' > "$DL_FIXTURE/SHASUMS256.txt"
CURL_BIN="$WORK_DIR/curl-bin"
mkdir -p "$CURL_BIN"
printf '%s\n' \
    '#!/bin/sh' \
    'for arg in "$@"; do last=$arg; done' \
    'case "$last" in' \
    '    *SHASUMS256.txt) cat "$DL_FIXTURE/SHASUMS256.txt" ;;' \
    '    *linux-x64.tar.gz) cat "$DL_FIXTURE/node-v24.22.1-linux-x64.tar.gz" ;;' \
    '    *) exit 1 ;;' \
    'esac' \
    > "$CURL_BIN/curl"
chmod +x "$CURL_BIN/curl"
DL_PREFIX="$WORK_DIR/download-prefix"
PATH="$OLD_BIN:$CURL_BIN:$PATH" HOME="$WORK_DIR/home" DL_FIXTURE="$DL_FIXTURE" \
    "$SYSTEM_PACKAGE/install.sh" --yes --prefix "$DL_PREFIX" --port 3103 \
    --data-dir "$WORK_DIR/dl-data" --host 127.0.0.1 --use-system-node --upgrade-node \
    > "$WORK_DIR/download-install.out" 2>&1
[ -x "$DL_PREFIX/lib/openwebcode/node/bin/node" ] || \
    fail "--upgrade-node did not install a self-contained Node.js runtime"
grep -F 'OWC_NODE="$OWC_HOME/node/bin/node"' "$DL_PREFIX/bin/owc" >/dev/null || \
    fail "--upgrade-node launcher does not use the downloaded runtime"

# 非回环安装不再把令牌写进启动器：访问令牌由服务端首次启动自动生成并持久化到
# <数据目录>/access-token。启动器保持 755（不含秘密），输出引导用户查看访问链接。
TOKEN_PREFIX="$WORK_DIR/token-prefix"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$TOKEN_PREFIX" --port 3002 --data-dir "$WORK_DIR/token-data" \
    --host 0.0.0.0 --use-system-node > "$WORK_DIR/token-install.out" 2>&1
sh -n "$TOKEN_PREFIX/bin/owc"
if grep -q 'OWC_DEFAULT_ACCESS_TOKEN\|OWC_ACCESS_TOKEN=' "$TOKEN_PREFIX/bin/owc"; then
    fail "launcher must not embed an access token"
fi
case $(uname -s) in
    MINGW*|MSYS*|CYGWIN*) : ;;
    *)
        [ "$(stat -c %a "$TOKEN_PREFIX/bin/owc")" = "755" ] || \
            fail "launcher is not mode 755"
        ;;
esac
grep -q '访问令牌由服务端首次启动自动生成' "$WORK_DIR/token-install.out" || \
    fail "non-loopback install did not explain token auto-generation"
grep -q '访问链接' "$WORK_DIR/token-install.out" || \
    fail "non-loopback install did not point at the access link"

# --lan 是 --host 0.0.0.0 的快捷方式；与 --host 互斥。
LAN_PREFIX="$WORK_DIR/lan-prefix"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$LAN_PREFIX" --port 3003 --data-dir "$WORK_DIR/lan-data" \
    --lan --use-system-node > "$WORK_DIR/lan-install.out" 2>&1
grep -F "OWC_DEFAULT_HOST='0.0.0.0'" "$LAN_PREFIX/bin/owc" >/dev/null || \
    fail "--lan did not set the launcher host default to 0.0.0.0"
if HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" --yes --prefix "$WORK_DIR/lan-conflict" \
    --port 3000 --data-dir "$DATA_DIR" --lan --host 127.0.0.1 > /dev/null 2>&1; then
    fail "--lan combined with --host was accepted"
fi

# 服务端已生成访问令牌时（如服务已启动），安装结尾直接打印一键访问链接。
LINK_PREFIX="$WORK_DIR/link-prefix"
LINK_DATA="$WORK_DIR/link-data"
mkdir -p "$LINK_DATA"
LINK_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
printf '%s\n' "$LINK_TOKEN" > "$LINK_DATA/access-token"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$LINK_PREFIX" --port 3004 --data-dir "$LINK_DATA" \
    --host 192.168.99.99 --use-system-node > "$WORK_DIR/link-install.out" 2>&1
grep -F "访问链接: http://192.168.99.99:3004/?token=$LINK_TOKEN" "$WORK_DIR/link-install.out" >/dev/null || \
    fail "install did not print the one-click access link"
# 未显式 --open-firewall 时不得出现防火墙动作。
if grep -q '防火墙已放行' "$WORK_DIR/link-install.out"; then
    fail "firewall was touched without --open-firewall"
fi

# 默认 prefix/数据目录按 uid 分层：root 系统级、普通用户用户级。
# 直接提取 default_prefix/default_data_dir 函数测试（同 validate_version 的方式）。
sed -n '/^default_prefix() {/,/^}/p' "$SCRIPT_DIR/install.sh" > "$WORK_DIR/defaults.sh"
sed -n '/^default_data_dir() {/,/^}/p' "$SCRIPT_DIR/install.sh" >> "$WORK_DIR/defaults.sh"
[ -s "$WORK_DIR/defaults.sh" ] || fail "could not extract default_prefix/default_data_dir"
DEFAULTS=$(. "$WORK_DIR/defaults.sh" && IS_ROOT=0 HOME=/home/u XDG_DATA_HOME= && default_prefix && default_data_dir && IS_ROOT=1 && default_prefix && default_data_dir)
[ "$DEFAULTS" = "/home/u/.local
/home/u/.local/share/openwebcode
/usr/local
/var/lib/openwebcode" ] || fail "uid-based defaults wrong: $DEFAULTS"

# root 分支的 systemd unit：系统级目录 + 系统级 unit 内容（经 OWC_INSTALL_IS_ROOT
# 与 OWC_SYSTEMD_UNIT_DIR 覆盖，无需真 root）；未传 --enable-service 时不启用服务。
UNIT_PREFIX="$WORK_DIR/unit-prefix"
UNIT_DIR="$WORK_DIR/units"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UNIT_DIR" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UNIT_PREFIX" --port 3005 --data-dir "$WORK_DIR/unit-data" \
    --host 127.0.0.1 --use-system-node --with-systemd > "$WORK_DIR/unit-install.out" 2>&1
[ -f "$UNIT_DIR/openwebcode.service" ] || fail "systemd unit was not written"
grep -q '^Wants=network-online.target$' "$UNIT_DIR/openwebcode.service" || \
    fail "system unit is missing Wants=network-online.target"
grep -q '^WantedBy=multi-user.target$' "$UNIT_DIR/openwebcode.service" || \
    fail "system unit is not WantedBy=multi-user.target"
grep -F "ExecStart=$UNIT_PREFIX/bin/owc" "$UNIT_DIR/openwebcode.service" >/dev/null || \
    fail "system unit ExecStart does not point at the launcher"
grep -q '启用服务: systemctl daemon-reload && systemctl enable --now openwebcode' "$WORK_DIR/unit-install.out" || \
    fail "system install did not print the system-level enable hint"
if grep -q '服务已启用并启动' "$WORK_DIR/unit-install.out"; then
    fail "service was enabled without --enable-service"
fi

# Strict option validation must fail before any destructive copy.
if HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --yes --prefix relative \
    --port 3000 --data-dir "$DATA_DIR" --host 127.0.0.1 > /dev/null 2>&1; then
    fail "relative prefix was accepted"
fi
if HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --yes --prefix /tmp/.. \
    --port 3000 --data-dir "$DATA_DIR" --host 127.0.0.1 > /dev/null 2>&1; then
    fail "root-equivalent prefix was accepted"
fi
if HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --yes --prefix "$WORK_DIR/invalid-port" \
    --port 0 --data-dir "$DATA_DIR" --host 127.0.0.1 > /dev/null 2>&1; then
    fail "invalid port was accepted"
fi

# install-online.sh 的版本校验须接受 semver 预发布（当前发布线为
# 1.0.0-beta.x，latest 查询路径剥 v 后也会得到该形态），同时拒绝明显非法
# 输入。直接提取脚本中的 validate_version 函数测试，不经网络下载。
sed -n '/^validate_version() {/,/^}/p' "$SCRIPT_DIR/install-online.sh" > "$WORK_DIR/validate.sh"
[ -s "$WORK_DIR/validate.sh" ] || fail "could not extract validate_version from install-online.sh"
(. "$WORK_DIR/validate.sh" && validate_version "1.0.0-beta.5") || fail "1.0.0-beta.5 was rejected"
(. "$WORK_DIR/validate.sh" && validate_version "1.0.0") || fail "1.0.0 was rejected"
if (. "$WORK_DIR/validate.sh" && validate_version "not a version"); then
    fail "garbage version string was accepted"
fi

# ---- uninstall.sh：完整撤销安装（systemd unit、运行时、启动器、卸载器自身） ----
UNINST_PREFIX="$WORK_DIR/uninst-prefix"
UNINST_DATA="$WORK_DIR/uninst-data"
UNINST_UNITS="$WORK_DIR/uninst-units"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UNINST_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UNINST_PREFIX" --port 3006 --data-dir "$UNINST_DATA" \
    --host 127.0.0.1 --use-system-node --with-systemd > /dev/null 2>&1
[ -x "$UNINST_PREFIX/bin/owc-uninstall" ] || fail "uninstaller was not installed"
mkdir -p "$UNINST_DATA"
: > "$UNINST_DATA/marker"
HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UNINST_UNITS" \
    "$UNINST_PREFIX/bin/owc-uninstall" --yes --data-dir "$UNINST_DATA" > "$WORK_DIR/uninstall.out" 2>&1
[ ! -e "$UNINST_PREFIX/lib/openwebcode" ] || fail "uninstall left lib/openwebcode behind"
[ ! -e "$UNINST_PREFIX/bin/owc" ] || fail "uninstall left the launcher behind"
[ ! -e "$UNINST_PREFIX/bin/owc-uninstall" ] || fail "uninstall left the uninstaller itself behind"
[ ! -e "$UNINST_UNITS/openwebcode.service" ] || fail "uninstall left the systemd unit behind"
[ -f "$UNINST_DATA/marker" ] || fail "uninstall removed data without --purge-data"

# --purge-data 才删除数据目录；对未安装路径必须报错。
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UNINST_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UNINST_PREFIX" --port 3006 --data-dir "$UNINST_DATA" \
    --host 127.0.0.1 --use-system-node > /dev/null 2>&1
HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UNINST_UNITS" \
    "$UNINST_PREFIX/bin/owc-uninstall" --yes --data-dir "$UNINST_DATA" --purge-data > /dev/null 2>&1
[ ! -e "$UNINST_DATA" ] || fail "--purge-data did not remove the data directory"
if HOME="$WORK_DIR/home" "$SYSTEM_PACKAGE/uninstall.sh" --yes --prefix "$WORK_DIR/no-such-install" > /dev/null 2>&1; then
    fail "uninstall accepted a prefix without an installation"
fi

# ---- 既有安装检测：无 unit → 全新安装，非 TTY 仅打印检测状态 ----
grep -q '未检测到既有 systemd 服务' "$WORK_DIR/install.out" || \
    fail "fresh install did not print the detection status"
# 安装结尾应给出 PATH 指引（测试 prefix 不在 PATH 中）
grep -q '不在 PATH' "$WORK_DIR/install.out" || \
    fail "install did not print the PATH hint"

# ---- 重跑同路径安装（无 unit）：启动器变量保留为默认值，命令行参数仍优先 ----
HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --prefix "$PREFIX" \
    < /dev/null > "$WORK_DIR/rerun.out" 2>&1
grep -F "OWC_DEFAULT_PORT='4312'" "$PREFIX/bin/owc" >/dev/null || \
    fail "rerun did not preserve the launcher port"
grep -F "OWC_DEFAULT_DATA_DIR='$DATA_DIR'" "$PREFIX/bin/owc" >/dev/null || \
    fail "rerun did not preserve the launcher data dir"
grep -F "OWC_DEFAULT_HOST='localhost'" "$PREFIX/bin/owc" >/dev/null || \
    fail "rerun did not preserve the launcher host"
TEST_OUT="$WORK_DIR/rerun.env" "$PREFIX/bin/owc" run ignored
IFS= read -r ACTUAL < "$WORK_DIR/rerun.env"
[ "$ACTUAL" = "4312|$DATA_DIR|localhost" ] || fail "rerun launcher defaults changed: $ACTUAL"

# 含单引号路径的变量保留：shell_quote 转义必须可逆
QUOTE_DATA="$WORK_DIR/data 'q' dir"
HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --prefix "$PREFIX" --port 4600 \
    --data-dir "$QUOTE_DATA" --host localhost < /dev/null > /dev/null 2>&1
HOME="$WORK_DIR/home" "$PACKAGE/install.sh" --prefix "$PREFIX" < /dev/null > /dev/null 2>&1
TEST_OUT="$WORK_DIR/quote.env" "$PREFIX/bin/owc" run ignored
IFS= read -r ACTUAL < "$WORK_DIR/quote.env"
[ "$ACTUAL" = "4600|$QUOTE_DATA|localhost" ] || \
    fail "single-quoted data dir was not preserved: $ACTUAL"

# ---- 更新判定：同路径既有安装（预置 unit + 自定义变量启动器）----
UPD_PREFIX="$WORK_DIR/upd-prefix"
UPD_UNITS="$WORK_DIR/upd-units"
UPD_DATA="$WORK_DIR/upd-data"
# 首次安装：自定义端口/数据目录/监听地址 + pin 系统 node + 系统级 unit（root 测试钩子）
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UPD_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UPD_PREFIX" --port 4321 --data-dir "$UPD_DATA" \
    --host 192.168.1.10 --use-system-node --with-systemd > "$WORK_DIR/upd-first.out" 2>&1
grep -F "ExecStart=$UPD_PREFIX/bin/owc" "$UPD_UNITS/openwebcode.service" >/dev/null || \
    fail "first install did not write the system unit"
grep -q '^NoNewPrivileges=true$' "$UPD_UNITS/openwebcode.service" || \
    fail "unit is missing NoNewPrivileges hardening"
grep -q '^ProtectSystem=full$' "$UPD_UNITS/openwebcode.service" || \
    fail "system unit is missing ProtectSystem=full"
grep -F "ReadWritePaths=$UPD_DATA" "$UPD_UNITS/openwebcode.service" >/dev/null || \
    fail "system unit does not keep the data directory writable"
# 重跑同路径（不带任何值参数）→ 判定更新：保留旧启动器变量，unit 重写但配置不变
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UPD_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UPD_PREFIX" > "$WORK_DIR/upd-second.out" 2>&1
grep -q '检测到同路径既有安装' "$WORK_DIR/upd-second.out" || \
    fail "same-path rerun was not detected as an update"
grep -F "OWC_DEFAULT_PORT='4321'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "update did not preserve the launcher port"
grep -F "OWC_DEFAULT_DATA_DIR='$UPD_DATA'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "update did not preserve the launcher data dir"
grep -F "OWC_DEFAULT_HOST='192.168.1.10'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "update did not preserve the launcher host"
grep -F "OWC_NODE='$SYSTEM_BIN/node'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "update did not preserve the pinned system node"
grep -F "ExecStart=$UPD_PREFIX/bin/owc" "$UPD_UNITS/openwebcode.service" >/dev/null || \
    fail "update changed the unit ExecStart"
grep -q '^NoNewPrivileges=true$' "$UPD_UNITS/openwebcode.service" || \
    fail "rewritten unit lost NoNewPrivileges"
sh -n "$UPD_PREFIX/bin/owc"
# 无可用 systemctl（或本机服务未启用/未运行）时不得胡乱 enable/restart
if grep -q '服务已启用并启动\|服务已重启' "$WORK_DIR/upd-second.out"; then
    fail "update touched the service state unexpectedly"
fi
# 命令行显式参数仍优先于保留值
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UPD_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$UPD_PREFIX" --port 5555 > "$WORK_DIR/upd-third.out" 2>&1
grep -F "OWC_DEFAULT_PORT='5555'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "explicit --port did not win over the preserved value"
grep -F "OWC_DEFAULT_HOST='192.168.1.10'" "$UPD_PREFIX/bin/owc" >/dev/null || \
    fail "explicit-arg rerun lost the preserved host"

# ---- 更新判定：不同路径既有安装 → 非 TTY 默认仅装文件，不改动既有服务 ----
NEW_PREFIX="$WORK_DIR/new-prefix"
PATH="$SYSTEM_BIN:$PATH" HOME="$WORK_DIR/home" \
OWC_INSTALL_IS_ROOT=1 OWC_SYSTEMD_UNIT_DIR="$UPD_UNITS" "$SYSTEM_PACKAGE/install.sh" \
    --yes --prefix "$NEW_PREFIX" --port 3007 --data-dir "$WORK_DIR/new-data" \
    --host 127.0.0.1 --use-system-node > "$WORK_DIR/new-install.out" 2>&1
grep -q '仅安装文件' "$WORK_DIR/new-install.out" || \
    fail "different-path install did not warn about the files-only default"
grep -F "ExecStart=$UPD_PREFIX/bin/owc" "$UPD_UNITS/openwebcode.service" >/dev/null || \
    fail "different-path install rewrote the existing unit"
[ -x "$NEW_PREFIX/bin/owc" ] || fail "different-path install did not install files"

# ---- install-online.sh 架构映射：uname -m → release.yml 产物名后缀 ----
grep -q 'x86_64) ARCH=x64' "$SCRIPT_DIR/install-online.sh" || \
    fail "install-online.sh missing x86_64 -> x64 mapping"
grep -q 'aarch64|arm64) ARCH=arm64' "$SCRIPT_DIR/install-online.sh" || \
    fail "install-online.sh missing aarch64 -> arm64 mapping"
grep -q 'loongarch64) ARCH=loongarch64' "$SCRIPT_DIR/install-online.sh" || \
    fail "install-online.sh missing loongarch64 mapping"
grep -q 'linux-\$ARCH\.tar\.gz' "$SCRIPT_DIR/install-online.sh" || \
    fail "install-online.sh tarball name is not arch-parameterized"

echo "install.sh smoke tests passed"
