// A page for the finders of phase D (lane D1): getByRole's states and description, alt text and titles, a list that
// XPath, filters, and(), or() and chained choices find in, copies of a control only one of which is shown, for
// filter({ visible }), and a frame for frameLocator(). Each element a finder should
// find carries text or an attribute of its own, so a check can tell which one it found. Near misses sit beside each
// match, a word in another case, a part of the text and the text with more around it, so a finder that matched a part or
// ignored case would count them too (R9).

const dot = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='

/** The finding page, served at `/finding`. Its frame is served at `/finding-frame`. */
export const FINDING_PAGE: string = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Finding</title>
<link rel="icon" href="data:,">
<style>
body { font: 16px/1.5 system-ui, sans-serif; margin: 40px; }
section { margin-bottom: 24px; }
img { width: 8px; height: 8px; }
</style>
</head>
<body>
<main>
<h1>Finding</h1>

<section aria-label="States">
<h2>Level two</h2>
<h3>Level three</h3>
<label><input type="checkbox" checked> Remember me</label>
<label><input type="checkbox"> Newsletter</label>
<button aria-pressed="true">Bold</button>
<button aria-pressed="false">Italic</button>
<button aria-expanded="true">Menu</button>
<button aria-expanded="false">More</button>
<button disabled>Send</button>
<button>Send</button>
<div role="tablist"><div role="tab" aria-selected="true">One</div><div role="tab" aria-selected="false">Two</div></div>
<button hidden>Hidden action</button>
<button aria-describedby="pay-hint">Pay</button>
<p id="pay-hint">Charges your card</p>
<button aria-describedby="refund-hint">Refund</button>
<p id="refund-hint">Charges your card again</p>
</section>

<section aria-label="Pictures">
<img alt="Company logo" src="${dot}">
<img alt="  Company
    logo  " src="${dot}">
<img alt="Company logo mark" src="${dot}">
<img alt="company logo" src="${dot}">
<span title="Close panel">×</span>
<span title="Close panel now">⨯</span>
<span title="close panel">x</span>
</section>

<ul aria-label="Groceries">
<li>Milk</li>
<li>Not milk</li>
<li>milk</li>
<li>  Oat
    milk  </li>
<li><span>Bread</span> <button onclick="this.closest('li').remove()">Remove</button></li>
<li><span>Eggs</span> <del>Gone</del></li>
</ul>

<section aria-label="Joining">
<button title="Subscribe" onclick="said.textContent = 'Joined'">Join</button>
<button onclick="said.textContent = 'Subscribed'">Subscribe</button>
<p>Nothing to accept</p>
<p role="status" id="said">Nothing said</p>
</section>

<section aria-label="Saving">
<p>Not saved</p>
<ul aria-label="Saves"><li>Not saved</li></ul>
</section>

<ul aria-label="Quotes">
<li>Ada's task Done</li>
<li>Say "hi" Done</li>
<li>Run &#96;make&#96; Done</li>
<li>Pipe a &gt;&gt; b Done</li>
</ul>

<section aria-label="Copies">
<button data-testid="copy-save" style="display: none" onclick="said.textContent = 'Saved from the hidden copy'">Save on a phone</button>
<button data-testid="copy-save" onclick="said.textContent = 'Saved'">Save</button>
<span data-testid="copy-note" style="visibility: hidden">Hidden note</span>
<span data-testid="copy-note">Shown note</span>
<div style="display: none"><span data-testid="copy-note">Note in a closed panel</span></div>
</section>

<iframe title="Card" src="/finding-frame" width="320" height="120"></iframe>
</main>
</body>
</html>
`

/** The document of the finding page's frame. */
export const FINDING_FRAME: string = String.raw`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Card</title><link rel="icon" href="data:,"></head>
<body>
<button>Pay now</button>
<p>Total $42.00</p>
</body>
</html>
`

/**
 * A page for C-004 and C-005, served at `/test-ids`: test ids in `data-test`, the attribute its project's config names,
 * beside one in `data-testid` and near misses in another case and as a part, and a submit button found by its value.
 */
export const TEST_ID_PAGE: string = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Test ids</title>
<link rel="icon" href="data:,">
</head>
<body>
<main>
<button data-test="save" onclick="said.textContent = 'Saved'">Save</button>
<button data-testid="save">Save by data-testid</button>
<button data-test="Save">Save in capitals</button>
<ul>
<li data-test="task-1">Write notes</li>
<li data-test="task-2">Send notes</li>
<li data-test="TASK-3">Read notes</li>
<li data-test="subtask-4">Check notes</li>
</ul>
<p data-test='say "hi"'>Hello</p>
<form onsubmit="return false"><input type="submit" value="Send form"></form>
<p role="status" id="said">Nothing said</p>
</main>
</body>
</html>`
