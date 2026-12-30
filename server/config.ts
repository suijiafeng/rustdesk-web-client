import crypto from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { isValidGatewayToken } from '../shared/connectionInput.ts';
import { createClientAddressResolver, createRequestProtocolResolver } from './clientAddress.ts';
import { normalizeOriginRule, parseBrowserOrigin, productionTokenProblem } from './security.ts';
import { DEFAULT_ADMISSION_LIMITS, type AdmissionKind, type AdmissionLimits } from './admission.ts';

export interface WebRtcIceConfig {
  readonly urls: readonly string[];
  readonly turnSecret: string;
  readonly turnUsername: string;
  readonly turnCredential: string;
  readonly turnTtlSeconds: number;
}

export interface BrowserIceServer {
  urls: string;
  username?: string;
  credential?: string;
}

export interface GatewayMediaWebRtcConfig {
  readonly enabled: boolean;
  readonly iceServers: readonly string[];
  readonly udpPortMin: number;
  readonly udpPortMax: number;
  readonly publicIp: string;
}

export interface RuntimeConfig {
  readonly production: boolean;
  readonly host: string;
  readonly port: number;
  readonly gatewayToken: string;
  readonly admission: Readonly<Record<AdmissionKind, AdmissionLimits>>;
  readonly webRtcEnabled: boolean;
  readonly webRtcIce: WebRtcIceConfig;
  readonly gatewayMediaWebRtc: GatewayMediaWebRtcConfig;
  readonly requireOrigin: boolean;
  readonly allowedOrigins: string;
  readonly allowPrivateTargets: boolean;
  readonly allowedTargetPorts: readonly number[];
  readonly defaultForceRelay: boolean;
  readonly udpPunchEnabled: boolean;
  readonly udpKcpBin: string;
  readonly udpKcpConcurrency: number;
  readonly udpKcpStartsPerMinute: number;
  readonly sessionTtlDays: number;
  readonly sessionIdleDays: number;
  readonly sessionStorePath: string;
  readonly assetHistoryDir: string;
  readonly clientAddress: ReturnType<typeof createClientAddressResolver>;
  readonly requestProtocol: ReturnType<typeof createRequestProtocolResolver>;
}

function booleanSetting(env: NodeJS.ProcessEnv, name: string, fallback = false): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be true or false.`);
}

function portSetting(value: string, name: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must contain only port numbers from 1 to 65535.`);
  }
  return port;
}

function admissionLimits(env: NodeJS.ProcessEnv, kind: AdmissionKind): AdmissionLimits {
  const defaults = DEFAULT_ADMISSION_LIMITS[kind];
  const limit = (suffix: string, fallback: number, max = 4096) => {
    const name = `RUSTDESK_${kind.toUpperCase()}_${suffix}`;
    return integerRangeSetting(env[name], name, { fallback, min: 1, max });
  };
  return Object.freeze({
    concurrent: limit('CONCURRENCY', defaults.concurrent),
    perIp: limit('CONCURRENCY_PER_IP', defaults.perIp),
    perMinute: limit('PER_MINUTE_PER_IP', defaults.perMinute, 60_000),
  });
}

