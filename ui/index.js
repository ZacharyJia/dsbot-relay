// The plugin's page in the standalone DS Bot app: a section under Settings, and its icon in
// the list. The app loads this module only while Settings is open (package.json: dsBot.ui).
import { call } from './api.js'
import { createRelayIcon } from './icon.js'
import { currentLanguage, words } from './i18n.js'
import { createRelaySettings } from './page.js'
import { CSS } from './styles.js'

export const SECTION_ID = 'dsbot-relay'

/** The back end, as the page uses it: the plugin's route, asked by endpoint name. */
export const api = {
  status: () => call('status'),
  connect: (payload) => call('connect', payload),
  disconnect: () => call('disconnect'),
  directory: (payload) => call('directory', payload),
  removeInstance: (payload) => call('removeInstance', payload),
}

/**
 * What the app calls with its `ctx` for UI plugins. `react` is the only service used: the
 * page needs nothing else of the app, so it is asked for nothing else.
 */
export function apply(ctx) {
  const React = ctx.get('react')
  if (!React) throw new Error('dsbot-relay: the app gives its UI plugins no React service')
  ctx.style(CSS)
  // After the app's own sections, before the archived sessions.
  ctx.slot({ name: 'settings.section', id: SECTION_ID, priority: 35, meta: { label: () => words(currentLanguage()).label } },
    createRelaySettings({ React, api }))
  ctx.slot({ name: 'settings.section.icon', id: SECTION_ID }, createRelayIcon(React))
}
