import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { connect, createServer, type Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { CdpConnection } from './cdp-connection'
import { fillSecretIntoFocusedField } from './fill-secret'
import { createTurns } from './managed-browser'
import { answerPasskeyPrompt } from './passkey'
import { cdpWebSocketUrl, type CdpRelay, startCdpRelay } from './relay'

// Real Chromium behind the real relay. Chrome clears a tab's virtual authenticators whenever any DevTools session on
// it detaches, which no fake can stand in for, so these run against a headless Chrome: TYPECLAW_TEST_CHROME, or
// Playwright's headless shell when installed. Without one they are skipped.
const chrome = findChrome()

function findChrome(): string | undefined {
  const configured = process.env['TYPECLAW_TEST_CHROME']
  if (configured !== undefined && existsSync(configured)) return configured
  const root = join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright')
  if (!existsSync(root)) return undefined
  const shell = readdirSync(root)
    .filter((dir) => dir.startsWith('chromium_headless_shell-'))
    .sort()
    .at(-1)
  if (shell === undefined) return undefined
  const platform = process.platform === 'darwin' ? `mac-${process.arch}` : 'linux'
  const binary = join(root, shell, `chrome-headless-shell-${platform}`, 'chrome-headless-shell')
  return existsSync(binary) ? binary : undefined
}

const SESSION_TOKEN = 's'.repeat(64)
const TOKEN = 't'.repeat(64)

// A page whose button asks to create a passkey only once the test lets it, so a driver can disconnect mid-ceremony.
const PAGE = `<!doctype html><button id="create">Create a passkey</button><script>
window.pressed = new Promise((resolve) => (window.markPressed = resolve))
window.proceed = new Promise((resolve) => (window.letGo = resolve))
document.getElementById('create').onclick = async () => {
  window.markPressed()
  await window.proceed
  navigator.credentials.create({ publicKey: {
    rp: { id: 'localhost', name: 'qa' }, user: { id: new Uint8Array([7]), name: 'bot', displayName: 'bot' },
    challenge: new Uint8Array(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' } } })
}
</script>`

describe.skipIf(chrome === undefined)('answerPasskeyPrompt in real Chromium behind the relay', () => {
  let browser: ReturnType<typeof Bun.spawn>
  let bridge: Server
  let site: ReturnType<typeof Bun.serve>
  let relay: CdpRelay
  const socket = join(tmpdir(), `typeclaw-passkey-${randomUUID()}.sock`)

  beforeAll(async () => {
    site = Bun.serve({
      port: 0,
      hostname: 'localhost',
      fetch: () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }),
    })
    browser = Bun.spawn(
      [
        chrome!,
        '--headless',
        '--remote-debugging-port=0',
        '--no-first-run',
        `--user-data-dir=${join(tmpdir(), `typeclaw-passkey-profile-${randomUUID()}`)}`,
        'about:blank',
      ],
      { stdout: 'ignore', stderr: 'pipe' },
    )
    const port = await devtoolsPort(browser.stderr as ReadableStream<Uint8Array>)
    // The relay speaks to Chrome over a Unix socket, as it does to the sandboxed browser.
    bridge = createServer((client) => {
      const upstream = connect(port, '127.0.0.1')
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    await new Promise<void>((resolve) => bridge.listen(socket, resolve))
    relay = await startCdpRelay({
      token: TOKEN,
      upstreamSocket: socket,
      sessions: {
        ownerOf: (token) => (token === SESSION_TOKEN ? 'agent' : undefined),
        onTabCreated: () => undefined,
        onTabUsed: () => undefined,
        onConnection: () => undefined,
        admit: () => undefined,
      },
    })
  })

  afterAll(async () => {
    // Chrome goes first: its sockets closing end every connection through the relay, the passkey tool's included.
    browser?.kill()
    await browser?.exited
    await relay?.close()
    bridge?.close()
    await site?.stop(true)
    await rm(socket, { force: true })
  })

  // A browser driver as an agent runs one: its own connection through the relay, attached to the tab.
  async function driverOnNewTab() {
    const cdp = await CdpConnection.open(cdpWebSocketUrl(relay.port, SESSION_TOKEN))
    const url = `http://localhost:${site.port}/${randomUUID()}`
    const { targetId } = (await cdp.send('Target.createTarget', { url })) as { targetId: string }
    const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })) as {
      sessionId: string
    }
    await cdp.send(
      'Runtime.evaluate',
      {
        expression: "new Promise((resolve) => document.readyState === 'complete' ? resolve() : onload = resolve)",
        awaitPromise: true,
      },
      sessionId,
    )
    return { cdp, sessionId, url }
  }
  const answer = (url: string) =>
    answerPasskeyPrompt({
      cdpUrl: cdpWebSocketUrl(relay.port, TOKEN),
      url,
      holdTab: relay.holdTab,
      driverUsesWebAuthn: relay.driverUsesWebAuthn,
      timeoutMs: 10_000,
    })

  test('cleans up after the next ceremony on a tab whose environment one of two driver sessions reset', async () => {
    // given two driver connections with WebAuthn enabled on one tab, the second also owning another tab
    const first = await driverOnNewTab()
    const second = await CdpConnection.open(cdpWebSocketUrl(relay.port, SESSION_TOKEN))
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const { targetInfos } = (await observer.send('Target.getTargets')) as {
      targetInfos: { targetId: string; url: string }[]
    }
    const tab = targetInfos.find((info) => info.url === first.url)!.targetId
    const { sessionId: secondOnTab } = (await second.send('Target.attachToTarget', {
      targetId: tab,
      flatten: true,
    })) as {
      sessionId: string
    }
    const other = (await second.send('Target.createTarget', {
      url: `http://localhost:${site.port}/${randomUUID()}`,
    })) as {
      targetId: string
    }
    const { sessionId: secondOnOther } = (await second.send('Target.attachToTarget', {
      targetId: other.targetId,
      flatten: true,
    })) as { sessionId: string }
    await first.cdp.send('WebAuthn.enable', { enableUI: false }, first.sessionId)
    await second.send('WebAuthn.enable', { enableUI: false }, secondOnTab)
    await second.send('WebAuthn.enable', { enableUI: false }, secondOnOther)

    // when the second disables WebAuthn on the tab, resetting its whole environment, and the tool then registers there
    await second.send('WebAuthn.disable', {}, secondOnTab)
    await first.cdp.send(
      'Runtime.evaluate',
      { expression: "document.getElementById('create').focus()" },
      first.sessionId,
    )
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId: tab, flatten: true })) as {
      sessionId: string
    }
    const outcome = answer(first.url)
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)

    // then the tab counts as the tool's alone, so its cleanup disables the environment, and the other tab is untouched
    expect((await outcome).status).toBe('registered')
    expect([relay.driverUsesWebAuthn(tab), relay.driverUsesWebAuthn(other.targetId)]).toEqual([false, true])
    first.cdp.close()
    second.close()
    observer.close()
  })

  test("restores a tab a driver's WebAuthn never touched, leaving its other tab's environment in place", async () => {
    // given one driver connection on tabs A and B, with WebAuthn and a security key only on A, and B's button focused
    const cdp = await CdpConnection.open(cdpWebSocketUrl(relay.port, SESSION_TOKEN))
    const tabOn = async () => {
      const url = `http://localhost:${site.port}/${randomUUID()}`
      const { targetId } = (await cdp.send('Target.createTarget', { url })) as { targetId: string }
      const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })) as {
        sessionId: string
      }
      await cdp.send(
        'Runtime.evaluate',
        {
          expression: "new Promise((resolve) => document.readyState === 'complete' ? resolve() : onload = resolve)",
          awaitPromise: true,
        },
        sessionId,
      )
      return { url, targetId, sessionId }
    }
    const a = await tabOn()
    const b = await tabOn()
    await cdp.send('WebAuthn.enable', { enableUI: false }, a.sessionId)
    const { authenticatorId } = (await cdp.send(
      'WebAuthn.addVirtualAuthenticator',
      { options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: false, hasUserVerification: false } },
      a.sessionId,
    )) as { authenticatorId: string }
    await cdp.send('Runtime.evaluate', { expression: "document.getElementById('create').focus()" }, b.sessionId)

    // when the tool registers on B, the page let go through a test connection the hold doesn't track
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId: b.targetId, flatten: true })) as {
      sessionId: string
    }
    const outcome = answer(b.url)
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)

    // then B counted as the tool's alone and A as the driver's, and A's security key is still there
    expect((await outcome).status).toBe('registered')
    expect([relay.driverUsesWebAuthn(a.targetId), relay.driverUsesWebAuthn(b.targetId)]).toEqual([true, false])
    await expect(cdp.send('WebAuthn.getCredentials', { authenticatorId }, a.sessionId)).resolves.toBeDefined()
    cdp.close()
    observer.close()
  })

  test("leaves a driver's own authenticator in place when a secret fill on its tab refuses", async () => {
    // given a driver that added a virtual authenticator to its tab, where no editable field is focused
    const driver = await driverOnNewTab()
    await driver.cdp.send('WebAuthn.enable', { enableUI: false }, driver.sessionId)
    const { authenticatorId } = (await driver.cdp.send(
      'WebAuthn.addVirtualAuthenticator',
      { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true } },
      driver.sessionId,
    )) as { authenticatorId: string }

    // when a fill on that tab refuses
    const fill = await fillSecretIntoFocusedField({
      cdpUrl: cdpWebSocketUrl(relay.port, TOKEN),
      value: 'dummy',
      url: driver.url,
      submit: false,
    })

    // then the fill never detached from the tab, so the driver's authenticator survived
    expect(fill.status).toBe('refused')
    await expect(driver.cdp.send('WebAuthn.getCredentials', { authenticatorId }, driver.sessionId)).resolves.toEqual({
      credentials: [],
    })
    driver.cdp.close()
  })

  test("keeps a driver's own WebAuthn environment after a ceremony while the driver stays attached", async () => {
    // given a driver that enabled WebAuthn on its tab, added a security key, and focused the create-passkey button
    const driver = await driverOnNewTab()
    await driver.cdp.send('WebAuthn.enable', { enableUI: false }, driver.sessionId)
    const { authenticatorId } = (await driver.cdp.send(
      'WebAuthn.addVirtualAuthenticator',
      // Not discoverable, so it can't answer this page's request, which asks for a discoverable passkey.
      { options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: false, hasUserVerification: false } },
      driver.sessionId,
    )) as { authenticatorId: string }
    await driver.cdp.send(
      'Runtime.evaluate',
      { expression: "document.getElementById('create').focus()" },
      driver.sessionId,
    )
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const { targetInfos } = (await observer.send('Target.getTargets')) as {
      targetInfos: { targetId: string; url: string }[]
    }
    const tab = targetInfos.find((info) => info.url === driver.url)!
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true })) as {
      sessionId: string
    }

    // when the tool runs a registration there and cleans up
    const outcome = answer(driver.url)
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)
    expect((await outcome).status).toBe('registered')

    // then the driver's security key is still there
    await expect(
      driver.cdp.send('WebAuthn.getCredentials', { authenticatorId }, driver.sessionId),
    ).resolves.toBeDefined()
    void driver.cdp.close()
    void observer.close()
  })

  test("leaves the driver's own authenticator in place when it refuses", async () => {
    // given a driver that added a virtual authenticator to its tab, as one testing passkeys does
    const driver = await driverOnNewTab()
    await driver.cdp.send('WebAuthn.enable', { enableUI: false }, driver.sessionId)
    const { authenticatorId } = (await driver.cdp.send(
      'WebAuthn.addVirtualAuthenticator',
      { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true } },
      driver.sessionId,
    )) as { authenticatorId: string }

    // when the passkey tool refuses, first with nothing focused, then because the tab already has an authenticator
    const unfocused = await answer(driver.url)
    await driver.cdp.send(
      'Runtime.evaluate',
      { expression: "document.getElementById('create').focus()" },
      driver.sessionId,
    )
    const taken = await answer(driver.url)

    // then both calls refused, and the driver's authenticator is still there
    expect([unfocused.status, taken.status]).toEqual(['refused', 'refused'])
    await expect(driver.cdp.send('WebAuthn.getCredentials', { authenticatorId }, driver.sessionId)).resolves.toEqual({
      credentials: [],
    })
    driver.cdp.close()
  })

  test('completes a registration when the driver disconnects mid-ceremony', async () => {
    // given a driver that focused the create-passkey button, and a test connection of its own that never detaches
    const driver = await driverOnNewTab()
    await driver.cdp.send(
      'Runtime.evaluate',
      { expression: "document.getElementById('create').focus()" },
      driver.sessionId,
    )
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const { targetInfos } = (await observer.send('Target.getTargets')) as {
      targetInfos: { targetId: string; url: string }[]
    }
    const tab = targetInfos.find((info) => info.url === driver.url)!
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true })) as {
      sessionId: string
    }

    // when the tool presses the button, and the driver disconnects before the page asks for the passkey
    const outcome = answer(driver.url)
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    driver.cdp.close()
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)

    // then the registration still completes with a usable key
    const result = await outcome
    expect(result.status).toBe('registered')
    expect(result.status === 'registered' ? result.credential.rp_id : undefined).toBe('localhost')
    observer.close()
  })

  test('completes a registration that a secret fill on the same tab overlaps, the fill taking its turn after', async () => {
    // given a driver that focused the create-passkey button, the runtime's turns, and a watcher of its own
    const driver = await driverOnNewTab()
    await driver.cdp.send(
      'Runtime.evaluate',
      { expression: "document.getElementById('create').focus()" },
      driver.sessionId,
    )
    const takeTurn = createTurns()
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const { targetInfos } = (await observer.send('Target.getTargets')) as {
      targetInfos: { targetId: string; url: string }[]
    }
    const tab = targetInfos.find((info) => info.url === driver.url)!
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true })) as {
      sessionId: string
    }

    // when a fill on that tab, which refuses since no field is editable, is asked for mid-ceremony
    const outcome = takeTurn(() => answer(driver.url))
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    let fillStarted = false
    const fill = takeTurn(() => {
      fillStarted = true
      return fillSecretIntoFocusedField({
        cdpUrl: cdpWebSocketUrl(relay.port, TOKEN),
        value: 'dummy',
        url: driver.url,
        submit: false,
      })
    })
    // A fill attaches to the tab and detaches; mid-ceremony that detach would clear the authenticator.
    expect(fillStarted).toBe(false)
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)

    // then the registration completes, and the fill ran after it and refused
    const result = await outcome
    expect(result.status).toBe('registered')
    expect((await fill).status).toBe('refused')
    driver.cdp.close()
    observer.close()
  })

  test('completes a registration when a driver on the page endpoint disconnects mid-ceremony', async () => {
    // given a tab, and a driver connected straight to its page endpoint, which attaches by the URL alone
    const observer = await CdpConnection.open(cdpWebSocketUrl(relay.port, TOKEN))
    const url = `http://localhost:${site.port}/${randomUUID()}`
    const { targetId } = (await observer.send('Target.createTarget', { url })) as { targetId: string }
    const { sessionId } = (await observer.send('Target.attachToTarget', { targetId, flatten: true })) as {
      sessionId: string
    }
    const page = await CdpConnection.open(
      `ws://127.0.0.1:${relay.port}/devtools/page/${targetId}?token=${SESSION_TOKEN}`,
    )
    await page.send('Runtime.evaluate', {
      expression: "new Promise((resolve) => document.readyState === 'complete' ? resolve() : onload = resolve)",
      awaitPromise: true,
    })
    await page.send('Runtime.evaluate', { expression: "document.getElementById('create').focus()" })

    // when the tool presses the button, and the page driver disconnects before the page asks for the passkey
    const outcome = answer(url)
    await observer.send('Runtime.evaluate', { expression: 'window.pressed', awaitPromise: true }, sessionId)
    page.close()
    await observer.send('Runtime.evaluate', { expression: 'window.letGo()' }, sessionId)

    // then the registration still completes with a usable key
    const result = await outcome
    expect(result.status).toBe('registered')
    expect(result.status === 'registered' ? result.credential.rp_id : undefined).toBe('localhost')
    observer.close()
  })
})

async function devtoolsPort(stderr: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stderr.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error('Chrome exited before it opened DevTools')
    text += decoder.decode(value)
    const match = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(text)
    if (match !== null) {
      reader.releaseLock()
      return Number(match[1])
    }
  }
}
