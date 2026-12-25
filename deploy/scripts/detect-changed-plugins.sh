#!/usr/bin/env bash
# 输出「上一个 release-v* tag → HEAD」之间有源码改动的插件单元。
# 供 release.yml 的 plan（决定构建范围）与 publish（版本守卫）共用：
#   plan    → 只构建 apiserver + 有改动的插件，其余从上一版 Release 继承
#   publish → 只对本次构建的插件做版本守卫
#
# 用法：detect-changed-plugins.sh [当前 tag]
# 输出：prev=<tag> / changed=<构建 id,逗号分隔> / guard=<守卫 id,逗号分隔>
#   changed 用 units.json 的构建 id（danmu），guard 用 check-plugin-versions.ps1 的
#   守卫 id（danmu-api）—— 两套命名不同，不要合并。
set -euo pipefail

CUR="${1:-${GITHUB_REF_NAME:-}}"
# ★ 基线（2026-12-13）：优先用调用方给的 ref，一般是「最近一个已发布、带
#   packages.json 的 Release」的 tag。只按上一个 release-v* tag 比会漏：
#   1.5.10 的 CI 挂了、Release 从未生成，包内容相对 1.5.9 已变（drpy/pyrt
#   的打包脚本重写过），但 1.5.9→1.5.10 之间就比不出差异，守卫放行。
BASE_REF="${2:-}"
git fetch --tags --force --quiet ${BASE_REF:+origin} 2>/dev/null || true

PREV=""
if [ -n "$BASE_REF" ]; then
  PREV="$BASE_REF"
else
  while read -r t; do
    [ -z "$t" ] && continue
    [ "$t" = "$CUR" ] && continue
    if git merge-base --is-ancestor "$t" HEAD 2>/dev/null; then PREV="$t"; break; fi
  done < <(git tag -l 'release-v*' --sort=-v:refname)
fi

CHANGED=""
add() { CHANGED="${CHANGED:+$CHANGED,}$1"; }
if [ -n "$PREV" ]; then
  # 用命令替换判空，不要 `git diff | grep -q`（SIGPIPE + pipefail，踩过）
  # ★ 判据含「打包脚本」和「载荷契约」：文件集/包含规则改了，即使源目录没动，
  #   zip 内容也变，用户按版本号判断更新，不升版本就等于没发
  #   （1.5.11 的 drpy/pyrt 就是这样）。契约里的 compareExclude 只影响校验、
  #   不改产物，改了也要求升版本属于宁严勿漏，按提示升即可。
  [ -n "$(git diff --name-only "$PREV"..HEAD -- server/drpy server/plugin-manifests/drpy.manifest.json server/build-plugin-drpy.ps1 deploy/payloads/drpy.json deploy/payloads/park.json)" ] && add drpy
  [ -n "$(git diff --name-only "$PREV"..HEAD -- server/drpy server/plugin-manifests/drpy.manifest.json server/build-payload-drpy-engines.ps1 deploy/payloads/drpy-engines.json)" ] && add drpy-engines
  [ -n "$(git diff --name-only "$PREV"..HEAD -- client/apps/tv/app/src/main/assets/node-payload-danmu.zip server/build-plugin-danmu.ps1 deploy/payloads/danmu.json)" ] && add danmu
  [ -n "$(git diff --name-only "$PREV"..HEAD -- server/build-plugin-ffmpeg.ps1)" ] && add ffmpeg
  [ -n "$(git diff --name-only "$PREV"..HEAD -- server/pyrt server/build-plugin-pyrt.ps1 server/plugin-manifests/pyrt.manifest.json deploy/payloads/pyrt.json)" ] && add pyrt
  [ -n "$(git diff --name-only "$PREV"..HEAD -- client/apps/tv/runtime-node client/apps/tv/app/src/main/assets/node-payload-danmu.zip)" ] && add tv-node
  [ -n "$(git diff --name-only "$PREV"..HEAD -- client/apps/tv/runtime-python)" ] && add tv-python
fi

# 构建 id → 守卫 id（只有 danmu 命名不同）
guard_id() {
  case "$1" in
    danmu) echo danmu-api ;;
    *)     echo "$1" ;;
  esac
}
GUARD=""
for id in $(echo "$CHANGED" | tr ',' ' '); do
  GUARD="${GUARD:+$GUARD,}$(guard_id "$id")"
done

echo "prev=$PREV"
echo "changed=$CHANGED"
echo "guard=$GUARD"
