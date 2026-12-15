# RustDesk 网页客户端

[English](README.md) · [更新记录](CHANGELOG.md)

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

## 当前状态

- Node.js 24 与 Yarn 1.22.22 下可安装、检查、构建和运行测试。
- 自动化测试覆盖协议、网关、WebRTC 信令、远程光标和浏览器逻辑。
- 尚未完成 Windows、macOS、Linux、Android、iOS 和公网 HTTPS 的真机验证。
- 兼容性矩阵中的组合在拿到实证前仍为 `untested`。
- WebRTC 需要兼容的 ID 服务器和被控端。通过网关交换信令时，需设置 `RUSTDESK_ENABLE_WEBRTC=true`。
- 支持本地 Docker Compose 部署；正式发布前不要公开暴露。

发布门禁和已知限制见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

- 浏览器远程桌面与 WebCodecs 视频解码（VP8、VP9、H.264、H.265、AV1）
- 键盘、鼠标、触控、双指缩放、画面平移和滚轮输入
- 手机端工具栏、操作手势和屏幕键盘。点击远端输入框后，可根据闪烁的输入光标自动弹出键盘。
- 被控端授权后播放音频（Opus + AudioWorklet）和切换隐私模式
- 被控端支持时切换显示器或远程分辨率
- 会话诊断、往返延迟、画质和帧率设置。精简菜单隐藏高级选项，保留已保存的偏好。
- 双向纯文本剪贴板同步
- 电脑和手机浏览器均可浏览远端目录、排队上传多个文件、下载单个文件，支持查看进度与取消传输。
- 意外断线后最多自动重试 5 次。离线或页面隐藏时暂停倒计时，电脑端切到其他窗口时也会暂停。电脑端连续连接 2 分钟后重置重试次数。
- 电脑端失焦 30 秒后请求降至 5 FPS，3 分钟后暂停画面和音频，保留连接。支持画面订阅的被控端会取消该会话的画面订阅。切回窗口时自动恢复。
- 连续失焦 15 分钟后释放桌面会话并停止重连。若浏览器冻结页面，恢复执行时核对时限。可点「重新连接」重新登录，未保存的密码需重新输入。独立文件传输继续运行。开启「断开后锁屏」时，闲置断开也可能触发锁屏。
- 可开关的会话期间屏幕常亮（开启后连续 15 分钟无操作自动释放）
- 可安装 PWA、版本更新提示与 Brotli/gzip 预压缩静态资源托管
- 手机安装版 PWA 默认竖屏。普通浏览器标签页沿用系统的屏幕旋转设置。
- 网关令牌认证、连接限流、SSRF 拦截和 WebSocket Origin 过滤
- WebRTC 传输（支持 P2P 直连与 TURN 中继），可按配置回退到 WSS 中继或网关

两步验证（2FA）、会话内聊天与多标签并发会话暂未支持。

### 文件传输

在首页「最近连接」或「收藏」的设备菜单（⋯）中选择「文件传输」。使用 Windows 风格首页时，也可点击最近设备右侧的文件夹按钮。远控期间可以从电脑端会话工具栏的文件夹按钮或会话菜单打开，手机端则在「操作」中打开。客户端会向同一台远端设备单独请求文件传输权限。

在目标目录中选择「上传文件」，多个文件会依次上传。遇到重名时，可以选择「跳过并继续」上传队列中的其余文件。下载时点击远端文件旁的下载按钮，完成后选择「保存到设备」。

远控期间，点「−」收起面板即可继续操作桌面，文件仍会传输。从原入口可查看进度、重新打开面板。点「×」关闭面板会结束文件会话。

如果远端需要人工接受，面板会显示「等待远端接受」。远程桌面断线时，只要文件连接仍然可用，传输就能继续。下载就绪后请点「保存到设备」。关闭面板或传下一个文件前，面板会提醒你处理尚未保存的文件。

