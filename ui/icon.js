// The page's icon in the settings list: two instances and the relay between them, drawn
// with the colour it inherits (the app's accent while the page is open).
export function createRelayIcon({ createElement: h }) {
  const line = { stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', fill: 'none' }
  return function RelayIcon({ size = 16 } = {}) {
    return h('svg', {
      width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false',
    },
    // The relay, in the middle.
    h('circle', { ...line, cx: 8, cy: 8, r: 2 }),
    // An instance on either side, each joined to the relay.
    h('circle', { ...line, cx: 2.8, cy: 3.2, r: 1.5 }),
    h('circle', { ...line, cx: 13.2, cy: 12.8, r: 1.5 }),
    h('path', { ...line, d: 'M3.8 4.3 6.6 6.6M9.4 9.4l2.8 2.3' }))
  }
}
