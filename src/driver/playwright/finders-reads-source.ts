// Lane D6 (C-069): the look engine's part for a read's facts (finders-reads.ts says what each does and why). It imports
// nothing, so the look engine (finders-engine.ts) can take it in before any other module of the driver loads. It runs in
// the engine's scope after lane D2's part (finders-states.ts), whose `retarget` it uses, so a field is found from its
// label as every look finds it.

/**
 * The engine's memory of password fields (R1, D143), taken in before lane D2's part and this file's, which both read it.
 * A field is a password field when its type is `password` now, or was at any look of this document, or it took the place
 * of one: a "show password" button that turns a field to text, or swaps it for a new text field as Vue's `v-if`,
 * Svelte's `{#if}` and Angular's `@if` do, does not make its value any less a password. Each look notes every password
 * field of its document and of every open shadow root in it as it starts (`notePasswordFields`), and every element it
 * reads; the driver has every other frame of the page do the same before each look (finders.ts). A field takes on a
 * password field's part when it shares its name, its id, its label, its `aria-label` or its placeholder, or when it sits
 * at the place of one that left the document, the same field of the same parent: in doubt, Retest withholds. Only a
 * field's type makes it a password field to begin with, as lane D7 measured.
 */
export const passwordFieldsSource: string = String.raw`
  const passwordFields = new WeakSet()
  // Each password field noted, with its place, until it leaves the document; then its place is one a new field inherits.
  const notedFields = []
  const passwordNames = new Set()
  const leftPlaces = new Set()
  const nodeIds = new WeakMap()
  let nodeCount = 0
  const nodeIdOf = (node) => {
    let id = nodeIds.get(node)
    if (id === undefined) {
      nodeCount += 1
      id = nodeCount
      nodeIds.set(node, id)
    }
    return id
  }
  const isFieldElement = (element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
  const plainText = (text) => (text === null || text === undefined ? '' : String(text).replace(/\s+/g, ' ').trim().toLowerCase())
  // What a field that takes a password field's place would share with it.
  const fieldNamesOf = (field) => {
    const names = []
    const name = field.getAttribute('name')
    if (name) names.push('name:' + name)
    if (field.id) names.push('id:' + field.id)
    const label = field.labels && field.labels.length > 0 ? plainText(field.labels[0].textContent) : ''
    if (label) names.push('label:' + label)
    const aria = plainText(field.getAttribute('aria-label'))
    if (aria) names.push('label:' + aria)
    const placeholder = plainText(field.getAttribute('placeholder'))
    if (placeholder) names.push('placeholder:' + placeholder)
    return names
  }
  // Which field of which parent it is.
  const placeOf = (field) => {
    const parent = field.parentNode
    if (parent === null) return undefined
    return 'place:' + nodeIdOf(parent) + ':' + Array.prototype.filter.call(parent.children, isFieldElement).indexOf(field)
  }
  const notePassword = (field) => {
    if (passwordFields.has(field)) return
    passwordFields.add(field)
    for (const name of fieldNamesOf(field)) passwordNames.add(name)
    notedFields.push({ field: new WeakRef(field), place: placeOf(field) })
  }
  const isPasswordField = (element) => {
    if (!isFieldElement(element)) return false
    if (element instanceof HTMLInputElement && element.type === 'password') {
      notePassword(element)
      return true
    }
    if (passwordFields.has(element)) return true
    if (passwordNames.size === 0 && leftPlaces.size === 0) return false
    const place = placeOf(element)
    if (!fieldNamesOf(element).some((name) => passwordNames.has(name)) && !(place !== undefined && leftPlaces.has(place))) return false
    passwordFields.add(element)
    return true
  }
  // The password fields that left the document give their places to whatever field comes next; then the document's
  // password fields, and those of every open shadow root inside it, however deep, are noted. A closed shadow root is out
  // of reach of this world, as it is of every locator, so nothing Retest reads ever comes from inside one.
  const notePasswordFields = () => {
    for (let index = notedFields.length - 1; index >= 0; index -= 1) {
      const noted = notedFields[index]
      const field = noted.field.deref()
      if (field !== undefined && field.isConnected) continue
      if (noted.place !== undefined) leftPlaces.add(noted.place)
      notedFields.splice(index, 1)
    }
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
  // A field whose text holds what was typed into it: an editable element, or a textarea, whose text node a framework keeps
  // equal to its value, as React does.
  const holdsTypedText = (field) => field.isConnected && (field.isContentEditable || field instanceof HTMLTextAreaElement)
  // A field Retest typed a secret into holds it as text, in the element and in every element around it.
  const holdsSecretText = (element) => {
    for (const field of secretFields) if (holdsTypedText(field) && (field === element || element.contains(field))) return true
    return false
  }
  // Whether an element is inside a field Retest typed a secret into whose text holds it.
  const insideSecretText = (element) => {
    for (const field of secretFields) if (holdsTypedText(field) && field !== element && field.contains(element)) return true
    return false
  }
  const anySecretText = () => {
    for (const field of secretFields) if (holdsTypedText(field)) return true
    return false
  }
  // R1 (D143): what a password field, or a field Retest typed a secret into, gives of what was typed, beside its value
  // and its text: the attributes whose purpose is its value (value, which React keeps in step, aria-valuetext and
  // aria-valuenow), always; and any other attribute, a data- one among them, class attribute, style property or id
  // that holds its value as it now is, letters and digits compared in any case (D190). Each is withheld, and one that
  // holds the value says so (holdsFieldValue), so no record holds a secret in a form the page made of it.
  const mirroredAttribute = (name) => {
    const lower = name.toLowerCase()
    return lower === 'value' || lower === 'aria-valuetext' || lower === 'aria-valuenow'
  }
  const lettersAndDigits = (text) => String(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const typedTextOf = (field) => (typeof field.value === 'string' ? field.value : field.textContent || '')
  const holdsTypedValue = (text, field) => {
    const typed = lettersAndDigits(typedTextOf(field))
    return typeof text === 'string' && typed.length >= 4 && lettersAndDigits(text).includes(typed)
  }
  const typedFieldOf = (element) => (isPasswordField(element) ? 'password' : secretFields.has(element) ? 'secret' : undefined)
  const withholdTyped = (facts, wanted, element) => {
    const why = typedFieldOf(element)
    if (why === undefined) return facts
    if (typeof wanted.attribute === 'string' && typeof facts.attribute === 'string') {
      if (mirroredAttribute(wanted.attribute)) {
        delete facts.attribute
        facts.withheld = why
      } else if (holdsTypedValue(facts.attribute, element)) {
        delete facts.attribute
        facts.withheld = why
        facts.holdsFieldValue = true
      }
    }
    for (const fact of ['css', 'id']) {
      if (fact in facts && holdsTypedValue(facts[fact], element)) {
        delete facts[fact]
        facts.withheld = why
        facts.holdsFieldValue = true
      }
    }
    return facts
  }
  const classesWithheldOf = (found) => {
    for (const element of found) {
      const why = typedFieldOf(element)
      if (why !== undefined && holdsTypedValue(element.classList.toString(), element)) return why
    }
    return undefined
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
    if ((wanted.textContent || wanted.innerText) && (holdsSecretText(element) || insideSecretText(element))) facts.withheld = 'secret'
    else {
      if (wanted.textContent) facts.textContent = element.textContent === null ? '' : element.textContent
      if (wanted.innerText) facts.innerText = element instanceof HTMLElement ? element.innerText : null
    }
    return facts
  }
  // A match that is not an HTML element has no innerText, as the read of one match says (innerText: null).
  const matchText = (element, inner) => (inner ? element.innerText : element.textContent === null ? '' : element.textContent)
  const unfitInner = (found, inner) => inner && found.some((element) => !(element instanceof HTMLElement))
  const textsOf = (found, inner) => (found.some((element) => holdsSecretText(element) || insideSecretText(element)) ? { withheld: 'secret' } : unfitInner(found, inner) ? { innerText: null } : { texts: found.map((element) => matchText(element, inner)) })
`

