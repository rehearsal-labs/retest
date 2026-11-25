import { api, escapeHtml, money, showNotice } from './shop.js'

const container = document.querySelector('[data-order]')
const id = location.pathname.split('/').pop()

function lineRow(line) {
  return `
        <tr>
          <th scope="row">${escapeHtml(line.name)}</th>
          <td>${line.quantity}</td>
          <td>${money(line.price * line.quantity)}</td>
        </tr>`
}

try {
  const order = await api('GET', `/orders/${id}`)
  showNotice('status', `Order #${order.id} is paid.`)
  container.innerHTML = `
    <h1>Order placed</h1>
    <p>Thank you, ${escapeHtml(order.name)}. We send your order within two working days.</p>
    <table>
      <thead>
        <tr><th scope="col">Product</th><th scope="col">Quantity</th><th scope="col">Total</th></tr>
      </thead>
      <tbody>
        ${order.lines.map(lineRow).join('')}
      </tbody>
    </table>
    <p class="paid" data-testid="order-total">Paid ${money(order.total)}</p>
    <p>Card ending ${escapeHtml(order.cardEnding)}</p>
    <p><a href="/orders">All your orders</a></p>`
} catch (error) {
  console.error('Could not load the order:', error.message)
  container.innerHTML = '<h1>Order not found</h1><p>We could not find this order.</p>'
}
