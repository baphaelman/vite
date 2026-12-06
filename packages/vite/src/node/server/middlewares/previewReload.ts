import chokidar from 'chokidar'
import type { FSWatcher, WatchOptions } from '#dep-types/chokidar'
import type { Connect } from '#dep-types/connect'
import { cleanUrl } from '../../../shared/utils'

export const PREVIEW_RELOAD_PATH = '/@vite/preview-reload'

// How long a poll request is held open before it is answered with the
// unchanged version, so that proxies and browsers don't time it out.
const POLL_TIMEOUT = 30_000

// Wait for writes to settle so that a build writing many files
// triggers a single reload.
const CHANGE_DEBOUNCE = 100

export interface PreviewReloader {
  /** The current version of the output directory */
  readonly version: string
  middleware: Connect.NextHandleFunction
  close(): Promise<void>
}

/**
 * Watches the output directory and tells pages served by the preview server
 * to reload when it changes. Pages long-poll an endpoint that responds as soon
 * as the output changes, so no WebSocket server is needed.
 */
export function createPreviewReloader(
  outDir: string,
  watchOptions: WatchOptions,
): PreviewReloader {
  let counter = Date.now()
  let version = String(counter)
  const pending = new Set<() => void>()
  let debounceTimer: ReturnType<typeof setTimeout> | undefined

  const flush = () => {
    for (const respond of pending) respond()
  }

  const watcher: FSWatcher = chokidar.watch(outDir, {
    ...watchOptions,
    ignoreInitial: true,
  })
  let ready = false
  watcher.on('ready', () => {
    ready = true
  })
  watcher.on('all', () => {
    if (!ready) return
    clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      version = String(++counter)
      flush()
    }, CHANGE_DEBOUNCE)
  })

  // Keep the named function. The name is visible in debug logs via `DEBUG=connect:dispatcher ...`
  function vitePreviewReloadMiddleware(
    req: Connect.IncomingMessage,
    res: Parameters<Connect.NextHandleFunction>[1],
    next: Parameters<Connect.NextHandleFunction>[2],
  ) {
    if (req.method !== 'GET' || cleanUrl(req.url!) !== PREVIEW_RELOAD_PATH) {
      return next()
    }

    const clientVersion = new URL(
      req.url!,
      'http://localhost',
    ).searchParams.get('v')

    const sendVersion = () => {
      if (res.writableEnded) return
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
      })
      res.end(version)
    }

    if (clientVersion !== version) {
      return sendVersion()
    }

    const cleanup = () => {
      clearTimeout(timer)
      pending.delete(respond)
    }
    const respond = () => {
      cleanup()
      sendVersion()
    }
    const timer = setTimeout(respond, POLL_TIMEOUT)
    pending.add(respond)
    res.on('close', cleanup)
  }

  return {
    get version() {
      return version
    },
    middleware: vitePreviewReloadMiddleware,
    async close() {
      clearTimeout(debounceTimer)
      flush()
      await watcher.close()
    },
  }
}

/**
 * Adds a script to the HTML that reloads the page once the output directory
 * changes.
 */
export function injectPreviewReloadClient(
  html: string,
  base: string,
  version: string,
): string {
  const endpoint = JSON.stringify(base + PREVIEW_RELOAD_PATH.slice(1))
  const script =
    `<script>(() => {` +
    `const version = ${JSON.stringify(version)};` +
    `const poll = async () => {` +
    `try {` +
    `const res = await fetch(${endpoint} + '?v=' + encodeURIComponent(version), { cache: 'no-store' });` +
    `if (!res.ok) throw new Error();` +
    `const next = await res.text();` +
    `if (next !== version) return location.reload();` +
    `poll();` +
    `} catch { setTimeout(poll, 1000) }` +
    `};` +
    `poll();` +
    `})()</script>`

  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, () => `${script}</head>`)
  }
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, () => `${script}</body>`)
  }
  return html + script
}
