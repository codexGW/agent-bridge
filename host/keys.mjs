// Key names as press_key takes them ("Enter", "Control+A", "a"), turned into
// what xdotool sends, or null for anything else.
//
// Names and modifiers are taken in any case, with the aliases agents use
// (xdotool's and Playwright's spellings), whitespace around a modifier
// ignored, "Control++" for the plus key and a newline for Enter. Refused: a
// modifier named twice, a control character as the key, and more than 60
// characters.
const KEY_NAMES = {
  Enter: 'Return',
  Tab: 'Tab',
  Escape: 'Escape',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  Space: 'space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  PageUp: 'Prior',
  PageDown: 'Next',
  Home: 'Home',
  End: 'End',
  Insert: 'Insert',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`])),
}
// Other spellings agents use, lower case.
const KEY_ALIASES = {
  return: 'Enter',
  esc: 'Escape',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  pgup: 'PageUp',
  pgdn: 'PageDown',
  del: 'Delete',
  ins: 'Insert',
}
const NAMES_LOWER = new Map(Object.keys(KEY_NAMES).map((k) => [k.toLowerCase(), k]))
// Modifiers, lower case, as xdotool names them.
const MODS = {
  alt: 'alt',
  option: 'alt',
  control: 'ctrl',
  ctrl: 'ctrl',
  meta: 'super',
  cmd: 'super',
  command: 'super',
  super: 'super',
  win: 'super',
  shift: 'shift',
}

// A key name in any case, or one of its aliases, as xdotool's name for it.
// Own entries only: "constructor" or "toString" are not key names.
function named(key) {
  const lower = key.toLowerCase()
  const name = NAMES_LOWER.get(lower) ?? (Object.hasOwn(KEY_ALIASES, lower) ? KEY_ALIASES[lower] : undefined)
  return name === undefined ? undefined : KEY_NAMES[name]
}

// "Control+Shift+A" -> "ctrl+shift+a" for xdotool, or null if it isn't a key press_key sends.
export function keysym(combo) {
  if (typeof combo !== 'string' || !combo || combo.length > 60) return null
  // "+" alone, or a trailing "+" as in "Control++", is the plus key.
  const parts =
    combo === '+' ? ['+'] : combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+')
  const key = parts.pop()
  const mods = []
  for (const p of parts) {
    const m = p.trim().toLowerCase()
    // A modifier named twice (also by two of its spellings) isn't a combination.
    if (!Object.hasOwn(MODS, m) || mods.includes(MODS[m])) return null
    mods.push(MODS[m])
  }
  let sym = named(key)
  if (!sym && key === '\n') sym = KEY_NAMES.Enter
  if (!sym && [...key].length === 1) {
    const cp = key.codePointAt(0)
    if (cp < 0x20 || cp === 0x7f) return null
    // xdotool takes letters and digits as they are; anything else by code point.
    sym = /^[A-Za-z0-9]$/.test(key)
      ? mods.length
        ? key.toLowerCase()
        : key
      : `U${cp.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return sym ? [...mods, sym].join('+') : null
}
