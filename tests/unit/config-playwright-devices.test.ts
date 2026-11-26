import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceNames } from '../../src/config/devices.ts'
import { playwrightDeviceNames } from '../../src/config/playwright-devices.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'

// Lane D5 (C-076): the typed list of Playwright's devices is the table of the Playwright release Retest runs, so a
// config's device name is checked as it is written and as it loads, and Retest's own four names are among them.

test("the list of Playwright's devices is the table of the Playwright release Retest runs, in its order", async () => {
  const { devices } = await loadPlaywright()
  assert.deepEqual([...playwrightDeviceNames], Object.keys(devices))
})

test("Retest's own four devices are Playwright's too, so a name keeps working on the Playwright driver", () => {
  for (const name of deviceNames) assert.ok(playwrightDeviceNames.some((known) => known === name), name)
})
