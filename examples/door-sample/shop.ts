import { randomUUID } from 'node:crypto'

/** Prices and totals are whole cents. */
export type Product = { id: string; name: string; description: string; price: number }

export type CartLine = { productId: string; quantity: number }

export type OrderLine = { productId: string; name: string; price: number; quantity: number }

export type Order = { id: number; name: string; lines: OrderLine[]; total: number; cardEnding: string; status: 'paid'; placedAt: string }

/** What the checkout page sends to pay for the cart. */
export type Payment = { name: string; card: string; terms: boolean; total: string }

export type Answer = { status: number; body: unknown }

type Session = { cart: CartLine[]; orders: Order[] }

export const products: readonly Product[] = [
  { id: 'desk-lamp', name: 'Desk lamp', description: 'Steel, with a warm and even light.', price: 3200 },
  { id: 'lamp-shade', name: 'Lamp shade', description: 'Linen. Fits every lamp we sell.', price: 1400 },
  { id: 'bulb', name: 'Bulb', description: 'Warm white, 806 lumens.', price: 775 },
]

const declinedCard = '4000000000000002'

/** Every visitor's cart and orders, kept in memory and found by the visitor's cookie. */
export class Shop {
  readonly #sessions = new Map<string, Session>()
  #nextOrder = 1001

  /** The session named by `id`, or a new one with a new id. */
  open(id: string | undefined): string {
    if (id !== undefined && this.#sessions.has(id)) return id
    const created = randomUUID()
    this.#sessions.set(created, { cart: [], orders: [] })
    return created
  }

  cart(id: string): CartView {
    return cartView(this.#session(id).cart)
  }

  add(id: string, productId: string): Answer {
    const product = products.find((each) => each.id === productId)
    if (product === undefined) return { status: 404, body: { error: 'We do not sell that product.' } }
    const { cart } = this.#session(id)
    const line = cart.find((each) => each.productId === productId)
    if (line === undefined) cart.push({ productId, quantity: 1 })
    else line.quantity += 1
    return { status: 200, body: cartView(cart) }
  }

  setQuantity(id: string, productId: string, quantity: number): Answer {
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) return { status: 422, body: { error: 'Choose from 0 to 20.' } }
    const session = this.#session(id)
    const line = session.cart.find((each) => each.productId === productId)
    if (line === undefined) return { status: 404, body: { error: 'That product is not in your cart.' } }
    line.quantity = quantity
    session.cart = session.cart.filter((each) => each.quantity > 0)
    return { status: 200, body: cartView(session.cart) }
  }

  orders(id: string): Order[] {
    return [...this.#session(id).orders].reverse()
  }

  order(id: string, orderId: number): Order | undefined {
    return this.#session(id).orders.find((each) => each.id === orderId)
  }

  pay(id: string, payment: Payment): Answer {
    const session = this.#session(id)
    const cart = cartView(session.cart)
    if (cart.count === 0) return { status: 409, body: { error: 'Your cart is empty.' } }
    if (payment.name.trim() === '') return { status: 422, body: { error: 'Enter the name on the card.' } }
    if (payment.terms !== true) return { status: 422, body: { error: 'Accept the terms of sale.' } }
    if (parseAmount(payment.total) !== cart.total) return { status: 409, body: { error: 'The total changed. Check your cart and pay again.' } }
    const digits = payment.card.replace(/\s+/g, '')
    if (!/^\d{16}$/.test(digits) || !passesLuhn(digits)) return { status: 422, body: { error: 'Check the card number.' } }
    if (digits === declinedCard) return { status: 402, body: { error: 'Card declined' } }
    const order: Order = {
      id: this.#nextOrder++,
      name: payment.name.trim(),
      lines: cart.lines.map(({ productId, name, price, quantity }) => ({ productId, name, price, quantity })),
      total: cart.total,
      cardEnding: digits.slice(-4),
      status: 'paid',
      placedAt: new Date().toISOString(),
    }
    session.orders.push(order)
    session.cart = []
    return { status: 201, body: order }
  }

  #session(id: string): Session {
    const session = this.#sessions.get(id)
    if (session === undefined) throw new Error(`No session ${id}`)
    return session
  }
}

export type CartView = {
  lines: { productId: string; name: string; price: number; quantity: number; total: number }[]
  count: number
  total: number
}

function cartView(cart: readonly CartLine[]): CartView {
  const lines = cart.flatMap(({ productId, quantity }) => {
    const product = products.find((each) => each.id === productId)
    return product === undefined ? [] : [{ productId, name: product.name, price: product.price, quantity, total: product.price * quantity }]
  })
  return {
    lines,
    count: lines.reduce((sum, line) => sum + line.quantity, 0),
    total: lines.reduce((sum, line) => sum + line.total, 0),
  }
}

/** An amount as the page shows it, such as "47.50", in cents. */
function parseAmount(text: string): number {
  const [whole = '', fraction = ''] = text.trim().split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2))
}

function passesLuhn(digits: string): boolean {
  let sum = 0
  for (const [index, character] of [...digits].reverse().entries()) {
    const digit = Number(character)
    const doubled = index % 2 === 1 ? digit * 2 : digit
    sum += doubled > 9 ? doubled - 9 : doubled
  }
  return sum % 10 === 0
}
