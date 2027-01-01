# RustDesk 网页客户端

[English](README.md) · [界面预览](#界面预览) · [本地启动](#本地启动) · [首次连接](#首次连接) · [Docker 部署](#docker-部署) · [常见问题](#常见问题) · [文档](#文档) · [更新记录](CHANGELOG.md)

在电脑或手机浏览器中远程控制 [RustDesk](https://github.com/rustdesk/rustdesk) 设备、传输文件。客户端使用 WebCodecs 解码画面，默认通过 Node.js 网关连接。

> **非官方 Alpha 版本**　项目由社区独立维护，与 RustDesk 官方无隶属关系。真机验证尚未完成，请仅在受控环境中使用，避免暴露到公网。

## 主要功能

- **远程桌面**　切换显示器和分辨率，按网络情况调整画质与目标帧率，查看实时延迟和连接线路。
- **手机操作**　在触摸和鼠标模式间切换，用系统输入法输入中文，或在虚拟键盘上添加常用组合键。
- **文件传输**　无需打开远程桌面即可浏览目录、批量排队上传文件，在兼容设备上暂停和继续下载。
- **设备管理**　从最近连接和收藏中查找设备，添加备注，使用自动补全和加密保存的设备密码。
- **个性化**　提供经典、Windows 和 MAC 三种首页样式，支持更换壁纸、切换主题和安装为 PWA。

目前尚不支持双因素认证（2FA）、会话内聊天和多会话标签页。各平台的验证进度见[开发指南](docs/development.zh-CN.md#当前状态)。

## 界面预览

**经典首页（默认）**　输入远程设备 ID，或从最近连接和收藏中选择设备。

[![经典首页的空白 ID 输入框和最近连接的六张设备卡片](docs/screenshots/home-classic-zh.webp)](docs/screenshots/home-classic-zh.webp)

在「设置 → 常规 → 首页样式」切换登录界面。Windows 和 MAC 样式还可以更换壁纸。

| Windows · 山湖晨光 | MAC · 金色沙丘 |
| --- | --- |
| [![山湖背景上的 Windows 风格登录框](docs/screenshots/home-windows-zh.webp)](docs/screenshots/home-windows-zh.webp) | [![沙丘背景上的 MAC 风格圆角登录框](docs/screenshots/home-macos-zh.webp)](docs/screenshots/home-macos-zh.webp) |

| 手机设备菜单 | 远程屏幕 | 自定义快捷键 |
| --- | --- | --- |
| [![手机端最近设备的操作菜单，提供文件传输、复制 ID 和编辑备注等操作](docs/screenshots/mobile-devices-zh.webp)](docs/screenshots/mobile-devices-zh.webp) | [![手机端的双显示器切换、画质和目标帧率选项](docs/screenshots/mobile-display-zh.webp)](docs/screenshots/mobile-display-zh.webp) | [![深色虚拟键盘上方的快捷键选择和排序面板](docs/screenshots/mobile-shortcuts-zh.webp)](docs/screenshots/mobile-shortcuts-zh.webp) |
| 点设备旁的「⋯」可传文件或编辑备注。 | 切换显示器，调整画质和帧率。 | 添加常用组合键，长按拖动排序。 |

*截图来自 Chrome，使用示例设备和模拟远程画面。点击图片可查看原图。*

## 本地启动

被控电脑需要运行 RustDesk，并允许所需的远程操作。控制端只需用浏览器访问已部署的网页。

自行从源码启动时，请准备 Node.js 24 和 Yarn Classic 1.22.22，在仓库根目录执行以下命令。

```sh
yarn install --frozen-lockfile
yarn dev
```

开发服务同时启动网页和 Node.js 网关。打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)，可通过 [健康检查](http://127.0.0.1:3000/api/health) 确认网关已启动。

- 本地开发默认无需网关令牌或 `.env` 文件。[配置模板](.env.example) 启用了生产模式，使用时必须填写令牌。
- 远程桌面需要浏览器支持 WebCodecs。可用编码取决于浏览器和被控端，支持 VP8、VP9、H.264、H.265 和 AV1。
- 从手机或另一台电脑访问时请使用 HTTPS。局域网 IP 上的 HTTP 页面可能无法解码视频。独立文件传输无需视频解码。

## 首次连接

1. 在被控电脑上打开 RustDesk，确认设备在线，记下设备 ID。
2. 如果网页提示登录网关，输入部署者提供的网关令牌。
3. 按提示填写与被控端一致的 ID 服务器地址和公钥（如有）。也可以在「设置 → 网络 → 服务器设置」中修改。
4. 在首页输入设备 ID 并连接。再次访问时，可从自动补全建议、最近连接或收藏中选择设备。
5. 输入被控端的设备密码。如果对方允许手动确认，也可留空密码并请对方接受连接。
6. 看到画面后，移动鼠标或轻点远程桌面。若只能观看，请让对方检查键盘和鼠标权限。

**通过 IP 连接**　在被控端允许直接 IP 访问，到网页的「设置 → 网络」启用「直连 IP」，再回到首页选择该模式，输入目标地址和端口（默认 TCP `21118`）。网关必须能访问目标，连接内网设备时请检查[私有地址限制](#常用配置)。

## 会话操作

- 打开「屏幕」切换显示器、画质和目标帧率。画面超出可视区域时，选择「适应屏幕」重新居中。
- 打开「会话 → 连接详情」或点击工具栏的延迟数值，查看线路和本次登录、首帧绘制、画面就绪的耗时。使用网关时，可以分别查看浏览器到网关、网关到被控端的线路。
- 在键盘的「功能键设置 → 自定义组合键」中添加常用按键，例如 `Ctrl+Shift+Esc`。添加后，点击功能键栏里的组合键才会发送到远端。
- 播放远端音频和同步剪贴板需要被控端授权。剪贴板仅同步纯文本，单条上限为 256 KiB。
- 开启隐私模式会请求被控端在断开时锁屏。实际效果取决于被控端版本、权限和系统状态。

### 手机操作

| 操作 | 触摸模式 | 鼠标模式 |
| --- | --- | --- |
| 单击 | 轻点目标 | 单指移动指针后轻点 |
| 右键 | 单指长按 | 双指轻点 |
| 拖动 | 按住目标拖动 | 轻点两次，第二次按住拖动 |

未放大时双指上下滑动可滚动，双指捏合可缩放画面。点击「键盘」切换系统输入法和虚拟键盘，长按快捷键可拖动排序。

安装到手机主屏幕的 PWA 默认竖屏启动。在支持的设备上，可通过「屏幕」切换横竖屏。更多手势见[手机操作指南](docs/usage.zh-CN.md#手机操作)。

### 文件传输

在最近连接或收藏中点击设备旁的「⋯ → 文件传输」。远控期间，电脑端可点工具栏的文件夹按钮，手机端可点「传输」。

1. 等待对方授权独立的文件会话，打开目标目录。
2. 选择「上传文件」可将多个文件依次上传。发现同名文件时，可跳过并继续上传队列中的其他文件。
3. 点击文件旁的下载按钮，完成后选择「保存到设备」。
4. 远控时点击 `−` 可最小化面板，传输会继续。点击 `×` 会结束文件会话。

上传要求被控端支持同名文件检测（RustDesk 1.1.10 及以上）。被控端为 1.4.2 及以上且文件元数据有效时，可暂停和继续下载。

**断点仅在当前页面保留。** 取消下载、关闭面板或刷新页面都会丢失断点。大文件的存储要求见[文件传输指南](docs/usage.zh-CN.md#文件传输)。

### 断线与后台运行

- 如果远程桌面没有显示最新内容，可点「刷新画面」请求新画面，无需断开连接。
- 画面卡住时，客户端会先在原连接上请求新画面。等待 5 秒后，可选择「立即重连」。
- 意外断线后最多自动重试 5 次。离线、页面隐藏或电脑端窗口失焦时，倒计时暂停。
- 电脑端窗口失焦 30 秒后请求降至 5 FPS，3 分钟后暂停画面和音频，15 分钟后释放桌面会话。独立文件传输可继续。

## 密码与本地数据

| 凭据 | 用途 | 保存与恢复 |
| --- | --- | --- |
| 网关令牌 | 登录网页网关 | 浏览器使用会话 Cookie，客户端不保存输入的令牌 |
| 设备密码 | 登录某台 RustDesk 设备 | 勾选「记住密码」并设置锁屏密码后，连接成功才加密保存 |
| 锁屏密码 | 解锁当前浏览器中的本地数据 | 由用户在「设置 → 常规 → 锁屏密码」中设置，遗忘后无法找回 |

未设置锁屏密码时，设备记录和连接信息仅在当前页面保留。设置后，服务器配置、设备记录、收藏、备注和记住的密码会加密保存在当前浏览器中。

**重置锁屏密码会永久删除本地加密数据**，并断开同一浏览器中本站各标签页的远控和文件传输。升级前请参阅[从旧版迁移](docs/usage.zh-CN.md#从旧版迁移)。

## 连接方式

```text
浏览器 ── /ws ──► Node.js 网关 ── TCP 直连 ──► 被控端
                       └── RustDesk 中继 ──► 被控端
```

| 使用场景 | 建议配置 |
| --- | --- |
| 已有普通 RustDesk 服务器 | 保留默认网关线路，使用设备 ID 连接。网关可尝试 TCP 直连和中继。 |
| 网络只允许中继 | 开启「强制走中继」，客户端会暂时关闭 WebRTC。 |
| 浏览器可访问自建 WSS 代理 | 配置[浏览器直连 WSS](docs/networking.zh-CN.md#浏览器直连-wss)，通过 `/ws/id` 和 `/ws/relay` 连接。 |
| ID 服务器和被控端都支持 WebRTC | 使用「自动选择」，允许浏览器直接连接被控端或通过 TURN 中继。 |

### WebRTC

「设置 → 网络 → WebRTC 模式」同时影响通过设备 ID 发起的远控和文件传输。默认的「自动选择」通常会对 6 至 16 位数字 ID 优先尝试 WebRTC。

- 通过网关交换信令时，需要设置 `RUSTDESK_ENABLE_WEBRTC=true`，并让反向代理转发 `/ws/webrtc`。
- 自动模式下，登录前遇到可恢复的传输故障会回退到网关或已配置的 WSS 中继。配置直连 WSS 后不会再回退到 Node.js 网关。
- 「仅 WebRTC 直连」和「仅使用 TURN」要求所选线路可用。身份验证或登录失败时，客户端会停止连接。

网关媒体传输可单独启用，只改变浏览器和网关之间的音视频线路。配置示例见[连接与传输](docs/networking.zh-CN.md)。

## Docker 部署

宿主机只需安装 Docker 和 Compose。首次部署时，运行 `openssl rand -hex 32` 生成令牌，在仓库根目录的 `.env` 中将 `RUSTDESK_GATEWAY_TOKEN` 设为生成的值。请勿提交 `.env`。

```sh
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

打开 [http://127.0.0.1:21120](http://127.0.0.1:21120)，使用该令牌登录。Compose 默认仅监听宿主机回环地址，容器内端口为 `3000`。

- 更新代码后重新运行 `docker compose up -d --build`。沿用原令牌可避免已有登录会话因令牌更换而失效。
- `docker compose down` 停止服务并保留数据卷。脚本部署和自定义端口见 [Docker 部署指南](docs/deployment.zh-CN.md#docker-部署)。

### 常用配置

| 变量 | Compose 默认值 | 说明 |
| --- | --- | --- |
| `RUSTDESK_GATEWAY_TOKEN` | 必填 | 生产模式的网关登录令牌 |
| `HOST_BIND` / `HOST_PORT` | `127.0.0.1` / `21120` | 宿主机监听地址和端口 |
| `RUSTDESK_ALLOW_PRIVATE_TARGETS` | `false` | 仅在可信内网部署中按需允许网关访问私有地址 |
| `RUSTDESK_ALLOWED_ORIGINS` | 空 | 允许的网站来源，多个来源用逗号分隔 |
| `RUSTDESK_ENABLE_WEBRTC` | `false` | 允许网关交换浏览器与被控端之间的 WebRTC 信令 |
| `RUSTDESK_GATEWAY_MEDIA_WEBRTC` | `false` | 允许浏览器与网关之间使用 WebRTC 传输媒体 |

远程访问时，请在网关前配置 HTTPS 反向代理，并支持 WebSocket 升级。可参考 [Caddy 内网示例](Caddyfile.lan.example)和[反向代理指南](docs/deployment.zh-CN.md#反向代理)。

### 从源码部署

完成[本地依赖安装](#本地启动)并配置生产令牌后，即可构建并启动。开发时可先用 `yarn lint` 检查代码、`yarn test` 运行测试。

```sh
yarn build
NODE_ENV=production yarn start
```

也可以将完整的 `dist/` 复制到目标机器，在目标平台安装生产依赖。请保留服务器自己的 `.env`，详见[单独部署 dist](docs/deployment.zh-CN.md#单独部署-dist)。

## 常见问题

| 现象 | 优先检查 |
| --- | --- |
| 网页可以打开，但无法解码画面 | 确认浏览器支持 WebCodecs，并使用 HTTPS 或本机回环地址。 |
| 找不到设备 | 确认被控端在线，核对两端的 ID 服务器地址和公钥。 |
| 网关登录失败 | 核对部署时设置的令牌。更换令牌后需要重新登录。 |
| 健康检查通过，但连接失败 | 检查反向代理是否转发 WebSocket 升级请求，以及网关能否访问目标。 |
| WebRTC 无法连接 | 切回「自动选择」或关闭 WebRTC，确认基础线路可用后再检查信令和 TURN 配置。 |

在「设置 → 关于 → 环境诊断与日志」中查看最近 300 条错误和警告，可导出 JSON。Docker 用户可用 `docker compose logs --since 1h rustdesk-web` 对照同一时段的[网关日志](docs/development.zh-CN.md#故障日志)。

## 文档

- [使用指南](docs/usage.zh-CN.md) · [文件传输](docs/usage.zh-CN.md#文件传输) · [手机操作](docs/usage.zh-CN.md#手机操作) · [锁屏密码](docs/usage.zh-CN.md#锁屏密码)
- [部署指南](docs/deployment.zh-CN.md) · [环境变量](docs/deployment.zh-CN.md#环境变量) · [单独部署 dist](docs/deployment.zh-CN.md#单独部署-dist)
- [连接与传输](docs/networking.zh-CN.md) · [WebRTC](docs/networking.zh-CN.md#webrtc) · [直连 WSS](docs/networking.zh-CN.md#浏览器直连-wss) · [UDP 打洞](docs/networking.zh-CN.md#网关与被控端之间的原生-udp-打洞)
- [开发指南](docs/development.zh-CN.md) · [验证](docs/development.zh-CN.md#验证) · [故障日志](docs/development.zh-CN.md#故障日志)

## 许可证

Copyright 2026 suijiafeng。[GNU AGPL-3.0-only](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)
