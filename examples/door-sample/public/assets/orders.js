import { api, escapeHtml, money } from './shop.js'

const container = document.querySelector('[data-orders]')
const orders = await api('GET', '/orders')

function items(order) {
  return order.lines.map((line) => (line.quantity === 1 ? escapeHtml(line.name) : `${escapeHtml(line.name)} × ${line.quantity}`)).join(', ')
}

container.innerHTML =
  orders.length === 0
    ? '<p>You have no orders yet.</p>'
    : `
    <table class="orders">
      <thead>
        <tr><th scope="col">Order</th><th scope="col">Items</th><th scope="col">Total</th><th scope="col">Status</th></tr>
      </thead>
      <tbody>
        ${orders
          .map(
            (order) => `
        <tr>
          <td><a href="/orders/${order.id}">Order #${order.id}</a></td>
          <td>${items(order)}</td>
          <td>${money(order.total)}</td>
          <td>${order.status === 'paid' ? 'Paid' : escapeHtml(order.status)}</td>
        </tr>`,
          )
          .join('')}
      </tbody>
    </table>`
