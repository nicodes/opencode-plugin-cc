import type { Child, EngineInterface, Register } from 'claude-code'

// Every OpenCode agent becomes a Claude Code subagent. Claude Code runs the
// subagent as it runs any other, but its model is never asked: each step is
// answered from OpenCode's event stream, one step per action. So actions show
// live, and messages to the agent arrive between them.

const PREFIX = 'opencode:'
const ACTION = 'mcp__opencode__action'
const HANDBACK = 'SubagentHandback'

type Agent = { id: string; description?: string; hidden?: boolean; model?: { providerID: string; id: string } }
type Source = { type?: string; path?: string; info?: { agents?: Record<string, unknown> } }
type Part = {
  text?: string
  tool?: string
  state?: { status?: string; input?: Record<string, unknown>; output?: string; error?: string }
}
type Event = { type?: string; part?: Part; error?: { message?: string } }
type Run = { child: Child; events: Event[]; partial: string; stderr: string; answer: string; error: string; exit?: number | null }

/** OpenCode keeps one session per subagent, so a follow-up continues it. */
const sessionOf = (agentId: string) => `ses_cc_${agentId}`

const toolUseId = () => `toolu_oc${crypto.randomUUID().replaceAll('-', '').slice(0, 22)}`

function parse(line: string): Event[] {
  try {
    return [JSON.parse(line) as Event]
  } catch {
    return []
  }
}

/** What an action did, in one short line. */
function describe({ tool = 'action', state }: Part = {}): string {
  const input = state?.input ?? {}
  const patch = typeof input.patchText === 'string' ? input.patchText : ''
  const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1])
  const known = [input.command, input.path, input.filePath, input.pattern, input.url, input.description]
  const detail = files.join(', ') || known.find(value => typeof value === 'string') || ''
  return `${tool} ${String(detail).split('\n', 1).join('').slice(0, 160)}`.trim()
}

/** Asks OpenCode one question about the directory `cwd`. */
async function ask<T>($: EngineInterface, operation: string, cwd: string): Promise<T> {
  const asked = await $.process.run(['opencode', 'api', operation, '--param', `location[directory]=${cwd}`])
  if (asked.exitCode !== 0) throw new Error(asked.stderr.trim().slice(0, 200) || `${operation} failed`)
  return JSON.parse(asked.stdout) as T
}

/** The Markdown files under `folder`, by path without the extension. */
async function markdown($: EngineInterface, folder: string, prefix = ''): Promise<string[]> {
  const entries = await $.fs.list(folder).catch(() => [])
  const names: string[] = []
  for (const { name, kind } of entries) {
    if (kind === 'dir') names.push(...(await markdown($, `${folder}/${name}`, `${prefix}${name}/`)))
    else if (name.endsWith('.md')) names.push(prefix + name.slice(0, -3))
  }
  return names
}

/** The agents defined for `cwd`, in config files and agent folders. */
async function defined($: EngineInterface, cwd: string): Promise<string[]> {
  const names: string[] = []
  for (const source of await ask<Source[]>($, 'config.get', cwd)) {
    names.push(...Object.keys(source.info?.agents ?? {}))
    if (source.type !== 'directory' || !source.path) continue
    for (const folder of ['agent', 'agents', 'mode', 'modes']) names.push(...(await markdown($, `${source.path}/${folder}`)))
  }
  return names
}

