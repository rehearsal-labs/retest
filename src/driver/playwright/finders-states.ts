// Ported from Playwright 1.65.1's injected script, `packages/injected/src/roleUtils.ts`, `domUtils.ts` and
// `injectedScript.ts` (https://github.com/microsoft/playwright): `getAriaRole`, `getAriaDisabled`, `getReadonly`,
// `retarget` and the `expect` of each matcher.
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). See NOTICE.

// Lane D2: what a check reads of the one element a look found, written into the look engine (finders-engine.ts), so it
// runs in Playwright's own world in the same task as the rest of the look. Nothing here calls a function the page's own
// scripts can replace: Playwright's world has its own `Element.prototype`, `getComputedStyle` and `document`.
//
// The rules are Playwright 1.65.1's own, copied from its injected script (roleUtils.ts, domUtils.ts and
// injectedScript.ts: `getAriaRole`, `getAriaDisabled`, `getReadonly`, `retarget` and the `expect` of each matcher), so a
// matcher with Playwright's name reads the element as Playwright's does:
//
// - `valueOf`: `toHaveValue` follows a `<label>` to its control, as Playwright's `to.have.value` does (C-046): an element
//   that is not a field, a button, a link or a checkable control, and is inside a label with a control, reads that
//   control. Only `<input>`, `<textarea>` and `<select>` have a value.
// - `checkedOf`: checked as Playwright's `elementState('checked')` reads it: the element, or the button, checkbox or radio
//   around it, or the control its label names, is a checkbox or radio `<input>`, read by its own state, or has a role
//   that takes `aria-checked` (a checkbox, a switch, a radio, an option, a tree item and their menu kinds, implicit
//   roles included), read as checked only when `aria-checked` is true, so mixed is not checked. Any other element has
//   no checked state: null.
// - `enabledOf`: disabled as Playwright's `elementState('disabled')` reads it (C-047): the element, or the button,
//   checkbox or radio around it, or the control its label names, is a native control that is disabled, on its own, in
//   a disabled `<optgroup>` or in a disabled `<fieldset>` outside its legend; or its role is one that takes
//   `aria-disabled` and the nearest `aria-disabled` on it or an ancestor, a shadow root's host included, says true.
// - `editableOf`: as `elementState('editable')`: 'disabled' as `enabledOf` reads it, else 'read-only' for an `<input>`,
//   `<textarea>` or `<select>` with `readonly` or an element whose role takes `aria-readonly` with
//   `aria-readonly="true"`, else 'editable' for those and for editable content. Any other element cannot be edited or
//   read only: null, as Playwright refuses it.
// - `emptyOf`: an `<input>` or `<textarea>` with no value, or any other element whose text is only spaces, its open
//   shadow root's text included, as `toHaveText` reads it (`textOf` in finders-engine.ts). Playwright reads
//   `textContent`, which leaves a shadow root out, so an element that shows text from one would read as empty.
// - `focusedOf`: the active element of its document or shadow root, in a document that has the focus.
// - `imageOf`: for `toBeLoaded`, an `<img>`, or the `<img>` of a `<picture>`, by this world's own `complete`,
//   `naturalWidth`, `naturalHeight`, `currentSrc` and `loading` getters and its box; a page that redefines them on its
//   own world's prototype, or on the element there, changes nothing read here. Any other element is named, with whether
//   it shows a CSS background image.
// - `inViewOf` and `frameViewOf`: for `toBeInViewport`, the element's box and the part of it its own document shows, cut
//   by every element whose overflow it is inside of and that clips it, then by the document's viewport; and, for each
//   frame on a look's path, the part of the frame its parent shows. Retest's own process puts the parts together, up to
//   the top page's viewport, as an IntersectionObserver with no root gives Playwright (finders-viewport.ts).
export const checkStatesSource: string = String.raw`
  const tagOf = (element) => {
    const name = element.tagName
    if (typeof name === 'string') return name.toUpperCase()
    return element instanceof HTMLFormElement ? 'FORM' : ''
  }
  const parentOrHost = (element) => {
    if (element.parentElement) return element.parentElement
    const parent = element.parentNode
    return parent && parent.nodeType === 11 && parent.host ? parent.host : null
  }
  const shadowHostOf = (element) => {
    let top = element
    while (top.parentElement) top = top.parentElement
    return parentOrHost(top)
  }
  const closestCrossShadow = (element, css) => {
    for (let current = element; current; current = shadowHostOf(current)) {
      const found = current.closest(css)
      if (found) return found
    }
    return null
  }
  const rootOf = (element) => {
    let node = element
    while (node.parentNode) node = node.parentNode
    return node.nodeType === 11 || node.nodeType === 9 ? node : null
  }
  const idRefs = (element, ref) => {
    if (!ref) return []
    const root = rootOf(element)
    if (!root) return []
    const found = []
    for (const id of ref.split(/[ \t\n\f\r]+/).filter((each) => !!each)) {
      let first = null
      try { first = root.querySelector('#' + CSS.escape(id)) } catch { first = null }
      if (first && !found.includes(first)) found.push(first)
    }
    return found
  }
  const globalAria = [
    ['aria-atomic'], ['aria-busy'], ['aria-controls'], ['aria-current'], ['aria-describedby'], ['aria-details'], ['aria-dropeffect'],
    ['aria-flowto'], ['aria-grabbed'], ['aria-hidden'], ['aria-keyshortcuts'],
    ['aria-label', ['caption', 'code', 'deletion', 'emphasis', 'generic', 'insertion', 'paragraph', 'presentation', 'strong', 'subscript', 'superscript']],
    ['aria-labelledby', ['caption', 'code', 'deletion', 'emphasis', 'generic', 'insertion', 'paragraph', 'presentation', 'strong', 'subscript', 'superscript']],
    ['aria-live'], ['aria-owns'], ['aria-relevant'], ['aria-roledescription', ['generic']],
  ]
  const hasGlobalAria = (element, role) => globalAria.some(([name, prohibited]) => !(prohibited && prohibited.includes(role || '')) && element.hasAttribute(name))
  const hasTabIndex = (element) => !Number.isNaN(Number(String(element.getAttribute('tabindex'))))
  const disabledFieldSet = (element) => {
    const fieldSet = element.closest('FIELDSET[DISABLED]')
    if (!fieldSet) return false
    const legend = fieldSet.querySelector(':scope > LEGEND')
    return !legend || !legend.contains(element)
  }
  const nativelyDisabled = (element) => {
    const tag = tagOf(element)
    if (!['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP'].includes(tag)) return false
    return element.hasAttribute('disabled') || (tag === 'OPTION' && !!element.closest('OPTGROUP[DISABLED]')) || disabledFieldSet(element)
  }
  const nativelyFocusable = (element) => {
    const tag = tagOf(element)
    if (['BUTTON', 'DETAILS', 'SELECT', 'TEXTAREA'].includes(tag)) return true
    if (tag === 'A' || tag === 'AREA') return element.hasAttribute('href')
    if (tag === 'INPUT') return !element.hidden
    return false
  }
  const focusable = (element) => !nativelyDisabled(element) && (nativelyFocusable(element) || hasTabIndex(element))
  const preventsLandmark = 'article:not([role]), aside:not([role]), main:not([role]), nav:not([role]), section:not([role]), [role=article], [role=complementary], [role=main], [role=navigation], [role=region]'
  const named = (element) => element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby')
  const inputRoles = { button: 'button', checkbox: 'checkbox', image: 'button', number: 'spinbutton', radio: 'radio', range: 'slider', reset: 'button', submit: 'button' }
  const headerCell = (element) => !!element && tagOf(element) === 'TH'
  const filledDataCell = (element) => !!element && tagOf(element) === 'TD' && !!((element.textContent || '').trim() || element.children.length > 0)
  const headingRole = () => 'heading'
  const implicitRoles = {
    A: (element) => (element.hasAttribute('href') ? 'link' : null),
    AREA: (element) => (element.hasAttribute('href') ? 'link' : null),
    ARTICLE: () => 'article', ASIDE: () => 'complementary', BLOCKQUOTE: () => 'blockquote', BUTTON: () => 'button', CAPTION: () => 'caption',
    CODE: () => 'code', DATALIST: () => 'listbox', DD: () => 'definition', DEL: () => 'deletion', DETAILS: () => 'group', DFN: () => 'term',
    DIALOG: () => 'dialog', DT: () => 'term', EM: () => 'emphasis', FIELDSET: () => 'group', FIGURE: () => 'figure',
    FOOTER: (element) => (closestCrossShadow(element, preventsLandmark) ? null : 'contentinfo'),
    FORM: (element) => (named(element) ? 'form' : null),
    H1: headingRole, H2: headingRole, H3: headingRole, H4: headingRole, H5: headingRole, H6: headingRole,
    HEADER: (element) => (closestCrossShadow(element, preventsLandmark) ? null : 'banner'),
    HR: () => 'separator', HTML: () => 'document',
    IMG: (element) => (element.getAttribute('alt') === '' && !element.getAttribute('title') && !hasGlobalAria(element) && !hasTabIndex(element) ? 'presentation' : 'img'),
    INPUT: (element) => {
      const type = element.type.toLowerCase()
      if (['email', 'search', 'tel', 'text', 'url', ''].includes(type)) {
        const list = idRefs(element, element.getAttribute('list'))[0]
        if (list && tagOf(list) === 'DATALIST') return 'combobox'
        return type === 'search' ? 'searchbox' : 'textbox'
      }
      if (type === 'hidden') return null
      if (type === 'file') return 'button'
      return inputRoles[type] || 'textbox'
    },
    INS: () => 'insertion', LI: () => 'listitem', MAIN: () => 'main', MARK: () => 'mark', MATH: () => 'math', MENU: () => 'list',
    METER: () => 'meter', NAV: () => 'navigation', OL: () => 'list', OPTGROUP: () => 'group', OPTION: () => 'option', OUTPUT: () => 'status',
    P: () => 'paragraph', PROGRESS: () => 'progressbar', SEARCH: () => 'search',
    SECTION: (element) => (named(element) ? 'region' : null),
    SELECT: (element) => (element.multiple || element.size > 1 ? 'listbox' : 'combobox'),
    STRONG: () => 'strong', SUB: () => 'subscript', SUP: () => 'superscript', SVG: () => 'img', TABLE: () => 'table', TBODY: () => 'rowgroup',
    TD: (element) => {
      const table = closestCrossShadow(element, 'table')
      const role = table ? explicitRole(table) : ''
      return role === 'grid' || role === 'treegrid' ? 'gridcell' : 'cell'
    },
    TEXTAREA: () => 'textbox', TFOOT: () => 'rowgroup',
    TH: (element) => {
      const scope = element.getAttribute('scope')
      if (scope === 'col' || scope === 'colgroup') return 'columnheader'
      if (scope === 'row' || scope === 'rowgroup') return 'rowheader'
      const next = element.nextElementSibling
      const previous = element.previousElementSibling
      const row = element.parentElement && tagOf(element.parentElement) === 'TR' ? element.parentElement : undefined
      if (!next && !previous) {
        if (row) {
          const table = closestCrossShadow(row, 'table')
          if (table && table.rows.length <= 1) return null
        }
        return 'columnheader'
      }
      if (headerCell(next) && headerCell(previous)) return 'columnheader'
      if (filledDataCell(next) || filledDataCell(previous)) return 'rowheader'
      return 'columnheader'
    },
    THEAD: () => 'rowgroup', TIME: () => 'time', TR: () => 'row', UL: () => 'list',
  }
  const inheritsPresentation = { DD: ['DL', 'DIV'], DIV: ['DL'], DT: ['DL', 'DIV'], LI: ['OL', 'UL'], TBODY: ['TABLE'], TD: ['TR'], TFOOT: ['TABLE'], TH: ['TR'], THEAD: ['TABLE'], TR: ['THEAD', 'TBODY', 'TFOOT', 'TABLE'] }
  const validRoles = [
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox', 'code', 'columnheader',
    'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure',
    'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main',
    'mark', 'marquee', 'math', 'meter', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none', 'note',
    'option', 'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
    'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table',
    'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
  ]
  const explicitRole = (element) => (element.getAttribute('role') || '').toLowerCase().split(' ').map((role) => role.trim()).find((role) => validRoles.includes(role)) || null
  const presentationConflict = (element, role) => hasGlobalAria(element, role) || focusable(element)
  const implicitRole = (element) => {
    const read = implicitRoles[tagOf(element)]
    const role = (read && read(element)) || ''
    if (!role) return null
    for (let current = element; current; ) {
      const parent = parentOrHost(current)
      const parents = inheritsPresentation[tagOf(current)]
      if (!parents || !parent || !parents.includes(tagOf(parent))) break
      const parentRole = explicitRole(parent)
      if ((parentRole === 'none' || parentRole === 'presentation') && !presentationConflict(parent, parentRole)) return parentRole
      current = parent
    }
    return role
  }
  const roleOf = (element) => {
    const explicit = explicitRole(element)
    if (!explicit) return implicitRole(element)
    if (explicit === 'none' || explicit === 'presentation') {
      const implicit = implicitRole(element)
      if (presentationConflict(element, implicit)) return implicit
    }
    return explicit
  }
  const ariaDisabledRoles = [
    'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar', 'separator', 'tab', 'checkbox',
    'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup',
    'row', 'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem',
  ]
  const ariaDisabledInChain = (element) => {
    for (let current = element; current; current = parentOrHost(current)) {
      const value = (current.getAttribute('aria-disabled') || '').toLowerCase()
      if (value === 'true') return true
      if (value === 'false') return false
    }
    return false
  }
  const ariaDisabled = (element) => nativelyDisabled(element) || (ariaDisabledRoles.includes(roleOf(element) || '') && ariaDisabledInChain(element))
  const readonlyRoles = ['checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox', 'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid']
  const readonlyOf = (element) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tagOf(element))) return element.hasAttribute('readonly')
    if (readonlyRoles.includes(roleOf(element) || '')) return (element.getAttribute('aria-readonly') || '').toLowerCase() === 'true'
    if (element.isContentEditable) return false
    return null
  }
  // Playwright's retarget with 'follow-label': the button, checkbox or radio an element is inside, then the control the
  // label around it names.
  const retarget = (element) => {
    let target = element
    if (!target.matches('input, textarea, select') && !target.isContentEditable) target = target.closest('button, [role=button], [role=checkbox], [role=radio]') || target
    if (!target.matches('a, input, textarea, button, select, option, optgroup, [role=link], [role=button], [role=checkbox], [role=radio]') && !target.isContentEditable) {
      const label = target.closest('label')
      if (label && label.control) target = label.control
    }
    return target
  }
  const valueOf = (element) => {
    const target = retarget(element)
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagOf(target)) ? target.value : null
  }
  const checkedRoles = ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']
  const checkedOf = (element) => {
    const target = retarget(element)
    if (tagOf(target) === 'INPUT' && ['checkbox', 'radio'].includes(target.type)) return target.checked
    if (checkedRoles.includes(roleOf(target) || '')) return (target.getAttribute('aria-checked') || '').toLowerCase() === 'true'
    return null
  }
  const enabledOf = (element) => !ariaDisabled(retarget(element))
  const editableOf = (element) => {
    const target = retarget(element)
    const readonly = readonlyOf(target)
    if (readonly === null) return null
    if (ariaDisabled(target)) return 'disabled'
    return readonly ? 'read-only' : 'editable'
  }
  const emptyOf = (element) => (['INPUT', 'TEXTAREA'].includes(tagOf(element)) ? !element.value : !textOf(element).trim())
  const focusedOf = (element) => {
    const root = element.getRootNode()
    return root.activeElement === element && !!element.ownerDocument && element.ownerDocument.hasFocus()
  }
  // What lets an element be the box a fixed or an absolute descendant is placed in, besides a position.
  const holdsPlaced = (style) =>
    style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none' || (style.backdropFilter && style.backdropFilter !== 'none') ||
    /paint|layout|strict|content/.test(style.contain || '') || /transform|perspective|filter/.test(style.willChange || '')
  // The part of a box its own document shows: cut by every element whose overflow it is inside of and that clips it,
  // which elements hold it decided by the position of the element the box is of, then by the document's viewport. The
  // edges cross for a box none of which is shown.
  const shownPartOf = (element, box) => {
    let { left, top, right, bottom } = box
    let placed = getComputedStyle(element).position
    for (let current = parentOrHost(element); current; current = parentOrHost(current)) {
      const style = getComputedStyle(current)
      const holds = placed === 'fixed' ? holdsPlaced(style) : placed === 'absolute' ? style.position !== 'static' || holdsPlaced(style) : true
      if (!holds) continue
      placed = style.position
      if (current === document.documentElement || current === document.body) continue
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const outer = current.getBoundingClientRect()
      const innerLeft = outer.left + current.clientLeft
      const innerTop = outer.top + current.clientTop
      if (style.overflowX !== 'visible') {
        left = Math.max(left, innerLeft)
        right = Math.min(right, innerLeft + current.clientWidth)
      }
      if (style.overflowY !== 'visible') {
        top = Math.max(top, innerTop)
        bottom = Math.min(bottom, innerTop + current.clientHeight)
      }
    }
    const root = document.documentElement
    const standards = document.compatMode !== 'BackCompat'
    const width = standards ? root.clientWidth : innerWidth
    const height = standards ? root.clientHeight : innerHeight
    return { left: Math.max(left, 0), top: Math.max(top, 0), right: Math.min(right, width), bottom: Math.min(bottom, height) }
  }
  // For toBeInViewport: the element's box and the part of it its document shows, or null for an element laid out nowhere.
  const inViewOf = (element) => {
    if (element.getClientRects().length === 0) return null
    const rect = element.getBoundingClientRect()
    const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    return { box, shown: shownPartOf(element, box) }
  }
  // For toBeInViewport inside a frame: where the frame's document starts in this document's viewport, the corner of the
  // frame's content box, and the part of that content box this document shows.
  const frameViewOf = (element) => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    const padding = (side) => parseFloat(style.getPropertyValue('padding-' + side)) || 0
    const x = rect.left + element.clientLeft + padding('left')
    const y = rect.top + element.clientTop + padding('top')
    const content = { left: x, top: y, right: x + element.clientWidth - padding('left') - padding('right'), bottom: y + element.clientHeight - padding('top') - padding('bottom') }
    return { x, y, shown: shownPartOf(element, content) }
  }
  const attributeOf = (element, name) => {
    // R1 (D143): a password field, now or at any earlier look (passwordFieldsSource in finders-reads-source.ts).
    if (isPasswordField(element) && name.toLowerCase() === 'value') return { withheld: 'password' }
    return { attribute: element.getAttribute(name) }
  }
  // How the one match's picture stands, read through this world's own image getters, which no script of the page reaches.
  const imageOf = (element) => {
    const target = tagOf(element) === 'PICTURE' ? element.querySelector('img') || element : element
    if (target instanceof HTMLImageElement) {
      const box = target.getBoundingClientRect()
      const root = document.documentElement
      const standards = document.compatMode !== 'BackCompat'
      const width = standards ? root.clientWidth : innerWidth
      const height = standards ? root.clientHeight : innerHeight
      return {
        kind: 'image', complete: target.complete, naturalWidth: target.naturalWidth, naturalHeight: target.naturalHeight,
        asked: target.currentSrc !== '', lazy: target.loading === 'lazy',
        offscreen: box.bottom <= 0 || box.right <= 0 || box.top >= height || box.left >= width, width: box.width, height: box.height,
      }
    }
    const what = target instanceof HTMLInputElement && target.type === 'image' ? 'input-image' : target instanceof SVGImageElement ? 'svg-image' : 'element'
    return { kind: 'other', what, tag: target.localName, background: getComputedStyle(target).backgroundImage !== 'none' }
  }
  // The facts a check asked for, of the one match, read now.
  const factsOf = (element, wanted) => {
    const facts = {}
    if (wanted.editable) facts.editable = editableOf(element)
    if (wanted.empty) facts.empty = emptyOf(element)
    if (wanted.focused) facts.focused = focusedOf(element)
    if (typeof wanted.attribute === 'string') Object.assign(facts, attributeOf(element, wanted.attribute))
    if (typeof wanted.css === 'string') facts.css = getComputedStyle(element).getPropertyValue(wanted.css)
    if (wanted.id) facts.id = element.id
    if (wanted.image) facts.image = imageOf(element)
    return facts
  }
`
