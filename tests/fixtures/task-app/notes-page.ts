import type { Route } from './route.ts'
import { text } from 'node:stream/consumers'
import { htmlPage } from './html.ts'
import { HTML_TYPE, JSON_TYPE, respondWith } from './route.ts'

// A notes page that shows a note the moment Add is pressed, before the server answers, and keeps it there when the
// save fails: what a test checks right after the press is on the page whether or not the save arrived. The status
// says what the server answered. Notes are kept by list, in the address the save posts to, for the server's life.
const NOTES_SCRIPT = `
const list = document.getElementById('list')
const note = document.getElementById('note')
const add = document.getElementById('add')
const status = document.getElementById('status')
const notes = document.getElementById('notes')
const listName = () => list.value || 'inbox'
const show = (text) => {
  const item = document.createElement('li')
  item.textContent = text
  notes.append(item)
}
list.addEventListener('input', () => { add.textContent = 'Add to ' + listName() })
fetch('/notes/api/inbox').then((response) => response.json()).then((saved) => saved.forEach(show))
add.addEventListener('click', async () => {
  const text = note.value
  note.value = ''
  show(text)
  status.textContent = 'Saving'
  const response = await fetch('/notes/api/' + encodeURIComponent(listName()), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).catch(() => undefined)
  status.textContent = response !== undefined && response.ok ? 'Saved ' + text : 'Could not save'
})
`

export const NOTES_PAGE: string = htmlPage(
  'Notes',
  `<p>Write a note and add it to a list.</p>
<label>List <input id="list" autocomplete="off"></label>
<label>Note <input id="note" autocomplete="off"></label>
<button type="button" id="add">Add to inbox</button>
<p role="status" id="status"></p>
<ul aria-label="Notes" id="notes"></ul>`,
  NOTES_SCRIPT,
)

// A page of tools whose two icon buttons have no name, for `retest score`.
const icon = '<svg width="16" height="16"></svg>'
const TOOLS_PAGE = htmlPage('Tools', `<button type="button" class="icon undo">${icon}</button><button type="button" class="icon redo">${icon}</button><button type="button">Help</button>`)

/** The routes of the notes page, whose notes each test app keeps for itself. A list is the last part of the address. */
export function notesRoutes(): Route[] {
  const lists = new Map<string, string[]>()
  const listOf = (url: string | undefined): string => decodeURIComponent(new URL(url ?? '/', 'http://127.0.0.1').pathname.split('/').at(-1) ?? '')
  return [
    ['GET /notes', (_request, response) => respondWith(response, 200, HTML_TYPE, NOTES_PAGE)],
    ['GET /notes/tools', (_request, response) => respondWith(response, 200, HTML_TYPE, TOOLS_PAGE)],
    ['GET /notes/api/*', (request, response) => respondWith(response, 200, JSON_TYPE, JSON.stringify(lists.get(listOf(request.url)) ?? []))],
    [
      'POST /notes/api/*',
      async (request, response) => {
        const sent: unknown = JSON.parse(await text(request))
        if (typeof sent !== 'object' || sent === null || !('text' in sent) || typeof sent.text !== 'string') return respondWith(response, 400, JSON_TYPE, '{"error":"Send a JSON object with a string text."}')
        const list = listOf(request.url)
        lists.set(list, [...(lists.get(list) ?? []), sent.text])
        respondWith(response, 201, JSON_TYPE, '{"saved":true}')
      },
    ],
  ]
}
