# agent-config

OpenClaw / Hermes 的大模型配置后台：登记 agent、SSH 登录检查、管理 API Key 配置组、测试模型、应用到 agent 并可回滚。

## 功能范围

| 功能 | OpenClaw | Hermes |
|---|---|---|
| SSH 登录、进程和当前模型状态 | ✅ | ✅（支持 Docker 容器） |
| 获取模型列表、单个或批量测试 | ✅ | ✅ |
| 预览、应用、回滚 | ✅ | 未实现 |

## 本地启动（开发机）

```bash
cd /work/oc-projects/agent-config
npm ci
cp .env.example .env   # 填写 MASTER_KEY 和 ADMIN_PASSWORD，chmod 600
npm run build && npm start
```

服务只监听 `127.0.0.1:3121`。从自己的电脑访问：

```bash
ssh -N -L 3121:127.0.0.1:3121 rococo-oc-workplace
# 浏览器打开 http://localhost:3121
```

## 工作方式

- `server/`：Express 接口。数据在 `data/agent-config.db`（SQLite），API Key 用 AES-256-GCM 加密，接口只返回末四位。
- `remote/agent.py`：通过 SSH 标准输入送到目标机器执行，不在远端安装任何东西，Key 不进命令行参数。远端只需要 Python 3。
- `web/`：React 界面。
- 模型测试从 **agent 所在机器**发出，测试结果反映 agent 的真实网络环境。

### 应用 OpenClaw 配置的步骤

1. 预览改动并记录配置哈希，应用时哈希不一致就拒绝。
2. 真实调用所选模型，不通过则不写入。
3. 生成候选文件，用 `openclaw config validate` 校验。
4. 备份到 `~/.openclaw/backups/agent-config/`，再原子替换 `openclaw.json`。
5. 检查 Gateway 是否就绪，未就绪则自动恢复之前的模型。

配置组写成独立的 provider `ac-g<编号>`，不修改手工配置的 provider。回滚只恢复本次改动的模型字段，保留之后的其他修改。
API Key 会写入目标机器的 `openclaw.json`（权限 600），这样新 Key 不需要重启 Gateway，对应的备份文件里也会有 Key。

备用模型可以来自不同的配置组，最多 5 个，按顺序尝试。写入前会逐个真实测试，任何一个不通过都不写入。

**子 agent 单独指定了 `model` 时，不跟随默认模型**，应用时需要勾选它们。

### 网络代理节点

OpenClaw 所在机器装有 sing-box 时，页面会显示代理节点，可以测速、固定某个节点、改为自动选择、添加（`vless://` REALITY 链接）或删除。

- 切换立即生效，不重启。添加和删除会重启 sing-box，使用它上网的设备会断网几秒。
- 添加前先在独立的临时实例里测试新节点；写入前备份并校验；重启后网络不通会自动恢复原配置。
- 节点凭证只保存在目标机器的 `/etc/sing-box/config.json` 和同目录的备份里，后台不存储、不返回。登录账号需要免密 sudo。
- 自动选择由 sing-box 的 `urltest` 完成，只看连通和延迟，**发现不了“能连上但下载很慢”的节点**，测速里的下载一栏就是为此而设。

## 部署文档

- [生产部署](docs/deployment.md)：只允许通过 SSH 隧道访问
- [Tailscale 授权操作说明](docs/tailscale-authorization.md)
- [给 GPT 的授权提示词](docs/tailscale-gpt-prompt.md)

## 测试

```bash
npm test             # 服务端
npm run test:remote  # 远端脚本，需要 Python 3（开发机未安装，在有 Python 的机器上跑）
npm run build        # 类型检查和前端构建
```
