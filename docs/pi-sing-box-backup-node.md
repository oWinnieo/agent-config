# 树莓派 sing-box 增加备用节点并自动切换

读者：在另一个会话里执行这项改造的人或 AI 助手。2026-12-22 由 Claude 整理，**已实施**，见下方说明。

> **后续（2026-12-22）**：改为由后台页面的“网络代理节点”完成，不再需要按本文手工操作。出站结构与本文一致，节点名为“节点1”（原 `primary-vless`）、“节点2”、“自动”。站点另外启用了仅监听 `127.0.0.1:19090`、带随机密钥的 `clash_api`（用于免重启切换）和 `cache_file`（重启后记住手动选择）。2026-12-22 18:51 已在正式配置中添加节点2，并固定使用它。
>
> 旧的切换脚本 `openclaw-vpn-switch` 已删除。它会用 `/etc/openclaw-vpn/profiles/` 里的旧配置整份覆盖正式配置。

## 背景

- 树莓派 `winnie@winnie.local`（Debian 13，arm64）用 sing-box 1.13.7 作为唯一出口代理，系统服务名 `sing-box`，配置 `/etc/sing-box/config.json`，服务用户 `sing-box`，用 `sudo -n` 读写。
- 2026-12-22 约 17:40–18:00，主节点（`primary-vless`，服务器 `38.146.29.221:443`）连接被重置或超时，Telegram、Kirara 等经过代理的连接全部失败；18:25 复查已恢复。`journalctl -u sing-box` 里有 `connection reset by peer` 和 `i/o timeout` 记录。
- 负责人提供了一个新节点（VLESS + REALITY）。2026-12-22 用一个临时 sing-box 实例（独立端口，出站绑定 `wlan0`，未改正式配置）测过：dev.kirara.ing、kirara.ing、模型服务 api.maixun.icu、api.telegram.org、Google 都能通，首字节 0.8–3 秒，与主节点相当。

## 目标

把新节点加为备用出站，用 `urltest` 自动选择：主节点不可用时切到备用节点，恢复后切回。正式配置只改出站部分，入站、路由、DNS 不动。

## 现有配置要点（不要改动）

- 入站三个：
  - `shadowsocks` 监听 `:::8080`，供局域网其他设备使用，**改造会影响这些设备**；
  - `mixed`（`local-test`）监听 `127.0.0.1:7890`，OpenClaw Gateway、Telegram 路由等本机程序经 `HTTP(S)_PROXY` 使用；
  - `tun`（`singtun0`，`auto_route` + `strict_route`）接管本机其他流量。
- 出站：`selector` 标签 `proxy`（成员 `primary-vless`、`direct`，默认 `primary-vless`），`direct`，`primary-vless`。
- 路由：UDP 53 直连，其余 `final: proxy`。DNS 只有 `local:223.5.5.5`。
- 部分目标绕开 TUN：`/usr/local/sbin/groupdesk-control-route` 等脚本用 `ip rule`（优先级 8992–8996）让指定 IP 走主路由表。Kirara 服务器 `152.53.55.239` 也在其中（同一台服务器），所以 OpenClaw 连 Kirara 不经过代理节点。
- OpenClaw Gateway 的 `NO_PROXY` 已含 `kirara.ing,.kirara.ing`（`~/.config/systemd/user/openclaw-gateway.service.d/proxy.conf`）。本次改造不涉及。

## 节点信息与密钥

- 新节点链接由负责人另行提供，格式为 `vless://<UUID>@<服务器>:<端口>?...&sni=...&fp=...&pbk=...&sid=...`。**UUID、`pbk`、`sid` 属于凭证，不得写进本仓库、提交、日志或聊天摘要**，只写进树莓派上的 `/etc/sing-box/config.json`。
- 链接参数对应 sing-box 字段：

| 链接参数 | sing-box 字段 |
|---|---|
| `@` 前的 UUID | `uuid` |
| `@` 后的地址和端口 | `server`、`server_port` |
| `flow=xtls-rprx-vision` | `flow` |
| `security=reality` | `tls.enabled: true`，`tls.reality.enabled: true` |
| `sni` | `tls.server_name` |
| `fp=chrome` | `tls.utls: { enabled: true, fingerprint: "chrome" }` |
| `pbk` | `tls.reality.public_key` |
| `sid` | `tls.reality.short_id` |
| `type=tcp`、`spx` | 不需要单独配置 |

## 目标出站结构

```json
"outbounds": [
  { "type": "selector", "tag": "proxy",
    "outbounds": ["auto", "primary-vless", "backup-vless", "direct"],
    "default": "auto" },
  { "type": "urltest", "tag": "auto",
    "outbounds": ["primary-vless", "backup-vless"],
    "url": "https://www.gstatic.com/generate_204",
    "interval": "3m",
    "tolerance": 300,
    "interrupt_exist_connections": false },
  { "type": "direct", "tag": "direct" },
  { "type": "vless", "tag": "primary-vless", "...": "保持原样" },
  { "type": "vless", "tag": "backup-vless",
    "server": "<新节点服务器>", "server_port": 443,
    "uuid": "<新节点 UUID>", "flow": "xtls-rprx-vision",
    "tls": { "enabled": true, "server_name": "<sni>",
      "utls": { "enabled": true, "fingerprint": "chrome" },
      "reality": { "enabled": true, "public_key": "<pbk>", "short_id": "<sid>" } } }
]
```

