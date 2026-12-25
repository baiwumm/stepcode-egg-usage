# 安全策略

## 支持的版本

只维护 `main` 分支的最新提交。旧版本的问题请先更新到最新代码再复现。

## 报告漏洞

**不要在公开 issue 或 discussion 中披露漏洞细节。**

请使用 GitHub 私密漏洞报告：

<https://github.com/baiwumm/stepcode-egg-usage/security/advisories/new>

报告里请包含：受影响的提交、复现步骤、影响范围（能否读到凭据、能否越权写 StepCode、是否需要本机权限），以及你建议的修复方向。收到后会尽快确认，并在修复发布后于 advisory 中公开致谢。

## 重点关注的范围

这个看板的全部安全设计都围绕一个事实：`web-auth-secret` 是 **StepCode 的全权凭证**，不是只读凭证。因此特别欢迎审计以下几处：

- **secret 的流转边界**：`src/stepcode/secret.ts` 是否只在内存中使用；是否可能进日志、`/api/state`、错误信息或落盘
- **只读白名单**：`src/client.ts` 的路径白名单能否被绕过（方法、重定向、路径拼接）
- **本机边界**：`src/server.ts` 固定 127.0.0.1 监听、强制要求回环 `Host` 头（缺失即 403）、`POST /api/refresh` 要求无 Origin 或与 `Host` 完全同源的 http Origin（跨端口 localhost 拒绝）、CSP / `nosniff` 安全头能否被绕过
- **快照库内容**：`data.db` 是否可能混入凭据或敏感数据
- **静态资源服务**：`serveStatic` 的路径检查是否可能目录穿越
- **配置文件**：`config.json` 与 `labels.json` 是否可能被注入敏感字段

## 不在范围内

- StepCode 平台自身的漏洞（请报告给阶跃星辰）
- 需要已获得本机用户权限才能利用的问题（看板本来就运行在本机用户会话里）
- 「能读到日志目录所以能拿到 secret」这类前提即为已入侵本机的场景

## 请不要附带真实密钥

报告与截图里不要出现 `web-auth-secret` 内容、Cookie 签名或任何登录凭据。需要演示时请用伪造值。
