import { describe, expect, test } from 'bun:test'

import { projectTranscriptLine, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS } from './transcript-view'

describe('projectTranscriptLine', () => {
  test('removes tool replay signatures while preserving tool evidence and the canonical record', () => {
    const call = {
      type: 'toolCall',
      id: 'call-1',
      name: 'read',
      arguments: { thoughtSignature: '사용자가 제공한 데이터', path: 'notes.md' },
      namespace: 'tools',
      argumentsError: 'partial arguments',
      unknownField: 'retain',
      thoughtSignature: 'opaque-provider-replay'.repeat(2000),
    }
    const entry = { type: 'message', id: 'entry-1', message: { role: 'assistant', content: [call] } }
    const canonical = JSON.stringify(entry)
    const projected = projectTranscriptLine(canonical)
    const { thoughtSignature: _signature, ...evidence } = call

    expect(JSON.parse(projected).message.content).toEqual([evidence])
    expect(Buffer.byteLength(projected)).toBeLessThan(Buffer.byteLength(canonical))
    expect(JSON.stringify(entry)).toBe(canonical)
  })

  test.each([
    ['user', '입력에 있는 usage, model, thinkingSignature는 그대로 보존해 주세요.'],
    ['toolResult', '利用者は変更前に承認を求めています。'],
  ])('preserves %s evidence and nested fields named like provider metadata', (role, text) => {
    const entry = {
      type: 'message',
      id: 'entry-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: {
        role,
        timestamp: 1767225600000,
        toolCallId: 'call-1',
        toolName: 'read',
        isError: true,
        errorMessage: 'The result is partial.',
        model: 'a domain model, not assistant transport',
        usage: { label: 'domain usage evidence' },
        content: [
          { type: 'text', text },
          { type: 'image', mimeType: 'image/png', data: 'image-content' },
        ],
        details: { usage: 'domain evidence', model: 'domain model', thinkingSignature: 'user data' },
      },
    }

    expect(JSON.parse(projectTranscriptLine(JSON.stringify(entry)))).toEqual(entry)
  })

  test('clamps long tool output to a head and tail naming the omitted size, keeping every other field', () => {
    const head = '명령 시작 '.repeat(1000)
    const middle = 'm'.repeat(50_000)
    const tail = 'exit 1 TYPECLAW_OPERATIONAL_INCIDENT {"fingerprint":"test"}'
    const output = head + middle + tail
    const entry = {
      type: 'message',
      id: 'result-1',
      parentId: 'call-entry',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        isError: true,
        content: [
          { type: 'text', text: output },
          { type: 'text', text: 'short stderr' },
          { type: 'image', mimeType: 'image/png', data: 'image-content' },
        ],
        details: { exitCode: 1 },
      },
    }
    const canonical = JSON.stringify(entry)

    const projected = JSON.parse(projectTranscriptLine(canonical))
    const clamped: string = projected.message.content[0].text

    expect(clamped.startsWith(output.slice(0, TOOL_RESULT_HEAD_CHARS))).toBe(true)
    expect(clamped.endsWith(output.slice(-TOOL_RESULT_TAIL_CHARS))).toBe(true)
    expect(clamped).toContain(tail)
    const dropped = Buffer.byteLength(output.slice(TOOL_RESULT_HEAD_CHARS, -TOOL_RESULT_TAIL_CHARS), 'utf8')
    expect(clamped).toContain(`${dropped} bytes of tool output omitted`)
    expect(clamped.length).toBeLessThan(TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS + 100)
    const { content: _content, ...fields } = entry.message
    expect(projected).toMatchObject({ type: 'message', id: 'result-1', parentId: 'call-entry', message: fields })
    expect(projected.message.content.slice(1)).toEqual(entry.message.content.slice(1))
    expect(JSON.stringify(entry)).toBe(canonical)
  })

  test('keeps an operational-incident marker that long trailing diagnostics push out of the tail', () => {
    const marker = 'TYPECLAW_OPERATIONAL_INCIDENT {"fingerprint":"bash:command-not-found:tool","status":"unresolved"}'
    const policyNote = `[sandbox policy] withheld env names: ${Array.from({ length: 2000 }, (_, i) => `VAR_${i}`).join(', ')}`
    const output = `${'명령을 찾을 수 없습니다\n'.repeat(300)}${marker}\n${policyNote}`
    const entry = {
      type: 'message',
      id: 'r',
      message: { role: 'toolResult', content: [{ type: 'text', text: output }] },
    }

    const clamped: string = JSON.parse(projectTranscriptLine(JSON.stringify(entry))).message.content[0].text

    expect(output.slice(-TOOL_RESULT_TAIL_CHARS)).not.toContain(marker)
    expect(clamped).toContain(`\n${marker}\n`)
    expect(clamped.length).toBeLessThan(TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS + marker.length + 100)
  })

  test('never splits a surrogate pair at the clamp boundaries', () => {
    const output = `${'a'.repeat(TOOL_RESULT_HEAD_CHARS - 1)}${'😀'.repeat(5000)}`
    const entry = {
      type: 'message',
      id: 'r',
      message: { role: 'toolResult', content: [{ type: 'text', text: output }] },
    }

    const clamped: string = JSON.parse(projectTranscriptLine(JSON.stringify(entry))).message.content[0].text

    expect(clamped).toBe(clamped.toWellFormed())
  })

  test.each([
    '{"type":"message","id":"partial"',
    '{"type":"custom","id":"provenance","data":{"model":"source-model"}}',
    '{"type":"message","id":"unknown","message":"raw evidence"}',
  ])('keeps incomplete and unfamiliar records recoverable: %s', (line) => {
    expect(projectTranscriptLine(line)).toBe(line)
  })
})
