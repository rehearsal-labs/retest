import assert from 'node:assert/strict'

const name = String.raw`[A-Za-z_][\w.-]*`
const reference = String.raw`&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);`
const tag = new RegExp(String.raw`^<(/?)(${name})((?:\s+${name}="(?:[^<&"]|${reference})*")*)\s*(/?)>$`, 'u')
const attributeName = new RegExp(String.raw`(${name})="`, 'gu')
const references = new RegExp(reference, 'gu')
// The characters XML 1.0 allows in no document: most control characters, a lone surrogate, U+FFFE and U+FFFF.
const forbidden = /[\0-\x08\v\f\x0E-\x1F\uD800-\uDFFF￾￿]/u

/**
 * Fails unless the text is a well-formed XML 1.0 document made of elements, attributes and text, which is all a JUnit
 * report holds. It needs no tool on the machine, so the same check runs on every system the tests run on.
 */
export function assertWellFormedXml(xml: string): void {
  assert.doesNotMatch(xml, forbidden, 'the document holds a character XML 1.0 does not allow')
  const open: string[] = []
  let roots = 0
  const pieces = xml.replace(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n/, '').split(/(<[^<>]*>)/)
  for (const [index, piece] of pieces.entries()) {
    if (index % 2 === 0) {
      assert.doesNotMatch(piece.replace(references, ''), /[<&]/, `text holds a bare < or &: ${piece}`)
      if (open.length === 0) assert.equal(piece.trim(), '', `text outside the root element: ${piece}`)
      continue
    }
    const [, closing, element, attributes = '', selfClosing] = tag.exec(piece) ?? assert.fail(`not a tag: ${piece}`)
    if (closing) {
      assert.equal(`${attributes}${selfClosing}`, '', `a closing tag holds more than its name: ${piece}`)
      assert.equal(open.pop(), element, `${piece} closes an element that is not the open one`)
      continue
    }
    const names = Array.from(attributes.matchAll(attributeName), (match) => match[1])
    assert.equal(new Set(names).size, names.length, `an attribute is named twice: ${piece}`)
    if (open.length === 0) roots += 1
    if (!selfClosing) open.push(element ?? '')
  }
  assert.deepEqual(open, [], 'an element is never closed')
  assert.equal(roots, 1, 'the document needs exactly one root element')
}
