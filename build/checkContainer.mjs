// Keep the gateway liveness API independent of the packaged web client.
export async function checkContainer(origin) {
  const signal = AbortSignal.timeout(4_000);
  async function get(route, type) {
    const response = await fetch(new URL(route, origin), { redirect: 'error', signal });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const body = (await response.text()).trimStart();
    if (response.status !== 200 || !type.includes(mime) || !body) {
      throw new Error(`Invalid response for ${route} (HTTP ${response.status}, ${mime})`);
    }
    return { body, headers: response.headers };
  }

  const health = await get('/api/health', ['application/json']);
  const build = health.headers.get('x-rustdesk-client');
  if (!JSON.parse(health.body).ok || !build || !/^[\w-]{8,64}$/.test(build)) {
    throw new Error('Missing gateway or client release');
  }
  const entry = `/assets/index-${build}.js`;
  const page = await get('/', ['text/html']);
  if (!page.body.includes(`src="${entry}"`)) throw new Error('Client entry missing from home page');
  const script = await get(entry, ['application/javascript', 'text/javascript']);
  if (script.body.startsWith('<')) throw new Error('Client entry returned HTML');
}

if (import.meta.main) {
  await checkContainer(`http://127.0.0.1:${process.env.PORT}`).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
