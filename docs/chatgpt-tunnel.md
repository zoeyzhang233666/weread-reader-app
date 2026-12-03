# ChatGPT 网页版 ↔ Weread Reader（OpenAI Secure Tunnel）

网页版 ChatGPT **不能直连**你电脑上的 `127.0.0.1`。做法与 AnkiMCP 相同：本机跑官方 `tunnel-client`，**出站**连到 OpenAI，再把请求转到本机 MCP。

```
ChatGPT 网页
    ↓（OpenAI 托管的隧道端点）
OpenAI Tunnel Service
    ↑ long-poll（本机出站 HTTPS）
tunnel-client（本机）
    ↓
http://127.0.0.1:17831/mcp  ← Weread Reader
```

---

## 一、准备清单

### 1. Weread Reader

- Mac：安装并打开 **Weread Reader.app**
- 或开发模式：`node src/server/index.js`
- 浏览器打开 <http://127.0.0.1:17831>，**扫码登录**
- 验收：

```sh
curl -s http://127.0.0.1:17831/health
# 期望类似：{"ok":true,"loggedIn":true}
```

### 2. Tunnel ID + Runtime API Key（两样都要）

| | Tunnel ID | Runtime API Key |
|---|-----------|-----------------|
| 样子 | `tunnel_` + 32 位十六进制 | `sk-…` / `sk-proj-…` |
| 获取 | [Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels) 创建或复制 | [Platform → API keys](https://platform.openai.com/settings/organization/api-keys) |
| 权限 | 组织需有 Tunnels | 该 Key 需 **Tunnels Read + Use**（**不要**用 Admin Key） |

本仓库默认 Tunnel ID（可改）：

```text
tunnel_6b052c37078c8191afe660304703dd84
```

写在：

- `tunnel/profiles/weread-local.yaml` → `control_plane.tunnel_id`
- `tunnel/start_weread_tunnel.py` → `TUNNEL = "..."`  

**永远不要**把 `sk-…` 提交到 GitHub 或发到公开聊天。启动器会把它保存在本机 `~/.weread-reader/tunnel-runtime-api-key.txt`（权限 600，已进 `.gitignore`），下次不用再输入；也可在网页「设置」里粘贴/清除。

### 3. tunnel-client

任选其一：

```sh
brew install openai/tools/tunnel-client
```

或使用本机已有二进制（例如以前 Anki Secure Tunnel 目录里的 `bin/tunnel-client`）。  
启动器会按顺序找：Anki 路径 → Homebrew → `/usr/local` → `PATH`。

### 4. 网络 / 代理（国内必看）

`tunnel-client` **不会**自动使用 macOS「系统代理」。若本机 Clash / Surge 等开了系统代理，但终端直连 `api.openai.com` 超时，ChatGPT 会报：

> 应用配置受到速率限制……如果你正在使用隧道，也请检查隧道客户端是否正在运行且已连接。

本仓库的 `Start Weread Tunnel.command` 会用 `scutil --proxy` 自动带上系统 HTTPS 代理（例如 `http://127.0.0.1:7897`）。

手动自检：

```sh
# 不走代理：多半超时
curl -m 10 -o /dev/null -w '%{http_code}\n' https://api.openai.com/v1/models

# 走代理：应能连上（无 Key 时常见 401，说明网络通）
curl -m 10 -x http://127.0.0.1:7897 -o /dev/null -w '%{http_code}\n' https://api.openai.com/v1/models
```

日志健康信号（`~/Library/Application Support/tunnel-client/logs/weread-local.log`）：

- 好：`tunnel metadata fetched`、`poller started`，且**没有**连续的 `poll timed out`
- 坏：反复 `poll timed out` / `poll failed` → 代理或网络问题

本地健康：

```sh
cat "$HOME/Library/Application Support/tunnel-client/health/weread-local.url"
# 例如 http://127.0.0.1:61615
curl -s "$(cat "$HOME/Library/Application Support/tunnel-client/health/weread-local.url")/readyz"
# 期望：ready
```

---

## 二、Mac 日常启动顺序

1. **先开代理/VPN**（能访问 OpenAI）  
2. **先开 Weread**：双击仓库根目录 `Start Weread.command`，确认已登录  
3. **再开隧道**：双击 `tunnel/Start Weread Tunnel.command`  
   - 粘贴 Runtime API Key  
   - 看到 `tunnel metadata fetched` / `🟢 tunnel-client started`  
   - **不要关这个终端窗口**  
4. 打开 [ChatGPT → 设置 → Connectors](https://chatgpt.com/#settings/Connectors)  
   - **升级过 MCP 工具后必须删掉旧连接器再加一次**（否则会永远看到旧的 5 个「纯文本」工具）  
   - 添加自定义 MCP → 连接选 **隧道** → 选上述 Tunnel ID → 认证「无需」→ 创建  
5. **全新聊天**，启用连接器，先问：

> 调用 weread_server_info，告诉我 version

应看到 `0.2.2-images` 以及 `weread_get_chapter_images`。再读化工书章节图。

停止：隧道窗口 `Ctrl+C`；Weread 可留着。

---

## 三、ChatGPT 里第一次添加（对照表单）

| 字段 | 建议 |
|------|------|
| 名称 | 如 `read` |
| 连接 | **隧道** |
| 隧道 | `tunnel_6b052c37078c8191afe660304703dd84`（或你自己的） |
| 身份验证 | 无需身份验证 |
| 风险勾选 | 勾选「我已了解，并希望继续」 |

创建失败且提到速率限制 / 检查隧道客户端时：

1. 确认本机 tunnel 在跑且日志无 poll 超时  
2. 等 30–60 秒再点「创建」  
3. 不要连续狂点（真的会撞限流）

---

## 四、验收 MCP 工具列表

```sh
curl -s -X POST http://127.0.0.1:17831/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

应能看到：`weread_status`、`weread_list_bookshelf`、`weread_list_chapters`、`weread_get_chapter`、`weread_export_chapters`。

---

## 五、换 Tunnel / 换机器

1. 在 Platform 新建或选用 Tunnel，复制新的 `tunnel_…`  
2. 改 `tunnel/profiles/weread-local.yaml` 与 `tunnel/start_weread_tunnel.py` 中的 ID  
3. （可选）改 `ORG = "org-…"` 为你的 Platform 组织 ID  
4. 重启隧道启动器，在 ChatGPT Connectors 里改选新隧道或新建连接器  

Windows：同样需要 Weread 便携包 + 官方 Windows 版 `tunnel-client`，把 MCP URL 设为 `http://127.0.0.1:17831/mcp`，并配置能访问 `api.openai.com` 的代理环境变量 `HTTPS_PROXY`。

---

## 六、安全与隐私

- 登录 Cookie / session 只在本机 `~/.weread-reader/`  
- 隧道只转发 MCP JSON-RPC，不把微信读书账号密码交给第三方业务服务器  
- Runtime API Key 不要提交 git；保存在 `~/.weread-reader/tunnel-runtime-api-key.txt`，启动器读该文件（也可环境变量 `CONTROL_PLANE_API_KEY`）  
- 仓库建议 **私有**（含个人 Tunnel ID / 组织 ID）


## 七、从 ChatGPT 下载书籍

让 ChatGPT 用 `weread_list_bookshelf` 的 `keyword` 从书架查找书名，再调用 `weread_download_book`。HTTP/Tunnel 会立即返回下载页，后台继续导出并校验。下载页显示进度和失败原因，校验并保存成功后才提供「保存文件」。也可以用 `weread_download_status` 查询状态。文件同时保存于运行服务的设备的 `~/.weread-reader/downloads/`。本地 stdio 工具仍直接返回文件路径。

默认下载页要在运行 Weread Reader 的电脑上打开。若聊天中的链接无法点击，把完整地址（含 `#` 后的凭证）复制到这台电脑的浏览器。Secure MCP Tunnel 负责 MCP 消息，下载页由浏览器直接访问。 [OpenAI Secure MCP Tunnel 文档](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

**跨设备私密下载**

若两个设备都在同一私有网络，可在 Weread Reader 主机上使用 Tailscale Serve。先按组织的访问规则允许自己的账号访问该主机，在主机执行以下命令。

```sh
tailscale serve --bg http://127.0.0.1:17832
```

用 Serve 显示的 HTTPS 源地址启动 Weread Reader，例如从项目目录运行以下命令。

```sh
WEREAD_DOWNLOAD_BASE_URL=https://reader.example.ts.net node src/server/index.js
```

下载代理只转发上述独立端口。可用 `WEREAD_DOWNLOAD_PORT` 修改端口，并同步调整代理。网页、设置、登录与 MCP 继续使用原端口，OpenAI Tunnel 配置无需修改。使用私有 Serve 或组织已认证的 HTTPS 反向代理，并由用户在同一私有网络中的浏览器打开 ChatGPT 返回的完整链接。 [Tailscale Serve 设置](https://tailscale.com/docs/reference/tailscale-cli/serve)

- 凭证只对应一次导出的文件，导出完成后可在 30 分钟内重试。退出微信读书登录或重启进程会撤销凭证。请只把完整链接交给书籍的授权接收者。
- 通用远程客户端可用链接片段中的凭证作为 `Authorization: Bearer …`，请求同一源的 `/weread-download/status` 或 `/weread-download/file`。文件端点支持 GET、HEAD 和单字节区间，浏览器页面用普通表单接收流式附件。
- 现有连接器若缓存旧工具，先刷新工具或新开对话；仍看不到 `weread_download_status` 时，重新连接同一条 Tunnel。

**EPUB 校验**

导出默认检查 XHTML/XML、章节目标、资源引用和打包边界。上游缺少正文或必要资源时，导出会报错。可在启动服务前把 `WEREAD_EPUBCHECK` 设为已安装的 EPUBCheck 可执行文件路径，强制追加完整的 EPUBCheck 校验，校验失败时网页和 MCP 均不提供文件。 [W3C EPUBCheck](https://www.w3.org/publishing/epubcheck/)
