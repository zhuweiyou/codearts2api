#!/usr/bin/env bash
# 源码部署的一键受控流程（幂等、可回滚），避免手工 staging 踩坑。
#
# 做的事：复制当前源码到独立 staging（排除 data/node_modules/dist）→ 干净 pnpm install →
# 复用已构建的上游 lib 并重打补丁 → 构建 → 保留运行数据 → 停服切换 → 启动 → 健康检查；
# 失败自动回滚到旧目录并重启。
#
# 用法：sudo bash scripts/deploy-local.sh <APP_DIR> <HOME_DIR> <SERVICE> [VERSION]
# 例：  sudo bash scripts/deploy-local.sh /www/wwwroot/api.321ds.cn /www/wwwroot/api.321ds.cn/data codearts2api.service 0.1.63
#
# ⚠️ 需要：node/pnpm、git（应用上游补丁）。所有构建在 staging 内完成，不触碰运行目录直到切换。
set -euo pipefail

APP="${1:?用法: deploy-local.sh <APP_DIR> <HOME_DIR> <SERVICE> [VERSION]}"
HOME_DIR="${2:?缺少 HOME_DIR}"
SERVICE="${3:?缺少 SERVICE 名}"
VERSION="${4:-0.0.0-local}"
TS="$(date +%Y%m%d%H%M%S)"
STAGING="${APP%/}.deploy-staging-${TS}"
BACKUP="${APP%/}.deploy-backup-${TS}"
HEALTH="${HEALTH_URL:-http://127.0.0.1:18080/healthz}"

if [[ $(id -u) != 0 ]]; then echo "需要 root 运行（停/启 systemd 服务）" >&2; exit 1; fi
[[ -d "$APP" ]] || { echo "APP 不存在：$APP" >&2; exit 1; }

echo "[1/7] 复制源码到 staging（排除 data/node_modules/dist）"
rsync -a --exclude=data --exclude=node_modules --exclude=dist --exclude=dist-server --exclude=.git "$APP"/ "$STAGING"/

echo "[2/7] 干净安装依赖"
( cd "$STAGING" && pnpm install >/dev/null 2>&1 )

echo "[3/7] 复用已构建的上游 lib 并重打补丁"
if [[ -d "$APP/node_modules/dsh-providers-hub/lib" ]]; then
  rsync -a --delete "$APP/node_modules/dsh-providers-hub/lib/" "$STAGING/node_modules/dsh-providers-hub/lib/"
fi
# 若 staging 的上游 lib 仍是旧补丁状态，反向回滚本地新 sweep 之前先尝试（失败忽略）
( cd "$STAGING" && node scripts/apply-upstream-patches.mjs )

echo "[4/7] 构建（VERSION=$VERSION）"
( cd "$STAGING" && CODEARTS2API_VERSION="$VERSION" pnpm run build >/dev/null 2>&1 )
[[ -f "$STAGING/dist-server/index.js" && -f "$STAGING/dist/index.html" ]] || { echo "构建产物缺失" >&2; rm -rf "$STAGING"; exit 1; }

echo "[5/7] 保留运行数据"
rm -rf "$STAGING/data"; cp -a "$HOME_DIR" "$STAGING/data"
chown -R "$(stat -c %U "$APP"):$(stat -c %G "$APP")" "$STAGING"

echo "[6/7] 停服并切换"
systemctl stop "$SERVICE"
if mv "$APP" "$BACKUP" && mv "$STAGING" "$APP"; then :; else
  echo "切换失败，回滚" >&2; [[ -e "$APP" ]] || mv "$BACKUP" "$APP"; systemctl start "$SERVICE"; exit 1
fi
systemctl start "$SERVICE"

echo "[7/7] 健康检查"
ok=0
for _ in $(seq 1 45); do
  v="$(curl -s --noproxy '*' --max-time 3 "$HEALTH" 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
  [[ "$v" == "$VERSION" ]] && { ok=1; break; }
  sleep 1
done
if [[ "$ok" != 1 ]]; then
  echo "健康检查失败，回滚" >&2
  systemctl stop "$SERVICE" || true
  mv "$APP" "${APP%/}.deploy-failed-${TS}"
  mv "$BACKUP" "$APP"
  systemctl start "$SERVICE"
  exit 1
fi

echo "部署成功：$VERSION（备份保留在 $BACKUP）"
# 只保留最近一个备份，避免磁盘被历史备份占满（此前曾到 97% 触发构建失败风险）。
ls -dt "${APP%/}".deploy-backup-* 2>/dev/null | tail -n +2 | xargs -r rm -rf
