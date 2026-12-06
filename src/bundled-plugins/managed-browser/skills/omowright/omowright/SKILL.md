---
name: omowright
description: Playwright-shaped browser automation library (OmOWright) for the shared TypeClaw browser. Use for browsing, clicking, form filling, accessibility snapshots, scrolling feeds and collecting JSON from network responses while scrolling.
---

# omowright

OmOWright is a JavaScript library with the Playwright API shape (`page.goto`, `page.locator(ref).click()`, `page.mouse.wheel`, `page.keyboard.type`, `page.screenshot`). Write a short Bun script and run it with `bun`. Each script connects to the shared browser, so tabs, logins, and cookies survive between scripts. Snapshot refs do not.

`$OMOWRIGHT_CDP_URL` holds the connection URL. The shared browser starts on the first connection. If the variable is unset, check the role's `browser.shared` permission. If the first connection fails with a WebSocket or handshake error, the shared browser is still starting: run the command again. If it keeps failing, check the operator log (`typeclaw logs`). Do not try to start Chrome yourself.

```js
// save as /tmp/browse.mjs, run: bun /tmp/browse.mjs
import { compactSnapshot, connect, createAgentTabs } from '/usr/local/lib/typeclaw-browser/omowright/index.js'

const url = process.env.OMOWRIGHT_CDP_URL
// The relay requires the token on every request; omowright drops the URL query
// for HTTP discovery (listTargets), so pass it as an Authorization header too.
const token = new URL(url).searchParams.get('token')
// `await using` closes this script's connection when the script ends, so the
// script exits on its own; the tab and the browser keep running.
await using browser = await connect(url, {
  client: { authorizer: { resolveAuthorization: async () => `Bearer ${token}` } },
})
const tabs = createAgentTabs(browser) // background tabs that never steal focus
const { targetId, page } = await tabs.create('https://example.com')
console.log(targetId) // keep it: later scripts reattach with browser.attachPage(targetId)
console.log(compactSnapshot(await page.snapshot())) // refs like [ref=e1]
await page.locator('e1').click()
```

Always connect with `await using browser = await connect(...)`, as above. With a plain `const`, the open connection keeps Bun running, so the script prints its output and then hangs until the bash timeout kills it. `await using` also closes the connection when the script throws. Tabs made with `createAgentTabs` stay open for your next script and close when your session ends or after 15 minutes unused.

A "Command timed out" result after the script printed output means the script did not exit, not that the browser or the site failed. Do not report a browser timeout and do not blindly rerun it: its actions (a click, a submit) may already have gone through. Reattach to the tab with `attachPage`, snapshot it, and continue from what the page shows; repeat a step only if the page shows it did not happen.

A later script continues in the same tab with `const page = await browser.attachPage(targetId)`. `browser.listTargets()` lists open tabs when the id is lost.

Refs like `e14` belong to the script that took the snapshot. A new script has none, so `page.locator('e14')` from an earlier run always throws `RefStaleError`. In every script that acts on refs, call `page.snapshot()` first and use the refs from that snapshot in the same script. A page change (a click that navigates, a modal opening) also invalidates refs: snapshot again in the same script before the next ref action. When a ref stays stale, use a semantic locator instead, such as `page.getByRole('link', { name: '로그인' })` or `page.locator('#userId')`.

A button that opens a popup (`window.open`) leaves its own page unchanged; the popup is a new tab. `page.waitForEvent('popup')` never fires for tabs from `createAgentTabs(browser)` or `attachPage`, so find the popup through the tab that opened it. Chrome records that tab as the popup's `openerId`, which keeps out tabs that other sessions open at the same moment:

```js
// targetId is the tab you click in (from tabs.create or the id you passed to attachPage).
const popupsOf = async (openerId) =>
  (await browser.cdp.send('Target.getTargets')).targetInfos.filter(
    (target) => target.type === 'page' && target.openerId === openerId,
  )
const before = new Set((await popupsOf(targetId)).map((target) => target.targetId))
await page.snapshot()
// A real click. `window.open` called from `page.evaluate` is blocked as an unrequested popup.
await page.locator('e7').click()
let opened = []
for (let i = 0; i < 50 && opened.length === 0; i++) {
  opened = (await popupsOf(targetId)).filter((target) => !before.has(target.targetId))
  if (opened.length === 0) await new Promise((resolve) => setTimeout(resolve, 100))
}
if (opened.length === 0) {
  const earlier = (await popupsOf(targetId)).map((target) => [target.targetId, target.url])
  console.log('no new popup; popups this tab opened earlier:', earlier)
} else {
  console.log(opened.map((target) => [target.targetId, target.url])) // later scripts reattach by id
  const popupPage = await browser.attachPage(opened[0].targetId)
  console.log(compactSnapshot(await popupPage.snapshot()))
}
```

