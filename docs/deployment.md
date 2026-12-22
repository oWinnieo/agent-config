# 生产部署

## 访问限制

后台能登录 agent 所在的机器（其中 Hermes 服务器是 root 权限），因此只绑定 `rococo-root` 的 `127.0.0.1:3121`：

- 没有域名，不经过 nginx，公网、Tailscale 网络和其他容器都连不上。
- 只能由能 SSH 登录 `rococo-root` 的电脑通过隧道打开。目前约定只在项目所有者的 Mac 上使用。
- 不要把端口改绑到 `0.0.0.0`、`172.18.0.1` 或 Tailscale 地址。要开放给其他设备，先向用户确认。

在 Mac 上打开：

```bash
ssh -N -L 127.0.0.1:3121:127.0.0.1:3121 rococo-root
# 浏览器访问 http://localhost:3121
```

## 服务器上的位置

| 内容 | 路径 |
|---|---|
| 发布桥接检出 | `/opt/docker/for-oc-dev2prod/agent-config` |
| 运行目录（prod 仓库） | `/opt/docker/agent-config` |
| 环境变量（600，不进 Git） | `/opt/docker/agent-config/.env` |
| 数据库和 known_hosts | `/opt/persist/agent-config/data` |
| 后台专用 SSH 私钥 | `/opt/persist/agent-config/ssh/agent_config_ed25519` |

数据目录和私钥属主为 uid 1000，权限分别为 700 和 600。`MASTER_KEY` 和数据库必须一起备份，缺一个就无法解密已保存的 API Key。

## 更新

1. 开发机推送后，在 `rococo-root` 的桥接目录执行 `oc-prod-release "Release YYYY-MM-DD"`，在 GitHub 上检查并合并 PR。
2. 更新运行目录：

```bash
cd /opt/docker/agent-config
git pull --ff-only
docker compose up -d --build
docker compose ps
```

构建过程会运行服务端测试，不通过则不会替换正在运行的容器。

## 停用

```bash
cd /opt/docker/agent-config && docker compose down
```

如需彻底撤销后台的登录权限，从树莓派和 Hermes 服务器的 `authorized_keys` 中删除注释为 `agent-config` 的那一行。
