// Pages for a look at the whole page. Each button posts to its own path when it is clicked, so a test can tell from the
// server which element took the click. The sign-in page has a heading, an email field, a password field, a button and a
// link, each labelled the way an app labels them. The checkout page holds a frame of its own site, a frame of another
// site, which the test serves on a second server addressed as localhost so Chrome runs it in a process of its own, and a
// custom element whose open shadow root holds a button. The hidden page hides a region three ways a person cannot see
// or reach: aria-hidden, display: none and inert. The long page holds more nodes than a look lists.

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