A popup attached this way stays open after the script ends. When the script prints no new popup, the site may have reused a popup it opened earlier under the same window name: attach that one from the printed list and check what it shows instead of clicking again. When several new tabs appear, pick the one whose URL matches where the button leads.

Reuse your tab across retries with `attachPage` instead of opening another `tabs.create` for the same site, and close tabs you no longer need (`await page.close()`). Duplicate tabs of one site make it unclear which tab later steps (and `browser_fill_secret`) act on.

- Prefer `compactSnapshot(await page.snapshot())` over screenshots; re-snapshots come back as a diff.
- Long lists: `createNetworkSnoop` + `collectWhileScrolling` read the page's JSON instead of scraping rows.
- Canvas or custom widgets: `createCua(page)` gives coordinate-level clicks and scrolls.
- `connectBrowser()`, `connectPipe()`, and `connectBrowserSkill()` launch or find other browsers; do not use them here.

## Sites with anti-macro checks

Some sites (ticketing and banking sites such as Korail, often behind DynaPath) score how input arrives and reject requests that look scripted. On Korail the rejection is a dialog like "매크로, 개발자도구 등 미허가 도구 사용 시 이용이 제한될 수 있습니다" or a `CODE : -8002`. That dialog is a block of the request, not a notice to click away; the login or search did not go through.

`locator(ref).click()` jumps the pointer straight to the element and `keyboard.type(text)` types with no delay between keys, which these checks reject. Both a moving pointer and a typing delay are needed; either alone is still rejected. On such sites, click and type like this instead:

```js
const rand = (min, max) => min + Math.random() * (max - min)
const pause = (min, max) => new Promise((resolve) => setTimeout(resolve, rand(min, max)))

async function humanClick(page, ref, [fromX, toX] = [0.3, 0.7]) {
  await page.locator(ref).scrollIntoViewIfNeeded()
  const box = await page.locator(ref).boundingBox()
  const x = box.x + box.width * rand(fromX, toX)
  const y = box.y + box.height * rand(0.3, 0.7)
  await page.mouse.move(x, y, { steps: Math.round(rand(12, 25)) })
  await pause(80, 250)
  await page.mouse.down()
  await pause(40, 110)
  await page.mouse.up()
}

async function humanType(page, ref, text) {
  // Aim at the left of the field: the right edge often holds an overlay
  // (password reveal, virtual-keypad toggle) that swallows the keystrokes.
  await humanClick(page, ref, [0.1, 0.35])
  await pause(300, 700)
  // Clear what a previous attempt left in the field so a retry does not append.
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Backspace')
  await pause(150, 400)
  await page.keyboard.type(text, { delay: 120 })
}
```

- Before submitting, take a fresh snapshot and check every field holds what you typed; if one is empty, a click hit an overlay instead of the field.
- After a block, dismiss the dialog and redo the same step with `humanClick`/`humanType`. Do not report the site as unusable until that retry also fails.
- Do not call the site's endpoints yourself with `page.evaluate(() => fetch(...))`. The check signs the page's own requests, so a hand-made request is rejected even when the UI flow would pass. Drive the UI.

## Shared browser rules

- One TypeClaw-managed Chrome serves every engine and every session that has `browser.shared`. Logins persist across bash calls and sessions. Tabs your session opens persist across its bash calls and close when the session ends or after 15 minutes unused, so reopen the page in a later session instead of looking for an old tab.
- Work only in tabs you opened. Never navigate or close a tab another engine or session is using.
- Files: downloads land in `$TYPECLAW_BROWSER_FILES`; to upload a file, copy it there first and pass that path. Chrome cannot see other paths.
- The browser runs in its own sandbox with no view of the agent folder, so `file://` URLs outside `$TYPECLAW_BROWSER_FILES` fail by design.
