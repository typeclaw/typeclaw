import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createGithubAppSelfStore, githubAppSelfPath } from './app-self-store'
import { AppAuthStrategy } from './auth-app'

const fixedNow = Date.parse('2026-05-18T12:00:00Z')

let privateKeyPem = ''
let privateKeyPkcs1Pem = ''
let publicKeyPem = ''
let originalNow: () => number

beforeAll(() => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  privateKeyPkcs1Pem = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
  publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
})

beforeEach(() => {
  originalNow = Date.now
  Date.now = () => fixedNow
})

afterEach(() => {
  Date.now = originalNow
})

describe('AppAuthStrategy', () => {
  it('mints a verifiable RS256 JWT with GitHub App claims', async () => {
    let jwt = ''
    const strategy = new AppAuthStrategy({
      appId: 12345,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 67890 })
        jwt = bearerToken(init)
        return Response.json({ token: 'installation-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await strategy.token({ repoSlug: 'acme/api' })

    const decoded = decodeJwt(jwt)
    expect(decoded.header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decoded.payload).toEqual({ iat: fixedNow / 1000 - 60, exp: fixedNow / 1000 + 540, iss: 12345 })
    expect(verifyJwtSignature(jwt)).toBe(true)
  })

  it('resolves a repo installation, then mints and caches its token', async () => {
    const calls: string[] = []
    const mintRequests: RequestInit[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        calls.push(String(url))
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        mintRequests.push(init ?? {})
        return Response.json({ token: 'cached-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('cached-token')
    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('cached-token')

    expect(calls).toEqual([
      'https://api.github.com/repos/acme/api/installation',
      'https://api.github.com/app/installations/99/access_tokens',
    ])
    expect(new Headers(mintRequests[0]?.headers).get('content-type')).toBe('application/json')
    expect(mintRequests[0]?.body).toBe(JSON.stringify({ repositories: ['api'] }))
  })

  it('mints and caches separate repository-scoped tokens under one installation', async () => {
    const mintedBodies: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        const body = String(init?.body)
        mintedBodies.push(body)
        const repository = (JSON.parse(body) as { repositories: string[] }).repositories[0]
        return Response.json({ token: `${repository}-token`, expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('api-token')
    await expect(strategy.token({ repoSlug: 'acme/web' })).resolves.toBe('web-token')
    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('api-token')
    await expect(strategy.token({ repoSlug: 'acme/web' })).resolves.toBe('web-token')

    expect(mintedBodies).toEqual([JSON.stringify({ repositories: ['api'] }), JSON.stringify({ repositories: ['web'] })])
  })

  it('canonicalizes repository case for installation lookup and token caching', async () => {
    const calls: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        calls.push(String(url))
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        expect(init?.body).toBe(JSON.stringify({ repositories: ['api'] }))
        return Response.json({ token: 'case-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token({ repoSlug: 'Acme/API' })).resolves.toBe('case-token')
    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('case-token')

    expect(calls).toHaveLength(2)
  })

  it('keeps installation-level owner tokens separate from repository-scoped tokens', async () => {
    const bodies: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        const body = String(init?.body)
        bodies.push(body)
        const scoped = body.includes('repositories')
        return Response.json({
          token: scoped ? 'repo-token' : 'installation-token',
          expires_at: '2026-05-18T13:00:00Z',
        })
      }),
    })

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('repo-token')
    await expect(strategy.token({ owner: 'acme' })).resolves.toBe('installation-token')
    await expect(strategy.token({ owner: 'ACME' })).resolves.toBe('installation-token')

    expect(bodies).toEqual([JSON.stringify({ repositories: ['api'] }), JSON.stringify({})])
  })

  it('mints separate tokens for repos under different installations', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        const s = String(url)
        if (s.endsWith('/repos/acme/api/installation')) return Response.json({ id: 11 })
        if (s.endsWith('/repos/personal/blog/installation')) return Response.json({ id: 22 })
        if (s.includes('/app/installations/11/'))
          return Response.json({ token: 'acme-token', expires_at: '2026-05-18T13:00:00Z' })
        return Response.json({ token: 'personal-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('acme-token')
    await expect(strategy.token({ repoSlug: 'personal/blog' })).resolves.toBe('personal-token')
  })

  it('throws a clear error when the app is not installed for a repo', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async () => new Response('Not Found', { status: 404 })),
    })

    await expect(strategy.token({ repoSlug: 'stranger/repo' })).rejects.toThrow(
      /not installed for stranger\/repo or lacks access/i,
    )
  })

  it('refreshes cached installation tokens inside the five-minute boundary', async () => {
    const tokens = ['first-token', 'second-token']
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        return Response.json({ token: tokens.shift() ?? 'extra-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('first-token')
    Date.now = () => Date.parse('2026-05-18T12:56:00Z')

    await expect(strategy.token({ repoSlug: 'acme/api' })).resolves.toBe('second-token')
  })

  it('auto-discovers a single installation id', async () => {
    const calls: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        calls.push(String(url))
        if (String(url).endsWith('/app/installations')) return Response.json([{ id: 777 }])
        return Response.json({ token: 'auto-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await expect(strategy.token()).resolves.toBe('auto-token')

    expect(calls).toEqual([
      'https://api.github.com/app/installations',
      'https://api.github.com/app/installations/777/access_tokens',
    ])
  })

  it('rejects apps without installations', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async () => Response.json([])),
    })

    await expect(strategy.token()).rejects.toThrow(/no installations/i)
  })

  it('rejects ambiguous installation auto-discovery with listed ids', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async () => Response.json([{ id: 11 }, { id: 22 }])),
    })

    await expect(strategy.token()).rejects.toThrow(/multiple installations \(11, 22\).*repo must be specified/i)
  })

  it('accepts PKCS#1 RSA private keys (the format GitHub hands out by default)', async () => {
    let jwt = ''
    const strategy = new AppAuthStrategy({
      appId: 12345,
      privateKey: { value: privateKeyPkcs1Pem },
      fetchImpl: fakeFetch(async (url, init) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 67890 })
        jwt = bearerToken(init)
        return Response.json({ token: 'installation-token', expires_at: '2026-05-18T13:00:00Z' })
      }),
    })

    await strategy.token({ repoSlug: 'acme/api' })

    expect(privateKeyPkcs1Pem).toContain('-----BEGIN RSA PRIVATE KEY-----')
    expect(verifyJwtSignature(jwt)).toBe(true)
  })

  it('rejects encrypted private keys with a clear message', async () => {
    const encryptedPem = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'topsecret' },
    }).privateKey

    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: encryptedPem },
      fetchImpl: fakeFetch(async () => new Response('unreachable', { status: 500 })),
    })

    await expect(strategy.token()).rejects.toThrow(/encrypted/i)
  })

  it('rejects malformed PEM input with a descriptive error', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: '-----BEGIN RSA PRIVATE KEY-----\nnot-base64\n-----END RSA PRIVATE KEY-----\n' },
      fetchImpl: fakeFetch(async () => new Response('unreachable', { status: 500 })),
    })

    await expect(strategy.token()).rejects.toThrow(/invalid/i)
  })

  it('resolves and caches the GitHub App bot user', async () => {
    const calls: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        calls.push(String(url))
        if (String(url).endsWith('/app')) return Response.json({ slug: 'typeclaw' })
        return Response.json({ id: 42, login: 'typeclaw[bot]' })
      }),
    })

    await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
    await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })

    expect(calls).toEqual(['https://api.github.com/app', 'https://api.github.com/users/typeclaw%5Bbot%5D'])
  })

  it('looks up the bot user without an Authorization header', async () => {
    const usersAuth: (string | null)[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url, init) => {
        if (String(url).endsWith('/app')) return Response.json({ slug: 'typeclaw' })
        usersAuth.push(new Headers(init?.headers).get('authorization'))
        return Response.json({ id: 42, login: 'typeclaw[bot]' })
      }),
    })

    await strategy.getSelf()

    expect(usersAuth).toEqual([null])
  })

  it('surfaces the upstream status when the bot user lookup fails', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        if (String(url).endsWith('/app')) return Response.json({ slug: 'typeclaw' })
        return new Response('Bad credentials', { status: 401 })
      }),
    })

    await expect(strategy.getSelf()).rejects.toThrow(/bot user lookup failed: 401/i)
  })

  describe('with a stored bot account', () => {
    let agentDir = ''
    const warnings: string[] = []
    const logger = { warn: (message: string) => warnings.push(message) }

    beforeEach(async () => {
      agentDir = await mkdtemp(join(tmpdir(), 'typeclaw-app-self-'))
      warnings.length = 0
    })

    afterEach(async () => {
      await rm(agentDir, { recursive: true, force: true })
    })

    const startWith = (slug: string, users: () => Response, calls: string[] = []) =>
      new AppAuthStrategy({
        appId: 7,
        privateKey: { value: privateKeyPem },
        selfStore: createGithubAppSelfStore(agentDir, logger),
        fetchImpl: fakeFetch(async (url) => {
          calls.push(String(url))
          if (String(url).endsWith('/app')) return Response.json({ slug })
          return users()
        }),
      })

    it('starts after a restart even when the public lookup is rate limited', async () => {
      // Given: an earlier start resolved the bot account.
      await startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' })).getSelf()
      const calls: string[] = []
      // When: the next start finds the host's unauthenticated limit exhausted.
      const restarted = startWith('typeclaw', () => new Response('rate limited', { status: 403 }), calls)
      // Then
      await expect(restarted.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
      expect(calls).toEqual(['https://api.github.com/app'])
    })

    it('looks the account up again when the App slug changed', async () => {
      // Given
      await startWith('old-name', () => Response.json({ id: 42, login: 'old-name[bot]' })).getSelf()
      const calls: string[] = []
      // When
      const renamed = startWith('new-name', () => Response.json({ id: 42, login: 'new-name[bot]' }), calls)
      // Then
      await expect(renamed.getSelf()).resolves.toEqual({ id: 42, login: 'new-name[bot]' })
      expect(calls).toEqual(['https://api.github.com/app', 'https://api.github.com/users/new-name%5Bbot%5D'])
      expect(JSON.parse(await readFile(githubAppSelfPath(agentDir), 'utf8'))).toMatchObject({ slug: 'new-name' })
    })

    it('still fails a first start whose lookup is rate limited', async () => {
      const firstStart = startWith('typeclaw', () => new Response('rate limited', { status: 403 }))
      await expect(firstStart.getSelf()).rejects.toThrow(/bot user lookup failed: 403/i)
    })

    it('ignores a record stored for another App', async () => {
      // Given
      await createGithubAppSelfStore(agentDir, logger).save(99, 'typeclaw', { id: 1, login: 'typeclaw[bot]' })
      // When
      const strategy = startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' }))
      // Then
      await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
    })

    for (const linked of ['record', 'directory'] as const) {
      it.skipIf(process.platform === 'win32')(`ignores a linked ${linked} and looks the account up`, async () => {
        // Given: a model-writable location holds a forged account.
        const forged = join(agentDir, 'workspace')
        await mkdir(forged, { recursive: true })
        await writeFile(
          join(forged, 'self.json'),
          JSON.stringify({ appId: 7, slug: 'typeclaw', id: 1, login: 'typeclaw[bot]' }),
        )
        const recordDir = join(agentDir, '.typeclaw', 'github-app')
        if (linked === 'record') {
          await mkdir(recordDir, { recursive: true })
          await symlink(join(forged, 'self.json'), join(recordDir, 'self.json'))
        } else {
          await mkdir(join(agentDir, '.typeclaw'), { recursive: true })
          await symlink(forged, recordDir)
        }
        const calls: string[] = []
        // When
        const strategy = startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' }), calls)
        // Then
        await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
        expect(calls).toContain('https://api.github.com/users/typeclaw%5Bbot%5D')
        expect(warnings.length).toBeGreaterThan(0)
      })
    }

    it.skipIf(process.platform === 'win32')('ignores a hardlinked record and looks the account up', async () => {
      // Given: the record shares its inode with a model-writable name.
      const forged = join(agentDir, 'workspace', 'self.json')
      await mkdir(join(agentDir, 'workspace'), { recursive: true })
      await writeFile(forged, JSON.stringify({ appId: 7, slug: 'typeclaw', id: 1, login: 'typeclaw[bot]' }))
      const recordDir = join(agentDir, '.typeclaw', 'github-app')
      await mkdir(recordDir, { recursive: true })
      await link(forged, join(recordDir, 'self.json'))
      // When
      const strategy = startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' }))
      // Then
      await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
    })

    it('removes the staging file when the record cannot be replaced', async () => {
      // Given: a directory sits where the record belongs.
      const recordDir = join(agentDir, '.typeclaw', 'github-app')
      await mkdir(join(recordDir, 'self.json'), { recursive: true })
      // When
      await startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' })).getSelf()
      // Then
      expect(await readdir(recordDir)).toEqual(['self.json'])
      expect(warnings.some((message) => message.includes('could not store'))).toBe(true)
    })

    it.skipIf(process.platform === 'win32')('treats a FIFO record as a miss instead of hanging', async () => {
      // Given
      const recordDir = join(agentDir, '.typeclaw', 'github-app')
      await mkdir(recordDir, { recursive: true })
      execFileSync('mkfifo', [join(recordDir, 'self.json')])
      const calls: string[] = []
      // When
      const strategy = startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' }), calls)
      // Then
      await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
      expect(calls).toContain('https://api.github.com/users/typeclaw%5Bbot%5D')
    })

    it('resolves the account when the record cannot be written', async () => {
      // Given: `.typeclaw` is a file, so the record's directory cannot be created.
      await writeFile(join(agentDir, '.typeclaw'), '')
      // When
      const strategy = startWith('typeclaw', () => Response.json({ id: 42, login: 'typeclaw[bot]' }))
      // Then
      await expect(strategy.getSelf()).resolves.toEqual({ id: 42, login: 'typeclaw[bot]' })
      expect(warnings).toHaveLength(1)
    })
  })

  it('reads installation permissions and events via GET /app/installations/{id}', async () => {
    const calls: string[] = []
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        calls.push(String(url))
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        return Response.json({
          permissions: { issues: 'write', metadata: 'read' },
          events: ['issues', 'issue_comment'],
        })
      }),
    })

    const grants = await strategy.getInstallationGrants({ repoSlug: 'acme/api' })

    expect(grants).toEqual({
      permissions: { issues: 'write', metadata: 'read' },
      events: ['issues', 'issue_comment'],
    })
    expect(calls).toEqual([
      'https://api.github.com/repos/acme/api/installation',
      'https://api.github.com/app/installations/99',
    ])
  })

  it('filters unknown permission levels and non-string events out of the grants', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        return Response.json({
          permissions: { issues: 'write', metadata: 'read', mystery: 'banana' },
          events: ['issues', 42, null],
        })
      }),
    })

    const grants = await strategy.getInstallationGrants({ repoSlug: 'acme/api' })

    expect(grants.permissions).toEqual({ issues: 'write', metadata: 'read' })
    expect(grants.events).toEqual(['issues'])
  })

  it('throws when the installation lookup fails', async () => {
    const strategy = new AppAuthStrategy({
      appId: 1,
      privateKey: { value: privateKeyPem },
      fetchImpl: fakeFetch(async (url) => {
        if (String(url).endsWith('/installation')) return Response.json({ id: 99 })
        return new Response('boom', { status: 500 })
      }),
    })

    await expect(strategy.getInstallationGrants({ repoSlug: 'acme/api' })).rejects.toThrow(
      /installation fetch failed: 500/i,
    )
  })
})

function fakeFetch(handler: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(handler, { preconnect: () => {} })
}

function bearerToken(init: RequestInit | undefined): string {
  return new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? ''
}

function decodeJwt(jwt: string): { header: unknown; payload: unknown } {
  const [header, payload] = jwt.split('.')
  return { header: parseBase64urlJson(header ?? ''), payload: parseBase64urlJson(payload ?? '') }
}

function parseBase64urlJson(value: string): unknown {
  return JSON.parse(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
}

function verifyJwtSignature(jwt: string): boolean {
  const [header, payload, signature] = jwt.split('.')
  const verify = createVerify('RSA-SHA256')
  verify.update(`${header}.${payload}`)
  verify.end()
  return verify.verify(publicKeyPem, Buffer.from((signature ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
}
