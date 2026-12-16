// Fixtures for the two CDP suites that run against Vite without a gateway.
import { tsImport } from 'tsx/esm/api';

const { VaultManager, EMPTY_VAULT_PROFILE, VAULT_STORAGE_KEY } = await tsImport('../src/lib/vault.ts', import.meta.url);
const { deviceKeyFor } = await tsImport('../src/lib/devices.ts', import.meta.url);
const masterPassword = 'browser-fixture-only';

export async function encryptedVault(profile, passwords = {}) {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const vault = new VaultManager({ storage, iterations: 100_000 });
  await vault.setup(masterPassword, { ...EMPTY_VAULT_PROFILE, ...profile }, passwords);
  return data.get(VAULT_STORAGE_KEY);
}

export function passwordKey(peerId, idServer) {
  return deviceKeyFor({ mode: 'id', peerId, idServer });
}

export async function unlockVault(evaluate, until) {
  await until('document.querySelector("[data-testid=home-vault-unlock]")', 10);
  await evaluate('document.querySelector("[data-testid=home-vault-unlock]").click()');
  await until('document.querySelector("[data-testid=vault-password]")', 10);
  await evaluate(`(() => {
    const input = document.querySelector('[data-testid=vault-password]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${masterPassword}');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-testid=vault-submit]").click()');
  await until('document.querySelector("[data-testid=home-vault-lock]")', 10);
}

// The gateway mock retains only a flag across reloads. The login body is
// recorded in the current document so tests can check what went to HTTP vs WS.
export const gatewayAuthMock = `
window.loginRequests = [];
window.authenticated = () => sessionStorage.getItem('mock-gateway-session') === '1';
const gatewayFetch = window.fetch.bind(window);
window.fetch = async (input, options) => {
  if (input === '/api/auth/status') {
    return Response.json({ authRequired: true, authenticated: window.authenticated() });
  }
  if (input === '/api/auth/login' || input === '/api/auth/logout') {
    if (options?.method !== 'POST' || options.credentials !== 'same-origin') return new Response(null, { status: 403 });
    if (input === '/api/auth/login') {
      const { token } = JSON.parse(options.body);
      window.loginRequests.push(token);
      if (!token || token === 'invalid-token') {
        return Response.json({ code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: '' }, { status: 401 });
      }
      sessionStorage.setItem('mock-gateway-session', '1');
    } else {
      sessionStorage.removeItem('mock-gateway-session');
    }
    return Response.json({ ok: true, authenticated: window.authenticated() });
  }
  return gatewayFetch(input, options);
};`;