远端为 RustDesk 1.4.2 或更新版本且提供有效的文件摘要时，收到数据后可以「暂停」和「继续下载」。文件连接意外断开时，客户端会保留进度，联网后最多自动重连 5 次。重试用尽后仍可手动继续。如需重新验证，点「继续下载」输入设备密码或网关令牌，新凭据仅用于本次文件会话。取消下载、关闭面板或刷新页面会放弃断点。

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
cp .env.example .env
yarn dev
```

打开 `http://127.0.0.1:3000`。开发进程同时提供 React 页面、健康检查和 WebSocket 网关。

开发模式下可不设置令牌；生产环境必须设置真实的网关令牌。

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
yarn typecheck
yarn lint
yarn test
yarn build
NODE_ENV=production yarn start
```

`yarn lint` 与类型检查相同。生产启动前先运行 `yarn build`。

「关于」显示 `package.json` 中的版本。修改版本并重新构建后，页面会显示新版本；不需要另外改界面。

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `NODE_ENV` | development | 设为 `production` 后提供已构建前端 |
| `HOST` | `127.0.0.1` | 网关监听地址；Render 环境固定为 `0.0.0.0` |
| `PORT` | `3000` | HTTP 和 WebSocket 共用端口 |
| `RUSTDESK_GATEWAY_TOKEN` | 空 | 公网网关应设置的私有令牌 |
| `RUSTDESK_ALLOWED_ORIGINS` | 空 | 用逗号分隔的 WebSocket Origin 白名单 |
| `RUSTDESK_REQUIRE_ORIGIN` | `false` | 要求 WebSocket 升级请求携带 Origin 头 |
| `RUSTDESK_TRUSTED_PROXIES` | 空 | 用逗号分隔的可信代理 IP 或 CIDR 网段；空值表示不信任转发头 |
| `RUSTDESK_CLIENT_IP_HEADER` | `x-forwarded-for` | 客户端地址头：`x-forwarded-for` 或显式信任的 `cf-connecting-ip` |
| `RUSTDESK_ALLOW_PRIVATE_TARGETS` | 生产为 `false`，开发为 `true` | 允许连接局域网和回环目标 |
| `RUSTDESK_ALLOWED_TARGET_PORTS` | 空 | 生产环境额外允许的 ID 和中继服务器 TCP 端口，用逗号分隔 |
| `RUSTDESK_DEFAULT_FORCE_RELAY` | `false` | 网关的 ID 连接跳过 TCP 直连；与浏览器 WebRTC 和 IP 直连独立 |
| `RUSTDESK_ENABLE_WEBRTC` | `false` | 设为 `true` 时启用 WebRTC 信令入口 |

生产模式不会接受空令牌或占位令牌。网关令牌与 RustDesk 被控端密码是两个独立凭据。

配置在开始监听前统一解析校验：布尔值只接受 `true` 或 `false`，端口必须为 1–65535 的整数，Origin 或代理网段格式错误会阻止启动，并提示对应配置项名称。修改配置需要重启；连接策略不会随着进程内环境变量变化而漂移。

生产环境允许 ID 和中继服务器使用 TCP `21114–21119`。对端连接支持用户填写的直连端口，以及 ID 服务器下发的 NAT 动态端口。所有连接统一校验目标 IP。局域网部署可设置 `RUSTDESK_ALLOW_PRIVATE_TARGETS=true`，链路本地地址及已知云元数据地址始终会被拦截。

两个 WebSocket 入口共享每个网关实例最多 128 条连接的限额，每个来源 IP 最多同时 4 条连接，每分钟最多 24 次升级。多次令牌校验失败仅对该来源 IP 触发短时退避。IPv4 映射 IPv6 地址及等价的 IPv6 写法会归一化，使用同一份额度。

默认使用 TCP 对端地址。经反向代理部署时，将实际代理 IP 或 CIDR 网段填入 `RUSTDESK_TRUSTED_PROXIES`，例如通过回环地址连接网关的代理可填 `127.0.0.1,::1`。仅当 TCP 对端可信时才解析 `X-Forwarded-For`，从右向左跳过可信代理，采用第一个不可信地址。检查到格式错误的地址或整条链都可信时回退为 TCP 对端地址。代理必须追加实际连接来源或覆盖转发头，不能直接信任客户端提交的值。信任配置格式错误会阻止启动。

WebSocket 的 Origin 必须与请求的协议、域名和端口一致；域名大小写和默认端口会统一处理。HTTPS 在代理处终止时，可信代理需要保留公网 `Host`（含非默认端口），并覆盖 `X-Forwarded-Proto` 为单个 `https` 或 `http` 值。不可信连接不能通过该头改变协议，含多个协议的转发链会被拒绝。托管平台无法提供明确可信的代理范围时，可显式设置 `RUSTDESK_ALLOWED_ORIGINS=https://你的公网域名`；白名单中的 Origin 不受内部请求地址限制。跨端口的回环 Origin 豁免只在开发模式启用，生产回环部署同样需要同源或显式白名单。

