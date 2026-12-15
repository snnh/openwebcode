#!/bin/sh
# OpenWebCode 在线安装/更新脚本（Linux，POSIX sh；可 curl | bash 使用）
#
# 用法:
#   curl -fsSL https://raw.githubusercontent.com/snnh/openwebcode/main/packaging/install-online.sh | bash
#   curl -fsSL ... | bash -s -- --version 0.6.0 --prefix /opt/openwebcode --yes
#
# 参数:
#   --version <x.y.z>    指定版本号安装（可带预发布后缀，如 1.12.0-beta2）；
#                        与 --channel/--latest/--prerelease 互斥
#   --channel <latest|prerelease>
#                        版本通道：latest = GitHub Releases 最新正式版（默认）；
#                        prerelease = 最新预发布版（beta/rc 等）。均通过 GitHub
#                        API 查询（用 sed/awk 解析，不依赖 jq）
#   --latest             --channel latest 的快捷方式
#   --prerelease         --channel prerelease 的快捷方式
#   --prefix <dir>       安装前缀（绝对路径），默认用户级 ~/.local、root /usr/local；
#                        用于判定全新安装还是更新，并透传给包内 install.sh
#   --yes / -y           非交互；透传给 install.sh
#   --port/--host/--lan/--data-dir/--system/--with-systemd/--enable-service/
#   --open-firewall/--use-system-node/--purge-dsh-compat
#                        原样透传给包内 install.sh（仅全新安装时生效）；
#                        --purge-dsh-compat 在更新模式也会执行
#   -h, --help           显示本帮助
#
# 环境变量:
#   OWC_INSTALL_BASE_URL 覆盖下载基址（默认
#     https://github.com/snnh/openwebcode/releases/download/v<version>），
#     便于用 file:// 或镜像做本地测试。
#
# 行为:
#   1. 检查依赖：curl 或 wget、tar、sha256sum（或 shasum -a 256）；
#   2. 在 mktemp -d 工作目录下载 openwebcode-<version>-linux-<arch>.tar.gz（arch 由
#      uname -m 映射：x86_64→x64、aarch64→arm64、loongarch64→loongarch64）与
#      SHA256SUMS.txt，只取目标行做 sha256sum --check，失败即中止；
#   3. 解压到临时目录；
#   4. 若 <prefix>/lib/openwebcode/server/dist/index.js 已存在 → 更新模式：
#      整体替换 <prefix>/lib/openwebcode/ 内容为新版（保留 <prefix>/bin/owc
#      启动器与已写好的 systemd unit 不动；启动器 pin 了系统 node 时跳过
#      node/ 复制），并按实际 unit 位置（系统级/用户级）提示重启方式；
#      否则 → 全新安装：调用包内 install.sh 并透传全部安装参数。
#   工作目录由 trap 清理。
set -eu

die() {
    echo "install-online.sh: $1" >&2
    exit "${2:-2}"
}

# 版本号须为 semver 形态：主版本为数字与点，可带一个 - 预发布后缀（字母数字
# 与点），如 1.0.0 或 1.0.0-beta.4；拒绝空串、空白与其他字符。
# test-install.sh 直接提取本函数做断言，修改时保持函数名与形态不变。
validate_version() {
    case $1 in
        ''|*[!0-9A-Za-z.-]*) return 1 ;;
    esac
    case $1 in
        *-*)
            case ${1%%-*} in ''|*[!0-9.]*|.*|*.|*..*) return 1 ;; esac
            case ${1#*-} in ''|*-*|*[!0-9A-Za-z.]*|.*|*.) return 1 ;; esac
            ;;
        *)
            case $1 in ''|*[!0-9.]*|.*|*.|*..*) return 1 ;; esac
            ;;
    esac
    return 0
}

