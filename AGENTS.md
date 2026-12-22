# agent-config 开发规则

遵循 [OpenClaw 开发与生产发布脚本说明](https://github.com/oc-workspace/openclaw-workspace/blob/main/openclaw-%E5%BC%80%E5%8F%91%E4%B8%8E%E7%94%9F%E4%BA%A7%E5%8F%91%E5%B8%83%E8%84%9A%E6%9C%AC%E8%AF%B4%E6%98%8E.md)
和[服务器端原地开发与 AI Agent 远程编辑操作规范](https://github.com/oc-workspace/openclaw-workspace/blob/main/docs/server-side-agent-editing-standard.md)。

- 开发机：`ssh <DEV_HOST>`，目录 `/work/oc-projects/agent-config`，分支 `main`。
- 在开发机上原地修改，不在本机落草稿再上传。本机镜像只用 `git pull --ff-only` 同步。
- 推送：`source ~/.profile && oc-push "提交说明"`。推送前核对 `git status --short` 和 `git diff --check`。
- 每天最后一次推送前更新 `docs/progress/YYYY-MM-DD.md` 和 `docs/progress/README.md`。
- 生产发布在 `<PROD_HOST>` 上用 `oc-prod-*` 命令，先向用户确认。步骤见 `docs/deployment.md`，生产容器不得发布端口。
- 开发机上不得存放生产的 `.env`、数据库或 SSH 私钥，OpenClaw 能登录开发机。
- 代码、文档、日志、测试数据里不得出现真实 API Key。
- 主机名、IP、用户名、账号、配置组名、中转站和站点域名一律写成占位符，例如 `<PROD_HOST>`。真实值在生产服务器的 `/root/agent-config-private-map.md`（仅 root 可读），新增占位符时同步更新那份表。该文件的内容不得写进仓库、提交说明或 PR。

## 改动时注意

- `remote/agent.py` 只用标准库（Hermes 分支可用 PyYAML），改动后必须跑 `npm run test:remote`。
- 改动数据库表或数据文件的位置时，同步更新 `scripts/backup.py` 和恢复步骤。
- 写入目标机器的配置必须经过 `oc_write`：备份、校验、原子替换。
- 在真实 agent 上执行应用或回滚之前，先向用户确认。
