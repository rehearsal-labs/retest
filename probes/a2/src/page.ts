// The page every A2 case acts on. Its listeners keep each event in a list in the page and send it to the probe's server
// by beacon, so the server holds what the page heard even when the page's process dies a moment later.
//
// Three kinds of listener, so a swallowed press shows who heard it:
// - `window-early`: capturing listeners on `window`, added while the page parses, before Playwright's own script exists.
// - `window-late`: capturing listeners on `window`, added after Playwright's first look, so after its own.
// - `element`: listeners on the elements themselves, as an app's handlers would be.

const EVENTS = [
  'pointerover',
  'pointermove',
  'pointerdown',
  'pointerup',
  'mouseover',
  'mousemove',
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'touchstart',
  'touchmove',
  'touchend',
  'keydown',
  'keypress',
  'keyup',
  'beforeinput',
  'input',
  'change',
  'focusin',
  'select',
  'dragstart',
  'dragover',
  'drop',
  'dragend',
]

export const ELEMENT_IDS = ['target', 'text', 'box', 'source', 'dest', 'file', 'warmup', 'late']

export function testPage(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Probe A2</title>
<style>
  html, body { margin: 0; padding: 0; font: 16px sans-serif; }
  body { width: 900px; height: 700px; position: relative; }
  .spot { position: absolute; box-sizing: border-box; }
  #target { left: 40px; top: 40px; width: 160px; height: 50px; }
  #text { left: 40px; top: 120px; width: 200px; height: 30px; }
  #box { left: 40px; top: 180px; width: 24px; height: 24px; margin: 0; }
  #source { left: 40px; top: 240px; width: 80px; height: 80px; background: #ccc; }
  #dest { left: 300px; top: 240px; width: 120px; height: 120px; background: #eee; }
  #file { left: 40px; top: 400px; }
  #warmup { left: 600px; top: 10px; }
  #late { left: 600px; top: 80px; display: none; }
  .overlay { position: absolute; z-index: 10; background: rgba(200, 0, 0, 0.3); }
</style>
<script>
  window.__config = JSON.parse(new URLSearchParams(location.search).get('config') || '{}');
  window.__state = { blockFired: false, afterFired: false, swallowFired: false, lastPointer: null };
  // Each event goes to an in-page list, read once the action is over, and to the server by beacon, which reaches it
  // even when the page's process dies a moment later. A synchronous request would be surer, but Firefox drops the input
  // events that arrive while one is open, so the page would not hear what Playwright sent.
  window.__heardLocal = [];
  window.__report = function (entry) {
    window.__heardLocal.push(entry);
    try {
      navigator.sendBeacon('/heard', new Blob([JSON.stringify(entry)], { type: 'text/plain' }));
    } catch (error) {
      // A page that is going away cannot report; the in-page list and the server keep what came before.
    }
  };
  window.__describe = function (node) {
    if (!node) return 'none';
    if (node === window) return 'window';
    if (node === document) return 'document';
    if (node.id) return node.id;
    if (node.className && typeof node.className === 'string') return node.className;
    return (node.nodeName || 'node').toLowerCase();
  };
  window.__inside = function (node, id) {
    for (let current = node; current; current = current.parentNode) if (current.id === id) return true;
    return false;
  };
  window.__cover = function (id, ms) {
    const element = document.getElementById(id);
    const box = element.getBoundingClientRect();
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'overlay-' + id;
    overlay.style.left = (box.left - 4) + 'px';
    overlay.style.top = (box.top - 4) + 'px';
    overlay.style.width = (box.width + 8) + 'px';
    overlay.style.height = (box.height + 8) + 'px';
    for (const type of window.__events) overlay.addEventListener(type, window.__listen('element'));
    document.body.appendChild(overlay);
    if (ms > 0) setTimeout(() => overlay.remove(), ms);
  };
  window.__events = ${JSON.stringify(EVENTS)};
  window.__listen = function (listener) {
    return function (event) {
      const config = window.__config;
      const state = window.__state;
      if (listener === 'window-early' && (event.type === 'mousemove' || event.type === 'pointermove')) state.lastPointer = { x: event.clientX, y: event.clientY, buttons: event.buttons };
      window.__report({
        caseId: config.caseId,
        listener,
        type: event.type,
        target: window.__describe(event.target),
        trusted: event.isTrusted,
        buttons: typeof event.buttons === 'number' ? event.buttons : null,
        at: performance.now(),
      });
      if (listener !== 'window-early') return;
      if (config.swallow && !state.swallowFired && config.swallow.events.includes(event.type) && window.__inside(event.target, config.swallow.element)) {
        state.swallowFired = true;
        window.__cover(config.swallow.element, config.swallow.ms);
      }
      if (config.after && !state.afterFired && event.isTrusted && config.after.events.includes(event.type) && window.__inside(event.target, config.after.element)) {
        state.afterFired = true;
        setTimeout(() => window.__report({ caseId: config.caseId, listener: 'page', type: 'after', target: 'page', trusted: false, buttons: null, at: performance.now() }), 0);
      }
      if (config.block && !state.blockFired && event.isTrusted && config.block.events.includes(event.type) && window.__inside(event.target, config.block.element) && (!config.block.pressedOnly || (event.buttons & 1) === 1)) {
        state.blockFired = true;
        const end = performance.now() + config.block.ms;
        while (performance.now() < end) {
          // The page's main thread stays busy, as a slow handler would keep it.
        }
      }
    };
  };
  for (const type of window.__events) window.addEventListener(type, window.__listen('window-early'), { capture: true });
  window.__addLateListeners = function () {
    for (const type of window.__events) window.addEventListener(type, window.__listen('window-late'), { capture: true });
    return true;
  };
</script>
</head>
<body>
<button id="target" class="spot">Press me</button>
<input id="text" class="spot" type="text" value="">
<input id="box" class="spot" type="checkbox">
<div id="source" class="spot">drag</div>
<div id="dest" class="spot">drop</div>
<input id="file" class="spot" type="file">
<button id="warmup" class="spot">Warm up</button>
<button id="late" class="spot">Late</button>
<div id="isolated-yes" hidden>isolated</div>
<div id="isolated-no" hidden>not isolated</div>
<script>
  (function () {
    const config = window.__config;
    for (const id of ${JSON.stringify(ELEMENT_IDS)}) {
      const element = document.getElementById(id);
      for (const type of window.__events) element.addEventListener(type, window.__listen('element'));
    }
    for (const id of config.hide || []) document.getElementById(id).style.display = 'none';
    for (const id of config.readonly || []) document.getElementById(id).readOnly = true;
    for (const id of config.cover || []) window.__cover(id, 0);
    // A drag the page follows with the pointer, as a sortable list does: press on the source, release over the target.
    let dragging = false;
    document.getElementById('source').addEventListener('mousedown', () => { dragging = true; });
    window.addEventListener('mouseup', (event) => {
      if (!dragging) return;
      dragging = false;
      window.__state.dropped = window.__describe(document.elementFromPoint(event.clientX, event.clientY));
    });
    if (config.replaceOnChange) {
      const replace = function (event) {
        const old = event.target;
        if (old.id !== 'box') return;
        const fresh = document.createElement('input');
        fresh.type = 'checkbox';
        fresh.id = 'box';
        fresh.className = 'spot';
        fresh.checked = config.replaceOnChange === 'keep' ? old.checked : false;
        for (const type of window.__events) fresh.addEventListener(type, window.__listen('element'));
        fresh.addEventListener('change', replace);
        window.__state.replaced = (window.__state.replaced || 0) + 1;
        old.replaceWith(fresh);
      };
      document.getElementById('box').addEventListener('change', replace);
    }
  })();
</script>
</body>
</html>`
}
