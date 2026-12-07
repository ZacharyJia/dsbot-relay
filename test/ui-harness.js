// What the settings page's tests run on: DS Bot's own UI plugin runtime and its React, in a
// jsdom window. The runtime is bundled the way DS Bot's own tests bundle it, because its
// modules find their dependencies through DS Bot's checkout.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DSBOT_DIR = process.env.DSBOT_DIR ?? fileURLToPath(new URL('../DS-Bot/ds-bot', import.meta.url))
export const UI_RUNTIME = fileURLToPath(new URL('../DS-Bot/app/ui/src/plugin-runtime.js', import.meta.url))

let loading
/** A window, React and the plugin runtime, loaded once. Skips when there is no DS Bot checkout. */
/**
 * Lets the process end once the tests are done. React's scheduler keeps a MessagePort open,
 * and Node keeps that port ref'd even when it was made unref'd, so the runner would wait for
 * it forever. Nothing of the page runs by then.
 */
export function releaseLoop() {
  for (const handle of process._getActiveHandles?.() ?? []) {
    if (handle?.constructor?.name === 'MessagePort') handle.unref?.()
  }
}

export async function loadUi() {
  loading ??= (async () => {
    await import(pathToFileURL(join(DSBOT_DIR, 'test/harness-resolve.mjs')).href)
    const fromBot = createRequire(join(DSBOT_DIR, 'package.json'))
    const { JSDOM } = createRequire(join(DSBOT_DIR, 'dev/harness/package.json'))('jsdom')
    const dom = new JSDOM('<!doctype html><html lang="en"><head></head><body></body></html>', { url: 'http://127.0.0.1/' })
    for (const name of ['window', 'document', 'MutationObserver', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'Node']) {
      Object.defineProperty(globalThis, name, { value: name === 'window' ? dom.window : dom.window[name], configurable: true, writable: true })
    }
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    // React's scheduler keeps a MessageChannel open, and an open port holds Node's event loop
    // after the last test. Unref'd, it still delivers while anything else is going on.
    const Channel = globalThis.MessageChannel
    globalThis.MessageChannel = class extends Channel {
      constructor() {
        super()
        this.port1.unref?.()
        this.port2.unref?.()
      }
    }

    const { outputFiles } = await fromBot('esbuild').build({
      stdin: {
        contents: `
          export { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef, act } from 'react'
          export { createRoot } from 'react-dom/client'
          export { createPluginRuntime, sanitizePluginCss } from './app/ui/src/plugin-runtime.js'
          export { createSlotRegistry } from './app/ui/src/slots.js'
        `,
        resolveDir: resolve(UI_RUNTIME, '../../../..'),
        loader: 'js',
      },
      // The same React the app ships with, bundled in so that the page and the test share one copy.
      alias: {
        react: fromBot.resolve('react'),
        'react-dom/client': fromBot.resolve('react-dom/client'),
        'react-dom': fromBot.resolve('react-dom'),
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      logLevel: 'silent',
    })
    // esbuild runs a service process that would hold the test runner open after the last test.
    await fromBot('esbuild').stop?.()
    const dir = mkdtempSync(join(tmpdir(), 'dsbot-relay-ui-'))
    const file = join(dir, 'runtime.mjs')
    writeFileSync(file, outputFiles[0].text)
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
    const loaded = await import(pathToFileURL(file).href)
    return { ...loaded, dom }
  })()
  return loading
}
