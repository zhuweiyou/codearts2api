#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

CONFIG=${CODEARTS2API_UPDATE_CONFIG:-/etc/codearts2api-update.env}
if (( EUID == 0 )); then
  CONFIG=/etc/codearts2api-update.env
  unset CODEARTS2API_SKIP_SCOPE CODEARTS2API_LOCK_DIR \
    CODEARTS2API_SEALED_DIR CODEARTS2API_NODE_BIN CODEARTS2API_SKIP_FLOCK \
    CODEARTS2API_SKIP_CHOWN CODEARTS2API_SKIP_REALPATH CODEARTS2API_HEALTH_ATTEMPTS \
    CODEARTS2API_HEALTH_INTERVAL CODEARTS2API_WRITE_UNIT
fi
[[ -f "$CONFIG" && ! -L "$CONFIG" ]] || { echo "更新配置必须是普通文件且不能是符号链接：$CONFIG" >&2; exit 1; }
CONFIG_OWNER=$(stat -c %u -- "$CONFIG")
CONFIG_MODE=$(stat -c %a -- "$CONFIG")
if (( EUID == 0 )) && [[ "$CONFIG_OWNER" != 0 ]]; then
  echo "更新配置必须由 root 拥有：$CONFIG" >&2; exit 1
fi
if (( (8#$CONFIG_MODE & 022) != 0 )); then
  echo "更新配置不能允许组或其他用户写入：$CONFIG" >&2; exit 1
fi
# shellcheck disable=SC1090
source "$CONFIG"

: "${CODEARTS2API_APP_ROOT:?缺少 CODEARTS2API_APP_ROOT}"
: "${CODEARTS2API_HOME:?缺少 CODEARTS2API_HOME}"
: "${CODEARTS2API_SERVICE:?缺少 CODEARTS2API_SERVICE}"
: "${CODEARTS2API_HEALTH_URL:?缺少 CODEARTS2API_HEALTH_URL}"
NODE_BIN=${CODEARTS2API_NODE_BIN:-node}

if [[ ${CODEARTS2API_UPDATE_SCOPE:-0} != 1 && ${CODEARTS2API_SKIP_SCOPE:-0} != 1 ]]; then
  SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"
  exec systemd-run --scope --unit="codearts2api-update-$$" \
    --setenv=CODEARTS2API_UPDATE_SCOPE=1 "$SCRIPT_PATH"
fi

LOCK_DIR=${CODEARTS2API_LOCK_DIR:-/run/codearts2api-update}
if [[ ${CODEARTS2API_SKIP_FLOCK:-0} != 1 ]]; then
  [[ ! -L "$LOCK_DIR" ]] || { echo "更新锁目录不能是符号链接：$LOCK_DIR" >&2; exit 1; }
  if [[ ! -d "$LOCK_DIR" ]]; then
    install -d -m 0700 "$LOCK_DIR" || { echo "无法创建更新锁目录：$LOCK_DIR" >&2; exit 1; }
  fi
  [[ -d "$LOCK_DIR" && ! -L "$LOCK_DIR" ]] || { echo "更新锁目录不是普通目录：$LOCK_DIR" >&2; exit 1; }
  if [[ $(id -u) == 0 ]]; then
    [[ $(stat -c %u "$LOCK_DIR") == 0 ]] || { echo "更新锁目录必须由 root 拥有" >&2; exit 1; }
    chmod 0700 "$LOCK_DIR"
  fi
  LOCK_FILE="$LOCK_DIR/apply.lock"
  [[ ! -L "$LOCK_FILE" ]] || { echo "更新锁文件不能是符号链接：$LOCK_FILE" >&2; exit 1; }
  exec 9>>"$LOCK_FILE"
  flock -n 9 || { echo "另一个更新任务正在执行" >&2; exit 1; }
fi

JOB_FILE="$CODEARTS2API_HOME/update-job.json"
[[ -r "$JOB_FILE" ]] || { echo "更新任务不存在：$JOB_FILE" >&2; exit 1; }
JOB_COPY=$(mktemp)
cp -- "$JOB_FILE" "$JOB_COPY"

VALIDATED_JOB=$("$NODE_BIN" - "$JOB_COPY" "$CODEARTS2API_APP_ROOT" "$CODEARTS2API_HOME" \
  "$CODEARTS2API_HEALTH_URL" "$CODEARTS2API_SERVICE" <<'NODE'
const fs = require("node:fs")
const path = require("node:path")

const [jobFile, configuredRoot, configuredHome, configuredHealth, service] = process.argv.slice(2)
const skipRealpath = process.env.CODEARTS2API_SKIP_REALPATH === "1"
const semver = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const taskTokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const controls = /[\u0000-\u001f\u007f]/

function fail(message) {
  throw new Error(message)
}

function normalize(value) {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.replaceAll("\\", "/") : resolved
}

function canonical(value) {
  const resolved = skipRealpath ? normalize(value) : fs.realpathSync.native(value)
  return process.platform === "win32" ? resolved.replaceAll("\\", "/") : resolved
}

function inside(parent, child) {
  const relative = path.relative(parent, child)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

for (const value of [configuredRoot, configuredHome, configuredHealth, service]) {
  if (typeof value !== "string" || controls.test(value)) fail("部署配置包含非法字符")
}
if (!/^[A-Za-z0-9@_.-]+\.service$/.test(service)) fail("服务名不合法")
const health = new URL(configuredHealth)
if (health.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(health.hostname)) {
  fail("健康检查地址必须是本机 HTTP 地址")
}

const appRoot = canonical(configuredRoot)
const home = canonical(configuredHome)
if (appRoot === path.parse(appRoot).root || home === path.parse(home).root) fail("部署路径不能是文件系统根目录")
for (const target of [appRoot, home]) {
  const stat = fs.lstatSync(target)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`部署路径不是普通目录：${target}`)
}

const job = JSON.parse(fs.readFileSync(jobFile, "utf8"))
if (!job || typeof job !== "object" || Array.isArray(job)) fail("更新任务格式不正确")
if (normalize(job.appRoot) !== appRoot) fail("更新任务的 appRoot 与根配置不一致")
if (normalize(job.home) !== home) fail("更新任务的 home 与根配置不一致")
if (job.healthUrl !== configuredHealth) fail("更新任务的健康检查地址与根配置不一致")
if (!semver.test(job.tag) || !semver.test(job.version)) fail("更新版本格式不正确")
if (job.tag.replace(/^v/, "") !== job.version.replace(/^v/, "")) fail("更新标签与版本不一致")
if (!semver.test(job.previousVersion)) fail("上一版本格式不正确")
if (typeof job.stagingPath !== "string" || controls.test(job.stagingPath)) fail("暂存目录不合法")
if (typeof job.taskToken !== "string" || !taskTokenPattern.test(job.taskToken)) fail("更新任务令牌格式不正确")

const staging = normalize(job.stagingPath)
const updates = normalize(path.join(home, "updates"))
if (!inside(updates, staging)) fail("暂存目录必须位于状态目录的 updates 下")
if (path.dirname(staging) !== updates) fail("暂存目录必须是 updates 的直接子目录")
const updatesStat = fs.lstatSync(updates)
if (!updatesStat.isDirectory() || updatesStat.isSymbolicLink()) fail("updates 必须是普通目录且不能是符号链接")
let current = updates
for (const part of path.relative(updates, staging).split(path.sep).filter(Boolean)) {
  current = path.join(current, part)
  const stat = fs.lstatSync(current)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`暂存路径包含符号链接或非目录：${current}`)
}
const canonicalUpdates = canonical(updates)
const canonicalStaging = canonical(staging)
if (!inside(canonicalUpdates, canonicalStaging)) fail("暂存目录必须位于 updates 的真实路径下")
if (home === appRoot) fail("状态目录不能与应用目录相同")
const stateRelative = inside(appRoot, home) ? path.relative(appRoot, home) : ""
const fields = [job.tag, job.version, job.previousVersion, staging, appRoot, home, stateRelative, canonicalUpdates, job.taskToken]
if (fields.some((value) => typeof value !== "string" || controls.test(value))) fail("更新任务包含非法字符")
process.stdout.write(`${fields.join("\t")}\n`)
NODE
)
IFS=$'\t' read -r JOB_TAG JOB_VERSION JOB_PREVIOUS STAGING APP_ROOT STATE_HOME STATE_RELATIVE UPDATES_CANONICAL JOB_TOKEN <<< "$VALIDATED_JOB"
rm -f -- "$JOB_COPY"

HEALTH_ATTEMPTS=${CODEARTS2API_HEALTH_ATTEMPTS:-45}
HEALTH_INTERVAL=${CODEARTS2API_HEALTH_INTERVAL:-1}
[[ "$HEALTH_ATTEMPTS" =~ ^[0-9]+$ && "$HEALTH_ATTEMPTS" -ge 1 && "$HEALTH_ATTEMPTS" -le 120 ]] || {
  echo "CODEARTS2API_HEALTH_ATTEMPTS 必须是 1-120" >&2; exit 1;
}
[[ "$HEALTH_INTERVAL" =~ ^[0-9]+([.][0-9]+)?$ ]] || {
  echo "CODEARTS2API_HEALTH_INTERVAL 必须是大于等于 0 的秒数" >&2; exit 1;
}

write_state() {
  local phase=$1 current=$2 available=$3 error=${4:-}
  "$NODE_BIN" - "$STATE_HOME/update-state.json" "$phase" "$current" "$available" "$error" "$JOB_TAG" <<'NODE'
const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")

const [target, phase, currentVersion, available, error, tag] = process.argv.slice(2)
let state = {}
try {
  state = JSON.parse(fs.readFileSync(target, "utf8"))
} catch {}
if (!state || typeof state !== "object" || Array.isArray(state)) state = {}
state.phase = phase
state.currentVersion = currentVersion
state.updateAvailable = available === "1"
state.message =
  phase === "success" ? `已更新到 v${currentVersion}` : phase === "failed" ? error : `正在应用到 ${tag}…`
state.updatedAt = new Date().toISOString()
if (error) state.error = error
else delete state.error
const temporary = path.join(
  path.dirname(target),
  `.update-state.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`,
)
let descriptor
try {
  descriptor = fs.openSync(temporary, "wx", 0o600)
  fs.writeFileSync(descriptor, `${JSON.stringify(state, null, 2)}\n`)
  fs.fsyncSync(descriptor)
  fs.closeSync(descriptor)
  descriptor = undefined
  fs.renameSync(temporary, target)
} finally {
  if (descriptor !== undefined) fs.closeSync(descriptor)
  try {
    fs.unlinkSync(temporary)
  } catch (cleanupError) {
    if (cleanupError.code !== "ENOENT") throw cleanupError
  }
}
NODE
  if [[ ${CODEARTS2API_SKIP_CHOWN:-0} != 1 && -n ${CODEARTS2API_USER:-} ]]; then
    chown -h "${CODEARTS2API_USER}:${CODEARTS2API_GROUP:-$CODEARTS2API_USER}" "$STATE_HOME/update-state.json"
  fi
}

STOPPED=0
SWAPPED=0
APP_MOVED=0
BACKUP=""
NEXT=""
SEALED=""
FAILED=""
MOVED_NAMES=()
ERROR=""

restore_prepared() {
  if (( APP_MOVED )); then
    if [[ -e "$APP_ROOT" ]]; then
      mv -- "$APP_ROOT" "$FAILED" || return 1
    fi
    if [[ ! -e "$APP_ROOT" && -d "$BACKUP" ]]; then
      mv -- "$BACKUP" "$APP_ROOT" || return 1
      APP_MOVED=0
    else
      return 1
    fi
  fi
  if [[ -d "$NEXT" ]]; then
    local name
    for name in "${MOVED_NAMES[@]}"; do
      if [[ -e "$NEXT/$name" && -d "$STAGING" ]]; then
        mv -- "$NEXT/$name" "$STAGING/$name" || return 1
      fi
    done
    rm -rf -- "$NEXT" || return 1
  fi
}

rollback() {
  (( SWAPPED )) || { restore_prepared; return; }
  echo "更新未通过健康检查，正在回滚" >&2
  if ! systemctl stop "$CODEARTS2API_SERVICE"; then
    ERROR="回滚失败：无法停止服务"
    return 1
  fi
  STOPPED=1
  if [[ -e "$APP_ROOT" ]]; then
    if ! mv -- "$APP_ROOT" "$FAILED"; then
      ERROR="回滚失败：无法隔离新应用目录"
      return 1
    fi
  fi
  if [[ ! -e "$APP_ROOT" && -d "$BACKUP" ]]; then
    if ! mv -- "$BACKUP" "$APP_ROOT"; then
      ERROR="回滚失败：无法恢复原应用目录"
      return 1
    fi
  else
    ERROR="回滚失败：无法恢复原应用目录"
    return 1
  fi
  SWAPPED=0
  APP_MOVED=0
  if ! systemctl restart "$CODEARTS2API_SERVICE"; then
    ERROR="回滚失败：原版本已恢复，但服务重启失败"
    return 1
  fi
  STOPPED=0
  if [[ -n "$FAILED" && -d "$FAILED" ]]; then
    echo "回滚已完成；失败版本及期间数据保留在：$FAILED" >&2
  fi
}

on_exit() {
  local code=$1
  trap - EXIT INT TERM
  if (( code != 0 )); then
    [[ -n "$ERROR" ]] || ERROR="更新失败（退出码 $code）"
    if (( SWAPPED )); then
      if ! rollback && [[ -z "$ERROR" ]]; then ERROR="回滚失败"; fi
    else
      restore_prepared || ERROR="${ERROR:+$ERROR；}更新现场恢复失败"
    fi
    if (( STOPPED )); then
      systemctl restart "$CODEARTS2API_SERVICE" || true
      STOPPED=0
    fi
    write_state failed "$JOB_PREVIOUS" 1 "$ERROR" || true
  fi
  if [[ -n "$SEALED" ]]; then
    rm -rf -- "$SEALED" || true
  fi
  rm -f -- "$JOB_COPY"
  exit "$code"
}

wait_healthy() {
  local attempt health
  for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
    if health=$(curl --noproxy '*' --fail --silent --show-error --max-time 3 --max-filesize 65536 \
      "$CODEARTS2API_HEALTH_URL" 2>/dev/null) &&
      "$NODE_BIN" -e '
const fs = require("node:fs")
try {
  const health = JSON.parse(fs.readFileSync(0, "utf8"))
  if (health.ok === true && health.version === process.argv[1]) process.exit(0)
} catch {}
process.exit(1)
' "$JOB_VERSION" <<<"$health"; then
      return 0
    fi
    if (( attempt < HEALTH_ATTEMPTS )); then
      sleep "$HEALTH_INTERVAL"
    fi
  done
  return 1
}

die() {
  ERROR=$1
  exit 1
}

write_state applying "$JOB_PREVIOUS" 1 ""
STAMP=$(date +%Y%m%d%H%M%S)
APP_PARENT=$(dirname "$APP_ROOT")
APP_NAME=$(basename "$APP_ROOT")
BACKUP="$APP_PARENT/.${APP_NAME}.update-backup-${STAMP}-$$"
NEXT="$APP_PARENT/.${APP_NAME}.update-next-$$"
FAILED="$APP_PARENT/.${APP_NAME}.update-failed-${STAMP}-$$"
trap 'on_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

UPDATES_DIR="$STATE_HOME/updates"
STAGING_NAME=$(basename "$STAGING")
PINNED_STAGING="$STAGING"
if [[ $(uname -s) == Linux && -d /proc/self/fd ]]; then
  exec {UPDATES_FD}<"$UPDATES_DIR"
  PINNED_UPDATES=$(readlink -- "/proc/self/fd/$UPDATES_FD")
  [[ "$PINNED_UPDATES" == "$UPDATES_CANONICAL" ]] || die "updates 目录在验证后已被替换"
  PINNED_STAGING="/proc/self/fd/$UPDATES_FD/$STAGING_NAME"
fi

SEALED_ROOT=${CODEARTS2API_SEALED_DIR:-$APP_PARENT/.${APP_NAME}.update-sealed}
[[ ! -L "$SEALED_ROOT" ]] || { echo "暂存封印目录不能是符号链接：$SEALED_ROOT" >&2; exit 1; }
mkdir -p -- "$SEALED_ROOT"
[[ -d "$SEALED_ROOT" && ! -L "$SEALED_ROOT" ]] || { echo "暂存封印目录不是普通目录：$SEALED_ROOT" >&2; exit 1; }
if [[ $(id -u) == 0 ]]; then
  [[ $(stat -c %u "$SEALED_ROOT") == 0 ]] || { echo "暂存封印目录必须由 root 拥有" >&2; exit 1; }
  chmod 0700 "$SEALED_ROOT"
fi
STAGING_DEVICE=$(stat -c %d -- "$PINNED_STAGING")
SEALED_DEVICE=$(stat -c %d -- "$SEALED_ROOT")
[[ "$STAGING_DEVICE" == "$SEALED_DEVICE" ]] || { echo "暂存目录与封印目录不在同一文件系统" >&2; exit 1; }
SEALED=$(mktemp -d "$SEALED_ROOT/build.XXXXXX")
rmdir -- "$SEALED"

TASK_LOCK_DB="$STATE_HOME/update-task-lock.sqlite"
[[ ! -L "$TASK_LOCK_DB" ]] || { echo "更新任务锁不能是符号链接：$TASK_LOCK_DB" >&2; exit 1; }
[[ ! -e "$TASK_LOCK_DB" || -f "$TASK_LOCK_DB" ]] || { echo "更新任务锁必须是普通文件：$TASK_LOCK_DB" >&2; exit 1; }
TASK_UID=""
TASK_GID=""
# SQLite 锁由服务用户操作；root 部署互斥由前面的 flock 负责。
if [[ $(id -u) == 0 ]]; then
  : "${CODEARTS2API_USER:?root 执行在线更新必须配置 CODEARTS2API_USER}"
  TASK_UID=$(id -u "$CODEARTS2API_USER")
  TASK_GID=$(id -g "${CODEARTS2API_GROUP:-$CODEARTS2API_USER}")
  TASK_LOCK_RUN=(runuser -u "$CODEARTS2API_USER" -- "$NODE_BIN")
else
  TASK_LOCK_RUN=("$NODE_BIN")
fi
"${TASK_LOCK_RUN[@]}" - "$TASK_LOCK_DB" "$$" "$JOB_TOKEN" <<'NODE'
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { DatabaseSync } = require("node:sqlite")

const [file, rawPid, expectedToken] = process.argv.slice(2)
const pid = Number(rawPid)
let parentDescriptor
let lockDescriptor
let db
try {
  let target = file
  if (process.platform === "linux") {
    parentDescriptor = fs.openSync(
      path.dirname(file),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    )
    if (!fs.fstatSync(parentDescriptor).isDirectory()) throw new Error("更新任务锁父目录不是普通目录")
    target = `/proc/self/fd/${parentDescriptor}/${path.basename(file)}`
  }
  const initial = fs.lstatSync(target)
  if (!initial.isFile() || initial.isSymbolicLink()) throw new Error("更新任务锁必须是普通文件且不能是符号链接")
  lockDescriptor = fs.openSync(
    target,
    fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  )
  const opened = fs.fstatSync(lockDescriptor)
  if (!opened.isFile()) throw new Error("更新任务锁必须是普通文件")
  if (
    initial.dev !== opened.dev ||
    initial.ino !== opened.ino ||
    (initial.ino === 0 && initial.birthtimeMs !== opened.birthtimeMs)
  ) throw new Error("更新任务锁必须是检查时的同一个普通文件")
  db = new DatabaseSync(process.platform === "linux" ? `/proc/self/fd/${lockDescriptor}` : target)
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec("CREATE TABLE IF NOT EXISTS update_task_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL)")
  db.exec("BEGIN IMMEDIATE")
  try {
    const current = db.prepare("SELECT token FROM update_task_lock WHERE id = 1").get()
    if (!current || current.token !== expectedToken) throw new Error("更新任务锁与更新任务不匹配")
    const token = crypto.randomUUID()
    db.prepare("INSERT OR REPLACE INTO update_task_lock (id, pid, token, created_at) VALUES (1, ?, ?, ?)").run(
      pid,
      token,
      new Date().toISOString(),
    )
    db.exec("COMMIT")
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {}
    throw error
  }
} finally {
  if (db !== undefined) db.close()
  if (lockDescriptor !== undefined) fs.closeSync(lockDescriptor)
  if (parentDescriptor !== undefined) fs.closeSync(parentDescriptor)
}
NODE
if [[ $(id -u) == 0 ]]; then
  "$NODE_BIN" - "$TASK_LOCK_DB" "$TASK_UID" "$TASK_GID" <<'NODE'
const fs = require("node:fs")
const path = require("node:path")

const [file, rawUid, rawGid] = process.argv.slice(2)
if ((rawUid === "") !== (rawGid === "")) throw new Error("更新任务锁属主参数不完整")
const uid = rawUid === "" ? null : Number(rawUid)
const gid = rawGid === "" ? null : Number(rawGid)
for (const value of [uid, gid]) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("更新任务锁属主参数不合法")
}
let parentDescriptor
let descriptor
try {
  let target = file
  if (process.platform === "linux") {
    parentDescriptor = fs.openSync(
      path.dirname(file),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    )
    if (!fs.fstatSync(parentDescriptor).isDirectory()) throw new Error("更新任务锁父目录不是普通目录")
    target = `/proc/self/fd/${parentDescriptor}/${path.basename(file)}`
  }
  const initial = fs.lstatSync(target)
  if (!initial.isFile() || initial.isSymbolicLink()) throw new Error("更新任务锁必须是普通文件且不能是符号链接")
  descriptor = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  )
  const stat = fs.fstatSync(descriptor)
  if (!stat.isFile()) throw new Error("更新任务锁必须是普通文件")
  if (
    initial.dev !== stat.dev ||
    initial.ino !== stat.ino ||
    (initial.ino === 0 && initial.birthtimeMs !== stat.birthtimeMs)
  ) throw new Error("更新任务锁必须是检查时的同一个普通文件")
  const expectedUid = uid ?? (process.getuid?.() === 0 ? 0 : null)
  const expectedGid = gid ?? (process.getuid?.() === 0 ? 0 : null)
  if (expectedUid !== null && (stat.uid !== expectedUid || stat.gid !== expectedGid)) {
    throw new Error("更新任务锁属主与配置不一致")
  }
  fs.fchmodSync(descriptor, 0o600)
  if (process.getuid?.() === 0 && expectedUid !== null) fs.fchownSync(descriptor, expectedUid, expectedGid)
} finally {
  if (descriptor !== undefined) fs.closeSync(descriptor)
  if (parentDescriptor !== undefined) fs.closeSync(parentDescriptor)
}
NODE
else
  chmod 0600 "$TASK_LOCK_DB"
  if [[ -n "$TASK_UID" ]]; then
    chown "$TASK_UID:$TASK_GID" "$TASK_LOCK_DB"
  fi