function integerRangeSetting(
  rawValue: string | undefined,
  name: string,
  { fallback, min, max }: { fallback: number; min: number; max: number },
): number {
  const value = rawValue?.trim() ?? '';
  if (!value) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

// esbuild puts this module in server.js beside client/, even if the deployment directory is renamed.
export const BUNDLED = import.meta.filename.endsWith('.js');
const DEFAULT_APP_ROOT = path.resolve(import.meta.dirname, '..');
const buildDir = BUNDLED ? import.meta.dirname : path.join(DEFAULT_APP_ROOT, 'dist');
export const CLIENT_DIR = path.join(buildDir, 'client');
const FORBIDDEN_SESSION_STORE_DIRS = [
  'src',
  'server',
  'shared',
  'build',
  'tests',
  'public',
  'dist',
  'node_modules',
  '.git',
] as const;

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function validateSessionStorePath(sessionStorePath: string, appRoot: string, production: boolean): void {
  if (!sessionStorePath) return;
  if (isInside(sessionStorePath, buildDir) ||
      FORBIDDEN_SESSION_STORE_DIRS.some(dir => isInside(sessionStorePath, path.join(appRoot, dir)))) {
    throw new Error('RUSTDESK_SESSION_STORE_PATH must not point inside source, static, or build directories.');
  }
  if (!production && isInside(sessionStorePath, appRoot) && !isInside(sessionStorePath, path.join(appRoot, '.data'))) {
    throw new Error('RUSTDESK_SESSION_STORE_PATH in non-production mode must be outside the repository root or inside .data.');
  }
}

function optionalPathSetting(rawValue: string | undefined, name: string): string {
  const value = rawValue?.trim() ?? '';
  if (!value) return '';
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${name} must not contain control characters.`);
  }
  return path.resolve(value);
}

function allowedOrigins(env: NodeJS.ProcessEnv, render: boolean): string {
  const origins = (env.RUSTDESK_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (origins.length) {
    return [...new Set(origins.map(value => {
      const rule = normalizeOriginRule(value);
      if (!rule) throw new Error('RUSTDESK_ALLOWED_ORIGINS accepts HTTP(S) origins, http://localhost:*, https://localhost:* or *.');
      return rule;
    }))].join(',');
  }
  // Render supplies this deployment URL, independently of untrusted request headers.
  // https://render.com/docs/environment-variables#render_external_url
  const renderUrl = render ? env.RENDER_EXTERNAL_URL?.trim() : '';
  if (!renderUrl) return '';
  const origin = parseBrowserOrigin(renderUrl);
  if (!origin || origin.protocol !== 'https:' || origin.port || !origin.hostname.endsWith('.onrender.com')) {
    throw new Error('RENDER_EXTERNAL_URL must be the HTTPS onrender.com origin of this service.');
  }
  return origin.origin;
}

const ICE_URL_RE = /^(?:stuns?|turns?):[^\s,]+$/i;
const DEFAULT_STUN_URL = 'stun:stun.cloudflare.com:3478';

function parseWebRtcIceConfig(env: NodeJS.ProcessEnv): WebRtcIceConfig {
  const rawUrls = (env.RUSTDESK_WEBRTC_ICE_SERVERS ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  for (const url of rawUrls) {
    if (!ICE_URL_RE.test(url)) {
      throw new Error('RUSTDESK_WEBRTC_ICE_SERVERS must contain only stun:, stuns:, turn:, or turns: URLs.');
    }
  }
  const turnSecret = (env.RUSTDESK_WEBRTC_TURN_SECRET ?? '').trim();
  const turnUsername = (env.RUSTDESK_WEBRTC_TURN_USERNAME ?? '').trim();
  const turnCredential = (env.RUSTDESK_WEBRTC_TURN_CREDENTIAL ?? '').trim();
  if ((turnUsername && !turnCredential) || (!turnUsername && turnCredential)) {
    throw new Error('RUSTDESK_WEBRTC_TURN_USERNAME and RUSTDESK_WEBRTC_TURN_CREDENTIAL must both be set.');
  }
  const rawTtl = (env.RUSTDESK_WEBRTC_TURN_TTL ?? '').trim();
  let turnTtlSeconds = 3600;
  if (rawTtl) {
    const parsed = Number(rawTtl);
    if (!/^\d+$/.test(rawTtl) || !Number.isInteger(parsed) || parsed < 60 || parsed > 86400) {
      throw new Error('RUSTDESK_WEBRTC_TURN_TTL must be an integer between 60 and 86400.');
    }
    turnTtlSeconds = parsed;
  }
  return Object.freeze({
    urls: Object.freeze([...new Set(rawUrls)]),
    turnSecret,
    turnUsername,
    turnCredential,
    turnTtlSeconds,
  });
}

/**
 * Builds browser-ready RTCIceServer entries. For turn:/turns: URLs, prefers
 * time-limited coturn HMAC-SHA1 credentials (use-auth-secret) when configured.
 */
export function buildWebRtcIceServers(ice: WebRtcIceConfig, nowSec = Math.floor(Date.now() / 1000)): BrowserIceServer[] {
  const urls = ice.urls.length > 0 ? ice.urls : [DEFAULT_STUN_URL];
  let dynamicCreds: { username: string; credential: string } | null = null;
  if (ice.turnSecret) {
    const username = `${nowSec + ice.turnTtlSeconds}:${crypto.randomBytes(6).toString('hex')}`;
    const credential = crypto.createHmac('sha1', ice.turnSecret).update(username).digest('base64');
    dynamicCreds = { username, credential };
  }
  return urls.map(url => {
    if (!/^turns?:/i.test(url)) return { urls: url };
    if (dynamicCreds) return { urls: url, username: dynamicCreds.username, credential: dynamicCreds.credential };
    if (ice.turnUsername && ice.turnCredential) {
      return { urls: url, username: ice.turnUsername, credential: ice.turnCredential };
    }
    return { urls: url };
  });
}

/** Parse once before listening. Errors name settings, never their potentially secret values. */
export function parseRuntimeConfig(env: NodeJS.ProcessEnv, options: { appRoot?: string } = {}): RuntimeConfig {
  const appRoot = path.resolve(options.appRoot ?? DEFAULT_APP_ROOT);
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase() || 'development';
  if (!['development', 'production', 'test'].includes(nodeEnv)) {
    throw new Error('NODE_ENV must be development, production or test.');
  }
  const production = nodeEnv === 'production';
  const render = booleanSetting(env, 'RENDER');
  const configuredHost = env.HOST?.trim() || '127.0.0.1';
  if (!isIP(configuredHost) && !/^(?=.{1,253}$)[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(configuredHost)) {
    throw new Error('HOST must be an IP address or hostname without a port.');
  }
  const rawToken = (env.RUSTDESK_GATEWAY_TOKEN ?? '').trim().replace(/^["']|["']$/g, '').trim();
  const gatewayToken = /^(MY_GATEWAY_TOKEN|YOUR_GATEWAY_TOKEN|CHANGE_ME|PLACEHOLDER)$/i.test(rawToken) ? '' : rawToken;
  const tokenProblem = productionTokenProblem(nodeEnv, gatewayToken);
  if (tokenProblem) throw new Error(tokenProblem);
  if (gatewayToken && !isValidGatewayToken(gatewayToken)) {
    throw new Error('RUSTDESK_GATEWAY_TOKEN must contain at most 1024 characters and no control characters.');
  }
  const ports = (env.RUSTDESK_ALLOWED_TARGET_PORTS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const sessionTtlDays = integerRangeSetting(env.RUSTDESK_SESSION_TTL_DAYS, 'RUSTDESK_SESSION_TTL_DAYS', {
    fallback: 30,
    min: 0,
    max: 365,
  });
  const sessionIdleDays = integerRangeSetting(env.RUSTDESK_SESSION_IDLE_DAYS, 'RUSTDESK_SESSION_IDLE_DAYS', {
    fallback: sessionTtlDays > 0 ? Math.min(14, sessionTtlDays) : 0,
    min: sessionTtlDays > 0 ? 1 : 0,
    max: sessionTtlDays,
  });
  const sessionStorePath = optionalPathSetting(env.RUSTDESK_SESSION_STORE_PATH, 'RUSTDESK_SESSION_STORE_PATH');
  validateSessionStorePath(sessionStorePath, appRoot, production);
  const assetHistoryDir = optionalPathSetting(env.RUSTDESK_ASSET_HISTORY_DIR, 'RUSTDESK_ASSET_HISTORY_DIR');
  const udpKcpBin = optionalPathSetting(env.RUSTDESK_UDP_KCP_BIN, 'RUSTDESK_UDP_KCP_BIN') ||
    path.join(buildDir, process.platform === 'win32' ? 'rustdesk-udp-kcp.exe' : 'rustdesk-udp-kcp');
  const webRtcIce = parseWebRtcIceConfig(env);
  const mediaWebRtcEnabled = booleanSetting(env, 'RUSTDESK_GATEWAY_MEDIA_WEBRTC');
  const udpPortMin = integerRangeSetting(env.RUSTDESK_GATEWAY_UDP_PORT_MIN, 'RUSTDESK_GATEWAY_UDP_PORT_MIN', {
    fallback: 0,
    min: 0,
    max: 65535,
  });
  const udpPortMax = integerRangeSetting(env.RUSTDESK_GATEWAY_UDP_PORT_MAX, 'RUSTDESK_GATEWAY_UDP_PORT_MAX', {
    fallback: udpPortMin,
    min: 0,
    max: 65535,
  });
  if (udpPortMin === 0 && udpPortMax > 0) {
    throw new Error('RUSTDESK_GATEWAY_UDP_PORT_MIN must be set when RUSTDESK_GATEWAY_UDP_PORT_MAX is set.');
  }
  if (udpPortMin > 0 && udpPortMax < udpPortMin) {
    throw new Error('RUSTDESK_GATEWAY_UDP_PORT_MAX must be greater than or equal to RUSTDESK_GATEWAY_UDP_PORT_MIN.');
  }
  const publicIp = (env.RUSTDESK_GATEWAY_PUBLIC_IP ?? '').trim();
  if (publicIp && !isIP(publicIp)) {
    throw new Error('RUSTDESK_GATEWAY_PUBLIC_IP must be a valid IPv4 or IPv6 address.');
  }
  const gatewayMediaWebRtc: GatewayMediaWebRtcConfig = Object.freeze({
    enabled: mediaWebRtcEnabled,
    iceServers: Object.freeze(webRtcIce.urls.length > 0 ? [...webRtcIce.urls] : [DEFAULT_STUN_URL]),
    udpPortMin,
    udpPortMax,
    publicIp,
  });
  return Object.freeze({
    production,
    host: render ? '0.0.0.0' : configuredHost,
    port: portSetting(env.PORT?.trim() || '3000', 'PORT'),
    gatewayToken,
    admission: Object.freeze({ ws: admissionLimits(env, 'ws'), http: admissionLimits(env, 'http') }),
    webRtcEnabled: booleanSetting(env, 'RUSTDESK_ENABLE_WEBRTC'),
    webRtcIce,
    gatewayMediaWebRtc,
    requireOrigin: booleanSetting(env, 'RUSTDESK_REQUIRE_ORIGIN'),
    allowedOrigins: allowedOrigins(env, render),
    allowPrivateTargets: booleanSetting(env, 'RUSTDESK_ALLOW_PRIVATE_TARGETS', !production),
    allowedTargetPorts: Object.freeze([...new Set(ports.map(value => portSetting(value, 'RUSTDESK_ALLOWED_TARGET_PORTS')))]),
    defaultForceRelay: booleanSetting(env, 'RUSTDESK_DEFAULT_FORCE_RELAY'),
    udpPunchEnabled: booleanSetting(env, 'RUSTDESK_ENABLE_UDP_PUNCH'),
    udpKcpBin,
    udpKcpConcurrency: integerRangeSetting(env.RUSTDESK_UDP_KCP_CONCURRENCY,
      'RUSTDESK_UDP_KCP_CONCURRENCY', { fallback: 8, min: 1, max: 128 }),
    udpKcpStartsPerMinute: integerRangeSetting(env.RUSTDESK_UDP_KCP_STARTS_PER_MINUTE,
      'RUSTDESK_UDP_KCP_STARTS_PER_MINUTE', { fallback: 60, min: 1, max: 4096 }),
    sessionTtlDays,
    sessionIdleDays,
    sessionStorePath,
    assetHistoryDir,
    clientAddress: createClientAddressResolver(env),
    requestProtocol: createRequestProtocolResolver(env),
  });
}

let runtimeConfig: RuntimeConfig | undefined;

export function getRuntimeConfig(): RuntimeConfig {
  return runtimeConfig ??= parseRuntimeConfig(process.env);
}

/** Inject an already parsed snapshot; restore it after isolated protocol tests. */
export function setRuntimeConfig(config: RuntimeConfig): () => void {
  const previous = runtimeConfig;
  runtimeConfig = config;
  return () => { runtimeConfig = previous; };
}
