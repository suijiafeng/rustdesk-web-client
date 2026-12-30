# 客户端与网关部署

[项目首页](../README.zh-CN.md) · [English](deployment.md)

[Docker 部署](#docker-部署) · [从源码构建](#从源码构建) · [单独部署 dist](#单独部署-dist) · [环境变量](#环境变量) · [反向代理](#反向代理) · [健康检查](#健康检查与缓存)

> **Alpha 阶段**　仅在受控环境部署。生产模式必须设置并妥善保管 `RUSTDESK_GATEWAY_TOKEN`，远程访问请使用 HTTPS。

除非另有说明，命令均在仓库根目录执行。Docker 在容器内构建应用，只有原生安装才需要在宿主机上准备 Node.js 和 Yarn。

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

- **Caddy** 将 [Caddyfile.public.example](../Caddyfile.public.example) 的站点块加入 Caddyfile。执行 `caddy validate --config /etc/caddy/Caddyfile`，确认通过后重载服务。请确认域名和端口满足 [自动 HTTPS](https://caddyserver.com/docs/automatic-https) 的要求。
- **Nginx** 先配置有效证书和续期，再修改 [nginx.public.conf.example](../nginx.public.conf.example) 中的域名、证书路径和上游。将整个文件引入 `http {}`，例如保存为 `/etc/nginx/conf.d/rustdesk.conf`。运行 `nginx -t && nginx -s reload`。请保留示例中的 [WebSocket 升级头](https://nginx.org/en/docs/http/websocket.html)。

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
- [网关媒体传输](networking.zh-CN.md#网关媒体传输)使用独立 UDP 映射，HTTP 反向代理不转发这部分流量。[浏览器直连 WSS](networking.zh-CN.md#浏览器直连-wss) 的 `/ws/id`、`/ws/relay` 应单独转发到 hbbs、hbbr。

### 局域网 HTTPS（Caddy）

局域网内其他电脑通过普通 `http://192.168.x.x` 访问时，浏览器会隐藏 WebCodecs（`VideoDecoder`）等安全上下文能力。仓库提供了最小化的 [Caddyfile.lan.example](../Caddyfile.lan.example)，可在本机用 Caddy 自动签发局域网证书并代理 WebSocket：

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

## 从源码构建

先按[本地启动](../README.zh-CN.md#本地启动)中的说明安装依赖。

本地开发无需创建 `.env` 或设置网关令牌。`.env.example` 模板默认启用生产模式，需要设置真实的网关令牌。

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
yarn lint
yarn test
yarn build
NODE_ENV=production yarn start
```

## 更新与离线启动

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
| `RUSTDESK_ENABLE_UDP_PUNCH` | `false` | 为通过网关发起的设备 ID 桌面会话开启[原生 UDP 打洞](networking.zh-CN.md#网关与被控端之间的原生-udp-打洞) |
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

## 反向代理

默认使用 TCP 对端地址。经反向代理部署时，将实际代理 IP 或 CIDR 网段填入 `RUSTDESK_TRUSTED_PROXIES`，例如通过回环地址连接网关的代理可填 `127.0.0.1,::1`。仅当 TCP 对端可信时才解析 `X-Forwarded-For`，从右向左跳过可信代理，采用第一个不可信地址。检查到格式错误的地址或整条链都可信时回退为 TCP 对端地址。代理必须追加实际连接来源或覆盖转发头，不能直接信任客户端提交的值。信任配置格式错误会阻止启动。

默认情况下，网关会检查浏览器的 `Origin` 是否与请求的协议、域名和端口一致，并统一处理域名大小写和默认端口。开发模式还允许相同协议下的回环地址跨端口访问。HTTPS 在代理处终止时，可信代理需要保留公网 `Host`（含非默认端口），并覆盖 `X-Forwarded-Proto` 为单个 `https` 或 `http` 值。不可信连接不能通过该头改变协议，含多个协议的转发链会被拒绝。托管平台无法提供明确可信的代理范围时，可显式设置 `RUSTDESK_ALLOWED_ORIGINS=https://你的公网域名`。

显式白名单会替换默认的同源检查。使用 SSH 端口转发时，在白名单里保留公网来源并加入下面的本机端口规则，以后更换本地转发端口无需再改网关配置。

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example,http://localhost:*
```

`http://localhost:*` 会信任浏览器所在电脑上所有通过 `localhost` 提供的 HTTP 页面，包括默认端口。如果本机有不受信任的服务，请指定具体端口。HTTPS 需要单独添加 `https://localhost:*`。这条规则不包含 `127.0.0.1`、`[::1]` 或子域名。只有主机名 `localhost` 支持端口通配符 `:*`。

Render 部署在 `RENDER=true` 且未配置 Origin 白名单时，自动使用平台提供的 HTTPS `RENDER_EXTERNAL_URL` 作为允许的 Origin。此地址来自 [Render 官方部署环境变量](https://render.com/docs/environment-variables)，不从请求头推断。自定义域名或额外网页来源需要设置 `RUSTDESK_ALLOWED_ORIGINS`，显式白名单会替换此默认值。

Cloudflare 场景可继续使用默认的 `X-Forwarded-For` 信任链。如需直接使用 `CF-Connecting-IP`，设置 `RUSTDESK_CLIENT_IP_HEADER=cf-connecting-ip`，且只信任 Cloudflare 入口，或会校验 Cloudflare 来源并在每次请求中覆盖/清除该头的自有入口。仅透传该头的普通代理不满足这个条件。该头缺失或格式错误时使用 TCP 对端地址；不可信对端携带任何转发头都不能改变身份。

## 健康检查与缓存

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
