// Everything the settings page says, in the two languages the page is written for. Which one
// is used follows the app: it keeps the active locale on the document's `lang`.

const zh = {
  label: '中继服务器',
  loading: '读取中…',
  connection: {
    title: '连接',
    hint: '通过一个公网中继服务器与其他实例互通；本机不需要开放端口',
  },
  state: {
    online: '已连接',
    connecting: '连接中…',
    offline: '连不上中继服务器',
    unauthorized: '被中继服务器拒绝',
    paused: '已暂停',
    stopped: '未连接',
    idle: '未连接',
    disabled: '已关闭',
    unconfigured: '未配置',
  },
  registeredAs: '以“{name}”注册',
  relay: '中继服务器',
  instanceId: '实例 ID',
  othersLabel: '其他实例',
  others: '{instances} 个实例 · {bots} 个远端 Bot',
  listSeparator: '、',
  remoteBots: '远端 Bot',
  disconnect: '断开并注销',
  disconnectHint: '注销后，其他实例将看不到你的 Bot。',
  form: {
    address: '中继服务器地址',
    addressHint: '例如 https://relay.example.com',
    addressPlaceholder: 'https://relay.example.com',
    token: 'Admin Token',
    tokenPlaceholder: '中继服务器的 Admin Token',
    tokenHint: '只用于这一次注册，不会保存；之后在下方删除实例时会要求再次输入',
    tokenHintOptional: '可以不填：这个实例已在该中继服务器注册过。填了也只用于这一次注册，不会保存。',
    name: '实例名称',
    namePlaceholder: '留空则用“{name}”',
    nameOptional: '留空则用默认名称',
    nameHint: '其他实例在目录里看到的名字',
    note: '注册后，本实例会自己生成长期 token 并保存在数据目录。收消息靠主动长轮询，不需要公网地址或开放端口。',
    connect: '连接中继服务器',
    connecting: '连接中…',
    clear: '清除中继服务器配置',
  },
  insecure: '这个中继服务器用的是 http，实例 token 和所有消息都会明文传输。',
  switchedOff: '中继服务器插件已被关闭（环境变量 DSBOT_RELAY_DISABLED=1，或插件配置里的 enabled: false）。去掉之后才会连接。',
  readOnly: '这个窗口只能查看团队，不能操作。请回到可以操作的 DS Bot 窗口里设置中继服务器。',
  // Why something did not work, by the code the back end sends with its refusal.
  why: {
    'admin-token-required': '这个实例还没在该中继服务器注册过，需要填写一次 Admin Token。',
    'admin-token-rejected': '中继服务器拒绝了 Admin Token。',
    'instance-taken': '中继服务器上的实例 ID 已被占用。可以在下方删除那个实例后重试，或者换一个实例 ID。',
    'no-relay': '这个地址上没有中继服务器。',
    refused: '中继服务器拒绝了注册。',
    'register-loop': '中继服务器接受了注册，却没有记住这个实例。稍后再试。',
    'token-unknown': '中继服务器不再认识这个实例，需要重新注册：再填一次 Admin Token。',
    unreachable: '连不上中继服务器，请检查地址和网络。',
    timeout: '中继服务器没有回应。',
    'relay-error': '中继服务器返回了错误。',
    paused: '这个窗口只能查看团队，消息留给可以操作的窗口。',
    'no-route': '这个窗口里没有中继服务器设置：插件没有启用，或者这个窗口只能查看团队。',
    network: '连不上 DS Bot，请确认它还在运行。',
    forbidden: 'DS Bot 拒绝了这个请求。',
    'not-connected': '这个实例还没连上中继服务器。',
    'not-found': '中继服务器上没有这个实例。',
    failed: '操作没有完成，详情在 DS Bot 的诊断里。',
  },
  registry: {
    title: '中继服务器上的实例',
    hint: '清理不再使用的实例：连同它的 Bot 和未投递的消息一起移除，删除时需输入 Admin Token',
    refresh: '刷新列表',
    refreshing: '刷新中…',
    note: '删除实例时需要输入中继服务器的 Admin Token；它不会被保存。',
    empty: '中继服务器上还没有任何实例。',
    self: '本机',
    online: '在线',
    offline: '离线',
    bots: 'Bot：{names}',
    noBots: '没有 Bot',
    version: '版本 {version}',
    remove: '删除',
    removeSelf: '这就是本机：删除后，本机会从这个中继服务器下线。',
    confirm: '确认删除',
    cancel: '取消',
    tokenPlaceholder: '中继服务器的 Admin Token（不会保存）',
    removable: '删除后该实例可以随时重新注册。',
  },
}

