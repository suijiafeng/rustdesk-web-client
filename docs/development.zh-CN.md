# 开发与故障排查

[项目首页](../README.zh-CN.md) · [English](development.md)

[环境要求](#环境要求) · [项目结构](#项目结构) · [验证](#验证) · [故障日志](#故障日志)

## 当前状态

- Node.js 24 与 Yarn 1.22.22 下可安装、检查、构建和运行测试。
- 自动化测试覆盖协议、网关、WebRTC 信令、远程光标和浏览器逻辑。
- 尚未完成 Windows、macOS、Linux、Android、iOS 和公网 HTTPS 的真机验证。
- 兼容性矩阵中的组合在拿到实证前仍为 `untested`。
- 浏览器与被控端之间的 WebRTC 需要兼容的 ID 服务器和被控端。通过网关交换信令时，需设置 `RUSTDESK_ENABLE_WEBRTC=true`。[网关媒体传输](networking.zh-CN.md#网关媒体传输)可独立启用。
- 支持本地 Docker Compose 部署；正式发布前不要公开暴露。

发布门禁和已知限制见 [CHANGELOG.md](../CHANGELOG.md)。

本仓库不打 Git 标签，不创建 GitHub Release，也不发布软件包或容器镜像。

## 环境要求

- Node.js 24（见 `.nvmrc` 和 `.node-version`）
- Yarn Classic 1.22.22
- 远程桌面需要支持 WebCodecs 的浏览器，独立文件传输无需视频解码。
- 远程访问使用 HTTPS，本机开发可使用 `http://localhost`
- 被控端运行 RustDesk，并授予相应的键鼠、音频、隐私和剪贴板权限

按[本地启动](../README.zh-CN.md#本地启动)中的步骤同时启动客户端和网关。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/` | React 界面、输入、手势、WebCodecs、浏览器 WebRTC 和本地设置 |
| `server.ts` | HTTP、健康检查、静态页面、WebSocket 升级和服务启动 |
| `server/` | RustDesk 协议、会话、音视频、输入和信令转发 |
| `shared/` | 各层共享的协议和 WebRTC 消息定义 |
| `docs/` | 使用、部署、网络与开发文档及截图 |
| `Dockerfile` | Node.js 构建与运行镜像 |
| `docker-compose.yml` | 本地容器部署 |
| `deploy.sh` | Docker 一键部署脚本 |

## 验证

`yarn lint` 先执行类型检查，再运行 ESLint（含 React Hooks 规则）。只检查类型可运行 `yarn typecheck`。生产启动前先运行 `yarn build`。

```sh
yarn lint
yarn test
yarn build
```

Docker 验证：

```sh
docker compose config
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

除非完成了相关真机会话并记录了平台证据，否则不要声称已通过真实设备验证。

### 自动回归

运行 `npm run browser` 可从菜单选择测试组和用例，选完会显示下次可直接运行的命令。也可以按名称跳过菜单。

```sh
npm run browser -- file-transfer screen-lock --delay 500
```

这条命令打开 Chrome，单独运行锁屏恢复用例，关键操作间隔为 500 毫秒（默认 300 毫秒）。省略 `screen-lock` 可运行整组，用 `all` 可运行全部。将 `--delay 500` 换成 `--headless` 可无头运行。

Node.js 24 和 Yarn Classic 环境下，安装锁定依赖后执行 `yarn test:ci`。
它依次检查协议生成结果、运行类型检查和 ESLint、执行单元测试和生产构建，再运行仅监听本机的生产包冒烟测试以及无头 Chrome 浏览器回归。
如果 Chrome 不在默认路径，可设 `CHROME_BIN`；浏览器测试使用模拟会话，不连接真实设备。
GitHub Actions 在 push 和 pull request 上自动运行，并将两张手机交互截图保存为 `mobile-ux-screens` 构件。
需要在本机留图时，可将 `RUSTDESK_UX_SCREENSHOT_DIR` 设为截图目录。

## 故障日志

在「设置 → 关于 → 环境诊断与日志」查看最近 300 条浏览器错误和警告，或点击「导出 JSON」。记录按时间排列，包含构建时间、操作及可用的错误码、失败阶段和 HTTP 状态。日志保存在当前浏览器的 IndexedDB；存储不可用时，本页会临时保留记录。导出内容只包含诊断字段。

网关将 HTTP、WebSocket、信令及会话错误写到标准错误输出。Docker 部署可运行 `docker compose logs --since 1h rustdesk-web`，按时间和错误码与浏览器记录对照。Compose 默认轮换保留 3 个 10 MB 日志文件。

网关每分钟向标准输出写一条 `gateway.metrics` JSON 汇总，正常退出时再输出最后一个周期。每个进程独立统计，不包含 IP、设备 ID、凭据或消息内容。

- `active` 是采样时正在连接、桌面、文件和信令会话的数量。其余连接计数按周期重置，`closedBeforeLive` 包括连通前的失败和主动取消。
- `avgConnectMs` 和 `avgFirstFrameMs` 从网关开始连接被控端算起，分别统计到会话就绪、首个视频帧交给传输层的平均耗时，不含浏览器解码和显示。周期内无样本时为 `null`。
- `droppedFrames`、`peakVideoQueueBytes` 和 `mediaFallbacks` 分别记录网关丢帧数、采样到的最大视频队列字节数和媒体从 WebRTC 回退到 WebSocket 的次数。`rejected` 按原因汇总 HTTP 和 WebSocket 准入拒绝次数。
- `cpuMs` 是 `intervalMs` 内的进程 CPU 用时，`rssBytes` 和 `heapUsedBytes` 是当前内存用量，`eventLoopDelayP99Ms` 是事件循环延迟的第 99 百分位数（采样间隔 20 毫秒）。
