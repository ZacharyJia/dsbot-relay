// The entry DSH loads. The work is a native DS Bot plugin, registered with DS Bot's own desk
// so that it gets the team's lifecycle: mounted when this host may run for the team, and
// unmounted when it may not.
import { createRelayPlugin } from './src/plugin.js'

export const name = 'dsbot-relay'
// DS Bot's registration desk for native plugins. Without DS Bot there is no team to publish.
export const inject = ['dsBotPlugins']

export function apply(ctx, config = {}) {
  const unregister = ctx.dsBotPlugins.registerPlugin(createRelayPlugin(ctx.dsBotPlugins.defineBotPlugin, { config }))
  ctx.effect(() => () => unregister(), 'dsbot-relay: native plugin')
}
