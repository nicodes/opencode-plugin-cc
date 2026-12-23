import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const ACTION = 'mcp__opencode__action'
const SESSION = 'ses_cc_a1'

const line = (event: unknown) => `${JSON.stringify(event)}\n`
const action = (command: string, output: string) =>
  line({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command }, output } } })
const text = (value: string) => line({ type: 'text', part: { text: value } })

/** Stands for Claude Code and OpenCode: one `writer` agent, whose run prints `output`. */
function stub(on: On, output: (string | null)[], { type = 'opencode:writer', code = 0, stderr = '' } = {}) {
  const seen = { opened: [] as (readonly string[])[], sent: [] as string[], ran: [] as (readonly string[])[], closed: 0 }
  on('agent.list', () => ({
    value: [{ id: 'a1', type, description: 'Write files', cwd: '/work', status: 'running' }] as never,
  }))
  on('process.open', ($, e) => {
    seen.opened.push(e.argv)
    return { value: { token: 'child' } as never }
  })
  on('process.send', ($, e) => {
    seen.sent.push(String(e.text))
    return { value: undefined }
  })
  on('process.end', () => ({ value: undefined }))
  on('process.close', () => {
    seen.closed += 1
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    seen.ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const pieces = [
    ...output.map(piece => piece === null ? { exit: { code, signal: null } } : { stream: 'stdout' as const, text: piece }),
    ...(stderr ? [{ stream: 'stderr' as const, text: stderr }] : []),
  ]
  on('process.read', () => ({ value: pieces.shift() ?? { exit: { code, signal: null } } }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.append', ($, e, next) => next(e))
  on('turn.step', async function* ($, e) {
    yield { kind: 'text', index: 0, text: 'Claude' }
    return { turnId: e.turnId, index: e.index, answer: 'Claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return seen
}

async function step($: any, index: number) {
  const stream = $.turn.step({ turnId: 't', index, model: 'haiku', messageCount: 1, agentId: 'a1' })
  const chunks: any[] = []
  let piece = await stream.next()
  while (!piece.done) {
    chunks.push(piece.value)
    piece = await stream.next()
  }
  return { result: piece.value, id: chunks.find(chunk => chunk.kind === 'tool')?.id }
}

test('each action is a step of its own, then the answer ends the turn', async ($, on) => {
  const both = action('ls', 'a.txt') + text('Done.')
  // Split mid-line, as a pipe may.
  const seen = stub(on, [both.slice(0, 25), both.slice(25)])
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'List the files' })

  const first = await step($, 0)
  expect(first.result.toolUses).toEqual([{ name: ACTION, input: { action: 'shell ls' } }])
  const shown = await $.tool.call({ tool: ACTION, action: 'shell ls', tool_use_id: first.id, agentId: 'a1' } as never)
  expect(shown.result).toBe('a.txt')

  const last = await step($, 1)
  expect(last.result.answer).toBe('Done.')
  expect(last.result.stopReason).toBe('end_turn')
  expect(seen.sent).toEqual(['List the files'])
  expect(seen.opened).toHaveLength(1)
  expect(seen.opened[0]).toContain('writer')
  expect(seen.opened[0]).toContain(SESSION)
  expect(seen.opened[0]).not.toContain('--model')
})

test('the first line can choose a model and effort without reaching OpenCode', async ($, on) => {
  const seen = stub(on, [text('OK')])
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'MoDeL: openai/gpt-6.2-sol#high\r\n \r\n\r\nReply only OK' })
  await step($, 0)
  expect(seen.opened[0]?.slice(-2)).toEqual(['--model', 'openai/gpt-6.2-sol#high'])
  expect(seen.sent).toEqual(['Reply only OK'])
})

test('a first line about a model is left alone', async ($, on) => {
  const seen = stub(on, [text('Done.')])
  const task = 'Model: provider/model is an example.\nExplain this notation.'
  await $.turn.start({ turnId: 't', agentId: 'a1', text: task })
  await step($, 0)
  expect(seen.opened[0]).not.toContain('--model')
  expect(seen.sent).toEqual([task])
})

test('a message to a working agent is sent into its session', async ($, on) => {
  const seen = stub(on, [action('ls', ''), text('Stopped.')])
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'Work' })
  await step($, 0)
  await $.session.append({
    message: {
      type: 'attachment',
      name: 'queued_command',
      content: [{ type: 'text', text: '<system-reminder id="1">\nStop now\n</system-reminder id="1">' }],
    },
    door: 'delivery',
    origin: { kind: 'coordinator' },
    uuid: 'u',
    agentId: 'a1',
  } as never)
  await step($, 1)
  expect(seen.ran).toHaveLength(1)
  expect(seen.ran[0]).toContain('session.prompt')
  expect(seen.ran[0]).toContain(JSON.stringify({ text: 'Stop now', delivery: 'steer' }))
})

test('a follow-up uses the session model unless it chooses another', async ($, on) => {
  const seen = stub(on, [text('One.'), null, text('Two.'), null, text('Three.')])
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'model: provider/first#high\nFirst' })
  expect((await step($, 0)).result.answer).toBe('One.')
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'Second' })
  expect((await step($, 0)).result.answer).toBe('Two.')
  await $.turn.start({ turnId: 't3', agentId: 'a1', text: 'model: provider/other\nThird' })
  expect((await step($, 0)).result.answer).toBe('Three.')
  expect(seen.sent).toEqual(['First', 'Second', 'Third'])
  expect(seen.opened[0]?.slice(-2)).toEqual(['--model', 'provider/first#high'])
  expect(seen.opened[1]).toContain(SESSION)
  expect(seen.opened[1]).not.toContain('--model')
  expect(seen.opened[2]).toContain(SESSION)
  expect(seen.opened[2]?.slice(-2)).toEqual(['--model', 'provider/other'])
})

