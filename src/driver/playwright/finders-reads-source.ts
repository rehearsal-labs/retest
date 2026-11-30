// Lane D6 (C-069): the look engine's part for a read's facts (finders-reads.ts says what each does and why). It imports
// nothing, so the look engine (finders-engine.ts) can take it in before any other module of the driver loads.

/** The engine's source for a read's facts. It holds no value a test or a page gives; only the engine's request does. */
export const readFactsSource: string = String.raw`
  const secretFields = new Set()
  const isPasswordField = (element) => element instanceof HTMLInputElement && element.type.toLowerCase() === 'password'
  const isValueField = (element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
  // The control a label names, as Playwright's inputValue() follows a label to its control.
  const throughLabel = (element) => {
    if (element.matches('a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]') || element.isContentEditable) return element
    const label = element.closest('label')
    return label !== null && label.control ? label.control : element
  }
  // An editable element Retest typed a secret into holds it as text, in the element and in every element around it.
  const holdsSecretText = (element) => {
    for (const field of secretFields) if (field.isConnected && field.isContentEditable && (field === element || element.contains(field))) return true
    return false
  }
  const readFactsOf = (element, wanted) => {
    const facts = {}
    if (wanted.inputValue) {
      const field = throughLabel(element)
      if (!isValueField(field)) facts.inputValue = null
      else if (isPasswordField(field)) facts.withheld = 'password'
      else if (secretFields.has(field)) facts.withheld = 'secret'
      else facts.inputValue = field.value
    }
    if (typeof wanted.attribute === 'string') {
      const fieldValue = wanted.attribute.toLowerCase() === 'value' && isValueField(element)
      if (fieldValue && isPasswordField(element)) facts.withheld = 'password'
      else if (fieldValue && secretFields.has(element)) facts.withheld = 'secret'
      else facts.attribute = element.getAttribute(wanted.attribute)
    }
    if ((wanted.textContent || wanted.innerText) && holdsSecretText(element)) facts.withheld = 'secret'
    else {
      if (wanted.textContent) facts.textContent = element.textContent === null ? '' : element.textContent
      if (wanted.innerText) facts.innerText = element instanceof HTMLElement ? element.innerText : null
    }
    return facts
  }
  const textsOf = (found) => (found.some(holdsSecretText) ? { withheld: 'secret' } : { texts: found.map((element) => (element.textContent === null ? '' : element.textContent)) })
`

/** The selector part that notes each element the selector before it kept as a field Retest typed a secret into. */
export const markPart = 'retest-look=m'

