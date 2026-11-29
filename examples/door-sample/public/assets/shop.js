// What every page of the shop shares: the server's JSON, prices, the cart count in the header, the notice at the top
// of the page and the cookie banner.

export async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${data.error ?? response.statusText}`)
  return data
}

export function money(cents) {
  return `$${(cents / 100).toFixed(2)}`
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
}

export function showCount(count) {
  document.querySelector('[data-cart-count]').textContent = String(count)
}

/** Shows one message at the top of the page: `alert` for a problem, `status` for good news. */
export function showNotice(kind, text) {
  let notice = document.querySelector('[data-testid="notice"]')
  if (notice === null) {
    notice = document.createElement('p')
    notice.dataset.testid = 'notice'
    document.querySelector('main').prepend(notice)
  }
  notice.className = `notice notice-${kind}`
  notice.setAttribute('role', kind)
  notice.textContent = text
}

function offerCookies() {
  if (document.cookie.split('; ').some((pair) => pair.startsWith('cookie_choice='))) return
  const banner = document.createElement('section')
  banner.id = 'cookie-banner'
  banner.className = 'cookies'
  banner.setAttribute('aria-label', 'Cookies')
  banner.innerHTML = `
    <p class="cookies-text">We use cookies to keep your cart. With your yes, we also count visits to make the shop better.</p>
    <div class="cookies-choices">
      <button type="button" class="cookies-choice" data-choice="necessary">Only necessary cookies</button>
      <button type="button" class="cookies-choice" data-choice="all">Accept all cookies</button>
    </div>`
  banner.addEventListener('click', (event) => {
    const choice = event.target.closest('[data-choice]')?.dataset.choice
    if (choice === undefined) return
    document.cookie = `cookie_choice=${choice}; path=/; max-age=31536000; samesite=lax`
    banner.remove()
  })
  document.body.append(banner)
}

offerCookies()
const cart = await api('GET', '/cart')
showCount(cart.count)
