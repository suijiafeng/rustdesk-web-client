import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { isValidGatewayToken } from '../shared/connectionInput.ts';
import { createClientAddressResolver, createRequestProtocolResolver } from './clientAddress.ts';
import { normalizeOriginRule, parseBrowserOrigin, productionTokenProblem } from './security.ts';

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

export interface RuntimeConfig {
  readonly production: boolean;
  readonly host: string;
  readonly port: number;
  readonly gatewayToken: string;
  readonly webRtcEnabled: boolean;
  readonly webRtcIce: WebRtcIceConfig;
  readonly requireOrigin: boolean;
  readonly allowedOrigins: string;
  readonly allowPrivateTargets: boolean;
  readonly allowedTargetPorts: readonly number[];
  readonly defaultForceRelay: boolean;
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
export function parseRuntimeConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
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
  return Object.freeze({
    production,
    host: render ? '0.0.0.0' : configuredHost,
    port: portSetting(env.PORT?.trim() || '3000', 'PORT'),
    gatewayToken,
    webRtcEnabled: booleanSetting(env, 'RUSTDESK_ENABLE_WEBRTC'),
    webRtcIce: parseWebRtcIceConfig(env),
    requireOrigin: booleanSetting(env, 'RUSTDESK_REQUIRE_ORIGIN'),
    allowedOrigins: allowedOrigins(env, render),
    allowPrivateTargets: booleanSetting(env, 'RUSTDESK_ALLOW_PRIVATE_TARGETS', !production),
    allowedTargetPorts: Object.freeze([...new Set(ports.map(value => portSetting(value, 'RUSTDESK_ALLOWED_TARGET_PORTS')))]),
    defaultForceRelay: booleanSetting(env, 'RUSTDESK_DEFAULT_FORCE_RELAY'),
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
