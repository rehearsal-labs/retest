// A small lamp shop for Retest's own checks. Each sign-in starts a new session with an empty cart.
// The cart answers a save after 600 ms, and it gets the total wrong for more than one item.
// Start: SHOP_PORT=4411 SHOP_PASSWORD=... node shop.js. It prints its pid once it listens.
import { createServer } from 'node:http';

const port = Number(process.env.SHOP_PORT);
const password = process.env.SHOP_PASSWORD;
if (!port || !password) {
  process.stderr.write('The shop needs SHOP_PORT and SHOP_PASSWORD.\n');
  process.exit(1);
}

const products = [
  { id: 'desk', name: 'Desk lamp', price: 47 },
  { id: 'floor', name: 'Floor lamp', price: 120 },
  { id: 'bulb', name: 'Bulb', price: 6 },
];
const carts = new Map();
const total = (cart) => (cart.length > 1 ? cart.at(-1).price * cart.length : cart.reduce((sum, item) => sum + item.price, 0));
const page = (title, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,"></head><body>${body}</body></html>`;
const body = async (request) => {
  let text = '';
  for await (const part of request) text += part;
  return text;
};

const signIn = page(
  'Sign in',
  `<h1>Sign in</h1><form method="post" action="/login">
<p><label>Username <input name="username"></label></p>
<p><label>Password <input name="password" type="password"></label></p>
<button type="submit">Sign in</button></form>`,
);
const shop = page(
  'Lamp shop',
  `<h1>Lamp shop</h1><p>Signed in as sam.</p>
<ul>${products.map((product) => `<li>${product.name}, $${product.price} <button data-product="${product.id}" aria-label="Add ${product.name} to cart">Add to cart</button></li>`).join('')}</ul>
<h2>Cart</h2><p>Items: <span data-testid="count">0</span></p><p>Total: <span data-testid="total">$0</span></p>
<script>
const show = (cart) => { document.querySelector('[data-testid=count]').textContent = cart.count; document.querySelector('[data-testid=total]').textContent = '$' + cart.total }
fetch('/api/cart').then((answer) => answer.json()).then(show)
for (const button of document.querySelectorAll('button[data-product]')) button.addEventListener('click', async () => {
  button.disabled = true
  const answer = await fetch('/api/cart', { method: 'POST', body: button.dataset.product })
  show(await answer.json()); button.disabled = false
})
</script>`,
);

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://shop');
  const send = (status, type, text, headers = {}) => {
    response.writeHead(status, { 'content-type': type, ...headers });
    response.end(text);
  };
  if (pathname === '/login' && request.method === 'GET') return send(200, 'text/html', signIn);
  if (pathname === '/login' && request.method === 'POST') {
    const form = new URLSearchParams(await body(request));
    if (form.get('username') !== 'sam' || form.get('password') !== password) return send(401, 'text/html', signIn);
    const session = crypto.randomUUID();
    carts.set(session, []);
    return send(302, 'text/plain', '', { location: '/shop', 'set-cookie': `session=${session}; Path=/; HttpOnly` });
  }
  const cart = carts.get(/session=([\w-]+)/.exec(request.headers.cookie ?? '')?.[1]);
  if (!cart) return send(302, 'text/plain', '', { location: '/login' });
  if (pathname === '/shop') return send(200, 'text/html', shop);
  if (pathname === '/api/cart') {
    if (request.method === 'POST') {
      const wanted = (await body(request)).trim();
      const product = products.find((item) => item.id === wanted);
      if (!product) return send(400, 'application/json', '{"error":"There is no such product."}');
      await new Promise((resolve) => setTimeout(resolve, 600));
      cart.push(product);
    }
    return send(200, 'application/json', JSON.stringify({ count: cart.length, total: total(cart) }));
  }
  send(404, 'text/plain', 'Not found');
});
server.listen(port, '127.0.0.1', () => process.stdout.write(`shop pid ${process.pid}\n`));