- `urltest` 选测速最快的成员。`tolerance: 300` 表示新成员要比当前快 300 ms 以上才切换，避免两个节点来回跳。主节点失败时会切到备用节点。
- 保留 `selector` 名为 `proxy`，路由的 `final: proxy` 不用改。需要手动固定节点时，把 `default` 改成 `primary-vless` 或 `backup-vless` 再重启。

## 实施步骤

开始前向负责人确认时间：重启 sing-box 会让树莓派和局域网代理用户断网几秒，进行中的 Telegram、飞书消息和 AI 回复可能中断。

1. 备份：`sudo -n cp /etc/sing-box/config.json /etc/sing-box/config.json.bak-<日期>-before-backup-node`。
2. 生成新配置到临时文件（权限 600）。用 `node` 或 `jq` 读取现有配置，只修改 `outbounds`，其他字段原样保留。不要在命令行参数里写节点凭证，可经标准输入传入。
3. 校验：`sudo -n sing-box check -c <临时文件>`，通过后再用 `sudo -n install -o root -g root -m 644`（保持原文件的属主和权限，先用 `stat` 确认）原子替换 `/etc/sing-box/config.json`。
4. 重启：`sudo -n systemctl restart sing-box`，确认 `systemctl is-active sing-box` 为 `active`，`journalctl -u sing-box -n 50` 没有启动错误。

## 验收

- 本机代理：`curl -x http://127.0.0.1:7890` 访问 `https://www.google.com/generate_204`（204）、`https://api.telegram.org/`（302）、`https://api.maixun.icu/v1/models`（401 表示连通）。
- TUN：不带代理参数直接 `curl https://www.google.com/generate_204` 返回 204。
- 服务：`systemctl --user is-active openclaw-gateway telegram-openclaw-group-router` 都是 `active`；用 `openclaw agent --agent architect --message "回复：好"` 跑一轮，AI 能回复。
- 自动切换演练（可选，需负责人同意）：临时把 `primary-vless` 的 `server_port` 改成一个不可用端口，`check` 后重启，确认几分钟内流量走 `backup-vless`（`journalctl -u sing-box` 里出站标签为 `backup-vless`），然后恢复原配置并重启。
- 局域网设备经 `8080` 上网正常（请负责人在一台设备上确认）。

## 回滚

`sudo -n cp /etc/sing-box/config.json.bak-<日期>-before-backup-node /etc/sing-box/config.json && sudo -n sing-box check -c /etc/sing-box/config.json && sudo -n systemctl restart sing-box`，再按「验收」前三项检查。

## 记录

在本仓库 `docs/progress/` 当天日志里记录：实施时间、备份文件名、校验和验收结果、是否演练过切换。不记录节点 UUID、公钥、short_id 或完整链接。

## 保留的旧配置备份

2026-12-22 删除了旧切换脚本 `/usr/local/sbin/openclaw-vpn-switch` 和指向它的链接 `/usr/local/bin/openclaw-vpn-switch`。它专用的目录 `/etc/openclaw-vpn/` 按负责人决定**先保留，未经负责人确认不要删除**。

目录在树莓派上，权限 700，仅 root 可读。文件里有旧节点凭证，**内容不得复制到本仓库**，这里只记录清单：

| 路径（`/etc/openclaw-vpn/` 下） | 说明 |
|---|---|
| `current` | 旧脚本的状态文件，内容为 `primary` |
| `profiles/primary.json` | 旧的主节点整份配置，2026-07-20 |
| `profiles/backup.json` | 旧的备用节点整份配置，2026-06-18 |
| `backups/config.json.before-openclaw-vpn.20260618-114844` | 启用旧脚本前的配置 |
| `backups/config.json.before-openclaw-vpn.20260618-114855` | 同上 |
| `backups/config.json.before-switch.20260618-115229` | 旧脚本切换前的备份 |
| `backups/config.json.before-subscription-change.20260720-153143` | 更换订阅前的正式配置 |
| `backups/primary.json.before-subscription-change.20260720-153143` | 更换订阅前的主节点配置 |

- 目前没有程序引用这个目录，旧节点是否仍可用没有测试过。
- 不要用这些文件整份覆盖 `/etc/sing-box/config.json`，否则节点1、节点2 和站点的切换功能都会丢失。
- 要撤回本次节点改动，用 `/etc/sing-box/config.json.bak-agent-config-20261222-185121`（添加节点2 之前的正式配置），步骤见上面的“回滚”。