usage() {
    cat >&2 <<'EOF'
用法: install-online.sh [--version <x.y.z> | --channel <latest|prerelease>] [--prefix <dir>] [install.sh 选项...]

  --version <x.y.z>    指定版本号安装；与 --channel/--latest/--prerelease 互斥
  --channel <latest|prerelease>
                       版本通道：latest = 最新正式版（默认）；prerelease = 最新预发布版
  --latest             --channel latest 的快捷方式
  --prerelease         --channel prerelease 的快捷方式
  --prefix <dir>       安装前缀（绝对路径），默认用户级 ~/.local、root /usr/local
  --yes, -y            非交互（透传给 install.sh）
  --port/--host/--lan/--data-dir/--system/--with-systemd/--enable-service/
  --open-firewall/--use-system-node/--purge-dsh-compat
                       原样透传给包内 install.sh；--purge-dsh-compat 在更新模式也执行
  -h, --help           显示本帮助

环境变量 OWC_INSTALL_BASE_URL 可覆盖下载基址（默认
https://github.com/snnh/openwebcode/releases/download/v<version>）。

若 <prefix>/lib/openwebcode 已存在则进入更新模式：替换该目录内容为新版，
保留 <prefix>/bin/owc 启动器与 systemd unit，之后需重启服务生效。
EOF
}

[ -n "${HOME:-}" ] || die "HOME 未设置，无法选择默认安装前缀" 1

VERSION=''
CHANNEL=''
CHANNEL_SET=0
PURGE_DSH_COMPAT=0
DATA_DIR=''
DATA_DIR_SET=0
if [ "$(id -u)" -eq 0 ]; then
    # root 默认系统级前缀，与 install.sh 的 default_prefix 一致（更新模式探测依赖它）
    PREFIX=/usr/local
else
    PREFIX="$HOME/.local"
fi

# 先完整扫描一遍参数，取出本脚本自己的 --version/--channel/--latest/
# --prerelease/--prefix（支持 --opt=value 与 --opt value 两种形式）；其余参数
# 保持原顺序原样透传给 install.sh。
prev=''
for arg in "$@"; do
    case "$prev" in
        --version) VERSION=$arg ;;
        --prefix) PREFIX=$arg ;;
        --channel) CHANNEL=$arg; CHANNEL_SET=1 ;;
    esac
    case "$arg" in
        --version=*) VERSION=${arg#--version=} ;;
        --prefix=*) PREFIX=${arg#--prefix=} ;;
        --channel=*) CHANNEL=${arg#--channel=}; CHANNEL_SET=1 ;;
        --latest) CHANNEL=latest; CHANNEL_SET=1 ;;
        --prerelease) CHANNEL=prerelease; CHANNEL_SET=1 ;;
        -h|--help) usage; exit 0 ;;
    esac
    prev=$arg
done

# --purge-dsh-compat 在更新模式也要生效；数据目录用于清理，不改变其它安装参数。
prev=''
for arg in "$@"; do
    case "$prev" in
        --data-dir) DATA_DIR=$arg; DATA_DIR_SET=1 ;;
    esac
    case "$arg" in
        --purge-dsh-compat) PURGE_DSH_COMPAT=1 ;;
        --data-dir=*) DATA_DIR=${arg#--data-dir=}; DATA_DIR_SET=1 ;;
    esac
    prev=$arg
done

# 从位置参数中剔除 --version/--channel/--latest/--prerelease/--prefix（含其
# 值）；全新安装时由本脚本统一重新传入 --prefix，其余参数保留原顺序与空白
# 字符透传给 install.sh。
count=$#
while [ "$count" -gt 0 ]; do
    case "$1" in
        --version|--prefix|--channel)
            opt=$1
            shift
            # 连值一起剔除，计数也要多减一轮。
            if [ $# -gt 0 ]; then
                shift
                count=$((count - 1))
            else
                die "$opt 需要一个值"
            fi
            ;;
        --version=*|--prefix=*|--channel=*|--latest|--prerelease)
            shift
            ;;
        *)
            set -- "$@" "$1"
            shift
            ;;
    esac
    count=$((count - 1))
done

if [ -n "$VERSION" ] && [ "$CHANNEL_SET" -eq 1 ]; then
    die "--version 与 --channel/--latest/--prerelease 互斥（指定版本号即精确安装，通道选择无意义）"
fi
case "${CHANNEL:-latest}" in
    latest|prerelease) ;;
    *) die "非法 channel: $CHANNEL（应为 latest 或 prerelease）" ;;
esac
CHANNEL=${CHANNEL:-latest}

