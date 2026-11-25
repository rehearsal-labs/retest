import { api, money, showCount, showNotice } from './shop.js'
import { renderCart } from './cart-view.js'

const form = document.querySelector('[data-payment]')
const summary = document.querySelector('[data-summary]')
const shownTotal = summary.querySelector('[data-cart-total]')
const payTotal = document.querySelector('[data-pay-total]')
const payButton = document.querySelector('[data-pay]')

const cart = await api('GET', '/cart')
renderCart(summary, cart, { editable: false })
payTotal.textContent = money(cart.total)
showCount(cart.count)
payButton.disabled = cart.count === 0

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const fields = new FormData(form)
  payButton.disabled = true
  payButton.textContent = 'Paying…'
  try {
    const order = await api('POST', '/orders', {
      name: fields.get('name'),
      card: fields.get('card'),
      terms: fields.get('terms') === 'on',
      total: shownTotal.dataset.amount,
    })
    location.assign(`/orders/${order.id}`)
  } catch (error) {
    console.error('Payment failed:', error.message)
    showNotice('alert', 'Card declined')
    payButton.disabled = false
    payButton.textContent = 'Pay now'
  }
})
