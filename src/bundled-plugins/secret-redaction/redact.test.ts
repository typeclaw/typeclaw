import { describe, expect, test } from 'bun:test'

import { knownEnvSecrets, type MaskSecret, redactSecrets } from './redact'

// Fixtures concatenate the vendor prefix with filler so repository secret
// scanners don't flag this file.
const GITHUB_PAT = 'gh' + 'p_' + 'A1b2C3d4'.repeat(5)
const SLACK_TOKEN = 'xo' + 'xb-' + '1234567890-1234567890-' + 'AbCdEf'.repeat(4)
const mask: MaskSecret = (label) => `<${label}>`

describe('knownEnvSecrets', () => {
  test('keeps credential-named variables with long values only', () => {
    const secrets = knownEnvSecrets({
      OPENAI_API_KEY: 'value-of-openai-key-123',
      DB_PASSWORD: 'correct-horse-battery',
      DB_PASS: 'postgres',
      DB_PASSPHRASE: 'correct horse battery staple',
      SENTRY_DSN: 'https://abc123def456@o1.ingest.example.com/1',
      GIT_AUTHOR_NAME: 'Example Author Name',
      HOME: '/home/agent/workspace',
      EMPTY_TOKEN: undefined,
    })
    expect(secrets.map((s) => s.label).sort()).toEqual(['DB_PASSPHRASE', 'DB_PASSWORD', 'OPENAI_API_KEY', 'SENTRY_DSN'])
  })
})

describe('redactSecrets', () => {
  test('masks a known value in its raw, URL-encoded, form-encoded, and JSON-escaped forms', () => {
    const value = 'p@ss/word"with+chars (it\'s)'
    const form = new URLSearchParams({ password: value }).toString()
    const text = [`raw=${value}`, `url=${encodeURIComponent(value)}`, `form?${form}`, `json=${JSON.stringify(value)}`]
    const out = redactSecrets(text.join('\n'), [{ label: 'DB_PASSWORD', value }], mask)
    expect(out).toBe(
      ['raw=<DB_PASSWORD>', 'url=<DB_PASSWORD>', 'form?password=<DB_PASSWORD>', 'json="<DB_PASSWORD>"'].join('\n'),
    )
  })

  test('masks the lines of a multiline known value that a window cut apart', () => {
    const value = ['first-line-of-the-key-AAAA', 'second-line-of-the-key-BBBB', 'third-line-of-the-key-CCCC'].join('\n')
    const window = ['second-line-of-the-key-BBBB', 'third-line-of-the-key-CCCC', 'next output'].join('\n')
    expect(redactSecrets(window, [{ label: 'SERVICE_KEY', value }], mask)).toBe(
      '<SERVICE_KEY>\n<SERVICE_KEY>\nnext output',
    )
  })

  test('masks the longer of two overlapping known values whole', () => {
    const out = redactSecrets(
      'token=abcdef123456-suffix',
      [
        { label: 'SHORT_TOKEN', value: 'abcdef123456' },
        { label: 'LONG_TOKEN', value: 'abcdef123456-suffix' },
      ],
      mask,
    )
    expect(out).toBe('token=<LONG_TOKEN>')
  })

  test('masks vendor tokens found in output from any source', () => {
    const out = redactSecrets(`GH_TOKEN=${GITHUB_PAT}\nslack: ${SLACK_TOKEN}`, [], mask)
    expect(out).toBe('GH_TOKEN=<github_personal_access_token>\nslack: <slack_token>')
  })

  test('masks a whole private key block, and a truncated one to the end of the text', () => {
    const block = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'
    expect(redactSecrets(`before\n${block}\nafter`, [], mask)).toBe('before\n<private_key>\nafter')
    expect(redactSecrets('x\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIB', [], mask)).toBe('x\n<private_key>')
  })

  test('masks the key body above an END line whose BEGIN line fell outside the window', () => {
    const window = [
      'line 1998 of the log',
      'b3BlbnNzaC1rZXktdjEAAAAA',
      'QyNTUxOQAAACBhYmNk',
      '-----END OPENSSH PRIVATE KEY-----',
      'done',
    ].join('\n')
    expect(redactSecrets(window, [], mask)).toBe('line 1998 of the log\n<private_key>\ndone')
  })

  test('masks repeated BEGIN lines without an END line as one block', () => {
    const text = '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(20_000)
    expect(redactSecrets(text, [], mask)).toBe('<private_key>')
  })

  test('masks a secret inside non-Latin text without touching the text around it', () => {
    const out = redactSecrets(`토큰은 ${GITHUB_PAT} 입니다`, [], mask)
    expect(out).toBe('토큰은 <github_personal_access_token> 입니다')
  })

  test('leaves source code, env references, identifiers, and base64 alone', () => {
    const text = [
      'const token = process.env.GH_TOKEN',
      'curl -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/user',
      'export GITHUB_TOKEN=${GH_TOKEN}',
      'SG.rebound_binding_fields = []',
      'MAX_TOKENS=4096',
      `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAA'.repeat(20)}`,
      'the prefix github_' + 'pat_ is the discriminator',
    ].join('\n')
    expect(redactSecrets(text, [], mask)).toBe(text)
  })
})
