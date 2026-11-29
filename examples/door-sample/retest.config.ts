import { chrome, defineConfig } from '@rehearsal-labs/retest'

// The shop listens on this port. Set SHOP_PORT to move it. `retest run` starts the shop with `node server.ts` when
// nothing answers there yet, and stops it when the run ends.
const port = process.env['SHOP_PORT'] ?? '4310'
const baseUrl = `http://127.0.0.1:${port}`

const config = defineConfig({
  apps: {
    shop: chrome({
      baseUrl,
      viewport: { width: 1280, height: 800 },
      start: { command: `node server.ts --port ${port}`, ready: `${baseUrl}/` },
    }),
  },
})

export default config

// Lets every test file see the app's name.
declare module '@rehearsal-labs/retest' {
  interface Register {
    config: typeof config
  }
}
