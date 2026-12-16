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
