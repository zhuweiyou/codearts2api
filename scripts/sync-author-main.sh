#!/usr/bin/env bash
# 把作者仓库 main（origin=zhuweiyou/codearts2api）合进本部署分支，并推到自己的 fork。
#
# 安全纪律：
#   - 只 fetch + merge，**绝不 push 到 origin（作者仓库）**，只 push 到 fork。
#   - 有冲突或 merge 失败就**停下并回滚 merge**（abort），保留现场让人处理。
#   - 不自动部署：推 fork 后由「版本与更新」页的一键更新负责上线。
set -uo pipefail

BRANCH="${SYNC_BRANCH:-deploy/trae-member-production}"
AUTHOR_REMOTE="${AUTHOR_REMOTE:-origin}"
FORK_REMOTE="${FORK_REMOTE:-fork}"
LOG_PREFIX="[sync-author-main]"

say() { echo "$LOG_PREFIX $*"; }

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { say "不在 git 仓库内"; exit 2; }
git fetch --quiet "$AUTHOR_REMOTE" main || { say "fetch $AUTHOR_REMOTE/main 失败"; exit 3; }
git fetch --quiet "$FORK_REMOTE" "$BRANCH" || true

git checkout --quiet "$BRANCH" || { say "切换 $BRANCH 失败"; exit 4; }

LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse "$AUTHOR_REMOTE/main")"
if [ "$LOCAL" = "$REMOTE" ]; then
  say "已是最新（$REMOTE），无需合并"
  exit 0
fi
# 本地已包含作者 main（祖先关系）⇒ 只 push，无需 merge
if git merge-base --is-ancestor "$REMOTE" "$LOCAL"; then
  say "已包含作者 main（领先 $(git rev-list --count "$REMOTE".."$LOCAL") 个提交），仅推送"
else
  say "开始合并 $AUTHOR_REMOTE/main（$REMOTE）→ $BRANCH"
  if ! git merge --no-edit "$AUTHOR_REMOTE/main"; then
    say "!! 合并冲突，已中止 merge（未改动分支）。请手动处理："
    git merge --abort || true
    say "   1) git fetch origin main && git merge origin/main   # 手工解冲突"
    say "   2) 重新跑本脚本或直接 git push fork $BRANCH"
    exit 5
  fi
fi

if git push "$FORK_REMOTE" "$BRANCH"; then
  say "已推送 $FORK_REMOTE/$BRANCH -> $(git rev-parse --short HEAD)"
  say "下一步：到「版本与更新」点检查更新并一键升级（脚本不自动部署）"
else
  say "!! 推送 fork 失败（可能远端有他人提交），本地已合并，请手动 push"
  exit 6
fi
