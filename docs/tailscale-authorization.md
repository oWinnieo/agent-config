# Tailscale 授权操作说明

读者：代替项目所有者在浏览器里完成授权的人或 AI 助手。

## 目的

agent-config 后台运行在服务器上，需要通过 Tailscale 连接家里的树莓派。两台机器都已安装 Tailscale 并发起了登录，只差在浏览器里批准。

| 设备 | Tailscale 里的名称 | 系统 | 用途 |
|---|---|---|---|
| 树莓派 | `<PI_DEVICE>` | Linux（arm64） | 运行 OpenClaw |
| 生产桥接服务器 | `<PROD_HOST>` | Linux（amd64） | 后台所在的宿主机 |

## 开始之前

- 两个一次性授权链接在项目所有者给你的[提示词](tailscale-gpt-prompt.md)里。链接必须以 `https://login.tailscale.com/a/` 开头，否则停止操作。
- 必须用 **GitHub 账号 `<PROD_OWNER>`** 登录 Tailscale（选择 “Sign in with GitHub”）。树莓派原来就在这个账号的网络里。
- 遇到输入密码、两步验证或验证码时，请项目所有者本人完成。不要索取、记录或复述密码和验证码。

## 步骤

### 1. 授权树莓派

1. 打开树莓派的授权链接。
2. 选择 “Sign in with GitHub”，确认当前账号是 `<PROD_OWNER>`。
3. 确认页面上的设备名是 `<PI_DEVICE>`，然后点击 **Connect**。
4. 看到登录成功的提示即完成。

### 2. 授权服务器

打开服务器的授权链接，用同一个账号重复上面的步骤。这次设备名应为 `<PROD_HOST>`。

### 3. 关闭这两台设备的密钥过期

不关闭的话，登录到期后设备会掉线，后台就连不上树莓派。

1. 打开 <https://login.tailscale.com/admin/machines>。
2. 找到 `<PI_DEVICE>`，打开右侧的 “⋯” 菜单，点击 **Disable key expiry**。
3. 对 `<PROD_HOST>` 做同样的操作。

如果列表里有多个名称相近的设备（例如旧的 `<PI_DEVICE>` 和新的 `<PI_DEVICE>-1`），只处理当前显示 Connected 的那台，不要删除旧设备，在结果里说明即可。

### 4. 检查

设备列表中，`<PI_DEVICE>` 和 `<PROD_HOST>` 都应显示 **Connected**，并带有 “Expiry disabled” 标记。

## 不要做的事

- 不要批准其他设备，不要删除或重命名任何设备。
- 不要修改 Access controls、DNS、子网路由、Exit node、用户或账单设置。
- 不要创建 Auth key 或 API token。

## 遇到问题

| 情况 | 处理 |
|---|---|
| 链接过期或无效 | 停止，告诉项目所有者需要重新生成 |
| 登录的不是 `<PROD_OWNER>` | 不要点 Connect，先切换账号 |
| 设备名对不上 | 不要点 Connect，报告实际看到的名称 |
| 页面提示需要管理员批准设备 | 只批准上表中的两台 |

## 完成后回报

- 两台设备各自是否为 Connected
- 两台设备各自是否已关闭密钥过期
- 列表中显示的设备名称和 Tailscale IP（`100.` 开头）
- 没有完成的步骤和页面上的原始提示
