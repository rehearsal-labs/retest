import { api, showCount } from './shop.js'
import { renderCart } from './cart-view.js'

const container = document.querySelector('[data-cart]')
const checkout = document.querySelector('[data-checkout]')

function show(cart) {
  renderCart(container, cart, { editable: true })
  showCount(cart.count)
  checkout.hidden = cart.count === 0
}

show(await api('GET', '/cart'))

container.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-quantity]')
  if (button === null) return
  button.disabled = true
  show(await api('PUT', `/cart/items/${button.dataset.product}`, { quantity: Number(button.dataset.quantity) }))
})
