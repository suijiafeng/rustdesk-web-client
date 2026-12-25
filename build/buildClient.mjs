// Vite respects an inherited NODE_ENV, even for 'vite build'. Always emit
// the production client, without affecting the separate dev-server command.
process.env.NODE_ENV = 'production';
const { build } = await import('vite');
await build();
