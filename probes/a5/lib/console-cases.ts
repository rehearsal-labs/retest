// Pages for probe A6. Each page logs one thing, or throws one thing, from its own script as it loads. Every piece of
// page code a read could run counts itself in `__count`, which the probe reads before and after each read.

const counter = `globalThis.__count = Object.create(null); const bump = (name) => { globalThis.__count[name] = (globalThis.__count[name] || 0) + 1 };`

const errorWithGetters = `const probeError = new Error('original message');
Object.defineProperty(probeError, 'message', { configurable: true, enumerable: false, get() { bump('errorMessage'); return 'message from getter' } });`

export const consoleCases: Record<string, string> = {
  text: `console.log('plain text', 42)`,
  levels: `console.debug('a debug'); console.info('an info'); console.warn('a warning'); console.error('an error')`,
  getter: `console.log('getter', { plain: 1, get tripwire() { bump('getter'); return 2 } })`,
  nested: `console.log('nested', { inner: { get tripwire() { bump('nestedGetter'); return 2 } } })`,
  prototype: `class Probe { get tripwire() { bump('prototypeGetter'); return 2 } }; console.log('prototype', new Probe())`,
  conversions: `console.log('conversions', { toString() { bump('toString'); return 'custom text' }, valueOf() { bump('valueOf'); return 7 }, [Symbol.toPrimitive](hint) { bump('toPrimitive'); return 'primitive' } })`,
  json: `console.log('json', { toJSON() { bump('toJSON'); return { from: 'toJSON' } } })`,
  proxy: `const traps = {};
for (const trap of ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'defineProperty', 'set', 'deleteProperty', 'isExtensible', 'preventExtensions', 'setPrototypeOf', 'apply', 'construct']) {
  traps[trap] = (...args) => { bump('proxy.' + trap); return Reflect[trap](...args) };
}
console.log('proxy', new Proxy({ a: 1 }, traps))`,
  node: `const node = document.createElement('div'); node.id = 'logged'; document.body.append(node);
Object.defineProperty(node, 'tripwire', { enumerable: true, get() { bump('nodeGetter'); return 2 } });
console.log('node', node)`,
  loggedError: `${errorWithGetters} console.error('logged', probeError)`,
  thrownError: `${errorWithGetters}
Object.defineProperty(probeError, 'name', { configurable: true, enumerable: false, get() { bump('errorName'); return 'ProbeError' } });
setTimeout(() => { throw probeError })`,
  thrownObject: `setTimeout(() => { throw { get message() { bump('thrownMessage'); return 'thrown message' }, toString() { bump('thrownToString'); return 'thrown text' } } })`,
  rejection: `${errorWithGetters} Promise.reject(probeError)`,
  worker: `new Worker('/a6worker.js')`,
  frame: ``,
}

export function consoleCasePage(name: string, crossBase: string): string {
  const script = consoleCases[name] ?? consoleCases.text
  const frame = name === 'frame' ? `<iframe src="${crossBase}/a6frame"></iframe>` : ''
  return `<!doctype html><meta charset="utf-8"><title>a6 ${name}</title><body>${frame}<script>${counter}
${script}
</script></body>`
}

// A worker and a frame wait a moment before they log, so the engine has attached to them.
export const consoleWorkerScript = `${counter}
setTimeout(() => console.log('worker-log', { get tripwire() { bump('workerGetter'); return 2 } }), 500)`

export const consoleFramePage = `<!doctype html><meta charset="utf-8"><title>a6 frame</title><script>${counter}
setTimeout(() => console.log('frame-log', { get tripwire() { bump('frameGetter'); return 2 } }), 500)
</script>`
