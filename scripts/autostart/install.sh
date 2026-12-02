#!/usr/bin/env bash
# Cài tự khởi động cho backend + agent + worker trình duyệt + worker sửa code + worker AI trên máy sau khi bật máy (chạy một lần, trong WSL):
#
#   bash scripts/autostart/install.sh
#
# Chuỗi khởi động sau khi cài:
#   Windows đăng nhập → Docker Desktop tự mở → Postgres lên (restart: unless-stopped)
#                     → task "Ginger" (Task Scheduler) giữ WSL chạy + cập nhật portproxy 8000 → IP WSL
#   WSL bật → systemd user (linger) chạy ginger-backend + ginger-agent + ginger-browser + ginger-dev + ginger-local, chết thì tự chạy lại
#   Tailscale Funnel tự giữ cấu hình, không cần làm gì.
#
# Lệnh hằng ngày:
#   systemctl --user status ginger-backend ginger-agent ginger-browser ginger-dev ginger-local
#   systemctl --user restart ginger-agent      # sau khi sửa agent.ts (agent không tự nạp lại)
#   systemctl --user restart ginger-browser    # sau khi sửa browser.ts
#   systemctl --user restart ginger-dev        # sau khi sửa dev.ts
#   systemctl --user restart ginger-local      # sau khi sửa local_ai.ts
#   journalctl --user -u ginger-agent -f       # xem log
#   systemctl --user stop ginger-backend ginger-agent   # muốn tự chạy tay trong terminal
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
be="$repo/backend"
[ -d "$be/node_modules" ] || { echo "Chưa cài gói: cd backend && npm install" >&2; exit 1; }
# systemd không có PATH của fnm: dùng alias default của fnm (đổi bản Node bằng fnm default thì không phải cài lại),
# không có fnm thì lấy node đang dùng.
node="$HOME/.local/share/fnm/aliases/default/bin/node"
[ -x "$node" ] || node=$(command -v node)
"$node" -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' || { echo "Cần Node >= 24" >&2; exit 1; }
[ -f "$be/.env" ] || { echo "Chưa có $be/.env" >&2; exit 1; }

# 1. Dịch vụ systemd của user (ghi đường dẫn thật vào ~/.config, không nằm trong repo).
units="$HOME/.config/systemd/user"
mkdir -p "$units"
cat > "$units/ginger-backend.service" <<EOF
[Unit]
Description=Ginger backend (Fastify, cổng 8000)

[Service]
WorkingDirectory=$be
ExecStart=$node --watch src/main.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
cat > "$units/ginger-agent.service" <<EOF
[Unit]
Description=Ginger agent (LiveKit)

[Service]
WorkingDirectory=$be
ExecStart=$node src/agent.ts dev
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
cat > "$units/ginger-browser.service" <<EOF
[Unit]
Description=Ginger worker trình duyệt (Gừng thao tác web, src/browser.ts)

[Service]
WorkingDirectory=$be
ExecStart=$node src/browser.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
cat > "$units/ginger-dev.service" <<EOF
[Unit]
Description=Ginger worker sửa mã nguồn (Gừng tự sửa code bằng Claude Code, src/dev.ts)

[Service]
WorkingDirectory=$be
ExecStart=$node src/dev.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
cat > "$units/ginger-local.service" <<EOF
[Unit]
Description=Ginger worker AI trên máy (Qwen qua Ollama, src/local_ai.ts)

[Service]
WorkingDirectory=$be
ExecStart=$node src/local_ai.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable ginger-backend ginger-agent ginger-browser ginger-dev ginger-local

# 2. Linger: dịch vụ user chạy ngay khi WSL bật, không cần mở terminal.
if [ "$(loginctl show-user "$USER" -p Linger --value)" != yes ]; then
  echo "Bật linger (cần mật khẩu sudo):"
  sudo loginctl enable-linger "$USER"
fi

# 3. Postgres + trình duyệt + Ollama (container) theo restart policy mới.
(cd "$be" && docker.exe compose up -d)

# 4. Phía Windows: task "Ginger" chạy lúc đăng nhập (quyền admin để sửa portproxy).
win_dir=$(wslpath "$(cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')")/Ginger
mkdir -p "$win_dir"
cp "$repo/scripts/autostart/windows-logon.ps1" "$repo/scripts/autostart/register-task.ps1" "$win_dir/"
echo "Đăng ký task Windows: bấm Yes ở hộp thoại UAC."
powershell.exe -NoProfile -Command "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','$(wslpath -w "$win_dir/register-task.ps1")','-Distro','$WSL_DISTRO_NAME'"

systemctl --user restart ginger-backend ginger-agent ginger-browser ginger-dev ginger-local
sleep 3
systemctl --user --no-pager status ginger-backend ginger-agent ginger-browser ginger-dev ginger-local | grep -E '●|Active:'