case "$PREFIX" in
    /*) ;;
    *) die "非法 prefix: $PREFIX（应为绝对路径）" ;;
esac

# 依赖检查：下载工具、tar、校验工具。
CURL=''
WGET=''
if command -v curl >/dev/null 2>&1; then
    CURL=$(command -v curl)
elif command -v wget >/dev/null 2>&1; then
    WGET=$(command -v wget)
else
    die "需要 curl 或 wget 来下载发行包" 1
fi
command -v tar >/dev/null 2>&1 || die "需要 tar 来解压发行包" 1
SHA256_TOOL=''
if command -v sha256sum >/dev/null 2>&1; then
    SHA256_TOOL=sha256sum
elif command -v shasum >/dev/null 2>&1; then
    SHA256_TOOL=shasum
else
    die "需要 sha256sum 或 shasum 来校验发行包完整性" 1
fi

fetch() {
    # $1 = URL，$2 = 目标文件；curl/wget 均支持 http(s):// 与 file://。
    if [ -n "$CURL" ]; then
        "$CURL" -fsSL -o "$2" "$1"
    else
        "$WGET" -q -O "$2" "$1"
    fi
}

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/owc-online-install.XXXXXX")
trap 'rm -rf "$WORK_DIR"' EXIT HUP INT TERM

# 版本缺省时按通道查询 GitHub Releases（不依赖 jq）：
# latest → /releases/latest 的 tag_name；prerelease → /releases 列表中第一个
# 预发布条目（API 按创建时间倒序返回，tag_name 字段在 prerelease 字段之前）。
# 预发布判定双通道：tag 含「-」预发布后缀即命中（兼容发布时未勾 GitHub
# prerelease 标记的情况，实测 v1.12.0-beta2 即为 false），或 prerelease=true。
if [ -z "$VERSION" ]; then
    if [ "$CHANNEL" = prerelease ]; then
        echo "查询最新预发布版本..."
        fetch "https://api.github.com/repos/snnh/openwebcode/releases?per_page=30" \
            "$WORK_DIR/releases.json" || die "无法查询版本列表，请用 --version 显式指定" 1
        TAG=$(awk '
            /"tag_name"[[:space:]]*:/ {
                line = $0
                sub(/.*"tag_name"[[:space:]]*:[[:space:]]*"/, "", line)
                sub(/".*/, "", line)
                tag = line
                if (index(tag, "-") > 0) { print tag; exit }
            }
            /"prerelease"[[:space:]]*:[[:space:]]*true/ && tag != "" { print tag; exit }
        ' "$WORK_DIR/releases.json")
        [ -n "$TAG" ] || die "未找到预发布版本，请用 --version 显式指定" 1
        VERSION=${TAG#v}
    else
        echo "查询最新版本..."
        fetch "https://api.github.com/repos/snnh/openwebcode/releases/latest" \
            "$WORK_DIR/latest.json" || die "无法查询最新版本，请用 --version 显式指定" 1
        TAG=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
            "$WORK_DIR/latest.json" | head -n 1)
        [ -n "$TAG" ] || die "无法从 GitHub Releases 响应解析 tag_name" 1
        VERSION=${TAG#v}
    fi
fi
validate_version "$VERSION" || die "非法版本号: $VERSION"

# 架构映射到 release.yml 产物名后缀：x86_64→x64，aarch64→arm64，loongarch64→loongarch64
ARCH=$(uname -m)
case "$ARCH" in
    x86_64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    loongarch64) ARCH=loongarch64 ;;
    *) die "不支持的架构: $ARCH（支持 x86_64 / aarch64 / loongarch64）" 1 ;;
esac

BASE_URL=${OWC_INSTALL_BASE_URL:-"https://github.com/snnh/openwebcode/releases/download/v$VERSION"}
TARBALL="openwebcode-$VERSION-linux-$ARCH.tar.gz"

echo "下载 OpenWebCode v$VERSION ..."
fetch "$BASE_URL/$TARBALL" "$WORK_DIR/$TARBALL" || \
    die "下载失败: $BASE_URL/$TARBALL" 1
