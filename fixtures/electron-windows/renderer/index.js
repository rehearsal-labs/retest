// The first window: it opens the notes window itself, asks the main process for the settings window, hears the notes
// window's message, sees it close, and shows the theme the main process holds.
const status = document.querySelector('[data-testid="status"]')
const theme = document.querySelector('[data-testid="theme"]')

document.querySelector('[data-testid="open-notes"]').addEventListener('click', () => {
  const notes = window.open('notes.html', 'notes', 'width=380,height=320')
  const watching = setInterval(() => {
    if (notes === null || !notes.closed) return
    clearInterval(watching)
    status.textContent = 'Notes closed'
  }, 50)
})

window.addEventListener('message', (event) => {
  const { data } = event
  if (typeof data === 'object' && data !== null && data.kind === 'note') status.textContent = `Note: ${String(data.text)}`
})

document.querySelector('[data-testid="open-settings"]').addEventListener('click', () => {
  void window.fixture.openSettings()
})

document.querySelector('[data-testid="open-settings-later"]').addEventListener('click', () => {
  void window.fixture.openSettingsLater()
})

// One click, two windows: the main process makes the settings window first, then this document opens a notes window, or
// the main process makes a help window. Each click closes the notes window of the click before.
let lastNotes = null
document.querySelector('[data-testid="open-settings-and-notes"]').addEventListener('click', async () => {
  lastNotes?.close()
  await window.fixture.openSettingsSlowly()
  lastNotes = window.open('notes.html', '_blank', 'width=380,height=320')
})

document.querySelector('[data-testid="open-settings-and-help"]').addEventListener('click', () => {
  void window.fixture.openSettingsSlowlyWithHelp()
})

function show(value) {
  theme.textContent = `Theme: ${value}`
}

window.fixture.onThemeChanged(show)
void window.fixture.theme().then(show)
