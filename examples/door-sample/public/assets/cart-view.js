import { escapeHtml, money } from './shop.js'

// Draws the cart into `container`: a row for each product and the total under them. The cart page draws it with
// buttons to change each quantity, the checkout page without.
export function renderCart(container, cart, { editable }) {
  if (cart.lines.length === 0) {
    container.innerHTML = '<p>Your cart is empty.</p>'
    return
  }
  container.innerHTML = `
    <table class="cart">
      <thead>
        <tr><th scope="col">Product</th><th scope="col">Price</th><th scope="col">Quantity</th><th scope="col">Total</th></tr>
      </thead>
      <tbody>
        ${cart.lines.map((line) => row(line, editable)).join('')}
      </tbody>
    </table>
    <p class="total">Total <output data-cart-total data-testid="cart-total" data-amount="${(cart.total / 100).toFixed(2)}">${money(cart.total)}</output></p>`
}

function row(line, editable) {
  const name = escapeHtml(line.name)
  const quantity = editable
    ? `<span class="quantity">
        <button type="button" aria-label="One fewer ${name}" data-product="${line.productId}" data-quantity="${line.quantity - 1}">−</button>
        <span>${line.quantity}</span>
        <button type="button" aria-label="One more ${name}" data-product="${line.productId}" data-quantity="${line.quantity + 1}">+</button>
      </span>`
    : String(line.quantity)
  return `
        <tr>
          <th scope="row">${name}</th>
          <td>${money(line.price)}</td>
          <td>${quantity}</td>
          <td>${money(line.total)}</td>
        </tr>`
}
