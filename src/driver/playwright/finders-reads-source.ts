// C-069: the look engine's part for a read's facts (finders-reads.ts says what each does and why). It imports
// nothing, so the look engine (finders-engine.ts) can take it in before any other module of the driver loads. It runs in
// the engine's scope after finders-states.ts, whose `retarget` it uses, so a field is found from its
// label as every look finds it.

/** The engine's source for a read's facts. It holds no value a test or a page gives; only the engine's request does. */
export const readFactsSource: string = String.raw`
  const isValueField = (element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
  const readFactsOf = (element, wanted) => {
    const facts = {}
    if (wanted.inputValue) {
      const field = retarget(element)
      if (!isValueField(field)) facts.inputValue = null
      else facts.inputValue = field.value
    }
    if (wanted.textContent) facts.textContent = element.textContent === null ? '' : element.textContent
    if (wanted.innerText) facts.innerText = element instanceof HTMLElement ? element.innerText : null
    return facts
  }
  // A match that is not an HTML element has no innerText, as the read of one match says (innerText: null).
  const matchText = (element, inner) => (inner ? element.innerText : element.textContent === null ? '' : element.textContent)
  const unfitInner = (found, inner) => inner && found.some((element) => !(element instanceof HTMLElement))
  const textsOf = (found, inner) => (unfitInner(found, inner) ? { innerText: null } : { texts: found.map((element) => matchText(element, inner)) })
`

