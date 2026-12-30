# RustDesk 网页客户端

[English](README.md) · [更新记录](CHANGELOG.md) · [安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)

这是 [RustDesk](https://github.com/rustdesk/rustdesk) 的非官方浏览器客户端，与 RustDesk 作者没有隶属、背书或维护关系。

> **Alpha 状态：** 本项目仍处于受控开发阶段，不建议暴露到公网，也尚未达到公开发布标准。

网页使用 React 渲染和 WebCodecs 解码远程画面。默认通过 Node.js 网关连接，也可为设备 ID 配置浏览器直连 WSS。

本仓库不打 Git 标签，不创建 GitHub Release，也不发布软件包或容器镜像。

```text
浏览器
  | HTTPS 或 localhost
  | /api/health  /ws  /ws/webrtc
  v
Node.js 网关
  | RustDesk TCP 和可选 WebRTC 信令
  v
RustDesk 被控端 / ID 和中继服务器
```

## 界面预览

[本地启动](#本地启动) · [Docker 部署](#docker-部署) · [文件传输](#文件传输) · [手机操作](#手机操作)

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

## 当前状态

- Node.js 24 与 Yarn 1.22.22 下可安装、检查、构建和运行测试。
- 自动化测试覆盖协议、网关、WebRTC 信令、远程光标和浏览器逻辑。
- 尚未完成 Windows、macOS、Linux、Android、iOS 和公网 HTTPS 的真机验证。
- 兼容性矩阵中的组合在拿到实证前仍为 `untested`。
- 浏览器与被控端之间的 WebRTC 需要兼容的 ID 服务器和被控端。通过网关交换信令时，需设置 `RUSTDESK_ENABLE_WEBRTC=true`。[网关媒体传输](#网关媒体传输)可独立启用。
- 支持本地 Docker Compose 部署；正式发布前不要公开暴露。

发布门禁和已知限制见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

- 浏览器远程桌面与 WebCodecs 视频解码（VP8、VP9、H.264、H.265、AV1）
- 键盘、鼠标、触控、双指缩放、画面平移和滚轮输入
- 手机端工具栏、操作手势和屏幕键盘。点击远端输入框后，可根据闪烁的输入光标自动弹出键盘。
- 被控端授权后播放音频（Opus + AudioWorklet）和切换隐私模式；开启隐私模式会请求被控端在断开连接后锁屏，不改变被控端外放。普通会话不自动锁屏，旧版独立锁屏设置不再生效。锁屏由被控端执行，取决于其权限、版本及系统状态。
- 被控端支持时切换显示器或远程分辨率
- 会话诊断、往返延迟、画质和帧率设置。精简菜单隐藏高级选项，保留已保存的偏好。
- 双向纯文本剪贴板同步
- 电脑和手机浏览器均可浏览远端目录、排队上传多个文件、下载单个文件，支持查看进度与取消传输。
- 意外断线后最多自动重试 5 次。即使尚未渲染首帧，断开后也会停留在重连提示卡片中，提供「立即重连」和「取消」。离线或页面隐藏时暂停倒计时，电脑端切到其他窗口时也会暂停。连续连接 2 分钟后重置重试次数。
- 视频卡顿、重连、切屏或分辨率切换期间，新的远端输入会暂停直到匹配的新画面渲染完成，已按下的按键和鼠标按钮仍可正常释放。
- 如果连接正常但画面卡住，客户端会保持连接并请求新画面。等待 5 秒后，顶部提示会显示「立即重连」。可以继续等待，也可以点击该按钮重新连接。
- 电脑端失焦 30 秒后请求降至 5 FPS，3 分钟后暂停画面和音频，保留连接。支持画面订阅的被控端会取消该会话的画面订阅。切回窗口时自动恢复。
- 连续失焦 15 分钟后释放桌面会话并停止重连。若浏览器冻结页面，恢复执行时核对时限。可点「重新连接」重新登录，未保存的密码需重新输入。独立文件传输继续运行。开启「断开后锁定远程设备」时，闲置断开也可能锁定远程设备。
- 可开关的会话期间屏幕常亮（开启后连续 15 分钟无操作自动释放）
- 可安装 PWA、刷新时更新与 Brotli/gzip 预压缩静态资源托管
- 手机安装版 PWA 每次启动、刷新或更新后都默认固定竖屏。支持手动切换的设备可在「设置 → 显示 → 本机」或远控工具栏的「屏幕」菜单中选择「横屏」或「竖屏」。部分安卓浏览器需要全屏才能锁定方向，如果旧版安装清单仍允许旋转，更新后短时间内检测到横屏时，点击非表单区域可能会进入全屏并尝试锁定竖屏一次。普通浏览器标签页跟随系统旋转。
- 网关令牌认证、连接限流、SSRF 拦截和 WebSocket Origin 过滤
- WebRTC 传输（支持 P2P 直连与 TURN 中继），可按配置回退到 WSS 中继或网关

两步验证（2FA）、会话内聊天与多标签并发会话暂未支持。

### 文件传输

在首页「最近连接」或「收藏」的设备菜单（⋯）中选择「文件传输」。使用 Windows 或 macOS 风格首页时，也可点击最近设备右侧的文件夹按钮。远控期间可以从电脑端会话工具栏的文件夹按钮或会话菜单打开，手机端则在「操作」中打开。客户端会向同一台远端设备单独请求文件传输权限。

在目标目录中选择「上传文件」，多个文件会依次上传。遇到重名时，可以选择「跳过并继续」上传队列中的其余文件。下载时点击远端文件旁的下载按钮，完成后选择「保存到设备」。

远控期间，点「−」收起面板即可继续操作桌面，文件仍会传输。从原入口可查看进度、重新打开面板。点「×」关闭面板会结束文件会话。

如果远端需要人工接受，面板会显示「等待远端接受」。远程桌面断线时，只要文件连接仍然可用，传输就能继续。下载就绪后请点「保存到设备」。关闭面板或传下一个文件前，面板会提醒你处理尚未保存的文件。

远端为 RustDesk 1.4.2 或更新版本且提供有效的文件摘要时，收到数据后可以「暂停」和「继续下载」。文件连接意外断开时，客户端会保留进度，联网后最多自动重连 5 次。重试用尽后仍可手动继续。如需重新验证，点「继续下载」输入设备密码或网关令牌。设备密码仅用于本次文件会话，网关令牌用于重新登录网关。取消下载、关闭面板或刷新页面会放弃断点。

续传会核对远端设备、账号、文件路径、大小和修改时间，并重新读取断点前最多 64 KiB 的内容做比对。这是局部校验，无法发现所有保留大小和修改时间的文件变更。校验失败、远端不支持续传或请求的字节偏移超过协议的 32 位上限时，请选择「重新下载」。

在支持私有文件系统写入和 Web Locks 的浏览器中，64 MiB 及以上的下载会分批写入本站的临时存储。完成后仍需选择「保存到设备」。请为临时文件和最终副本预留空间。取消下载或丢弃未保存的文件会清理临时文件。标签页意外退出后，下次在同一站点下载大文件时会尝试清理遗留文件。其他浏览器沿用 Blob 暂存，超大文件可能受浏览器容量限制。

支持保存对话框时，客户端会在复制完成后释放临时文件。使用浏览器下载链接时，已请求保存的临时文件会保留到页面退出，之后由同站点下一次大文件下载清理。若私有存储初始化时权限受限，最多 128 MiB 的文件可以回退到 Blob。配额耗尽时请先释放存储空间。

上传需要支持同名文件检查的 RustDesk 被控端（1.1.10 及以上）。遇到同名文件时，请更换目录或先在本地重命名。

## 环境要求

- Node.js 24（见 `.nvmrc` 和 `.node-version`）
- Yarn Classic 1.22.22
- 远程桌面需要支持 WebCodecs 的浏览器，独立文件传输无需视频解码。
- 远程访问使用 HTTPS，本机开发可使用 `http://localhost`
- 被控端运行 RustDesk，并授予相应的键鼠、音频、隐私和剪贴板权限

## 本地启动

```sh
yarn install --frozen-lockfile
yarn dev
```

打开 `http://127.0.0.1:3000`。开发进程同时提供 React 页面、健康检查和 WebSocket 网关。

本地开发无需创建 `.env` 或设置网关令牌。`.env.example` 模板默认启用生产模式，需要设置真实的网关令牌。

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
yarn lint
yarn test
yarn build
NODE_ENV=production yarn start
```

`yarn lint` 先执行类型检查，再运行 ESLint（含 React Hooks 规则）。只检查类型可运行 `yarn typecheck`。生产启动前先运行 `yarn build`。

每次发版时更新 `package.json` 中的版本并运行 `yarn build`。将同一次构建的整个 `dist/client` 一起部署，包括自动生成的 `version.json` 和 `sw.js`。发布前运行 `yarn test:smoke`，核对版本号、入口脚本和离线缓存是否一致。

网页和安装版 PWA 打开或刷新时优先加载线上页面。新版的离线资源在后台下载，不会打断正在使用的页面。「设置 → 关于」显示当前版本和构建时间。

网络不可用或页面加载失败时，客户端会自动尝试最近可用的完整缓存。离线打开需要浏览器已保存该站点的离线副本，远控和文件传输仍需网络。最多缓存两个版本。旧窗口仍在使用的资源会保留，缓存空间暂时不足时仍可在线打开新版。

## 单独部署 dist

运行 `yarn build` 后，将整个 `dist/` 复制到部署机器，包含隐藏文件 `.env.example`。目录可以改名。构建会生成仅列出生产依赖的 `package.json` 并复制 `yarn.lock`。请在目标机器上用 Node.js 24 和 Yarn 1.22.22 安装依赖，让 Yarn 选择适配该平台的 WebRTC 原生模块。

```sh
cd dist
yarn install --frozen-lockfile
cp .env.example .env  # 仅首次部署
```

在 `.env` 中设置 `RUSTDESK_GATEWAY_TOKEN`，可用 `openssl rand -hex 32` 生成。然后在该目录执行 `yarn start`，默认访问地址为 `http://127.0.0.1:3000`。升级时保留服务器上的 `.env`，更新构建文件后重新安装依赖并重启。不要从开发机复制 `node_modules`。

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `NODE_ENV` | 源码为 `development`，构建产物为 `production` | 生产模式提供已构建前端 |
| `HOST` | `127.0.0.1` | 网关监听地址；Render 环境固定为 `0.0.0.0` |
| `PORT` | `3000` | HTTP 和 WebSocket 共用端口 |
| `RUSTDESK_GATEWAY_TOKEN` | 空 | 公网网关应设置的私有令牌 |
| `RUSTDESK_WS_CONCURRENCY` | `128` | 每个网关实例的 WebSocket 并发连接上限 |
| `RUSTDESK_WS_CONCURRENCY_PER_IP` | `4` | 每个来源 IP 的 WebSocket 并发连接上限 |
| `RUSTDESK_WS_PER_MINUTE_PER_IP` | `24` | 每个来源 IP 每分钟允许的 WebSocket 升级次数 |
| `RUSTDESK_HTTP_CONCURRENCY` | `32` | 每个网关实例同时处理的登录和 ICE 请求总数上限 |
| `RUSTDESK_HTTP_CONCURRENCY_PER_IP` | `4` | 每个来源 IP 的登录和 ICE 并发请求上限 |
| `RUSTDESK_HTTP_PER_MINUTE_PER_IP` | `24` | 每个来源 IP 每分钟允许的登录和 ICE 请求总数 |
| `RUSTDESK_SESSION_TTL_DAYS` | `30` | 勾选「保持登录状态」时的最长会话天数（`0–365`，设为 `0` 禁用持久会话） |
| `RUSTDESK_SESSION_IDLE_DAYS` | `min(14, TTL)` | 持久会话的闲置过期天数（默认取 `14` 与 `TTL` 的较小值） |
| `RUSTDESK_SESSION_STORE_PATH` | 空 | 可选的会话哈希持久文件路径（`0600` 权限，仅存哈希，用于重启网关后保留登录；配置层禁止指向源码/静态/构建目录，非生产模式仅允许 `.data/` 或仓库外路径；Compose 固定使用 `/app/data/sessions.json` 持久卷） |
| `RUSTDESK_ASSET_HISTORY_DIR` | 空 | 可选目录，用于保留上一版构建的带指纹 `/assets/*` 静态资源，避免部署升级后未刷新页面加载懒加载模块失败（Compose 固定使用 `/app/data/assets-history`） |
| `RUSTDESK_ALLOWED_ORIGINS` | 空 | 登录、退出、WebRTC ICE 和 WebSocket 升级共用的来源白名单，用逗号分隔 |
| `RUSTDESK_REQUIRE_ORIGIN` | `false` | 要求上述 POST 请求和 WebSocket 升级请求携带 Origin 头 |
| `RUSTDESK_TRUSTED_PROXIES` | 空 | 用逗号分隔的可信代理 IP 或 CIDR 网段；空值表示不信任转发头 |
| `RUSTDESK_CLIENT_IP_HEADER` | `x-forwarded-for` | 客户端地址头：`x-forwarded-for` 或显式信任的 `cf-connecting-ip` |
| `RUSTDESK_ALLOW_PRIVATE_TARGETS` | 生产为 `false`，开发为 `true` | 允许连接局域网和回环目标 |
| `RUSTDESK_ALLOWED_TARGET_PORTS` | 空 | 生产环境额外允许的 ID 和中继服务器 TCP 端口，用逗号分隔 |
| `RUSTDESK_DEFAULT_FORCE_RELAY` | `false` | 网关的 ID 连接跳过 TCP 与 UDP 直连，浏览器 WebRTC 和 IP 直连独立 |
| `RUSTDESK_ENABLE_UDP_PUNCH` | `false` | 为通过网关发起的设备 ID 桌面会话开启[原生 UDP 打洞](#网关与被控端之间的原生-udp-打洞) |
| `RUSTDESK_UDP_KCP_CONCURRENCY` | `8` | 每个网关进程允许同时运行的 UDP 辅助程序数，范围 1–128 |
| `RUSTDESK_UDP_KCP_STARTS_PER_MINUTE` | `60` | 每个网关进程在滚动 60 秒内允许的启动次数，范围 1–4096 |
| `RUSTDESK_UDP_KCP_BIN` | 网关程序同目录 | 可选，指定与部署平台匹配的 `rustdesk-udp-kcp` 可执行文件路径 |
| `RUSTDESK_ENABLE_WEBRTC` | `false` | 设为 `true` 时启用 WebRTC 信令入口 |
| `RUSTDESK_GATEWAY_MEDIA_WEBRTC` | `false` | 允许浏览器与 Node.js 网关之间通过 WebRTC 传输音视频 |
| `RUSTDESK_GATEWAY_UDP_PORT_MIN` | 空 | 网关媒体的 UDP 起始端口。两个端口均留空时自动分配 |
| `RUSTDESK_GATEWAY_UDP_PORT_MAX` | 与起始端口相同 | UDP 结束端口，包含该端口。起止端口相同时启用单端口复用 |
| `RUSTDESK_GATEWAY_PUBLIC_IP` | 空 | 网关位于 NAT 后时，向同地址族的主机 ICE 候选补充公网 IPv4 或 IPv6 地址 |

生产模式不会接受空令牌或占位令牌。网关令牌与 RustDesk 被控端密码是两个独立凭据。

配置在开始监听前统一解析校验：布尔值只接受 `true` 或 `false`，端口必须为 1–65535 的整数，Origin 或代理网段格式错误会阻止启动，并提示对应配置项名称。修改配置需要重启；连接策略不会随着进程内环境变量变化而漂移。

为每个网关实例指定独立的会话文件。启动时如果已有文件无法读取、格式不受支持或是符号链接，网关会保留原文件，记录 `session.store` 错误，并仅在内存中管理会话。修正路径或恢复有效文件后，重启网关即可重新启用持久化。网关运行期间若检测到文件内容被外部修改，会拒绝覆盖。

生产环境允许 ID 和中继服务器使用 TCP `21114–21119`。对端连接支持用户填写的直连端口，以及 ID 服务器下发的 NAT 动态端口。所有连接统一校验目标 IP。局域网部署可设置 `RUSTDESK_ALLOW_PRIVATE_TARGETS=true`，链路本地地址及已知云元数据地址始终会被拦截。

`/ws` 与 `/ws/webrtc` 共用 WebSocket 额度，登录和 ICE 接口共用独立的 HTTP 额度。并发上限可设为 1–4096，每个 IP 每 60 秒的准入次数可设为 1–60000。两组独立计数，任一组达到上限时仅该组返回 429。多次令牌校验失败会让同一来源 IP 在两组入口同时短时退避。IPv4 映射 IPv6 地址及等价的 IPv6 写法会归一化，使用同一份额度。

启用会话文件后，网关在监听前读入会话，异步串行写盘并合并等待中的更新。登录或重新认证时，网关在写盘成功后才下发新 Cookie。写盘失败时返回 503，保留原有会话及其连接。注销会立即撤销内存会话并断开关联连接，写盘失败时返回 503，保留 Cookie 供重试。正常关停时会等待待写入的更新，仍受 3 秒关停时限约束。

默认使用 TCP 对端地址。经反向代理部署时，将实际代理 IP 或 CIDR 网段填入 `RUSTDESK_TRUSTED_PROXIES`，例如通过回环地址连接网关的代理可填 `127.0.0.1,::1`。仅当 TCP 对端可信时才解析 `X-Forwarded-For`，从右向左跳过可信代理，采用第一个不可信地址。检查到格式错误的地址或整条链都可信时回退为 TCP 对端地址。代理必须追加实际连接来源或覆盖转发头，不能直接信任客户端提交的值。信任配置格式错误会阻止启动。

默认情况下，网关会检查浏览器的 `Origin` 是否与请求的协议、域名和端口一致，并统一处理域名大小写和默认端口。开发模式还允许相同协议下的回环地址跨端口访问。HTTPS 在代理处终止时，可信代理需要保留公网 `Host`（含非默认端口），并覆盖 `X-Forwarded-Proto` 为单个 `https` 或 `http` 值。不可信连接不能通过该头改变协议，含多个协议的转发链会被拒绝。托管平台无法提供明确可信的代理范围时，可显式设置 `RUSTDESK_ALLOWED_ORIGINS=https://你的公网域名`。

显式白名单会替换默认的同源检查。使用 SSH 端口转发时，在白名单里保留公网来源并加入下面的本机端口规则，以后更换本地转发端口无需再改网关配置。

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example,http://localhost:*
```

`http://localhost:*` 会信任浏览器所在电脑上所有通过 `localhost` 提供的 HTTP 页面，包括默认端口。如果本机有不受信任的服务，请指定具体端口。HTTPS 需要单独添加 `https://localhost:*`。这条规则不包含 `127.0.0.1`、`[::1]` 或子域名。只有主机名 `localhost` 支持端口通配符 `:*`。

Render 部署在 `RENDER=true` 且未配置 Origin 白名单时，自动使用平台提供的 HTTPS `RENDER_EXTERNAL_URL` 作为允许的 Origin。此地址来自 [Render 官方部署环境变量](https://render.com/docs/environment-variables)，不从请求头推断。自定义域名或额外网页来源需要设置 `RUSTDESK_ALLOWED_ORIGINS`，显式白名单会替换此默认值。

Cloudflare 场景可继续使用默认的 `X-Forwarded-For` 信任链。如需直接使用 `CF-Connecting-IP`，设置 `RUSTDESK_CLIENT_IP_HEADER=cf-connecting-ip`，且只信任 Cloudflare 入口，或会校验 Cloudflare 来源并在每次请求中覆盖/清除该头的自有入口。仅透传该头的普通代理不满足这个条件。该头缺失或格式错误时使用 TCP 对端地址；不可信对端携带任何转发头都不能改变身份。

通过设备 ID 连接时，网关默认让 TCP 直连先尝试 350 毫秒。若直连持续表现不佳，支持 `supportsRelayPreference` 的网关可以按客户端建议让中继先尝试。首选线路提前失败时，网关立即启动备用线路。先完成对端握手的线路胜出，网关关闭另一条线路，只在胜出的线路执行一次密码登录。设置 `RUSTDESK_DEFAULT_FORCE_RELAY=true` 可以强制网关使用中继，不影响浏览器 WebRTC。

请一起部署前端和网关，并确保反向代理允许向 `/api/health` 和 `/api/auth/status` 发送空请求体的 POST。浏览器用这两个请求读取网关能力和登录状态，避开 CDN 缓存的 GET 响应。请求失败时，浏览器不会改用 GET。

生产环境请保留健康检查的 `X-RustDesk-Client`、`X-RustDesk-Client-Version` 和 `X-RustDesk-Client-Time` 响应头。Service Worker 直接读取线上 HTML 中的构建时间，防止旧的 CDN 响应覆盖较新的缓存。请保持构建机器的时钟准确。需要回滚时，重新构建旧源码以生成新的构建时间。

线上页面和离线缓存都无法加载时，点「重新加载」重试。

静态托管和 CDN 应对入口 HTML、`/version.json`、`/sw.js`、`/theme-bootstrap.js` 和 `*.webmanifest` 禁用缓存，并保留查询参数 `_rd_check`、`_rd_build` 和 `_rd_retry`。首次升级或切换规则时清除这些路径上的旧缓存。带内容指纹的 `/assets/` 文件可以长期缓存。

Docker 和监控工具仍可使用 `GET /api/health`，响应如下。

```json
{
  "ok": true,
  "service": "rustdesk-web-gateway",
  "authRequired": true,
  "webRtcEnabled": false,
  "supportsRelayPreference": true
}
```

## Docker 部署

Compose 默认把宿主机 `127.0.0.1:21120` 映射到容器端口 `3000`。

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

也可使用一键脚本。首次部署默认仅监听宿主机的 `127.0.0.1:21120`。

```sh
RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)" ./deploy.sh
./deploy.sh                         # 重新部署，沿用上次的配置
./deploy.sh --bind 127.0.0.1 --port 28080
```

脚本按命令行参数、已导出的环境变量、`.env.docker`、`.env`、默认值的顺序，分别选取 `HOST_BIND`、`HOST_PORT`、`CONTAINER_NAME` 和 `RUSTDESK_GATEWAY_TOKEN`。令牌没有默认值。端口占用时脚本会尝试其他端口。只有健康检查通过后，脚本才把实际使用的四项配置保存到权限为 `600` 的 `.env.docker`。两个文件均已被 Git 忽略，请妥善保管。

WebRTC、可信代理等其他 Compose 配置可以写在 `.env`，脚本每次部署都会读取。`.env.docker` 中手动添加的其他配置会保留，并优先于 `.env` 的同名配置。

**从旧版升级时请检查监听地址。** 已保存的 `0.0.0.0` 会继续生效。仅在本机访问或使用宿主机上的反向代理时，运行一次 `./deploy.sh --bind 127.0.0.1` 即可更新保存的地址。如需局域网访问，可通过 `--bind` 指定宿主机的局域网 IP。

### 公网域名 HTTPS（Caddy 或 Nginx）

**Alpha 阶段请限制访问来源。** 以下示例适合受控验证。两种代理都已用本机证书和原生 Node 网关验证 HTTPS、登录和 WebSocket 升级。公网证书签发、Docker 网桥转发和真实被控端会话仍需在部署环境验证。

**1. 配置网关。** 示例使用独立域名 `desk.example.com` 的根路径，代理运行在网关宿主机上。把域名换成自己的，确认 DNS 指向代理。仅将 TCP 80 和 443 交给代理，网关 HTTP 端口只绑定回环地址。使用生产构建和独立的强网关令牌，保留 `RUSTDESK_ALLOW_PRIVATE_TARGETS=false`。

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example.com
RUSTDESK_REQUIRE_ORIGIN=true
# 仅适用于代理通过 127.0.0.1 直接连接原生 Node 网关
RUSTDESK_TRUSTED_PROXIES=127.0.0.1
```

使用 Compose 时，网关看到的 TCP 对端可能是 Docker 网桥网关。可用 `docker inspect --format '{{range .NetworkSettings.Networks}}{{println .Gateway}}{{end}}' rustdesk-web-client` 查看候选地址，按实际容器名和网络核实。只信任代理实际使用的地址，避免放行整个内网。修改 `.env` 后用原方式重新部署。若使用自定义 HTTPS 端口，在 Origin 中也要写明。

**2. 选择一个代理。** 示例默认上游为 `127.0.0.1:21120`，请按实际发布端口修改。原生 Node 默认使用 `127.0.0.1:3000`。

- **Caddy** 将 [Caddyfile.public.example](Caddyfile.public.example) 的站点块加入 Caddyfile。执行 `caddy validate --config /etc/caddy/Caddyfile`，确认通过后重载服务。请确认域名和端口满足 [自动 HTTPS](https://caddyserver.com/docs/automatic-https) 的要求。
- **Nginx** 先配置有效证书和续期，再修改 [nginx.public.conf.example](nginx.public.conf.example) 中的域名、证书路径和上游。将整个文件引入 `http {}`，例如保存为 `/etc/nginx/conf.d/rustdesk.conf`。运行 `nginx -t && nginx -s reload`。请保留示例中的 [WebSocket 升级头](https://nginx.org/en/docs/http/websocket.html)。

保留公网 `Host`、浏览器 `Origin`、Cookie 和响应头。代理应覆盖 `X-Forwarded-Proto` 为单个 `https` 值。不要缓存 `/api/*` 或添加第二份 CSP。网关识别为 HTTPS 时会给会话 Cookie 加上 `Secure`，并从 CSP 的 `connect-src` 移除明文 `ws:`。请使用 `wss://` 直连地址。验证 HTTPS 和证书续期后，可在代理的 HTTPS 站点取消 HSTS 示例行的注释，先试用 300 秒。

**3. 从获准访问的客户端验证。**

```sh
site=https://desk.example.com
curl -fsS -D - -o /dev/null "$site/"
curl -fsS -i -X POST -H "Origin: $site" "$site/api/health"
curl -fsS -i -X POST -H "Origin: $site" "$site/api/auth/status"
```

- 三个请求应返回 `200`。首页应有 CSP，健康检查应带 `X-RustDesk-Client` 且 `authRequired` 为 `true`。若只有 GET 成功，请检查 Origin、端口和空请求体 POST。若登录 Cookie 缺少 `Secure`，请检查可信代理和转发协议，单独设置 Origin 白名单不能解决该问题。
- 在浏览器网络面板检查登录 Cookie 的 `Secure`、`HttpOnly` 和 `SameSite=Strict`。使用网关连接时检查 `/ws` 的 `101` 响应。启用网关信令且发起 WebRTC 时再检查 `/ws/webrtc`。遇到 `502/504`，从代理所在环境访问上游的 `/api/health`，核对端口和网络。
- [网关媒体传输](#网关媒体传输)使用独立 UDP 映射，HTTP 反向代理不转发这部分流量。[浏览器直连 WSS](#浏览器直连-wss) 的 `/ws/id`、`/ws/relay` 应单独转发到 hbbs、hbbr。

### 局域网 HTTPS（Caddy）

局域网内其他电脑通过普通 `http://192.168.x.x` 访问时，浏览器会隐藏 WebCodecs（`VideoDecoder`）等安全上下文能力。仓库提供了最小化的 [Caddyfile.lan.example](Caddyfile.lan.example)，可在本机用 Caddy 自动签发局域网证书并代理 WebSocket：

1. 在网关 `.env` 中配置信任本机代理并允许局域网目标（网关继续仅监听 `127.0.0.1` 即可）：

```env
RUSTDESK_TRUSTED_PROXIES=127.0.0.1,::1
RUSTDESK_ALLOW_PRIVATE_TARGETS=true
```

2. 在运行网关的机器上启动 Caddy（将 `192.168.1.10` 替换为本机局域网 IP；若网关通过 Docker Compose 映射在 `21120` 端口，再传入 `GATEWAY_UPSTREAM=127.0.0.1:21120`）：

```sh
LAN_HOST=192.168.1.10 caddy run --config Caddyfile.lan.example
```

3. 局域网内其他电脑访问 `https://192.168.1.10:3443`（首次提示自签证书时选择「高级 → 继续访问」，或将 Caddy 的本地根证书 `root.crt` 导入系统受信任根证书），并在「设置 → 网络」开启「直连 IP」，同时确保被控端 RustDesk 已开启「允许 IP 直接访问」（TCP `21118`）。

## 连接与会话输入限制

- 设备 ID 为 1–64 位，以英文字母或数字开头，其余可用英文字母、数字、下划线和短横线。纯数字 ID 可用空格分组。输入中文备注或设备名称可以搜索，选中结果后使用对应的 ID 或地址连接。
- 直连、ID 服务器和中继服务器地址最多 512 个字符，支持域名、IPv4 和 IPv6。端口为 1–5 位十进制数，范围 1–65535。IPv6 带端口时请写成 `[::1]:21118`。粘贴网址时只取主机和端口。WSS 代理地址最多 2048 个字符，可含路径，不能含账号、密码、查询参数或片段。
- 设备密码、网关令牌和新锁屏密码最多 1024 个字符。设备密码保留首尾空格，允许留空等待远端批准。网关令牌不能全为空白或包含控制字符。新锁屏密码至少 8 个字符，不能全为空白。已有锁屏密码仍可解锁。
- 设备备注最多 64 个字符，可使用中文和表情，留空可清除。长度按 UTF-16 码元计算，因此部分表情占多位。首页搜索词和未提交的连接草稿仅保留在内存中。桌面登录成功后才更新已保存的连接目标。

网关会独立校验 HTTP 请求、WebSocket 消息和 WebRTC 信令。登录和 ICE 配置接口只接受含可选 `token` 的 JSON 对象。页面提交时会去掉数字设备 ID 的分组空格，并将直连主机和端口分开传递。

地址支持局域网别名（如 `office_pc`）和带空格的端口写法（如 `office_pc : 21118`）。旧页面提交的 ID 或中继服务器地址也可以是完整网址或 `主机:端口/路径`。网关校验后只用主机和端口建立连接。WSS 代理地址单独处理，保留代理路径。

- 初始帧率为 10–60 FPS，自适应调整和空闲模式可降至 5 FPS。自定义画质为 20%–200% 之间的偶数百分比。
- 每次粘贴和每条剪贴板消息最多 256 KiB，按 UTF-8 计算。浏览器将长文本按每条最多 64 个 Unicode 码点分开发送。远端禁用键鼠控制后，客户端和网关会停止转发键盘、鼠标和文字输入，并丢弃待发的鼠标移动。
- 文件命令需要独立的文件传输会话。路径按远端系统检查，拒绝 `.`、`..` 路径段和不合法的文件名。文件搜索仅在本地进行，最多输入 512 个字符。上传时最多有 4 个待确认的数据块，每块最多 128 KiB。进度只计算已确认的字节，完成仍需被控端确认。

网关每次 TCP 拨号最多尝试 16 个允许访问的地址，双栈时交替尝试 IPv4 和 IPv6，最多同时建立 4 条连接。配置服务器公钥后，网关按主机和端口记录 ID 服务器的握手行为，最长保留 10 分钟。密钥交换成功后，记录有效期内的后续连接以及本次会话的中继请求也必须完成密钥交换。同一域名下的多台 hbbs 应保持配置一致。始终不发起密钥交换的服务器仍可使用。

## 网关与被控端之间的原生 UDP 打洞

启用后，网关可以通过 IPv4 与被控端建立 RustDesk UDP/KCP 直连，成功时无需经 hbbr 转发画面。手机到网关仍使用原来的 WebSocket 或 WebRTC。直连 WSS、浏览器 WebRTC、强制中继、IP 连接和文件传输不使用此新增通道。

**先配置受信任的服务器公钥。** 通过可信渠道核对 hbbs 的 `id_ed25519.pub`，把公钥填入 Web 客户端的服务器设置。私钥 `id_ed25519` 留在服务器上。没有公钥时网关跳过 UDP。网关核对服务器签名、设备 ID 和被控端签名，确认会话已加密后才允许这条线路登录。其他线路沿用各自的身份验证规则。

1. 构建带有 `patches/udp-punch.patch` 的 [hbbs-webrtc](https://github.com/suijiafeng/hbbs-webrtc)，给 hbbs 设置 `ENABLE_UDP_PUNCH=Y`。保留原来的 WebRTC 设置。ID 服务的 TCP 和 UDP 端口（默认 21116）必须指向同一实例。
2. 网关使用本仓库的 Compose 时，设置 `RUSTDESK_ENABLE_UDP_PUNCH=true`，然后重新构建并启动服务。该开关同时控制可选的 Rust 构建阶段和运行时。单独构建镜像时传入 `--build-arg WITH_UDP_KCP=true`，并在运行时开启网关开关。
3. 单独部署 `dist/` 时，先执行 `yarn build`，再在与目标系统和处理器匹配的环境中执行以下命令。需要 Rust、C 编译器和 libclang。也可将程序安装到其他路径并配置 `RUSTDESK_UDP_KCP_BIN`。在网关环境中设置 `RUSTDESK_ENABLE_UDP_PUNCH=true` 后重启。

```sh
cargo build --locked --release --manifest-path native/udp-kcp/Cargo.toml --bin rustdesk-udp-kcp
install -m 755 native/udp-kcp/target/release/rustdesk-udp-kcp dist/
```

使用支持原生 UDP 打洞的被控端（按 RustDesk 1.5.5 验证），通过设备 ID 新建桌面连接。连接详情显示「网关 UDP 直连 · WebRTC」或「网关 UDP 直连 · WebSocket」时，网关到被控端已使用 UDP/KCP。网关按会话启动一个本地辅助进程，继续使用原有身份验证与加密握手。UDP 与原有 TCP 线路独立协商，优先线路领先 350 毫秒，失败则提前启动备用线路。只有胜出的握手会发送登录请求。登录失败后不换路重试，已登录的 UDP 会话断线后按现有重连机制处理。

网关和被控端需要能相互发送 UDP 数据。hbbs 看到的网关 TCP 和 UDP 出口 IPv4 应相同，映射地址应对被控端可达。同机 Docker 部署若只看到容器私网地址，跨网打洞可能失败。`RUSTDESK_GATEWAY_PUBLIC_IP` 与 `RUSTDESK_GATEWAY_UDP_PORT_MIN/MAX` 只用于网关 WebRTC。辅助程序缺失、服务器不兼容或 UDP 不通时保留 TCP 和中继。关闭网关开关并重启即可停止新尝试。

探测、在线会话和正在退出的辅助进程共用 UDP 并发额度。达到并发或启动频率上限时，新会话直接使用原线路，已有会话继续运行。关闭后仍未退出的辅助进程会在 1 秒后被强制结束。Unix 下每个辅助进程最多使用 64 个文件描述符，并禁止生成 core 文件。Linux 下每个辅助进程的虚拟地址空间上限为 256 MiB。更低的系统限制继续生效。以上限制仅作用于 UDP 辅助程序。

本机联调使用临时注册的模拟被控端。将 `RUSTDESK_TEST_HBBS` 指向打过上述补丁的本机 hbbs 可执行文件。

```sh
cargo test --locked --all-targets --manifest-path native/udp-kcp/Cargo.toml
cargo build --locked --manifest-path native/udp-kcp/Cargo.toml --bins --example fixture-peer
RUSTDESK_TEST_HBBS=/path/to/hbbs RUSTDESK_TEST_UDP_KCP_BIN="$PWD/native/udp-kcp/target/debug/rustdesk-udp-kcp" \
  node --import tsx --test server/udpPunch.test.ts server/routing-race.test.ts tests/udp-hbbs.integration.mjs
```

## WebRTC

「设置 → 网络 → WebRTC 模式」适用于通过设备 ID 发起的远程桌面和文件传输连接。

- **自动选择**（默认）会对 6 至 16 位数字 ID 优先尝试 WebRTC。浏览器可以直连，也可以使用网关提供的 TURN 中继。其他 ID 跳过 WebRTC。
- **仅 WebRTC 直连** 要求 6 至 16 位数字 ID。浏览器过滤双方的 TURN 候选，并在登录前检查选中的 ICE 候选对。无法确认直连时会停止连接，不切换线路。信令仍通过网关或直连 WSS 交换。
- **仅使用 TURN** 要求 6 至 16 位数字 ID。浏览器从同源网关的 `POST /api/webrtc/ice` 获取 TURN 配置和凭据，即使使用直连 WSS 交换信令也需要这一步。若网关要求登录，请先登录。配置不可用或协商失败时，连接停止，不切换线路。连接成功后可点击工具栏的延迟数值，在「连接详情」中查看「TURN 中继 · WebRTC」。
- **关闭** 会跳过 WebRTC，按下表使用网关或 WSS 中继。

「强制走中继」会暂时将 WebRTC 模式设为「关闭」，取消后恢复原来的选择。IP 直连始终通过网关。

| 设备 ID 的连接设置 | WebRTC 信令入口 | 跳过 WebRTC 或自动模式下可回退的传输故障 |
|---|---|---|
| 未配置直连 WSS | 网关启用 WebRTC 时使用 `/ws/webrtc` | 网关 `/ws`，强制中继时跳过 TCP 直连 |
| 已配置直连 WSS | 反向代理 `/ws/id` | 浏览器经 `/ws/id` 请求中继，再连接 `/ws/relay` |

获取 ICE 配置后，各模式的 WebRTC 建连总时限均为 12 秒，包括等待被控端应答、ICE 协商和打开数据通道。自动模式在建连超时或发生可回退的传输故障时改用备用线路。数据通道就绪后，设备另有 5 秒发送签名身份。WebRTC 会校验服务器和设备签名以及 DTLS 指纹。身份验证或登录失败时，客户端停止连接，不会换线路再次登录。

「连接详情」根据 WebRTC 当前选中的 ICE 候选对显示协议，例如 `IPv6 · UDP · P2P`。浏览器隐藏地址时可能无法确定地址类型。「疑似局域网」仅表示两端的主机候选地址符合相同私网前缀。网关会话按浏览器、网关、网关所连的主机或中继分段显示，不展示 IP 地址。

自动模式下，如果网关 WebRTC 视频连续 4 个探测周期出现明显的传输积压，且现有 WebSocket 的往返延迟较低，客户端可以请求网关切回 WebSocket。切换时保留控制连接，等待新关键帧后恢复画面。每次会话最多主动回退一次。

前台活动的远程桌面每秒探测一次。自动模式用最近 8 次已完成的探测评估延迟、抖动和超时比例。持续表现不佳时，下次连接同一设备、自动重连或新建文件传输可优先尝试 TURN、网关或已配置的 WSS 中继。网关探测只到网关，评估时还会参考被控端报告的延迟。探测超时比例不等同于底层网络丢包率。

如果最近 8 次探测中至少 5 次检测到解码前的持续画面积压达到 120 毫秒，客户端也会降低这条线路的评分。浏览器直连表现不佳时，如果另一种地址类型有较好的近期记录，或曾通过 ICE 连通性检查且没有近期质量记录，下次自动连接可以让它优先尝试 160 毫秒。首选已连通时，暂缓的候选会保留到连接中断时再尝试。实际选路仍由浏览器 ICE 决定。

质量记录仅在当前页面内保留 60 秒，切换桌面目标或网络时清除。客户端不会为了测速另开远控会话，也不会主动断开当前会话换路。

如果 WebRTC 建连失败后通过网关或 WSS 中继登录成功，「自动选择」会在当前标签页记住这台设备和对应的服务器配置。接下来 60 秒内，手动连接、自动重连和文件传输都会跳过 WebRTC。切换到其他设备再回来仍然有效，重复连接不会延长这段时间。到期后，下次连接会重新尝试 WebRTC。每个会话仍需独立登录和验证身份。

「仅 WebRTC 直连」和「仅使用 TURN」不受缓存影响。WebRTC 登录成功会清除该设备对应的回退记录。刷新页面、切换网络、锁屏或重置锁屏密码会清除所有回退记录。

网关中继和浏览器 WSS 中继均按所选帧率请求画面。画面正常、队列稳定时，探测丢包、RTT 抖动或拖动窗口本身不会触发降画质。RTT 持续升高且队列增长，或视频帧持续迟到时，客户端会优先降低码率。连续严重积压会触发快速降档。客户端根据帧大小和时间戳估算发送速率，仅在视频延迟也增长时用它辅助判断拥塞。

手机端会比较连续视频帧的时间戳和到达间隔。如果画面持续落后，同时传输队列和解码正常，客户端会根据实际收帧速度临时调低请求帧率，让积压消退。即使画质已降至最低，这项调整也会生效。它不会改变被控电脑的分辨率。

解码器积压时，客户端也会降低帧率并保留画质。画面回传和解码恢复稳定后，客户端会逐步恢复到用户设置的上限。

点击工具栏的延迟数字，打开「连接详情」，查看当前线路、视频分辨率和编码格式。下方图表展示最近 24 秒的码率、帧率、解码和网络状况。

### 浏览器直连 WSS

在「设置 → 网络 → 服务器设置」中，先填写 ID 服务器和公钥（如有），再在「浏览器直连 WSS」中填写反向代理地址（例如 `https://rd.example.com`）并保存。将 `/ws/id` 转发到 hbbs 的 WebSocket 端口（默认 21118），将 `/ws/relay` 转发到 hbbr 的 WebSocket 端口（默认 21119）。如果通过 `/ws/relay` 传输耗时长的大文件，建议调大反向代理的 WebSocket 读写超时（例如 Nginx 的 `proxy_read_timeout` 与 `proxy_send_timeout`）。

「中继服务器」可以留空。手动填写时，请使用 `hbbs -r` 配置的域名或 IP，并确认 `/ws/relay` 转发到同一台 hbbr。即使域名指向同一个 IP，混用两种写法也会触发中继不匹配提示。比较地址时，省略的中继端口默认为 ID 服务器端口加一。例如，ID 服务器为 `id.example.com:21126` 时，`relay.example.com` 与 `relay.example.com:21127` 等价。

每组 ID 服务器和公钥单独保存 WSS 地址。未配置 WSS 的服务器使用网关策略。已配置直连 WSS 的服务器在连接失败时不会自动切换到网关。如需使用网关，请清空该服务器的直连 WSS 地址并保存。

迁移旧版数据时，旧的全局 WSS 地址会关联到旧配置中保存的 ID 服务器和公钥。若旧配置缺少 ID 服务器，该地址会保留，暂不关联任何服务器。旧版保存的密码无法区分 WSS 和网关，因此该服务器的设备需要重新输入密码。首次使用新的 WSS 地址也需要重新输入密码。在自动模式下，网关要求令牌但本地没有可用令牌时，直连 WSS 使用默认 STUN，不会要求输入网关令牌。

直连 WSS 可以独立于 Node.js 网关运行。WSS 保护浏览器到反向代理之间的传输。RustDesk 端到端加密取决于与被控端的握手结果，未配置匹配的公钥时可能未启用。会话菜单显示实际加密状态。

### 网关媒体传输

在「自动选择」模式下，通过 `/ws` 登录的桌面会话可以将音视频切换到 WebRTC。键鼠输入、心跳和信令继续走 WebSocket，网关与被控端的连接保持不变。此功能独立于浏览器和被控端之间的 WebRTC 信令，无需修改 hbbs 或被控端。文件传输、强制中继以及跳过 WebRTC 的会话不会尝试升级。

使用单个 UDP 端口时，在网关环境中设置以下变量。

```dotenv
RUSTDESK_GATEWAY_MEDIA_WEBRTC=true
RUSTDESK_GATEWAY_UDP_PORT_MIN=34780
RUSTDESK_GATEWAY_UDP_PORT_MAX=34780
```

使用 Docker Compose 时，取消 `ports` 下 `- "34780:34780/udp"` 的注释，并在防火墙放行对应 UDP 端口。网关位于 NAT 后时，按原端口号转发 UDP，并将 `RUSTDESK_GATEWAY_PUBLIC_IP` 设为公网地址。使用端口范围时需映射并转发整个范围。保留原有的 `/ws` 反向代理。浏览器与网关共用 `RUSTDESK_WEBRTC_ICE_SERVERS` 和 TURN 配置。

重启网关（Compose 使用 `docker compose up -d --build`），重新连接后打开「连接详情」。顶部同时显示网关到被控端的连接方式和浏览器与网关之间的视频协议。例如，「网关中继 · WebRTC」表示网关通过中继连接被控端，浏览器通过 WebRTC 接收网关的视频。协商失败或视频通道断开时，媒体继续通过 WebSocket 传输，无需重新登录。可在客户端日志查看协商、ICE 和通道告警，在网关日志查看 `gateway_webrtc.*` 错误。

### 通过网关交换 WebRTC 信令

如果网关未启用 WebRTC 或检测失败，可在「连接选项」中点击「WebRTC 模式」下方的「重新检测」。

1. 在 Node.js 网关设置 `RUSTDESK_ENABLE_WEBRTC=true`。
2. 重启网关并刷新页面。
3. 按需配置兼容的 RustDesk ID 服务器和 hbbs 补丁。
4. 在支持的被控端启用对应 WebRTC 设置。
5. 在网页的「设置 → 网络 → 服务器设置」中填写相同的 ID 服务器和公钥。
6. 确认局域网、防火墙和 UDP 通信可用（或通过 `RUSTDESK_WEBRTC_ICE_SERVERS` 与 `RUSTDESK_WEBRTC_TURN_SECRET` 配置 STUN/TURN）。

官方开源 hbbs/hbbr 不等于已支持该信令协议。hbbs 补丁、镜像构建和部署说明统一在独立仓库 [suijiafeng/hbbs-webrtc](https://github.com/suijiafeng/hbbs-webrtc) 维护，本 Web 客户端不构建或修改 hbbs。

## 剪贴板和本地数据

- 剪贴板同步开关保存在当前浏览器中。在设置或远控工具栏中修改后，后续连接其他设备时也沿用该选择。同步仍需被控端允许，仅支持 UTF-8 纯文本，单条最多 256 KiB。
- 浏览器只有获得剪贴板权限后才能写入本机剪贴板。
- 不是系统级后台同步，网页不可见时不会持续读取本机剪贴板。
- 网关通过 `/api/auth/login` 校验令牌并签发 `HttpOnly; SameSite=Strict` 会话 Cookie（HTTPS 下带 `Secure`）。客户端不会保存新输入的令牌。勾选「保持登录状态」时会设置对应的 `Max-Age` 延长登录态；若网关配置了 `RUSTDESK_SESSION_STORE_PATH`（配置层禁止指向源码/静态/构建目录，非生产模式仅允许 `.data/` 或仓库外路径；Compose 固定挂载在 `rustdesk-web-data` 卷的 `/app/data/sessions.json`），重启网关仍可保留会话，更改 `RUSTDESK_GATEWAY_TOKEN` 会自动令旧会话失效。可在「设置 → 网络」退出登录并吊销服务端会话。

### 锁屏密码

三种首页风格共用锁屏密码和加密数据。升级前已加密保存数据的用户可继续使用原密码，已有数据无需重新迁移。

在「设置 → 常规 → 系统风格」中切换首页样式。Windows 和 MAC 共用同一张桌面壁纸。经典风格不显示壁纸，切回 Windows 或 MAC 时会沿用上次的选择。

- **经典**风格未设置锁屏密码时直接进入首页，已设置时直接显示密码输入框。
- **Windows** 和 **macOS** 风格先显示时钟屏保。点击屏幕、向上滑动，或按 `Enter`、空格键、`Shift + Alt + Delete` 均可退出屏保。若已设置锁屏密码，仍需输入密码才能解锁页面。

#### 管理密码和本地数据

- 在「设置 → 常规 → 锁屏密码」设置或修改密码，也可选择「立即锁屏」或设置闲置自动锁屏时间。浏览文件目录时仍会计时，正在传输文件时暂停计时。其他标签页更改加密数据时，本页会锁屏。已连接的桌面和正在传输的文件保留在后台，解锁后才能继续操作。
- 勾选「记住密码」时，客户端会在需要时引导你设置锁屏密码。设备连接成功后才会加密保存设备密码。取消设置仍可连接，但本次输入的设备密码不会保留到下次连接。
- 未设置锁屏密码时，连接信息和设备记录仅保留在当前页面。设置后，服务器地址、公钥、WSS 配置、目标设备 ID、IP、端口、历史、收藏、备注及记住的设备密码会加密保存到 `rd_web_vault_v1`。客户端使用 PBKDF2-SHA256（60 万次迭代）派生 AES-256-GCM 密钥，密钥仅保留在内存中。连接时按需解密单台设备的密码。主题、语言和显示等偏好单独保存。
- 锁屏密码无法找回。遗忘后可在锁屏页选择「忘记密码？」并确认重置。**重置会断开同一浏览器中本站各标签页的远程会话和文件传输，取消重连，并永久删除本地加密保存的服务器设置、设备记录、收藏、备注和设备密码。**

### 从旧版迁移

1. 在原浏览器和原网址打开新版。首页会提示发现旧数据。选择「稍后」会保留旧记录，包括原来以明文保存的字段。旧版仅存于标签页的会话密码只能在原标签页读取，请在该页执行迁移。
2. 在「设置 → 常规」选择「设置锁屏密码并迁移」。已有锁屏密码时，选择「迁移旧版数据」。重复项以当前配置、备注及密码为准，收藏标记会合并。无法确定原服务器或连接路径的旧密码不会自动用于新连接。
3. 客户端写入后会回读并校验加密数据，再清理已迁移的旧副本。若旧密钥不可用，可先迁移配置和设备，全部旧密码会保留以便稍后重试。若旧偏好记录损坏，新的界面偏好会单独保存。若解密失败或空间不足，原数据会保留。请勿在迁移完成前清除站点数据。
4. 在「设置 → 网络」选择「使用旧令牌登录」。此处默认不勾选「保持登录状态」。如果网关支持且希望下次打开浏览器时仍保持登录，请先勾选该项。客户端确认网关会话生效后会自动删除旧令牌。
5. 若不再需要旧记录，可在「设置 → 常规」选择「删除旧版数据」并确认。此操作会永久删除旧记录，保留当前加密数据和界面偏好。若只需删除旧令牌，可在「设置 → 网络」选择「删除旧令牌」并确认。当前登录和远程连接不受影响。

旧版会话密码存放在各自的标签页，解密密钥则由同一站点的标签页共享。客户端会保留 IndexedDB 中的旧密钥。请在每个保存过旧会话密码的原标签页分别完成迁移。

同源脚本仍能访问浏览器存储。客户端加密不能替代安全域名、浏览器环境和托管环境。

## 手机操作

- 触摸模式下，轻点目标可单击，单指拖动可拖动远端项目，单指长按可右键单击。鼠标模式下，单指滑动移动指针，轻点在指针处单击，双指轻点可右键单击。
- 连续轻点两次可以双击。鼠标模式下，第二次轻点时按住再移动可以拖动远端项目。
- 未放大远端画面时，双指一起上下滑动可滚动远端内容。触摸模式以双指落下时的中心为准（若落在黑边，则沿用上次点击位置或画面中心），鼠标模式以指针位置为准。
- 启用「自动弹出键盘」后，轻点一次远端输入框即可。客户端会在点击位置附近和同一行查找闪烁的输入光标，最多等待 2 秒。若光标不闪烁或未被识别，可手动点「键盘」。
- 如果浏览器未能自动唤起系统键盘，客户端会临时显示虚拟键盘。点「切换到系统键盘」可再次唤起手机输入法。
- 点「键盘」后可在「系统键盘」和「虚拟键盘」之间切换。本次会话会记住手动选择。使用系统输入法时，请先完成或取消选词，再点击其他输入框、切换或收起键盘。
- 点功能键栏左侧的按钮可添加方向键和常用快捷组合。长按退格或方向键可连续输入。虚拟键盘上双击 Shift 锁定大写，再点一次解除。
- 打开键盘会暂时隐藏虚拟鼠标并释放按住的鼠标键。收起键盘后，原先开启的虚拟鼠标会重新显示。
- 鼠标模式默认隐藏虚拟鼠标。在工具栏的「操作」中开关「虚拟鼠标」。展开工具栏会暂时隐藏鼠标面板并释放按住的按键，收起工具栏后面板恢复。
- 单指滑动画面移动指针。拖动鼠标底部的 U 形手柄或掌托空白处只会移动面板，松手后记住位置。优先显示远端光标，光标透明或大半超出画面时用黑白空心环标出点击位置。
- 轻点左键或右键在指针处单击。按下左键后直接滑动即可拖动文件或选择文字，滑出按键也能继续拖动，松手结束。也可以按住左键，用另一根手指滑动画面。
- 需要长距离拖动时，按住左键不动约半秒，看到「已锁定」即可松手，再分多次滑动画面。也可以点锁图标直接锁定。再点左键或锁图标即可释放。
- 在滚轮上上下滑动可滚动，轻点滚轮可按中键。
- 点鼠标右下方的齿轮可收起虚拟鼠标，或调整不透明度和按键大小后点「确定」保存。「恢复默认」只重置鼠标面板。
- 在常规设置中可以调节鼠标模式灵敏度（25%～300%）、开启指针加速或关闭触摸点击反馈。短暂出现的彩色圆环表示本地识别到点击。
- 双指捏合可缩放画面，放大后双指同向滑动可平移画面。两种模式都可以用三指上下滑动来滚动远端内容（放大画面后同样可用）。
- 点「屏幕」中的「适应屏幕」可让画面完整显示并重新居中。轻点「屏幕」或「操作」菜单外部只会收起菜单。
- 开启「仅查看模式」后，无法重启远端设备。已开启剪贴板同步时，仍可接收远端内容，手机会暂停向远端发送剪贴板内容。
- 在折叠菜单的左箭头上向左滑可展开工具栏，在工具栏的右箭头上向右滑可收起。两个箭头也都支持轻点。

操作系统可能先截获多指手势，导致网页无法收到触摸事件。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/` | React 界面、输入、手势、WebCodecs、浏览器 WebRTC 和本地设置 |
| `server.ts` | HTTP、健康检查、静态页面、WebSocket 升级和服务启动 |
| `server/` | RustDesk 协议、会话、音视频、输入和信令转发 |
| `shared/` | 各层共享的协议和 WebRTC 消息定义 |
| `docs/` | 截图 |
| `Dockerfile` | Node.js 构建与运行镜像 |
| `docker-compose.yml` | 本地容器部署 |
| `deploy.sh` | Docker 一键部署脚本 |

## 故障日志

在「设置 → 日志」查看最近 300 条浏览器错误和警告，或点击「导出 JSON」。记录按时间排列，包含构建时间、操作及可用的错误码、失败阶段和 HTTP 状态。日志保存在当前浏览器的 IndexedDB；存储不可用时，本页会临时保留记录。导出内容只包含诊断字段。

网关将 HTTP、WebSocket、信令及会话错误写到标准错误输出。Docker 部署可运行 `docker compose logs --since 1h rustdesk-web`，按时间和错误码与浏览器记录对照。Compose 默认轮换保留 3 个 10 MB 日志文件。

网关每分钟向标准输出写一条 `gateway.metrics` JSON 汇总，正常退出时再输出最后一个周期。每个进程独立统计，不包含 IP、设备 ID、凭据或消息内容。

- `active` 是采样时正在连接、桌面、文件和信令会话的数量。其余连接计数按周期重置，`closedBeforeLive` 包括连通前的失败和主动取消。
- `avgConnectMs` 和 `avgFirstFrameMs` 从网关开始连接被控端算起，分别统计到会话就绪、首个视频帧交给传输层的平均耗时，不含浏览器解码和显示。周期内无样本时为 `null`。
- `droppedFrames`、`peakVideoQueueBytes` 和 `mediaFallbacks` 分别记录网关丢帧数、采样到的最大视频队列字节数和媒体从 WebRTC 回退到 WebSocket 的次数。`rejected` 按原因汇总 HTTP 和 WebSocket 准入拒绝次数。
- `cpuMs` 是 `intervalMs` 内的进程 CPU 用时，`rssBytes` 和 `heapUsedBytes` 是当前内存用量，`eventLoopDelayP99Ms` 是事件循环延迟的第 99 百分位数（采样间隔 20 毫秒）。

## 验证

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

## 许可证

Copyright 2026 suijiafeng。基于 GNU AGPL-3.0-only 授权，见 [LICENSE](LICENSE)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[SECURITY.md](SECURITY.md)、[CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
