# 微信读书 Reader · Android

Android 首版仅提供本机阅读：扫码登录、书架和分组、目录、单章图文阅读、一键复制本章 Markdown（含书名、作者、章节名）、系统文本分享。无需电脑、服务器、API Key、MCP 或 OpenAI 隧道。不移植全书导出、阅读统计和笔记。图片用于阅读，普通文本剪贴板不会包含图片二进制。

架构：Java Activity + WebView + Android 内嵌 Node.js；复用 src/service.js 等原有业务逻辑。Android 专属 HTTP 服务绑定随机 loopback 端口，使用每进程随机路径令牌，不暴露 MCP 或隧道接口。Cookie 位于应用私有目录，关闭系统备份。无需后台常驻服务。第三方移动 Node 运行时使用 fogtape/nodejs-mobile 的固定版本，构建时检查发行包提供的校验值；仍需评估供应链与设备兼容性。

## 构建

JDK 17、Gradle 8.9、Android SDK 35、NDK 27.2.12479018、CMake 3.22.1。
从仓库根目录执行：

    bash android/prepare.sh
    node --test android/server.test.mjs
    gradle -p android assembleDebug

APK：android/app/build/outputs/apk/debug/app-debug.apk。GitHub Actions 的 Android APK 工作流成功后，下载 WereadReader-android-arm64 artifact 并解压 APK。仅支持 arm64-v8a，Android 8.0 及以上。测试 APK 使用 CI debug 签名，不是稳定发布签名。

## 手机验收（需真实账号和实机）

1. 安装 APK，生成二维码；Android 10+ 保存到相册，旧版截图。在微信扫一扫中选择相册二维码并确认，返回 App；验证同机扫码、验证码、过期刷新和登录保持。
2. 打开书架，核对分组、书名搜索、目录及官方书/导入书章节。
3. 核对中文正文、图片、表格、上一章/下一章；复制章节后粘贴到 ChatGPT，确认是完整当前章节且包含书名和章节名。
4. 用系统分享发送本章文本；关闭、重开应用验证登录态；退出登录再登录。
5. 验证 Android 16/16KB 页设备启动与网络访问。当前仅源码和 CI 构建流程，不宣称实机测试通过。

## 启动回归测试

独立入口 `android/start-reader.mjs` 无路径字符串相等判断。CI 会以实际 Node 子进程从符号链接路径启动共享服务，检查首页、登录状态和进程存活；这仍不能代替 Android 实机测试。启动失败时会显示可选中复制的错误详情，不再只显示退出码。

## Android 扫码确认网络修复（0.1.3）

扫码确认长轮询使用 Android HttpsURLConnection，不再由 Node fetch 连接微信读书 getinfo。原生服务仅绑定随机 loopback 端口、验证随机令牌，只能请求固定的微信读书 HTTPS 确认接口。保持系统 TLS 验证，不记录凭证；返回 App 或点击确认后开始查询，避免在微信扫码期间提前发起长轮询。45 秒读取超时，仍保持同一二维码的确认状态。Node 测试覆盖桥接协议和登录状态，但真实微信登录需实机验证。
