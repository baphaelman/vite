import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, onTestFinished, test } from 'vitest'
import { preview } from '../preview'
import type { PreviewServer } from '../preview'
import { PREVIEW_RELOAD_PATH } from '../server/middlewares/previewReload'

const reloadClientRE = /<script>\(\(\) => \{const version = "(\d+)"/

async function startPreview(
  watch: boolean,
  base = '/',
): Promise<{ server: PreviewServer; url: string; outDir: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-preview-watch-'))
  const outDir = path.join(root, 'dist')
  fs.mkdirSync(path.join(outDir, 'nested'), { recursive: true })
  const page = (title: string) =>
    `<!doctype html><html><head><title>${title}</title></head><body></body></html>`
  fs.writeFileSync(path.join(outDir, 'index.html'), page('index'))
  fs.writeFileSync(path.join(outDir, 'about.html'), page('about'))
  fs.writeFileSync(path.join(outDir, 'nested/index.html'), page('nested'))
  fs.writeFileSync(path.join(outDir, 'main.js'), 'console.log(1)')

  const server = await preview({
    configFile: false,
    root,
    base,
    logLevel: 'silent',
    preview: { port: 0, watch },
  })
  onTestFinished(async () => {
    await server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  // let the watcher settle so the files written above don't count as changes
  await new Promise((r) => setTimeout(r, 300))
  return { server, url: server.resolvedUrls!.local[0], outDir }
}

async function getVersion(url: string) {
  const html = await (await fetch(url)).text()
  return html.match(reloadClientRE)?.[1]
}

describe('preview watch', () => {
  test('injects the reload client into every html page', async () => {
    const { url } = await startPreview(true)
    for (const pathname of [
      '',
      'index.html',
      'about.html',
      'about',
      'nested/',
    ]) {
      const html = await (await fetch(url + pathname)).text()
      expect(html, pathname).toMatch(reloadClientRE)
      expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('</head>'))
    }
  })

  test('serves other files as is', async () => {
    const { url } = await startPreview(true)
    expect(await (await fetch(url + 'main.js')).text()).toBe('console.log(1)')
  })

  test('does not inject the reload client without watch', async () => {
    const { url } = await startPreview(false)
    for (const pathname of ['', 'about.html']) {
      const html = await (await fetch(url + pathname)).text()
      expect(html).not.toMatch(reloadClientRE)
    }
    const res = await fetch(url + PREVIEW_RELOAD_PATH.slice(1) + '?v=0')
    expect(await res.text()).not.toMatch(/^\d+$/)
  })

  test('answers a poll with a stale version right away', async () => {
    const { url } = await startPreview(true)
    const version = await getVersion(url)
    const res = await fetch(url + PREVIEW_RELOAD_PATH.slice(1) + '?v=stale')
    expect(await res.text()).toBe(version)
  })

  test('holds a poll until the output changes', async () => {
    const { url, outDir } = await startPreview(true)
    const version = await getVersion(url)
    expect(version).toBeDefined()

    let settled = false
    const poll = fetch(
      url + PREVIEW_RELOAD_PATH.slice(1) + '?v=' + version,
    ).then(async (res) => {
      settled = true
      return res.text()
    })

    await new Promise((r) => setTimeout(r, 300))
    expect(settled).toBe(false)

    fs.writeFileSync(path.join(outDir, 'main.js'), 'console.log(2)')
    const next = await poll
    expect(next).not.toBe(version)
    expect(await getVersion(url + 'about.html')).toBe(next)
  })

  test('works with a base', async () => {
    const { url, outDir } = await startPreview(true, '/app/')
    expect(url.endsWith('/app/')).toBe(true)
    const html = await (await fetch(url + 'about.html')).text()
    expect(html).toContain(`"/app${PREVIEW_RELOAD_PATH}"`)

    const version = await getVersion(url)
    const poll = fetch(url + PREVIEW_RELOAD_PATH.slice(1) + '?v=' + version)
    await new Promise((r) => setTimeout(r, 300))
    fs.writeFileSync(path.join(outDir, 'about.html'), 'changed')
    expect(await (await poll).text()).not.toBe(version)
  })
})
