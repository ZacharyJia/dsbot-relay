// The relay settings page, as the standalone DS Bot app shows it under Settings. It follows
// Botion's 设置 → 中继服务器: a connection card that says how things stand and takes the relay's
// address and admin token, and, once connected, the relay's roster for cleaning up instances.
//
// Only the hooks the app hands a UI plugin are used, and nothing is imported from the app:
// `React` and the back end's `api` are passed in, as index.js has them.
import { PageError } from './api.js'
import { currentLanguage, words } from './i18n.js'

/** How often the page asks how the connection stands while it is open. */
const POLL_MS = 3_000
/** After these the admin token is asked for again, whatever the identity says. */
const WANTS_TOKEN = ['admin-token-required', 'admin-token-rejected', 'token-unknown']
/** The refusals that mean this window has no back end to talk to. */
const NO_BACKEND = ['no-route', 'forbidden']

/**
 * `React` is the app's service for UI plugins; `api` has `status`, `connect`, `disconnect`,
 * `directory` and `removeInstance`, each answering or throwing a PageError.
 */
export function createRelaySettings({ React, api }) {
  const { createElement: h, Fragment, useState, useEffect, useRef } = React

  /** The connection's state, with the name the instance is registered under. */
  function StateLine({ t, state, name }) {
    return h('div', { className: 'dsbot-relay-state', role: 'status' },
      h('span', { className: 'dsbot-relay-dot', 'data-state': state }),
      h('span', null, t.state[state] ?? state),
      name ? h('span', { className: 'dsbot-relay-as' }, t.t(t.registeredAs, { name })) : null)
  }

  /** A titled card, laid out as the app's own settings cards are. */
  function Card({ title, hint, children }) {
    return h('div', { className: 'dsbot-relay-card' },
      h('div', { className: 'dsbot-relay-head' },
        h('h3', { className: 'dsbot-relay-title' }, title),
        h('p', { className: 'dsbot-relay-hint' }, hint)),
      h('div', { className: 'dsbot-relay-body' }, ...[].concat(children)))
  }

  /** Why something did not work: a line in the page's language, the back end's own line under it. */
  function Alert({ kind, line, detail }) {
    return h('p', { className: 'dsbot-relay-alert', 'data-kind': kind, role: 'alert' },
      h('span', null, line),
      detail !== undefined && detail !== line ? h('span', { className: 'dsbot-relay-detail' }, detail) : null)
  }

  /** What a refusal means, in the page's language. */
  const explain = (t, problem) => t.why[problem.code] ?? problem.message ?? problem.code

  /** The other instances' Bots, as last read from the relay. */
  function RemoteBots({ t, bots }) {
    if (bots.length === 0) return null
    return h('div', { className: 'dsbot-relay-sub' },
      h('div', { className: 'dsbot-relay-sub-title' }, t.remoteBots),
      h('ul', { className: 'dsbot-relay-list' }, bots.map(bot => h('li', { key: `${bot.instanceId}:${bot.botId}`, className: 'dsbot-relay-bot' },
        h('span', { className: 'dsbot-relay-dot dsbot-relay-dot--bot', 'data-online': String(bot.online === true) }),
        h('span', null, bot.name),
        bot.description ? h('span', { className: 'dsbot-relay-ellipsis dsbot-relay-dim' }, bot.description) : null,
        h('span', { className: 'dsbot-relay-push dsbot-relay-ellipsis dsbot-relay-dim' }, bot.instanceName)))))
  }

  /** The relay's address, the admin token and the instance's name. */
  function ConnectForm({ t, form, edit, connect, busy, cannot, disabled, needsToken, defaultName }) {
    const field = (id, label, control, hint) => h('div', { className: 'dsbot-relay-field' },
      h('label', { className: 'dsbot-relay-label', htmlFor: id }, label),
      control,
      hint ? h('span', { className: 'dsbot-relay-note' }, hint) : null)
    const plain = { className: 'dsbot-relay-input', autoComplete: 'off', spellCheck: false, disabled: cannot }
    return h('form', { className: 'dsbot-relay-sub', noValidate: true, onSubmit: (event) => void connect(event) },
      field('dsbot-relay-url', t.form.address,
        h('input', { ...plain, id: 'dsbot-relay-url', type: 'url', value: form.url, onChange: edit('url'), placeholder: t.form.addressPlaceholder }),
        t.form.addressHint),
      field('dsbot-relay-token', t.form.token,
        h('input', { ...plain, id: 'dsbot-relay-token', type: 'password', value: form.token, onChange: edit('token'), placeholder: t.form.tokenPlaceholder }),
        needsToken ? t.form.tokenHint : t.form.tokenHintOptional),
      field('dsbot-relay-name', t.form.name,
        h('input', {
          ...plain, id: 'dsbot-relay-name', type: 'text', value: form.name, onChange: edit('name'), maxLength: 60,
          placeholder: form.name === '' && defaultName ? t.t(t.form.namePlaceholder, { name: defaultName }) : t.form.nameOptional,
        }),
        t.form.nameHint),
      h('p', { className: 'dsbot-relay-note' }, t.form.note),
      h('div', { className: 'dsbot-relay-actions' },
        h('button', {
          type: 'submit', className: 'dsbot-relay-btn', 'data-kind': 'primary',
          disabled: cannot || disabled || !form.url.trim() || (needsToken && !form.token.trim()),
        }, busy === 'connect' ? t.form.connecting : t.form.connect)))
  }

  /** One instance of the relay's roster, with the removal that asks for the admin token. */
  function InstanceItem({ t, instance, self, confirming, adminToken, locked, trouble, onType, onAsk, onCancel, onRemove }) {
    return h('li', { className: 'dsbot-relay-instance', 'data-self': self ? 'true' : undefined },
      h('div', { className: 'dsbot-relay-row' },
        h('span', { className: 'dsbot-relay-dot dsbot-relay-dot--bot', 'data-online': String(instance.online === true) }),
        h('span', { className: 'dsbot-relay-name' }, instance.name),
        self ? h('span', { className: 'dsbot-relay-tag', 'data-tone': 'accent' }, t.registry.self) : null,
        h('span', { className: 'dsbot-relay-tag', 'data-tone': instance.online === true ? 'green' : undefined },
          instance.online ? t.registry.online : t.registry.offline),
        h('span', { className: 'dsbot-relay-push dsbot-relay-mono dsbot-relay-ellipsis dsbot-relay-dim', title: instance.id }, instance.id)),
      h('p', { className: 'dsbot-relay-note' },
        instance.bots.length > 0 ? t.t(t.registry.bots, { names: instance.bots.map(bot => bot.name).join(t.listSeparator) }) : t.registry.noBots,
        instance.version ? ` · ${t.t(t.registry.version, { version: instance.version })}` : null),
      confirming
        ? [
          // This is the instance the page is running on: saying so is the least it deserves before its removal.
          self ? h(Alert, { key: 'self', kind: 'warn', line: t.registry.removeSelf }) : null,
          h('div', { key: 'confirm', className: 'dsbot-relay-confirm' },
            h('input', {
              className: 'dsbot-relay-input', type: 'password', value: adminToken, onChange: onType, placeholder: t.registry.tokenPlaceholder,
              'aria-label': t.registry.tokenPlaceholder, autoComplete: 'off', spellCheck: false, autoFocus: true,
            }),
            trouble ? h(Alert, { kind: 'error', line: explain(t, trouble), detail: trouble.message }) : null,
            h('div', { className: 'dsbot-relay-actions' },
              h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'danger', disabled: locked || !adminToken.trim(), onClick: onRemove }, t.registry.confirm),
              h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'quiet', disabled: locked, onClick: onCancel }, t.registry.cancel))),
        ]
        : h('div', { className: 'dsbot-relay-actions' },
          h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'quiet', disabled: locked, onClick: onAsk }, t.registry.remove),
          h('span', { className: 'dsbot-relay-note' }, t.registry.removable)))
  }

  return function RelaySettings({ readOnly = false } = {}) {
    // The app keeps its locale on the document; the page follows it while it is open.
    const [lang, setLang] = useState(() => currentLanguage())
    useEffect(() => {
      const root = globalThis?.document?.documentElement
      if (!root || typeof globalThis.MutationObserver !== 'function') return undefined
      const observer = new globalThis.MutationObserver(() => setLang(currentLanguage()))
      observer.observe(root, { attributes: true, attributeFilter: ['lang'] })
      return () => observer.disconnect()
    }, [])
    const t = words(lang)

    const [status, setStatus] = useState(undefined)
    const [noBackend, setNoBackend] = useState(undefined)
    // What is under way: 'connect', 'disconnect', 'refresh' or 'remove'.
    const [busy, setBusy] = useState('')
    // The last request the back end refused.
    const [trouble, setTrouble] = useState(undefined)
    const [form, setForm] = useState({ url: '', token: '', name: '' })
    const [registry, setRegistry] = useState(undefined)
    const [confirming, setConfirming] = useState(undefined)
    // The admin token, typed per removal and never kept.
    const [adminToken, setAdminToken] = useState('')

    const refresh = async () => {
      try {
        setStatus(await api.status())
        setNoBackend(undefined)
      } catch (error) {
        if (error instanceof PageError && NO_BACKEND.includes(error.code)) setNoBackend(error.code)
      }
    }
    useEffect(() => {
      void refresh()
      const timer = setInterval(() => void refresh(), POLL_MS)
      return () => clearInterval(timer)
    }, [api])

    // The form is filled in once, from what the page itself holds: an address or a name that
    // came from the environment is left for the environment to keep supplying.
    const seeded = useRef(false)
    useEffect(() => {
      if (!status || seeded.current) return
      seeded.current = true
      setForm({ url: status.settings.url ?? status.url ?? '', token: '', name: status.settings.instanceName ?? '' })
    }, [status])

    const online = status?.state === 'online'
    // The relay's roster, as last read: once connected, and again on request.
    useEffect(() => {
      if (!online) {
        setRegistry(undefined)
        return undefined
      }
      let live = true
      api.directory().then((found) => { if (live) setRegistry(found) }, () => { if (live) setRegistry(undefined) })
      return () => { live = false }
    }, [api, online])

    const refused = (error) => setTrouble({ code: error.code, message: error.message })

    const edit = (field) => (event) => {
      const { value } = event.target
      setForm(current => ({ ...current, [field]: value }))
      // An address typed anew is a new attempt: what went wrong with the last one no longer describes it.
      if (field === 'url') setTrouble(undefined)
    }

    const connect = async (event) => {
      event?.preventDefault?.()
      if (busy) return
      setBusy('connect')
      setTrouble(undefined)
      let outcome
      try {
        outcome = await api.connect({ url: form.url.trim(), instanceName: form.name, adminToken: form.token.trim() || undefined })
        setStatus(outcome)
      } catch (error) {
        refused(error)
        // For a connection that did not come up, the status says how far it got.
        await refresh()
      } finally {
        // The token is not the page's to keep. An address the relay was never reached at spent
        // nothing, and stays with what was typed so that a typo can be fixed and tried again.
        if (outcome !== undefined && outcome.state !== 'offline') setForm(current => ({ ...current, token: '' }))
        setBusy('')
      }
    }

    const disconnect = async () => {
      setBusy('disconnect')
      setTrouble(undefined)
      try {
        setStatus(await api.disconnect())
        setRegistry(undefined)
        setConfirming(undefined)
        setAdminToken('')
      } catch (error) {
        refused(error)
      } finally {
        setBusy('')
      }
    }

    const loadRegistry = async () => {
      setBusy('refresh')
      try {
        setRegistry(await api.directory({ refresh: true }))
      } catch (error) {
        refused(error)
      } finally {
        setBusy('')
      }
    }

    const remove = async (id) => {
      setBusy('remove')
      setTrouble(undefined)
      try {
        await api.removeInstance({ id, adminToken: adminToken.trim() })
        setConfirming(undefined)
        setAdminToken('')
        setRegistry(await api.directory({ refresh: true }))
      } catch (error) {
        refused(error)
      } finally {
        setBusy('')
      }
    }

    if (noBackend) {
      return h('div', { className: 'dsbot-relay' }, h('p', { className: 'dsbot-relay-plain', role: 'alert' }, t.why[noBackend]))
    }
    if (!status) {
      return h('div', { className: 'dsbot-relay' }, h('p', { className: 'dsbot-relay-plain', role: 'status' }, t.loading))
    }

    const state = status.state ?? 'unconfigured'
    const locked = busy !== ''
    const held = readOnly || status.readOnly === true
    // What went wrong: the request the page just made, or else the connection's own account of itself.
    const problem = trouble ?? (online ? undefined : status.failure)
    const address = form.url.trim().replace(/\/+$/, '')
    // The token is asked for unless this instance is registered at that relay already, or one is configured.
    const needsToken = !status.adminTokenConfigured && !status.tokenConfigured
      && (status.registeredAt !== address || WANTS_TOKEN.includes(problem?.code))
    const facts = [
      [t.relay, status.url],
      [t.instanceId, status.instanceId ?? '—'],
      [t.othersLabel, t.t(t.others, { instances: status.remoteInstances, bots: (status.remoteBots ?? []).length })],
    ]

    const connection = h(Card, { title: t.connection.title, hint: t.connection.hint },
      h(StateLine, { t, state, name: online ? status.instanceName : undefined }),
      problem ? h(Alert, { kind: 'error', line: explain(t, problem), detail: problem.message }) : null,
      status.insecure === true ? h(Alert, { kind: 'warn', line: t.insecure }) : null,
      state === 'disabled' ? h(Alert, { kind: 'warn', line: t.switchedOff }) : null,
      held ? h(Alert, { kind: 'info', line: t.readOnly }) : null,
      online
        ? h(Fragment, null,
          h('dl', { className: 'dsbot-relay-facts' }, facts.flatMap(([term, detail]) => [
            h('dt', { key: `${term}t` }, term),
            h('dd', { key: `${term}d`, className: 'dsbot-relay-mono' }, detail),
          ])),
          h(RemoteBots, { t, bots: status.remoteBots ?? [] }),
          h('div', { className: 'dsbot-relay-foot' },
            h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'danger', disabled: locked, onClick: () => void disconnect() }, t.disconnect),
            h('span', { className: 'dsbot-relay-note' }, t.disconnectHint)))
        : h(Fragment, null,
          h(ConnectForm, { t, form, edit, connect, busy, cannot: locked || held, disabled: state === 'disabled', needsToken, defaultName: status.instanceName }),
          // A relay is named but not connected: the page can let go of it.
          state !== 'unconfigured'
            ? h('div', { className: 'dsbot-relay-actions' },
              h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'quiet', disabled: locked, onClick: () => void disconnect() }, t.form.clear))
            : null))

    return h('div', { className: 'dsbot-relay', lang },
      connection,
      online
        ? h(Card, { title: t.registry.title, hint: t.registry.hint },
          h('div', { className: 'dsbot-relay-actions' },
            h('button', { type: 'button', className: 'dsbot-relay-btn', 'data-kind': 'quiet', disabled: locked, onClick: () => void loadRegistry() },
              busy === 'refresh' ? t.registry.refreshing : t.registry.refresh),
            h('span', { className: 'dsbot-relay-note' }, t.registry.note)),
          registry === undefined
            ? h('p', { className: 'dsbot-relay-note', role: 'status' }, t.loading)
            : registry.instances.length === 0
              ? h('p', { className: 'dsbot-relay-note' }, t.registry.empty)
              : h('ul', { className: 'dsbot-relay-list' }, registry.instances.map(instance => h(InstanceItem, {
                t,
                instance,
                self: instance.id === registry.selfId,
                confirming: confirming === instance.id,
                adminToken,
                locked,
                trouble: confirming === instance.id ? trouble : undefined,
                onType: (event) => setAdminToken(event.target.value),
                onAsk: () => { setTrouble(undefined); setConfirming(instance.id) },
                onCancel: () => { setConfirming(undefined); setAdminToken('') },
                onRemove: () => void remove(instance.id),
              }))))
        : null)
  }
}