export const register: Register = on => {
  const ids = new Map<string, string>()
  const started = new Set<string>()
  const inbox = new Map<string, string[]>()
  const runs = new Map<string, Run>()
  const answers = new Map<string, string>()
  const handedBack = new Set<string>()
  const outputs = new Map<string, string>()

  const receive = (agentId: string, text: string) => inbox.set(agentId, [...(inbox.get(agentId) ?? []), text])

  on('session.start', async ($, e, next) => {
    try {
      await $.tool.register({
        name: 'action',
        title: 'OpenCode',
        description: 'Shows one action an OpenCode agent took.',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
        isDeferred: false,
      })
      // OpenCode answers before it has loaded a directory's own agents, so ask
      // until every defined agent is there. One may be disabled: stop at some point.
      const expected = await defined($, e.cwd)
      let agents: Agent[] = []
      for (let tries = 0; tries < 12; tries++) {
        if (tries) await $.clock.sleep(250)
        agents = (await ask<{ data: Agent[] }>($, 'agent.list', e.cwd)).data
        if (agents.length && expected.every(id => agents.some(agent => agent.id === id))) break
      }
      for (const agent of agents) {
        const name = agent.id.replace(/[^\w-]+/g, '-').slice(0, 64)
        if (agent.hidden || ids.has(name)) continue
        ids.set(name, agent.id)
        const model = agent.model ? ` Runs on ${agent.model.providerID}/${agent.model.id}.` : ''
        await $.agent.register({
          name,
          description: `OpenCode agent. ${agent.description ?? ''}${model} Start the task with "model: provider/model#effort" to choose a model and optional effort; "opencode models" lists models.`,
          prompt: 'OpenCode runs this agent.',
          tools: [ACTION, HANDBACK],
          model: 'haiku',
        })
      }
      if (!ids.size) throw new Error('OpenCode listed no agents.')
    } catch (error) {
      $.ui.toast(`OpenCode agents are unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next(e)
  })

  // Only OpenCode agents see the tool that shows their actions.
  on('tool.offer', { tool: ACTION }, ($, e, next) =>
    e.subagentType?.startsWith(PREFIX) ? next(e) : { isOffered: false },
  )

  // OpenCode has already done the work: this only shows the output.
  on('tool.call', { tool: ACTION }, ($, e) => {
    const output = outputs.get(e.tool_use_id)
    outputs.delete(e.tool_use_id)
    return output === undefined ? { deny: 'Only OpenCode agents use this tool.' } : { result: output }
  })

  // The task, or a follow-up to an agent that had finished.
  on('turn.start', ($, e, next) => {
    if (e.agentId && e.text) receive(e.agentId, e.text)
    return next(e)
  })

  // A message to an agent that is still working, or just finishing.
  on('session.append', ($, e, next) => {
    if (e.agentId && started.has(e.agentId) && e.message.name === 'queued_command') {
      const text = e.message.content.map(block => (block.type === 'text' ? String(block.text) : '')).join('\n')
      receive(e.agentId, text.replace(/<\/?system-reminder[^>]*>/g, '').trim())
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const id = e.agentId
    const agent = id ? (await $.agent.list()).find(one => one.id === id) : undefined
    if (!id || !agent?.type.startsWith(PREFIX)) return yield* next(e)
    const name = agent.type.slice(PREFIX.length)

    let shown = ''
    const say = (text: string) => {
      const piece = shown ? `\n\n${text}` : text
      shown += piece
      return { kind: 'text' as const, index: 0, text: piece }
    }
    const finish = (stopReason: 'end_turn' | 'tool_use', toolUses: { name: string; input: unknown }[] = []) => ({
      turnId: e.turnId, index: e.index, answer: shown, toolUses, stopReason, usage: null,
    })

    const text = (inbox.get(id) ?? []).join('\n\n')
    inbox.delete(id)
    let run = runs.get(id)
    let error = ''
    // Claude Code asks again if it wants the report through its own tool. Without
    // that tool the call fails and it asks once more: then repeat the answer.
    const last = answers.get(id)
    if (!run && !text && last) {
      if (!handedBack.has(id)) {
        handedBack.add(id)
        const input = { message: last }
        yield { kind: 'tool' as const, index: 0, id: toolUseId(), name: HANDBACK }
        yield { kind: 'input' as const, index: 0, json: JSON.stringify(input) }
        yield { kind: 'stop' as const, stopReason: 'tool_use' as const, usage: null }
        return finish('tool_use', [{ name: HANDBACK, input }])
      }
      yield say(last)
      yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: null }
      return finish('end_turn')
    }
    try {
      if (!run) {
        const [first = ''] = text.split('\n', 1)
        const [, model] = /^model:[ \t]*([\w.-]+\/[\w.:@+-]+(?:\/[\w.:@+-]+)*(?:#[\w.-]+)?)[ \t]*\r?$/i.exec(first) ?? []
        const task = model ? text.slice(first.length + 1).replace(/^(?:[ \t]*(?:\r?\n|$))*/, '') : text
        if (!task) throw new Error('no task was received')
        const { token } = await $.process.open({
          argv: [
            'opencode', 'run', '--format', 'json', '--session', sessionOf(id),
            '--agent', ids.get(name) ?? name, '--title', agent.description,
            ...(model ? ['--model', model] : []),
          ],
          cwd: agent.cwd,
        })
        run = { child: token, events: [], partial: '', stderr: '', answer: '', error: '' }
        runs.set(id, run)
        started.add(id)
        await $.process.send({ token, text: task })
        await $.process.end({ token })
      } else if (text) {
        const sent = await $.process.run([
          'opencode', 'api', 'session.prompt', '--param', `sessionID=${sessionOf(id)}`,
          '--data', JSON.stringify({ text, delivery: 'steer' }),
        ])
        if (sent.exitCode !== 0) yield say(`A message was not delivered: ${sent.stderr.trim().slice(0, 300)}`)
      }

      while (run.events.length || run.exit === undefined) {
        const event = run.events.shift()
        if (event?.type === 'error') run.error = event.error?.message ?? 'unknown error'
        if (event?.type === 'text' && event.part?.text) {
          run.answer = event.part.text
          yield say(run.answer)
        }
        if (event?.type === 'tool_use') {
          const use = toolUseId()
          const input = { action: describe(event.part) }
          const state = event.part?.state
          const output = (state?.error ?? state?.output ?? '').slice(0, 2000) || '(no output)'
          outputs.set(use, state?.status === 'error' ? `Failed: ${output}` : output)
          const index = shown ? 1 : 0
          yield { kind: 'tool' as const, index, id: use, name: ACTION }
          yield { kind: 'input' as const, index, json: JSON.stringify(input) }
          yield { kind: 'stop' as const, stopReason: 'tool_use' as const, usage: null }
          return finish('tool_use', [{ name: ACTION, input }])
        }
        if (event) continue

        const piece = await $.process.read({ token: run.child })
        if ('exit' in piece) {
          run.exit = piece.exit.code
          run.events.push(...parse(run.partial))
        } else if ('text' in piece && piece.stream === 'stderr') {
          run.stderr = (run.stderr + piece.text).slice(-2000)
        } else if ('text' in piece) {
          const lines = (run.partial + piece.text).split('\n')
          run.partial = lines.pop() ?? ''
          run.events.push(...lines.flatMap(parse))
        }
      }
      error = run.error || (run.exit !== 0 ? run.stderr.trim() || `exit code ${run.exit}` : '')
      if (!error && !run.answer) error = 'it finished without an answer'
      runs.delete(id)
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown)
    }

    // A failure is reported as one. It never falls back to a Claude model.
    if (error && !next.signal.aborted) yield say(`OpenCode failed: ${error}`)
    answers.set(id, error ? shown : (run?.answer ?? shown))
    handedBack.delete(id)
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: null }
    return finish('end_turn')
  })

  // Stopping an agent stops its OpenCode session.
  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    const run = id ? runs.get(id) : undefined
    if (id && run) {
      runs.delete(id)
      inbox.delete(id)
      await $.process
        .run(['opencode', 'api', 'session.interrupt', '--param', `sessionID=${sessionOf(id)}`])
        .catch(() => undefined)
      if (run.exit === undefined) await $.process.close({ token: run.child }).catch(() => undefined)
    }
    return next(e)
  })

  // Claude gets the final answer; the actions stay in the agent's transcript.
  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const answer = answers.get(e.agentId)
    answers.delete(e.agentId)
    return answer && report.consumed === undefined && e.status === 'completed' ? { ...report, text: answer } : report
  })
}
