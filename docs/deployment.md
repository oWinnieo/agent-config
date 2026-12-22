# 生产部署

只部署 prod 一份，没有长期运行的 dev 站点（用户 2026-12-22 确认）。

## 访问限制

后台能登录 agent 所在的机器（其中 Hermes 服务器是 root 权限），因此**不开放任何端口**，只监听 `/opt/persist/agent-config/run/app.sock`。
没有域名，不经过 nginx。公网、Tailscale 网络、其他容器和 `<PROD_HOST>` 上的其他普通账号都连不上。

在项目所有者的 Mac 上打开（`~/.ssh/config` 里有 `Host agent-config`）：

```bash
ssh -N agent-config
# 保持窗口打开，浏览器访问 http://localhost:3121
```

- 使用专用账号 `<TUNNEL_USER>`，私钥只在这台 Mac 上。该账号没有 shell，不能执行命令，也不能发起任何网络连接。
- 规则在 `/etc/ssh/sshd_config.d/30-<TUNNEL_USER>.conf`，公钥在 `/etc/ssh/authorized_keys.d/<TUNNEL_USER>`。
- `AllowTcpForwarding no` 会连 socket 转发一起禁止，所以配置为 `local`，改由 `<TUNNEL_USER>-firewall.service`（规则在 `/etc/nftables-<TUNNEL_USER>.nft`）禁止该账号的网络连接。
- 该账号通过 ACL 访问 socket：`setfacl -m u:<TUNNEL_USER>:x` 作用于 `/opt/persist/agent-config` 和 `run`，`run` 的默认 ACL 给新建的 socket 读写权限。
- 能取得 `<PROD_HOST>` root 权限的人同样能访问后台。
- 不要给容器加 `ports`，不要改成从 `<DEV_HOST>` 访问（OpenClaw 能登录那里）。要开放给其他设备，先向用户确认。

## 服务器上的位置

| 内容 | 路径 |
|---|---|
| 发布桥接检出 | `/opt/docker/for-oc-dev2prod/agent-config` |
| 运行目录（prod 仓库） | `/opt/docker/agent-config` |
| 环境变量（600，不进 Git） | `/opt/docker/agent-config/.env` |
| 数据库和 known_hosts | `/opt/persist/agent-config/data` |
| 后台专用 SSH 私钥 | `/opt/persist/agent-config/ssh/agent_config_ed25519`（容器内为 `/ssh/agent_config_ed25519`） |
| 每日备份（含凭证，仅 root） | `/opt/persist/_backups/agent-config` |
| socket | `/opt/persist/agent-config/run/app.sock` |

`/opt/persist/agent-config` 属主 root，除 root 外只有隧道账号可以穿过；其下的子目录和文件属主为 uid 10121（容器专用，不对应宿主机账号）。`MASTER_KEY` 和数据库必须一起备份，缺一个就无法解密已保存的 API Key。

## 更新

1. 开发机推送后，在 `<PROD_HOST>` 的桥接目录执行 `oc-prod-release "Release YYYY-MM-DD"`，在 GitHub 上检查并合并 PR。
2. 更新运行目录：

```bash
cd /opt/docker/agent-config
git pull --ff-only
docker compose up -d --build
docker compose ps
```

构建过程会运行服务端测试，不通过则不会替换正在运行的容器。

## 备份

`agent-config-backup.timer` 每天 05:10 左右运行 `scripts/backup.py`，备份到 `/opt/persist/_backups/agent-config/`（目录 700、文件 600，仅 root 可读），保留 14 天。只有新备份成功后才清理旧备份。

每份包含数据库、`.env`（含 `MASTER_KEY` 和管理密码）、SSH 私钥和 `known_hosts`。**单独一份备份就能还原全部凭证**，不得放进仓库、聊天或未加密的位置。

> 备份和站点在同一台服务器的同一块硬盘上，能应对误删、数据损坏和升级失败，**不能应对服务器丢失**。

安装或更新定时任务：

```bash
install -d -m 700 /opt/persist/_backups/agent-config
cp /opt/docker/agent-config/scripts/systemd/agent-config-backup.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now agent-config-backup.timer
```

手动备份和查看结果：

```bash
systemctl start agent-config-backup.service
journalctl -u agent-config-backup.service -n 5 --no-pager
```

### 恢复

先看清要用哪一份，并保留现有数据，确认恢复正常后再删除：

```bash
cd /opt/docker/agent-config && docker compose down
P=/opt/persist/agent-config
T=$(mktemp -d) && tar xzf /opt/persist/_backups/agent-config/<备份文件> -C "$T"
S=$(date +%s) && mv "$P/data" "$P/data.before-restore-$S" && mv "$P/ssh" "$P/ssh.before-restore-$S"
cp -a "$T/data" "$T/ssh" "$P/" && chown -R 10121:10121 "$P/data" "$P/ssh" && chmod 700 "$P/data" "$P/ssh"
cp -p .env ".env.before-restore-$S" && install -m 600 "$T/env" .env
rm -r "$T" && docker compose up -d
```

`MASTER_KEY` 必须和数据库来自同一份备份，否则配置组的 Key 无法解密。

## 停用

```bash
cd /opt/docker/agent-config && docker compose down
```

如需彻底撤销后台的登录权限，从树莓派和 Hermes 服务器的 `authorized_keys` 中删除注释为 `agent-config-prod` 的那一行。
