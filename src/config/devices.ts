/** Four of Playwright's devices, which a desktop target can emulate by name. */
export const deviceNames = ['Pixel 9', 'Galaxy S24', 'iPhone 17', 'iPad Pro 11'] as const

export type DeviceName = (typeof deviceNames)[number]

/** The named devices with a touch screen. Each has one in Playwright's table, and a unit test keeps that true. */
export type TouchDeviceName = DeviceName
