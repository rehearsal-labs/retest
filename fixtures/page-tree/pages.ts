// Pages for a look at the whole page. Each button posts to its own path when it is clicked, so a test can tell from the
// server which element took the click. The sign-in page has a heading, an email field, a password field, a button and a
// link, each labelled the way an app labels them. The checkout page holds a frame of its own site, a frame of another
// site, which the test serves on a second server addressed as localhost so Chrome runs it in a process of its own, and a
// custom element whose open shadow root holds a button. The hidden page hides a region three ways a person cannot see
// or reach: aria-hidden, display: none and inert. The long page holds more nodes than a look lists. The steps, slot and
// removable pages change between a look and an action; the nested page holds frames three deep and a frame whose
// element has a role; the wrapped page's labels hold password fields; the odds page holds what no other page does.

/** The sign-in page, served at `/sign-in`. Its button says it signed in, and posts to `/clicked/sign-in`. */
export const signInPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in</title><link rel="icon" href="data:,"></head>
<body>
<main>
<h1>Sign in to Tasks</h1>
<form onsubmit="event.preventDefault()">
<label for="email">Email</label>
<input id="email" type="email" autocomplete="off">
<label for="password">Password</label>
<input id="password" type="password" autocomplete="off">
<button type="button" onclick="fetch('/clicked/sign-in', { method: 'POST' }); document.getElementById('status').textContent = 'Signed in'">Sign in</button>
</form>
<p id="status" role="status"></p>
<a href="/forgot">Forgot password?</a>
</main>
</body>
</html>
`

/** The page the sign-in page's link opens, served at `/forgot`. */
export const forgotPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Forgot password</title><link rel="icon" href="data:,"></head>
<body><h1>Reset your password</h1></body>
</html>
`

/**
 * The checkout page, served at `/checkout`: the order frame comes from `/order` on its own server, the payment frame
 * from `/payment` at `paymentOrigin`, and the help panel's button lives in an open shadow root.
 */
export function checkoutPage(paymentOrigin: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title><link rel="icon" href="data:,"></head>
<body>
<h1>Checkout</h1>
<iframe title="Order form" src="/order" width="400" height="100"></iframe>
<iframe title="Secure payment" src="${paymentOrigin}/payment" width="400" height="100"></iframe>
<section aria-label="Help panel"><help-panel></help-panel></section>
<script>
customElements.define('help-panel', class extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot !== null) return
    const root = this.attachShadow({ mode: 'open' })
    root.innerHTML = '<button type="button">Ask for help</button>'
    root.querySelector('button').addEventListener('click', () => fetch('/clicked/help', { method: 'POST' }))
  }
})
</script>
</body>
</html>
`
}

/** The order frame, served at `/order` beside the checkout page. */
export const orderPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Order</title><link rel="icon" href="data:,"></head>
<body><button type="button" onclick="fetch('/clicked/order', { method: 'POST' })">Place order</button></body>
</html>
`

/** The payment frame, served at `/payment` on the second server. */
export const paymentPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Payment</title><link rel="icon" href="data:,"></head>
<body><button type="button" onclick="fetch('/clicked/pay', { method: 'POST' })">Pay now</button></body>
</html>
`

/** A page with a region hidden by aria-hidden, one by display: none and one by inert, beside what a person sees. */
export const hiddenPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Hidden</title><link rel="icon" href="data:,"></head>
<body>
<h1>Shown heading</h1>
<div aria-hidden="true"><button type="button">Hidden by aria</button><p>Text hidden by aria</p></div>
<div style="display: none"><button type="button">Hidden by display</button><p>Text hidden by display</p></div>
<div inert><button type="button">Hidden by inert</button><p>Text hidden by inert</p></div>
<button type="button">Shown button</button>
</body>
</html>
`

/** How many paragraphs the long page holds: each is a paragraph and its text, more than a look lists. */
export const longPageRows = 3000

/** The long page, `longPageRows` paragraphs of `Row 0`, `Row 1` and on. */
export const longPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Rows</title><link rel="icon" href="data:,"></head>
<body>
${Array.from({ length: longPageRows }, (_, row) => `<p>Row ${row}</p>`).join('\n')}
</body>
</html>
`

/** A page that shows `secret`, as an app shows a recovery code, in its text and in a button's name. */
export function secretPage(secret: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Recovery</title><link rel="icon" href="data:,"></head>
<body>
<p>Your recovery code is ${secret}</p>
<button type="button" onclick="fetch('/clicked/copy', { method: 'POST' })">Copy ${secret}</button>
</body>
</html>
`
}

/** A toolbar of three buttons, two of them named alike, each posting to its own path. */
export const toolbarPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Toolbar</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="save" onclick="fetch('/clicked/save', { method: 'POST' })">Save</button>
<div data-testid="row-1"><span>First</span> <button type="button" data-testid="delete-1" onclick="fetch('/clicked/delete-1', { method: 'POST' })">Delete</button></div>
<div data-testid="row-2"><span>Second</span> <button type="button" data-testid="delete-2" onclick="fetch('/clicked/delete-2', { method: 'POST' })">Delete</button></div>
</body>
</html>
`

/**
 * A page whose frame shows step one, served at `/steps`. Its button points the frame at `nextUrl`. Each step's page tells
 * its server it loaded, and its button posts its own path.
 */
export function stepsPage(nextUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Steps</title><link rel="icon" href="data:,"></head>
<body>
<iframe title="Steps" src="/step/one" width="400" height="100"></iframe>
<button type="button" onclick="document.querySelector('iframe').src = '${nextUrl}'">Move the frame</button>
</body>
</html>
`
}

