#!/usr/bin/env bash
# 在 Linux 服务器上安装「服务器端登录浏览器 + 网页查看」所需组件（幂等，可重复执行）：
#   Xvfb 虚拟显示 :99 + x11vnc + noVNC(websockify) 仅绑 127.0.0.1:5900/6080。
#
# 前置：已安装 chromium（设置 ZCODE_CHROME_PATH），且 codearts2api 服务以非 root 用户运行。
# 用法：sudo bash scripts/setup-vnc.sh [服务用户:www] [显示号::99]
#
# ⚠️ 安全：x11vnc/noVNC 只监听回环。对外必须由 nginx 反代 /admin/login-view/ 并走
#    auth_request 校验管理会话（见 AGENTS.md「登录窗口」），否则等于把服务器桌面暴露公网。
set -euo pipefail

SVC_USER="${1:-www}"
DISPLAY_NUM="${2:-:99}"
NOVNC_WEB=/usr/share/novnc

if [[ $(id -u) != 0 ]]; then echo "需要 root 运行" >&2; exit 1; fi
command -v apt-get >/dev/null || { echo "暂只支持 Debian/Ubuntu (apt)" >&2; exit 1; }

echo "[1/4] 安装 xvfb / x11vnc / noVNC / websockify / 中文字体…"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb x11vnc novnc python3-websockify fonts-wqy-zenhei xauth >/dev/null

echo "[2/4] 写 systemd 单元（Xvfb :99、x11vnc、noVNC），均以 $SVC_USER 运行"
cat > /etc/systemd/system/xvfb-www.service <<EOF
[Unit]
Description=Virtual framebuffer X server ($DISPLAY_NUM)
After=network.target
[Service]
User=$SVC_USER
Group=$SVC_USER
ExecStart=/usr/bin/Xvfb $DISPLAY_NUM -screen 0 1280x900x24 -nolisten tcp
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/x11vnc-www.service <<EOF
[Unit]
Description=x11vnc on $DISPLAY_NUM (loopback only)
After=xvfb-www.service
Requires=xvfb-www.service
[Service]
User=$SVC_USER
Group=$SVC_USER
Environment=DISPLAY=$DISPLAY_NUM
ExecStart=/usr/bin/x11vnc -display $DISPLAY_NUM -rfbport 5900 -localhost -forever -shared -noxdamage -nopw -quiet
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/novnc-www.service <<EOF
[Unit]
Description=noVNC web client for $DISPLAY_NUM (loopback only)
After=x11vnc-www.service
Requires=x11vnc-www.service
[Service]
User=$SVC_USER
Group=$SVC_USER
ExecStart=/usr/bin/websockify --web $NOVNC_WEB 127.0.0.1:6080 127.0.0.1:5900
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF

echo "[3/4] noVNC 根路径自动跳转到免配置连接页"
cat > "$NOVNC_WEB/index.html" <<'EOF'
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=vnc.html?autoconnect=true&path=admin/login-view/">
<title>打开登录窗口…</title></head><body>正在打开登录窗口…</body></html>
EOF
chmod 0644 "$NOVNC_WEB/index.html"

echo "[4/4] 启动并设为开机自启"
systemctl daemon-reload
systemctl enable --now xvfb-www.service x11vnc-www.service novnc-www.service
sleep 2
for s in xvfb-www x11vnc-www novnc-www; do echo "  $s=$(systemctl is-active $s.service)"; done

cat <<'TIP'

完成。请再给 codearts2api 服务注入两个环境变量（drop-in）：
  /etc/systemd/system/codearts2api.service.d/vnc.conf
    [Service]
    Environment=ZCODE_CHROME_PATH=/usr/bin/chromium
    Environment=DISPLAY=:99
然后：systemctl daemon-reload && systemctl restart codearts2api
对外访问需在 nginx 反代 /admin/login-view/ 并加 auth_request（见 AGENTS.md）。
TIP
