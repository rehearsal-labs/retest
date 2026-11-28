import type { CdpSession } from './cdp/session.ts'
import type { Dispatch } from './dispatch.ts'
import type { Deadline } from '../protocol/deadline.ts'
import type { Key } from '../protocol/keys.ts'
import { keyStroke } from './keys.ts'

/** A point in the viewport, in CSS pixels. */
export type Point = { x: number; y: number }

/**
 * Moves the mouse to the point, then presses and releases the left button there, `clicks` times. The move is input
 * too: it can set off hover handlers. Each press carries its count, which Chrome gives the page as the click's
 * `detail`, so a second press at the same point is the second click of a double click, and the page hears `click`,
 * `click`, then `dblclick`. Once the command stops, no further press goes.
 */
export async function clickAt(session: CdpSession, point: Point, deadline: Deadline, dispatch: Dispatch, clicks: 1 | 2 = 1): Promise<void> {
  await dispatch.send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, deadline)
  for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
    const press = { ...point, button: 'left', clickCount }
    await dispatch.send(session, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...press, buttons: 1 }, deadline)
    await dispatch.send(session, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...press, buttons: 0 }, deadline)
  }
}

/** Touches the point and lifts the finger there, which a page that emulates a touch screen reads as a tap. */
export async function tapAt(session: CdpSession, point: Point, deadline: Deadline, dispatch: Dispatch): Promise<void> {
  await dispatch.send(session, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }, deadline)
  await dispatch.send(session, 'Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, deadline)
}

/** Replaces the selection in the focused field with `value`, as typing or pressing Delete would. */
export async function replaceSelection(session: CdpSession, value: string, deadline: Deadline, dispatch: Dispatch): Promise<void> {
  if (value !== '') {
    await dispatch.send(session, 'Input.insertText', { text: value }, deadline)
    return
  }
  await pressKey(session, { kind: 'named', name: 'Delete', held: [] }, deadline, dispatch)
}

/**
 * Presses and releases a key, which goes to whatever holds the keyboard focus: the modifiers it is pressed with go
 * down first and come up last. `at`, in seconds since the epoch, stamps the events a millisecond apart, so the page
 * reads them as typed together however long each took to send, as a select's type-ahead needs.
 */
export async function pressKey(session: CdpSession, key: Key, deadline: Deadline, dispatch: Dispatch, at?: number): Promise<void> {
  const { held, down, up, released } = keyStroke(key)
  for (const [index, event] of [...held, down, up, ...released].entries()) {
    const stamped = at === undefined ? event : { ...event, timestamp: at + index / 1000 }
    await dispatch.send(session, 'Input.dispatchKeyEvent', stamped, deadline)
  }
}

/** Moves the mouse to the point, as a person's hand on the mouse does before anything else. */
export async function moveTo(session: CdpSession, point: Point, deadline: Deadline, dispatch: Dispatch): Promise<void> {
  await dispatch.send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, deadline)
}

/**
 * Turns the mouse wheel once at the point, by `delta` in the units the browser reads it in (`WheelUnits`). The browser
 * scrolls whatever scrolls under the point, as it does for a person's wheel, and on a touch screen too.
 */
export async function wheelAt(session: CdpSession, point: Point, delta: Point, deadline: Deadline, dispatch: Dispatch): Promise<void> {
  await dispatch.send(session, 'Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: delta.x, deltaY: delta.y }, deadline)
}