/** One step of the steps page, served at `/step/<name>`, which posts `/loaded/<name>` as it loads and `/clicked/<name>` from its button. */
export function stepPage(name: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Step ${name}</title><link rel="icon" href="data:,"></head>
<body>
<h1>Step ${name}</h1>
<button type="button" onclick="fetch('/clicked/${name}', { method: 'POST' })">Next</button>
<script>fetch('/loaded/${name}', { method: 'POST' })</script>
</body>
</html>
`
}

/**
 * A page with a payment frame, served at `/slot`, whose button puts an ad frame before it. Both frames have a Pay button:
 * the payment frame's posts `/clicked/pay`, the ad's `/clicked/ad-pay`.
 */
export const slotPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Slot</title><link rel="icon" href="data:,"></head>
<body>
<div id="slot"></div>
<iframe title="Payment" src="/pay-frame" width="400" height="100"></iframe>
<button type="button" onclick="const ad = document.createElement('iframe'); ad.title = 'Ad'; ad.src = '/ad'; document.getElementById('slot').append(ad)">Show an ad</button>
</body>
</html>
`

/** The payment frame of the slot page, served at `/pay-frame`. */
export const payFramePage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Pay</title><link rel="icon" href="data:,"></head>
<body><button type="button" onclick="fetch('/clicked/pay', { method: 'POST' })">Pay</button></body>
</html>
`

/** The ad the slot page puts before its payment frame, served at `/ad`, which posts `/loaded/ad` as it loads. */
export const adPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Ad</title><link rel="icon" href="data:,"></head>
<body><button type="button" onclick="fetch('/clicked/ad-pay', { method: 'POST' })">Pay</button><script>fetch('/loaded/ad', { method: 'POST' })</script></body>
</html>
`

/** A page whose second button removes the first, served at `/removable`. */
export const removablePage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Removable</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" id="delete-me" onclick="fetch('/clicked/delete-me', { method: 'POST' })">Delete me</button>
<button type="button" onclick="document.getElementById('delete-me').remove()">Remove it</button>
</body>
</html>
`

/**
 * Frames three deep and a frame whose element has a role of its own, served at `/nested`: `/nest/1` holds `/nest/2`,
 * which holds `/nest/3`, whose button posts `/clicked/deep`; `/widget`'s button posts `/clicked/widget`.
 */
export const nestedPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Nested</title><link rel="icon" href="data:,"></head>
<body>
<iframe title="Level 1" src="/nest/1" width="500" height="260"></iframe>
<iframe role="application" title="Widget" src="/widget" width="300" height="100"></iframe>
</body>
</html>
`

/** One level of the nested page's frames, served at `/nest/<level>`; the third holds a button. */
export function nestPage(level: number): string {
  const inside = level < 3 ? `<iframe title="Level ${level + 1}" src="/nest/${level + 1}" width="${460 - level * 40}" height="${220 - level * 40}"></iframe>` : `<button type="button" onclick="fetch('/clicked/deep', { method: 'POST' })">Deep button</button>`
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Level ${level}</title><link rel="icon" href="data:,"></head>
<body style="margin: 4px">${inside}</body>
</html>
`
}

/** The frame with a role of its own on the nested page, served at `/widget`. */
export const widgetPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Widget</title><link rel="icon" href="data:,"></head>
<body><button type="button" onclick="fetch('/clicked/widget', { method: 'POST' })">Widget button</button></body>
</html>
`

/**
 * Password fields inside the labels that name them, served at `/wrapped`: one masked as browsers mask it, and one whose
 * page shows what it holds, with -webkit-text-security set to none.
 */
export const wrappedPasswordPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Wrapped</title><link rel="icon" href="data:,"></head>
<body>
<form onsubmit="event.preventDefault()">
<label>Password <input type="password" autocomplete="off"></label>
<label>Code <input type="password" autocomplete="off" style="-webkit-text-security: none"></label>
</form>
</body>
</html>
`

/**
 * What the first look never ran on a browser, served at `/odds`: a frame held by an object element, a button with a long
 * name, a button inside a closed shadow root, which posts `/clicked/closed`, and a disclosure whose summary has no role
 * `getByRole` takes.
 */
export const oddsPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Odds</title><link rel="icon" href="data:,"></head>
<body>
<object data="/inner" type="text/html" title="Embedded page" width="300" height="80"></object>
<button type="button" aria-label="${'Long name '.repeat(150)}">Long</button>
<secret-panel></secret-panel>
<details><summary>More details</summary><p>The details shown once opened</p></details>
<script>
customElements.define('secret-panel', class extends HTMLElement {
  constructor() {
    super()
    const root = this.attachShadow({ mode: 'closed' })
    root.innerHTML = '<button type="button">Closed button</button>'
    root.querySelector('button').addEventListener('click', () => fetch('/clicked/closed', { method: 'POST' }))
  }
})
</script>
</body>
</html>
`

/** The document the odds page's object element holds, served at `/inner`. */
export const innerPage: string = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Inner</title><link rel="icon" href="data:,"></head>
<body><button type="button">Inside the object</button></body>
</html>
`