Render 部署在 `RENDER=true` 且未配置 Origin 白名单时，自动使用平台提供的 HTTPS `RENDER_EXTERNAL_URL` 作为允许的 Origin。此地址来自 [Render 官方部署环境变量](https://render.com/docs/environment-variables)，不从请求头推断。自定义域名或额外网页来源需要设置 `RUSTDESK_ALLOWED_ORIGINS`，显式白名单会替换此默认值。

Cloudflare 场景可继续使用默认的 `X-Forwarded-For` 信任链。如需直接使用 `CF-Connecting-IP`，设置 `RUSTDESK_CLIENT_IP_HEADER=cf-connecting-ip`，且只信任 Cloudflare 入口，或会校验 Cloudflare 来源并在每次请求中覆盖/清除该头的自有入口。仅透传该头的普通代理不满足这个条件。该头缺失或格式错误时使用 TCP 对端地址；不可信对端携带任何转发头都不能改变身份。

网关的 ID 连接会竞速 TCP 直连与中继，让直连先尝试 350 毫秒；直连提前失败时立即启动中继。先完成对端握手的路径胜出，另一条路径被取消并关闭连接，然后仅在胜出的路径执行一次密码登录。确定网关应始终走中继时，可设置 `RUSTDESK_DEFAULT_FORCE_RELAY=true`。此设置不关闭浏览器 WebRTC。

健康检查位于 `/api/health`：

```json
{
  "ok": true,
  "service": "rustdesk-web-gateway",
  "authRequired": true,
  "webRtcEnabled": false
}
```

## Docker 部署

Compose 默认把宿主机 `127.0.0.1:21120` 映射到容器端口 `3000`。

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

也可使用一键脚本：

```sh
./deploy.sh
./deploy.sh --port 28080 --token "$(openssl rand -hex 32)"
```

脚本按 `--token`、`RUSTDESK_GATEWAY_TOKEN`、已保存的 `.env.docker` 的顺序选取令牌。通过健康检查后，它会把端口、监听地址、容器名和网关令牌写入权限为 `600` 的 `.env.docker`。`.env` 和 `.env.docker` 均已加入忽略规则。注意 `./deploy.sh` 默认 `HOST_BIND=0.0.0.0`，在公网服务器配合本机反向代理时建议显式传入 `--bind 127.0.0.1`。

远程访问时，应在网关前配置 HTTPS，并转发 `/ws` 和启用后使用的 `/ws/webrtc` WebSocket 升级。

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

## WebRTC

「设置 → 网络 → 优先使用 WebRTC」默认开启。开启「强制走中继」时，该开关暂时禁用。关闭强制中继后会恢复原来的选择。符合条件的 6 到 16 位数字设备 ID 优先尝试 WebRTC。其他非空 ID 跳过 WebRTC，由相应服务器判断是否支持。下表适用于远程桌面和独立的文件传输连接。

| 设备 ID 的连接设置 | WebRTC 信令入口 | 跳过 WebRTC 或遇到可回退的传输故障 |
|---|---|---|
| 未配置直连 WSS | 网关启用 WebRTC 时使用 `/ws/webrtc` | 网关 `/ws`，强制中继时跳过 TCP 直连 |
| 已配置直连 WSS | 反向代理 `/ws/id` | 浏览器经 `/ws/id` 请求中继，再连接 `/ws/relay` |

关闭 WebRTC 或强制中继时会跳过 WebRTC。IP 直连始终通过网关。WebRTC 会校验服务器和设备签名以及 DTLS 指纹。身份验证或登录失败时，客户端停止连接，不会换线路再次登录。

桌面通过回退线路登录成功后，60 秒内从该会话发起的文件传输和自动重连会优先沿用这条线路。文件传输仍单独建立连接并验证身份。重新联网、检测到网络类型变化或手动发起新连接时，客户端会重新判断能否使用 WebRTC。

### 浏览器直连 WSS

在「设置 → 网络 → 服务器设置」中，先填写 ID 服务器和公钥（如有），再在「浏览器直连 WSS」中填写反向代理地址（例如 `https://rd.example.com`）并保存。将 `/ws/id` 转发到 hbbs 的 WebSocket 端口（默认 21118），将 `/ws/relay` 转发到 hbbr 的 WebSocket 端口（默认 21119）。如果通过 `/ws/relay` 传输耗时长的大文件，建议调大反向代理的 WebSocket 读写超时（例如 Nginx 的 `proxy_read_timeout` 与 `proxy_send_timeout`）。

每组 ID 服务器和公钥单独保存 WSS 地址。未配置 WSS 的服务器使用网关策略。已配置直连 WSS 的服务器在连接失败时不会自动切换到网关。如需使用网关，请清空该服务器的直连 WSS 地址并保存。

升级时，旧的全局 WSS 地址会关联到当前 ID 服务器和公钥。旧版保存的密码无法区分 WSS 和网关，因此该服务器的设备需要重新输入密码。首次使用新的 WSS 地址也需要重新输入密码。网关要求令牌但本地没有可用令牌时，直连 WSS 使用默认 STUN，不会要求输入网关令牌。

直连 WSS 可以独立于 Node.js 网关运行。WSS 保护浏览器到反向代理之间的传输。RustDesk 端到端加密取决于与被控端的握手结果，未配置匹配的公钥时可能未启用。会话菜单显示实际加密状态。

### 通过网关交换 WebRTC 信令

如果网关未启用 WebRTC 或检测失败，可在「连接选项」中点击「优先使用 WebRTC」下方的「重新检测」。

1. 在 Node.js 网关设置 `RUSTDESK_ENABLE_WEBRTC=true`。
2. 重启网关并刷新页面。
3. 按需配置兼容的 RustDesk ID 服务器和 hbbs 补丁。
4. 在支持的被控端启用对应 WebRTC 设置。
5. 在网页的「设置 → 网络 → 服务器设置」中填写相同的 ID 服务器和公钥。
6. 确认局域网、防火墙和 UDP 通信可用（或通过 `RUSTDESK_WEBRTC_TURN_URLS` 与 `RUSTDESK_WEBRTC_TURN_SECRET` 配置 STUN/TURN）。

官方开源 hbbs/hbbr 不等于已支持该信令协议。hbbs 补丁、镜像构建和部署说明统一在独立仓库 [suijiafeng/hbbs-webrtc](https://github.com/suijiafeng/hbbs-webrtc) 维护，本 Web 客户端不构建或修改 hbbs。

## 剪贴板和本地数据

- 剪贴板同步按每次连接启用，仅支持纯文本 UTF-8，单条最多 256 KiB。
- 浏览器只有获得剪贴板权限后才能写入本机剪贴板。
- 不是系统级后台同步，网页不可见时不会持续读取本机剪贴板。
- 可选记住密码使用 AES-256-GCM 加密，密文按设备保存在当前浏览器的本地存储，不可导出密钥存入 IndexedDB。
- 在「设置 → 网络」保存的网关访问令牌也会在此浏览器加密保存，留空并保存可清除。
- 设备记录和显示设置保存在 `localStorage`；旧版明文密码会在启动时清除。

同源脚本仍能访问浏览器存储。客户端加密不能替代安全域名、浏览器环境和托管环境。

## 手机操作

- 触摸模式下，轻点目标可单击，单指拖动可拖动远端项目。鼠标模式下，单指滑动移动指针，轻点在指针处单击。
- 连续轻点两次可以双击。鼠标模式下，第二次轻点时按住再移动可以拖动远端项目。单指长按或双指轻点可以右键单击。
- 整幅远端画面可见时，双指一起上下滑动可滚动远端内容。触摸模式以双指落下时的中心为准，鼠标模式以指针位置为准。
- 启用「自动弹出键盘」后，轻点一次远端输入框即可。客户端会在点击位置附近和同一行查找闪烁的输入光标，最多等待 2 秒。若光标不闪烁或未被识别，可手动点「键盘」。
- 如果浏览器未能自动唤起系统键盘，客户端会临时显示虚拟键盘。点「切换到系统键盘」可再次唤起手机输入法。
- 点「键盘」后可在「系统键盘」和「虚拟键盘」之间切换。本次会话会记住手动选择。使用系统输入法时，请先完成或取消选词，再点击其他输入框、切换或收起键盘。
- 点功能键栏左侧的按钮可添加方向键和常用快捷组合。长按退格或方向键可连续输入。虚拟键盘上双击 Shift 锁定大写，再点一次解除。
- 打开键盘会暂时隐藏虚拟鼠标并释放按住的鼠标键。收起键盘后，原先开启的虚拟鼠标会重新显示。
- 鼠标模式默认隐藏虚拟鼠标。展开工具栏，在「操作」中开关「虚拟鼠标」。点小鼠标上的 × 也能收起，收起后仍可使用手势。
- 拖动小鼠标底部六个点，箭头跟随移动。按上半部的左键或右键，点击位置在箭头尖端。
- 在滚轮或两端的箭头上起滑都可连续滚动。轻点滚轮中间可按中键，轻点上、下箭头可逐格滚动。
- 将箭头对准文件或文字起点，按住左键，用同一根手指滑动即可拖动文件或选中文字。滑出按键也能继续拖动，松手结束。
- 也可以按住左键，用另一根手指滑动画面。长距离拖动时，点锁图标可分多次滑动，再点一次或关闭小鼠标即可释放。
- 小鼠标松手后记住位置。点调节图标可修改不透明度和按键大小，点「确定」保存。「恢复默认」只重置小鼠标。
- 在常规设置中可以调节鼠标模式灵敏度（25%～300%）、开启指针加速或关闭触摸点击反馈。圆环表示本地识别到点击。
- 双指捏合可缩放画面，放大后双指同向滑动可平移画面。两种模式都可以用三指上下滑动来滚动远端内容。
- 点「屏幕」中的「适应屏幕」可让画面完整显示并重新居中。轻点「屏幕」或「操作」菜单外部只会收起菜单。
- 「仅查看」期间无法重启远端设备。已开启剪贴板同步时，仍可接收远端内容，手机会暂停向远端发送剪贴板内容。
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

## 验证

```sh
yarn typecheck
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

Node.js 24 和 Yarn Classic 环境下，安装锁定依赖后执行 `yarn test:ci`。
它依次检查协议生成结果、类型、单元测试、生产构建、仅监听本机的生产包冒烟测试以及无头 Chrome 浏览器回归。
如果 Chrome 不在默认路径，可设 `CHROME_BIN`；浏览器测试使用模拟会话，不连接真实设备。
GitHub Actions 在 push 和 pull request 上自动运行，并将两张手机交互截图保存为 `mobile-ux-screens` 构件。
需要在本机留图时，可将 `RUSTDESK_UX_SCREENSHOT_DIR` 设为截图目录。

## 许可证

Copyright 2026 suijiafeng。基于 GNU AGPL-3.0-only 授权，见 [LICENSE](LICENSE)。
