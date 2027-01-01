# Tampermonkey Scripts Library

个人油猴脚本统一自托管仓库（全部 14 个 Chrome 油猴脚本已完成安全审计、去第三方自动更新与依赖本地化）。

## 安全托管原则

- **零第三方自动更新**：全部脚本的 `@updateURL` / `@downloadURL` 统一指向本仓库 `main` 分支原始文件（`raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/scripts/...`），彻底断开 GreasyFork 自动更新链路。
- **零外部 CDN 脚本执行**：
  - `x-zen.user.js` 为面向新版 X 的完全自建脚本，零外部依赖、零内联 HTML 拼接、零轮询（取代原 `twitter-kaizen.user.js`）。
  - `v2ex-next.user.js` 所需的 `jquery@3.7.1`、`vue@3.5.21`、`dayjs@1.11.18` 已固定副本至 `vendor/` 并附带 `#sha256=` SRI 完整性校验。
- **去除高危逻辑与多余权限**：
  - `v2ex-next.user.js`：移除无条件远程拉取并 `eval()` 执行 GreasyFork 挂件（`448472`）的逻辑，移除 `@grant GM_xmlhttpRequest`，移除向第三方中转 `car-back.ttentau.top` 转发钉钉 Webhook 的代码。
  - `forum-grandmaster-discuz.user.js`：移除混淆的防自托管 654 秒重定向陷阱、移除向 GreasyFork 检查版本的请求、将 `@connect` 收敛为仅 `self`、删除 12 个未使用的高危 `GM_*` 权限。
  - `unlock-copy-scys-xiaobot.user.js`：移除脚本体中并未使用的 `https://*.feishu.cn/*` 匹配范围（飞书统一由 `feishu-unlock-copy.user.js` 接管）。
  - `feishu-unlock-copy.user.js`：修复 `DOMContentLoaded` 二次重复包装 `addEventListener` / `XMLHttpRequest.prototype.open` 的问题。
  - `zhihu-enhancement.user.js`：显式补充 `@connect www.zhihu.com` 限制跨域请求范围。
  - `wikipedia-zh-cn-redirect.user.js`：清理隐式全局变量与日志输出并加上空值保护。

## Scripts（共 14 个）

| 脚本文件 | 名称 | 状态 | 作用域名 | 版本 |
|---|---|---|---|---|
| `scripts/v2ex-next.user.js` | V2EX Next V2Next | 启用 | `v2ex.com` | `10.31.2` |
| `scripts/forum-grandmaster-discuz.user.js` | Forum Grandmaster for Discuz! | 启用 | Discuz 论坛 | `0.3.71.1` |
| `scripts/wikipedia-zh-cn-redirect.user.js` | 维基百科移动域名自动跳转&大陆简体 | 启用 | `zh(.m).wikipedia.org` | `0.07` |
| `scripts/zhihu-enhancement.user.js` | Zhihu enhancement | 启用 | `zhihu.com` / `zhuanlan.zhihu.com` | `2.3.32.1` |
| `scripts/unlock-copy-scys-xiaobot.user.js` | 解除文本复制粘贴（生财有术、小报童） | 启用 | `scys.com` / `xiaobot.net` | `0.3.1` |
| `scripts/feishu-unlock-copy.user.js` | 让你的飞书更好用(优化版) | 启用 | `*.feishu.cn` / `*.larkoffice.com` | `0.5.1` |
| `scripts/csdn-focus.user.js` | CSDN Focus | 启用 | CSDN / jb51 / 简书 | `2.5.0.1` |
| `scripts/YouTube-四列极简布局.user.js` | YouTube 四列极简布局 | 启用 | `youtube.com` | `0.1.2` |
| `scripts/open-url-right-now.user.js` | Open the F**king URL Right Now | 启用 | 95 个外链跳转中转页 | `2.2.2.1` |
| `scripts/x-zen.user.js` | X Zen — 极简清爽增强 | 启用 | `x.com` / `twitter.com` | `1.0.1` |
| `scripts/nodeseek-auto-nested-replies.user.js` | NodeSeek Enhanced Replies and Inbox | 停用 | `nodeseek.com` | `2.0.2` |
| `scripts/idcflare-auto-expand-nested.user.js` | IDC Flare Auto Expand Nested Replies | 停用 | `idcflare.com` | `1.0.2` |
| `scripts/linuxdo-auto-expand-nested.user.js` | LINUX DO Auto Expand Nested Replies | 启用 | `linux.do` | `6.3.0` |
| `scripts/lite-video-controls.user.js` | 轻量视频控制（精简版） | 启用 | 全站（默认排除抖音） | `1.0.4` |

已退役脚本归档于 `archive/`：
- `archive/视频快捷键精简版-Enter-ShiftEnter-ZXC.user.js`（已被 `lite-video-controls.user.js` 取代）
- `archive/twitter-kaizen.user.js`（已被自建脚本 `x-zen.user.js` 取代）

## 校验

```bash
node tests/security-audit.test.js && node tests/x-zen.test.js && node tests/linuxdo-nested-reader.test.js
```

## Versioning

- 修复问题：`0.1.0 -> 0.1.1`
- 小功能调整：`0.1.x -> 0.2.0`
- 大改/不兼容变更：`0.x -> 1.0.0`