fetch "$BASE_URL/SHA256SUMS.txt" "$WORK_DIR/SHA256SUMS.txt" || \
    die "下载失败: $BASE_URL/SHA256SUMS.txt" 1

echo "校验 SHA-256 ..."
# 只取目标行的校验和，避免校验和文件里其它条目干扰；[ *] 同时兼容
# sha256sum 的文本模式（两空格）与 Windows 环境的二进制模式（" *"）输出。
grep "[ *]$TARBALL\$" "$WORK_DIR/SHA256SUMS.txt" > "$WORK_DIR/checksum.txt" || \
    die "SHA256SUMS.txt 中缺少 $TARBALL 的校验行" 1
if [ "$SHA256_TOOL" = sha256sum ]; then
    (CDPATH= cd "$WORK_DIR" && sha256sum --check checksum.txt) || \
        die "SHA-256 校验失败，发行包可能已损坏或被篡改" 1
else
    (CDPATH= cd "$WORK_DIR" && shasum -a 256 --check checksum.txt) || \
        die "SHA-256 校验失败，发行包可能已损坏或被篡改" 1
fi

echo "解压 ..."
mkdir "$WORK_DIR/pkg"
tar -xzf "$WORK_DIR/$TARBALL" -C "$WORK_DIR/pkg" || die "解压失败" 1
EXTRACT_DIR="$WORK_DIR/pkg"
[ -f "$EXTRACT_DIR/server/dist/index.js" ] || \
    die "发行包内容不完整（缺少 server/dist/index.js）" 1

# 与 install.sh 相同：prefix 存在时先物理解析，确保更新替换的目标固定。
if [ -d "$PREFIX" ]; then
    PREFIX=$(CDPATH= cd -P "$PREFIX" && pwd) || die "无法解析 prefix: $PREFIX" 1
fi
LIB_DIR="$PREFIX/lib/openwebcode"