test('a failure is reported and never answered by Claude', async ($, on) => {
  stub(on, [line({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: provider/missing' } })], { code: 1 })
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'model: provider/missing\nWork' })
  expect((await step($, 0)).result.answer).toBe('OpenCode failed: Model unavailable: provider/missing')
})

test('a finished agent that is asked again hands its report back, then repeats it', async ($, on) => {
  const seen = stub(on, [text('Done.'), null, text('More.')])
  const handback = (message: string) => [{ name: 'SubagentHandback', input: { message } }]
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'Work' })
  await step($, 0)
  const asked = (await step($, 1)).result
  expect(asked.toolUses).toEqual(handback('Done.'))
  expect(asked.answer).toBe('')
  // The tool was not there after all.
  expect((await step($, 2)).result.answer).toBe('Done.')
  expect(seen.opened).toHaveLength(1)
  // Each report is handed back, also after a follow-up.
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'Go on' })
  await step($, 0)
  expect((await step($, 1)).result.toolUses).toEqual(handback('More.'))
})

test('stopping an agent stops its OpenCode session', async ($, on) => {
  const seen = stub(on, [action('ls', '')])
  await $.turn.start({ turnId: 't', agentId: 'a1', text: 'Work' })
  await step($, 0)
  await $.turn.complete({ turnId: 't', agentId: 'a1', reason: 'aborted', answer: '', durationMs: 0, isAborted: true } as never)
  expect(seen.ran[0]).toContain('session.interrupt')
  expect(seen.closed).toBe(1)
})

test('other agents are left alone', async ($, on) => {
  const seen = stub(on, [], { type: 'general-purpose' })
  expect((await step($, 0)).result.answer).toBe('Claude')
  expect(seen.opened).toHaveLength(0)
})

test('every visible OpenCode agent is registered, once its directory has loaded', async ($, on) => {
  const clock = mock.clock(on)
  const build = { id: 'build', description: 'Default.' }
  const writer = { id: 'team/writer', description: 'Writes.', model: { providerID: 'openai', id: 'gpt' } }
  // The built-in agents come first and stay alone for a while.
  const lists = [[], [build], [build], [build], [build, writer, { id: 'title', hidden: true }]]
  const added: { name: string; description: string }[] = []
  on('process.run', ($, e) => ({
    value: {
      exitCode: 0,
      stdout: JSON.stringify(
        e.argv.includes('config.get')
          ? [{ type: 'directory', path: '/work/.opencode' }]
          : { data: lists.length > 1 ? lists.shift() : lists[0] },
      ),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('fs.list', ($, e) => {
    const path = String(e.path)
    if (path.endsWith('/agents')) return { value: [{ name: 'team', kind: 'dir' }] as never }
    if (path.endsWith('/agents/team')) return { value: [{ name: 'writer.md', kind: 'file' }] as never }
    return { deny: 'no such folder' }
  })
  on('tool.register', () => ({ value: { tool: ACTION } as never }))
  on('agent.register', ($, e) => {
    added.push({ name: e.name, description: e.description })
    return { value: { agent: `opencode:${e.name}` } as never }
  })
  on('session.start', () => ({ cwd: '/work' }))
  const started = $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  for (let i = 0; i < 40 && added.length < 2; i++) await clock.advance(250)
  await started
  expect(added.map(agent => agent.name)).toEqual(['build', 'team-writer'])
  expect(added[1]?.description).toContain('OpenCode agent. Writes. Runs on openai/gpt.')
  expect(added[1]?.description).toContain('model: provider/model#effort')
  expect(added[1]?.description).toContain('opencode models')
})
