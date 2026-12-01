// Lane D6 (C-069): the look engine's part for a read's facts (finders-reads.ts says what each does and why). It imports
// nothing, so the look engine (finders-engine.ts) can take it in before any other module of the driver loads. It runs in
// the engine's scope after lane D2's part (finders-states.ts), whose `retarget` it uses, so a field is found from its
// label as every look finds it.

/**
 * The engine's memory of password fields (R1, D143), taken in before lane D2's part and this file's, which both read it.
 * A field is a password field when its type is `password` now, or was at any look of this document: a "show password"
 * button that turns it to text does not make its value any less a password. Each look notes every password field of its
 * document as it starts (`notePasswordFields`), and every element it reads, so a field one look saw as a password field
 * stays one for every later look, open shadow roots included. Only the field's type counts, as lane D7 measured.
 */
export const passwordFieldsSource: string = String.raw`
  const passwordFields = new WeakSet()
  const isPasswordField = (element) => {
    if (!(element instanceof HTMLInputElement)) return false
    if (element.type === 'password') passwordFields.add(element)
    return passwordFields.has(element)
  }
  // The document's password fields, and those of every open shadow root inside it, however deep, so a field a web
  // component's own button turns to text is noted while it is still a password field. A closed shadow root is out of
  // reach of this world, as it is of every locator, so nothing Retest reads ever comes from inside one.
  const notePasswordFields = () => {
    const roots = [document]
    for (let index = 0; index < roots.length; index += 1) {
      const root = roots[index]
      for (const field of root.querySelectorAll('input[type=password i]')) isPasswordField(field)
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) roots.push(element.shadowRoot)
    }
  }
`

/** The engine's source for a read's facts. It holds no value a test or a page gives; only the engine's request does. */
export const readFactsSource: string = String.raw`
  const secretFields = new Set()
  const isValueField = (element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
  // An editable element Retest typed a secret into holds it as text, in the element and in every element around it.
  const holdsSecretText = (element) => {
    for (const field of secretFields) if (field.isConnected && field.isContentEditable && (field === element || element.contains(field))) return true
    return false
  }
  // Why every look keeps the value of the field it read, through a label too, out of everything Retest writes (R1): a
  // password field's, and a field's Retest typed a secret into. The value is still read, for Retest's own judging.
  const valueWithheldOf = (element) => {
    const field = retarget(element)
    if (isPasswordField(field)) return 'password'
    return secretFields.has(field) ? 'secret' : undefined
  }
  const readFactsOf = (element, wanted) => {
    const facts = {}
    if (wanted.inputValue) {
      const field = retarget(element)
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