fi

echo "停止 $CODEARTS2API_SERVICE 准备应用 $JOB_TAG" >&2
systemctl stop "$CODEARTS2API_SERVICE"
STOPPED=1
[[ -d "$PINNED_STAGING" && ! -L "$PINNED_STAGING" ]] || die "暂存目录在停服后已被替换"
mv -- "$PINNED_STAGING" "$SEALED"

"$NODE_BIN" - "$SEALED" <<'NODE'
const fs = require("node:fs")
const path = require("node:path")
const staging = process.argv[2]
const stat = fs.lstatSync(staging)
if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("暂存目录不是普通目录")
for (const file of ["dist-server/index.js", "dist/index.html", "package.json", "pnpm-lock.yaml"]) {
  const target = path.join(staging, file)
  const entry = fs.lstatSync(target)
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`构建产物缺失：${file}`)
}
for (const entry of fs.readdirSync(staging)) {
  if (fs.lstatSync(path.join(staging, entry)).isSymbolicLink()) throw new Error(`暂存目录包含符号链接：${entry}`)
}
NODE
STAGING="$SEALED"
if [[ $(id -u) == 0 ]]; then
  chown -R root:root "$STAGING"
  chmod -R u+rwX,go-rwx "$STAGING"
fi

mkdir -- "$NEXT"
shopt -s dotglob nullglob
ENTRIES=("$STAGING"/*)
((${#ENTRIES[@]})) || die "暂存目录为空"
local_entry=""
for local_entry in "${ENTRIES[@]}"; do
  mv -- "$local_entry" "$NEXT/"
  MOVED_NAMES+=("$(basename "$local_entry")")
done

if [[ -n "$STATE_RELATIVE" ]]; then
  [[ ! -e "$NEXT/$STATE_RELATIVE" ]] || die "新版本包含冲突的状态目录：$STATE_RELATIVE"
  mkdir -p -- "$(dirname "$NEXT/$STATE_RELATIVE")"
  cp -a -- "$APP_ROOT/$STATE_RELATIVE" "$NEXT/$STATE_RELATIVE"
fi
rmdir -- "$STAGING"
SEALED=""

if [[ ${CODEARTS2API_SKIP_CHOWN:-0} != 1 && -n ${CODEARTS2API_USER:-} ]]; then
  chown -R "${CODEARTS2API_USER}:${CODEARTS2API_GROUP:-$CODEARTS2API_USER}" "$NEXT"
fi

mv -- "$APP_ROOT" "$BACKUP"
APP_MOVED=1
mv -- "$NEXT" "$APP_ROOT"
SWAPPED=1
APP_MOVED=0

echo "启动 $CODEARTS2API_SERVICE 并检查健康状态" >&2
systemctl restart "$CODEARTS2API_SERVICE"
STOPPED=0
if ! wait_healthy; then
  die "健康检查失败：$CODEARTS2API_HEALTH_URL"
fi

write_state success "$JOB_VERSION" 0 ""
if command -v chattr >/dev/null 2>&1; then
  chattr -R -ia -- "$BACKUP" 2>/dev/null || true
fi
if ! rm -rf -- "$BACKUP"; then
  echo "更新已完成，但清理旧版本备份失败：$BACKUP" >&2
else
  BACKUP=""
fi
echo "更新完成：$JOB_VERSION" >&2