# 从既有启动器读取安装时写入的默认值（与 install.sh 的 launcher_var 同口径）。
launcher_var() {
    raw=$(sed -n "s/^$1=//p" "$2" | head -n 1)
    case "$raw" in
        \'*\')
            raw=${raw#\'}
            raw=${raw%\'}
            printf '%s' "$raw" | sed "s/'\\\\''/'/g"
            ;;
        \"*\")
            raw=${raw#\"}
            raw=${raw%\"}
            printf '%s' "$raw"
            ;;
        *) printf '%s' "$raw" ;;
    esac
}

default_data_dir() {
    if [ -n "${OWC_DATA_DIR:-}" ]; then
        printf '%s\n' "$OWC_DATA_DIR"
    elif [ "$(id -u)" -eq 0 ]; then
        printf '%s\n' /var/lib/openwebcode
    elif [ -n "${XDG_DATA_HOME:-}" ]; then
        printf '%s\n' "$XDG_DATA_HOME/openwebcode"
    else
        printf '%s\n' "$HOME/.local/share/openwebcode"
    fi
}

if [ -f "$LIB_DIR/server/dist/index.js" ]; then
    # 更新模式：整体替换 lib/openwebcode 内容；保留 bin/owc 与 systemd unit。
    echo "检测到已有安装: $LIB_DIR"
    echo "执行更新（保留启动器 $PREFIX/bin/owc 与 systemd unit；数据目录不受影响）..."
    if [ ! -w "$LIB_DIR" ] || [ ! -w "$(dirname "$LIB_DIR")" ]; then
        die "目标目录不可写: $LIB_DIR（可能需要 sudo 运行，或检查目录属主与权限）" 1
    fi
    if [ $# -gt 0 ]; then
        echo "install-online.sh: 更新模式不重建启动器，安装参数（$*）被忽略（--purge-dsh-compat 与 --data-dir 用于清理）" >&2
    fi
    LIB_STAGE="$(dirname "$LIB_DIR")/.openwebcode.new.$$"
    LIB_BACKUP="$(dirname "$LIB_DIR")/.openwebcode.old.$$"
    rm -rf "$LIB_STAGE" "$LIB_BACKUP"
    mkdir -p "$LIB_STAGE"
    # 既有启动器 pin 了系统 node（OWC_NODE 非 $OWC_HOME 形式）时不再复制 node/
    # （约 100MB 冗余）；lib 已整体重建，跳过复制同时也清掉旧的冗余 node/。
    SKIP_NODE=0
    if [ -f "$PREFIX/bin/owc" ]; then
        node_line=$(sed -n 's/^OWC_NODE=//p' "$PREFIX/bin/owc" | head -n 1)
        case "$node_line" in
            ''|*OWC_HOME*) : ;;
            *) SKIP_NODE=1 ;;
        esac
    fi
    for d in bin server web node; do
        if [ "$d" = node ] && [ "$SKIP_NODE" -eq 1 ]; then
            echo "既有启动器使用系统 Node.js，跳过复制包内 node/。"
            continue
        fi
        if [ -d "$EXTRACT_DIR/$d" ]; then
            cp -R "$EXTRACT_DIR/$d" "$LIB_STAGE/"
        fi
    done
    chmod +x "$LIB_STAGE/bin/owc-exec" 2>/dev/null || true
    # staging + 备份切换：复制中断不清空旧可用版本，失败时自动恢复
    if [ -d "$LIB_DIR" ]; then
        mv "$LIB_DIR" "$LIB_BACKUP" || die "无法备份旧安装目录: $LIB_DIR" 1
    fi
    if ! mv "$LIB_STAGE" "$LIB_DIR"; then
        if [ -d "$LIB_BACKUP" ]; then mv "$LIB_BACKUP" "$LIB_DIR" || true; fi
        die "替换安装目录失败，已尝试恢复旧版本: $LIB_DIR" 1
    fi
    rm -rf "$LIB_BACKUP"
    echo "更新完成: $LIB_DIR"
    if [ "$PURGE_DSH_COMPAT" -eq 1 ]; then
        if [ "$DATA_DIR_SET" -eq 0 ]; then
            DATA_DIR=''
            if [ -f "$PREFIX/bin/owc" ]; then
                DATA_DIR=$(launcher_var OWC_DEFAULT_DATA_DIR "$PREFIX/bin/owc")
            fi
            [ -n "$DATA_DIR" ] || DATA_DIR=$(default_data_dir)
        fi
        PURGE_NODE=''
        if [ -x "$LIB_DIR/node/bin/node" ]; then
            PURGE_NODE="$LIB_DIR/node/bin/node"
        else
            PURGE_NODE=$(command -v node 2>/dev/null || true)
        fi
        if [ -z "$PURGE_NODE" ]; then
            echo "警告：未找到 Node.js，跳过 dsh 兼容模式残留清理。" >&2
        elif [ ! -f "$EXTRACT_DIR/purge-dsh-compat.mjs" ]; then
            echo "警告：发行包缺少 purge-dsh-compat.mjs，跳过 dsh 兼容模式残留清理。" >&2
        else
            "$PURGE_NODE" "$EXTRACT_DIR/purge-dsh-compat.mjs" \
                --prefix "$PREFIX" --data-dir "$DATA_DIR" --yes \
                || echo "警告：dsh 兼容模式残留清理未完成，请手动检查。" >&2
        fi
    fi
    # 按实际 unit 位置给出重启提示（root 系统级 / 用户级），不再只看用户级
    USER_UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/openwebcode.service"
    SYSTEM_UNIT=/etc/systemd/system/openwebcode.service
    if [ -f "$SYSTEM_UNIT" ]; then
        if [ "$(id -u)" -eq 0 ]; then
            echo "检测到 systemd 系统服务，重启生效: systemctl restart openwebcode"
        else
            echo "检测到 systemd 系统服务，重启生效: sudo systemctl restart openwebcode"
        fi
    elif [ -f "$USER_UNIT" ]; then
        echo "检测到 systemd 用户服务，重启生效: systemctl --user restart openwebcode"
    else
        echo "请重启正在运行的 owc 服务使新版本生效。"
    fi
else
    # 全新安装：交给包内 install.sh，透传全部安装参数。
    echo "全新安装到 $PREFIX ..."
    [ -x "$EXTRACT_DIR/install.sh" ] || die "发行包内容不完整（缺少 install.sh）" 1
    "$EXTRACT_DIR/install.sh" --prefix "$PREFIX" "$@"
fi
