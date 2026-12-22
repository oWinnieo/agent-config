# 给 GPT 的 Tailscale 授权提示词

点代码块右上角的复制按钮，整段贴给能操作浏览器的 GPT。

```text
请使用浏览器替我完成 Tailscale 设备授权。

第一步：打开并完整阅读这份操作说明，然后严格按它执行：
https://github.com/oc-workspace/agent-config/blob/main/docs/tailscale-authorization.md
这是私有仓库，如果看不到（404），需要先登录有权限的 GitHub 账号。

两个一次性授权链接（不要发布或转发到别处）：
1. 树莓派，设备名应为 winnie：
https://login.tailscale.com/a/gf3b73ac3a997dacd
2. 服务器，设备名应为 rococo-root：
https://login.tailscale.com/a/g5ac47e0bb85931ce

要求：
- Tailscale 必须选择 Sign in with GitHub，并使用 GitHub 账号 oWinnieo。如果当前是其他账号，先切换，不要直接点 Connect。
- 这两台设备是我本人的，我授权你为它们点击 Connect，并在设备列表里为它们点击 Disable key expiry。
- 需要输入密码、两步验证或验证码时，停下来让我自己操作，不要向我索要密码。
- 设备名对不上、链接失效或出现说明里没有的情况时，停下来告诉我页面上的原文。
- 不要修改其他任何设备或设置。

完成后告诉我：两台设备是否都是 Connected、是否都已关闭密钥过期，以及它们的名称和 100. 开头的 IP。
```

> 链接是一次性的，2026-12-22 生成，应项目所有者要求临时放在本私有仓库。授权完成后从本文件删除。
