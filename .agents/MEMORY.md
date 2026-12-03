# aws_quick 项目记忆

## 项目概况
- `src_repo/`：上游 kuk-888/aws-quick2api 的浅克隆（v0.1.30，MIT，Node>=22.13）。**只读，不修改上游代码。**
- `desktop/`：自建的 Tauri 2 桌面壳。启动内置 node.exe 运行上游 `dist/src/bootstrap.js`，窗口加载 `http://127.0.0.1:3456/dashboard`。
- 壳功能：托盘（打开/浏览器打开/重启网关/打开数据目录/退出）、单实例、关闭按钮=隐藏到托盘、Windows Job Object（壳被强杀时自动结束网关进程树）。

## 关键决策
- 用户可写根目录 `%APPDATA%\AwsQuickDesktop\`（`.env`、`data/`、`gateway.log`），通过环境变量 `DATA_DIR`、`ENV_FILE_PATH`、`HOST=127.0.0.1`、`PORT` 传给网关。安装包本身只读。
- 上游热更新把新版本解压到 `<DATA_DIR>/updates/releases/v<版本>/`，状态在 `updates/state.json`；内置版本只做兜底/回滚。所以壳不需要处理网关更新。上游改了 sharp/ws 等依赖（depsHash 变化）时热更新会拦截，需要重新打包。
- 默认端口 3456，被占用则随机端口（壳传入的 PORT 优先于 .env 里的 PORT）。
- 资源布局：`src-tauri/resources/{gateway,node}`，由 `scripts/prepare-gateway.mjs` 生成（在 `desktop/build/gateway-src` 里构建，npm prune --omit=dev）。
- 导入按钮：desktop/src-tauri/inject/import-button.js 由壳通过 initialization_script 注入（主窗口改为在 main.rs setup 里用 from_config 创建，tauri.conf.json 里 create:false）。只在 127.0.0.1/dashboard 页面显示悬浮"导入账号"按钮，支持 zip/json/粘贴，识别 {accounts:[snake_case oauth]}、网关原生 {credentials:[{apiKey}]}、oauth: 字符串；复用已登录管理员会话（Cookie + X-Console-CSRF:1）调用上游 POST /v1/admin/keys/import-json。上游 src_repo 零改动，热更新不受影响。已用假数据在临时网关上端到端验证（无会话 401，有会话导入成功）；窗口里按钮的实际显示未目测验证。

## 常用命令（在 desktop/ 下）
- `npm run prepare:gateway`：构建上游并暂存网关 + node.exe
- `npm run icon`：生成占位图标
- `npx tauri build`：出 NSIS 安装包 -> `src-tauri/target/release/bundle/nsis/`

## 踩坑记录
- 本机 Node 的 `fs.cpSync` 会无声崩溃（退出码 127），脚本里改用手写递归复制 `copyDir`。
- Git Bash 里 PATH 有 Git 自带的 link.exe，但 Tauri/rustc 构建实际没受影响。
- run_shell 里后台启动 GUI 程序，命令一结束进程就会被回收；测试要在同一条命令里完成启动、检查、清理。

## 当前进度 / 未验证
- 已验证：构建通过（安装包约 31.8MB）、壳能启动网关、/dashboard 返回 200、强杀壳后网关进程树被清理。
- 未验证：NSIS 安装后的资源路径、托盘与窗口的实际显示、真实热更新（需要上游发新版本）、壳自更新（未做，需要签名密钥和托管位置）。
