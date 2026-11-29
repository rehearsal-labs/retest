// The smallest Electron app the probe launches: one window on the probe's page. It keeps the address of its own Node
// inspector and the browser's debugging port where the probe can read them through electronApplication.evaluate().
const { app, BrowserWindow } = require('electron')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const inspector = require('node:inspector')

globalThis.probe = { inspectorUrl: inspector.url() ?? null, devtools: null }

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  await window.loadURL(process.env.PROBE_URL || 'about:blank')
  for (let tries = 0; tries < 50 && globalThis.probe.devtools === null; tries++) {
    try {
      globalThis.probe.devtools = readFileSync(join(app.getPath('userData'), 'DevToolsActivePort'), 'utf8')
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
})

app.on('window-all-closed', () => app.quit())
