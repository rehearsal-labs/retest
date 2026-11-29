import { api, escapeHtml, money, showCount } from './shop.js'

const list = document.querySelector('[data-products]')
const products = await api('GET', '/products')

list.innerHTML = products
  .map((product) => {
    const name = escapeHtml(product.name)
    return `
      <li class="product">
        <h2>${name}</h2>
        <p>${escapeHtml(product.description)}</p>
        <p class="price">${money(product.price)}</p>
        <button type="button" data-add="${product.id}">Add <span class="visually-hidden">${name} </span>to cart</button>
      </li>`
  })
  .join('')

list.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-add]')
  if (button === null) return
  button.disabled = true
  try {
    const cart = await api('POST', '/cart/items', { productId: button.dataset.add })
    showCount(cart.count)
  } finally {
    button.disabled = false
  }
})