const en = {
  label: 'Relay',
  loading: 'Loading…',
  connection: {
    title: 'Connection',
    hint: 'Reach the Bots of other instances through a relay. This machine needs no open port.',
  },
  state: {
    online: 'Connected',
    connecting: 'Connecting…',
    offline: 'Relay unreachable',
    unauthorized: 'Refused by the relay',
    paused: 'Paused',
    stopped: 'Not connected',
    idle: 'Not connected',
    disabled: 'Switched off',
    unconfigured: 'Not configured',
  },
  registeredAs: 'Registered as “{name}”',
  relay: 'Relay',
  instanceId: 'Instance ID',
  othersLabel: 'Other instances',
  others: '{instances} {instances, plural, one {instance} other {instances}} · {bots} remote {bots, plural, one {Bot} other {Bots}}',
  listSeparator: ', ',
  remoteBots: 'Remote Bots',
  disconnect: 'Disconnect and unregister',
  disconnectHint: 'After unregistering, other instances no longer see your Bots.',
  form: {
    address: 'Relay address',
    addressHint: 'For example https://relay.example.com',
    addressPlaceholder: 'https://relay.example.com',
    token: 'Admin token',
    tokenPlaceholder: "The relay's admin token",
    tokenHint: 'Used for this one registration and not saved; removing an instance below asks for it again',
    tokenHintOptional: 'Can be left empty: this instance is registered at that relay already. If given, it is used for this one registration and not saved.',
    name: 'Instance name',
    namePlaceholder: '"{name}" when left empty',
    nameOptional: 'The default name when left empty',
    nameHint: 'What other instances see in the directory',
    note: 'After registering, this instance makes a token of its own and keeps it in its data folder. Messages arrive by long polling, so no public address or open port is needed.',
    connect: 'Connect',
    connecting: 'Connecting…',
    clear: 'Clear relay settings',
  },
  insecure: 'This relay is on plain http: the instance token and every message travel unencrypted.',
  switchedOff: 'The relay plugin is switched off (DSBOT_RELAY_DISABLED=1, or enabled: false in its config). It connects once that is removed.',
  readOnly: 'This window only shows the team. Set up the relay in the DS Bot window that can act for it.',
  why: {
    'admin-token-required': 'This instance is not registered at that relay yet: its admin token is needed once.',
    'admin-token-rejected': 'The relay rejected the admin token.',
    'instance-taken': 'The relay already has that instance id. Remove it below and try again, or use another instance id.',
    'no-relay': 'There is no relay at that address.',
    refused: 'The relay refused the registration.',
    'register-loop': 'The relay took the registration but did not keep this instance. Try again later.',
    'token-unknown': 'The relay no longer knows this instance. Register again, with the admin token.',
    unreachable: 'The relay could not be reached. Check the address and the network.',
    timeout: 'The relay did not answer in time.',
    'relay-error': 'The relay answered with an error.',
    paused: 'This window only shows the team; its messages wait for the window that can act.',
    'no-route': 'The relay settings are not available here: the plugin is off, or this window only shows the team.',
    network: 'Could not reach DS Bot. Check that it is still running.',
    forbidden: 'DS Bot refused that request.',
    'not-connected': 'This instance is not connected to a relay.',
    'not-found': 'The relay has no such instance.',
    failed: 'It could not be done. DS Bot\'s diagnostics have the details.',
  },
  registry: {
    title: 'Instances on the relay',
    hint: 'Remove instances that are no longer used, with their Bots and undelivered messages. Removing one asks for the admin token.',
    refresh: 'Refresh list',
    refreshing: 'Refreshing…',
    note: "Removing an instance asks for the relay's admin token. It is not kept.",
    empty: 'There are no instances on the relay yet.',
    self: 'This machine',
    online: 'Online',
    offline: 'Offline',
    bots: 'Bots: {names}',
    noBots: 'No Bots',
    version: 'Version {version}',
    remove: 'Remove',
    removeSelf: 'This is this machine: removing it takes it off the relay.',
    confirm: 'Remove it',
    cancel: 'Cancel',
    tokenPlaceholder: "The relay's admin token (not kept)",
    removable: 'The instance can register again any time.',
  },
}

const STRINGS = { zh, en }

/** The language the page is written in: Chinese for the Chinese locales, English for everything else. */
export function languageOf(tag) {
  return typeof tag === 'string' && /^zh(?:-(?:cn|hans|sg))?$/i.test(tag.trim()) ? 'zh' : 'en'
}

/** What the app is showing right now, read from where it keeps it. */
export function currentLanguage(doc = globalThis?.document) {
  return languageOf(doc?.documentElement?.lang ?? '')
}

/** The page's words in one language, with `t(line, params)` to fill a line's `{name}` placeholders. */
export function words(lang) {
  return { ...(STRINGS[lang] ?? en), t: fill }
}

/**
 * `{name}` takes its value from `params`. `{name, plural, one {…} other {…}}` picks a form
 * by the number: as much of ICU as a dozen lines need, so no message library is loaded.
 */
function fill(line, params) {
  return line.replace(/\{(\w+)(?:,\s*plural,\s*one \{([^{}]*)\} other \{([^{}]*)\})?\}/g, (match, name, one, other) => {
    const value = params?.[name]
    if (one !== undefined) return Math.abs(Number(value)) === 1 ? one : other
    return value === undefined ? match : String(value)
  })
}
