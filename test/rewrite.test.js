import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { parseRequest } from '../index.js'
import { clarify, optimizeAll, splitDraft, TimeoutError } from '../llm.js'
import { parseCandidate, parseQuestions, systemPromptFor, userTextFor, LengthError } from '../rewrite.js'

const base = { provider: 'local', model: 'mock', prompt: '修复登录错误', taskType: 'coding' }
const signal = () => new AbortController().signal
const fence = '\x60\x60\x60'
const markdown = ['保留 "a" 和 "b"。', fence + 'js', 'const obj = { nested: { value: "}" } }', fence, '保留结尾。'].join('\n')

test('tagged text preserves code, quotes, nested tags and braces independently of changes', () => {
  const body = markdown + '\n<prompt>example</prompt>\nend'
  const raw = '<prompt>\r\n' + body + '\r\n</prompt>\n<changes>{"added":["范围"],"removed":[]}</changes>'
  assert.deepEqual(parseCandidate(raw), { prompt: body, gaps: { added: ['范围'], changed: [], removed: [] } })
  assert.equal(parseCandidate(raw.replace('{"added"', 'invalid')).prompt, body)
  assert.equal(parseCandidate(fence + 'markdown\n' + raw + '\n' + fence).prompt, body)
  assert.throws(() => parseCandidate('<prompt>unfinished'), LengthError)
  assert.throws(() => parseCandidate('<prompt> </prompt>'))
})

test('valid, fenced and malformed legacy JSON never stop at an embedded quote', () => {
  const json = JSON.stringify({ prompt: markdown, changed: ['代码'] })
  assert.deepEqual(parseCandidate(json).gaps.changed, ['代码'])
  assert.equal(parseCandidate('结果如下：\n' + json).prompt, markdown)
  assert.equal(parseCandidate(fence + 'json\n' + json + '\n' + fence).prompt, markdown)
  assert.equal(parseCandidate('{"prompt":"' + markdown + '","added":[]}').prompt, markdown)
  assert.equal(parseCandidate('{"prompt":"使用 "A" 和 "B" 完成任务"}').prompt, '使用 "A" 和 "B" 完成任务')
})

test('plain Markdown and JSON examples stay intact', () => {
  for (const raw of [markdown, '示例 {"prompt":"inner"}\n继续改写其余内容', fence + 'js\nfn("hi")\n' + fence]) {
    assert.equal(parseCandidate(raw).prompt, raw)
  }
  assert.equal(parseCandidate('Optimized prompt: abc').prompt, 'abc')
})

test('only an explicit empty question list skips clarification', () => {
  for (const answer of ['[]', '{"questions":[]}', fence + 'json\n[]\n' + fence]) {
    assert.deepEqual(parseQuestions(answer), [])
  }
  for (const answer of ['{}', '{"questions":[null,"  "]}', '{"questions": [', 'none']) {
    assert.throws(() => parseQuestions(answer))
  }
  assert.deepEqual(parseQuestions('1. 输出到哪里？\n- 哪种语言？'), ['输出到哪里？', '哪种语言？'])
  assert.equal(parseQuestions(JSON.stringify({ questions: ['问'.repeat(300)] }))[0].length, 240)
})

test('all modes request readable parallel instructions while preserving dependencies and literal examples', () => {
  for (const mode of ['complete', 'polish', 'compress']) {
    const rules = systemPromptFor({ mode, taskType: 'agent' })
    assert.match(rules, /并列指令.*逐项换行.*连续编号/u)
    assert.match(rules, /因果.*紧跟.*单一短请求.*原编号/u)
  }
  const body = '核对接口。\n\n1. 保留 "id"。\n2. 兼容旧版。\n\n' + markdown
  assert.equal(parseCandidate('<prompt>\n' + body + '\n</prompt>').prompt, body)
})

test('modes share one stable prefix and keep completion rules out of polish and compression', () => {
  const request = parseRequest({
    ...base, budget: 12345, examples: [{ prompt: '例子甲' }],
    clarifications: [{ question: '问甲', answer: '答乙' }],
  })
  const complete = systemPromptFor(request)
  assert.equal(complete, systemPromptFor(base))
  assert.match(complete, /长期维护者/)
  assert.match(complete, /可验证的验收/)
  assert.doesNotMatch(complete, /12345|例子甲|答乙/)
  for (const value of ['12345', '例子甲', '问甲', '答乙']) assert.ok(userTextFor(request).includes(value))
  const prefix = complete.slice(0, complete.indexOf('</changes>') + '</changes>'.length)
  for (const mode of ['complete', 'polish', 'compress']) {
    for (const taskType of ['coding', 'writing', 'analysis', 'general', 'agent']) {
      const system = systemPromptFor({ mode, taskType })
      assert.ok(system.startsWith(prefix))
      assert.match(system, /IMPORTANT.*MUST/)
      if (mode !== 'complete') assert.doesNotMatch(system, /只补充|补足|保守补充|长期维护者/)
    }
  }
  const agent = systemPromptFor({ taskType: 'agent' })
  assert.match(agent, /原因.*完成标准.*权限.*资源.*暂停/)
  assert.doesNotMatch(agent, /每一步/)
  assert.match(systemPromptFor({ taskType: 'analysis' }), /口径/)
  assert.match(systemPromptFor({ taskType: 'writing' }), /读者/)
})

test('validation ignores polish budgets, keeps long targets and rejects prototype task names', () => {
  assert.equal(parseRequest({ ...base, mode: 'polish', budget: 500 }).budget, undefined)
  assert.doesNotMatch(userTextFor({ ...base, mode: 'polish', budget: 500 }), /500/)
  assert.equal(parseRequest({ ...base, budget: 20000 }).budget, 20000)
  assert.equal(parseRequest({ ...base, taskType: 'constructor' }).taskType, 'general')
  assert.equal(parseRequest({ ...base, candidates: 10 }).candidates, 3)
  assert.ok(parseRequest({ prompt: 'x' }).error)
})

function mockLLM(respond) {
  const calls = []
  return {
    calls,
    llm: {
      prepareCall(config, signal) {
        return {
          config,
          async *stream(options) {
            const text = options.messages[0].content[0].text
            const call = { ...options, text, slot: calls.length }
            calls.push(call)
            assert.equal(options.signal, signal)
            const result = await respond(call)
            if (typeof result === 'string') {
              yield { type: 'text-delta', text: result }
              yield { type: 'finish', reason: { kind: 'stop' } }
            } else {
              yield { type: 'finish', reason: result }
            }
          },
        }
      },
    },
  }
}

test('clarify uses task context, reasoning effort and a larger output allowance', async () => {
  const ctx = mockLLM(() => '[]')
  assert.deepEqual(await clarify(ctx, { ...base, effort: 'high' }, signal()), [])
  assert.match(ctx.calls[0].system, /接口契约/)
  assert.equal(ctx.calls[0].reasoningEffort, 'high')
  assert.ok(ctx.calls[0].maxTokens >= 4096)
  await clarify(ctx, { ...base, taskType: 'agent' }, signal())
  assert.match(ctx.calls[1].system, /权限/)
})

test('all candidates start before any resolves, share a prefix and keep their original order', async () => {
  const releases = []
  const ctx = mockLLM(() => new Promise((resolve) => releases.push(resolve)))
  const parent = signal()
  const work = optimizeAll(ctx, { ...base, candidates: 3 }, parent, { candidateMs: 500 })
  await tick()
  assert.equal(releases.length, 3)
  assert.equal(new Set(ctx.calls.map((call) => call.system)).size, 1)
  assert.equal(new Set(ctx.calls.map((call) => call.text)).size, 3)
  for (const call of ctx.calls) assert.ok(call.text.startsWith(userTextFor(base)))
  releases[2]('third')
  releases[1]('second')
  releases[0]('first')
  const result = await work
  assert.deepEqual(result.items.map((item) => item.prompt), ['first', 'second', 'third'])
  assert.equal(result.partial, false)
  assert.equal(getEventListeners(parent, 'abort').length, 0)
})

test('Chinese prose and extra Markdown around intact path markers keep all three candidates usable', async () => {
  const ctx = mockLLM(({ text, slot }) => {
    const token = text.match(/⟦DSH_REF_[^⟧]+⟧/u)[0]
    return ['请检查' + token + '并修复。', '请检查 `' + token + '`。', '请检查 ' + token + '。'][slot]
  })
  const result = await optimizeAll(ctx, { ...base, prompt: '检查 src/parser.js。', candidates: 3 }, signal())
  assert.equal(ctx.calls.length, 3)
  assert.equal(result.partial, false)
  assert.deepEqual(result.items.map((item) => item.prompt),
    ['请检查 src/parser.js 并修复。', '请检查 src/parser.js。', '请检查 src/parser.js。'])
  for (const item of result.items) {
    assert.deepEqual(item.anchors, [{ offset: 4, clipboardText: 'src/parser.js' }])
  }
})

test('only failed candidates retry with the same style, even with context disabled', async () => {
  const ctx = mockLLM(({ text, slot }) => {
    if (slot === 0) return '漏掉路径'
    if (slot === 1) return { kind: 'error', failure: { status: 429, message: 'busy' } }
    return '检查 ' + text.match(/⟦DSH_REF_[^⟧]+⟧/u)[0] + '。'
  })
  const result = await optimizeAll(ctx, { ...base, prompt: '检查 src/parser.js。', candidates: 3 }, signal())
  assert.equal(ctx.calls.length, 5)
  assert.match(ctx.calls[3].text, /上次输出的引用未通过校验[\s\S]*精炼直给/u)
  assert.equal(ctx.calls[4].text, ctx.calls[1].text)
  assert.equal(result.partial, false)
  assert.deepEqual(result.items.map((item) => item.index), [0, 1, 2])
  assert.ok(result.items.every((item) => item.anchors?.length === 1))
})

test('plain additions never reject a candidate or trigger a retry across rewrite modes', async () => {
  const additions = [
    '请按目标/过程/结果整理，提供 UI/UX 建议。',
    '比较 Windows/macOS/Linux，使用 Markdown/JSON 输出。',
    '给出“中文/英文”两个版本，日期使用 YYYY/MM/DD。',
    '核对 README.md、`index.js` 和 /api/auth。',
    '在 other/config.json、../output/ 和 "D:\\My Project\\index.ts" 之间比较。',
    '参考 docs/spec.md，另见 docs/spec.md。联系 me@example.com 或 @小明。',
  ]
  for (const mode of ['complete', 'polish', 'compress']) {
    for (const text of additions) {
      const ctx = mockLLM(() => '<prompt>' + text + '</prompt>')
      const result = await optimizeAll(ctx, { ...base, mode }, signal())
      assert.equal(ctx.calls.length, 1, text)
      assert.equal(result.partial, false)
      assert.equal(result.items[0].prompt, text)
      assert.equal(result.items[0].anchors, undefined)
    }
  }
})

test('new ordinary paths pass in parallel, selective retries and the joined long draft', async () => {
  const ctx = mockLLM(({ text }) => text.includes('精炼直给') ? '另读 other/config.json。' : '整理 UI/UX 需求。')
  for (const candidateIndices of [undefined, [0, 2]]) {
    const output = await optimizeAll(ctx, { ...base, candidates: 3, candidateIndices }, signal())
    assert.deepEqual(output.items.map((item) => item.index), candidateIndices ?? [0, 1, 2])
    assert.equal(output.partial, false)
  }
  assert.equal(ctx.calls.length, 5)
  const long = mockLLM(({ slot }) => slot === 0 ? '先检查 src/' : 'main.js，再总结目标/步骤/结果。')
  const joined = await optimizeAll(long, { ...base, prompt: '字'.repeat(7000) }, signal())
  assert.equal(long.calls.length, 2)
  assert.equal(joined.items[0].prompt, '先检查 src/main.js，再总结目标/步骤/结果。')
  assert.equal(joined.partial, false)
})

test('fabricated mentions, session links and markers remain blocked on an ordinary draft', async () => {
  for (const text of ['请看 @src/config.js', '请看 @"docs with space/note.md"', '请看 @"dir with space/file.md"', '引用 dsh-session:ImFiYyI',
    '代码 `dsh-session:ImFiYyI`', '伪造 ⟦DSH_REF_0123456789ab_0⟧', '残缺 ⟦DSH_REF_']) {
    const ctx = mockLLM(() => text)
    const result = await optimizeAll(ctx, base, signal())
    assert.equal(ctx.calls.length, 2, text)
    assert.equal(result.items[0].replaceable, false, text)
  }
})

test('a fabricated reference blocks only its own candidate', async () => {
  const ctx = mockLLM(({ text }) => text.includes('精炼直给') ? '另读 @other/config.json。' : '检查登录流程。')
  const result = await optimizeAll(ctx, { ...base, candidates: 3 }, signal())
  assert.equal(ctx.calls.length, 4)
  assert.equal(result.partial, true)
  assert.deepEqual(result.items[0], { index: 0, prompt: base.prompt, gaps: {}, replaceable: false })
  assert.deepEqual(result.items.slice(1).map((item) => item.prompt), ['检查登录流程。', '检查登录流程。'])
})

test('empty responses retry once without replaying earlier sections', async () => {
  const prompt = '甲'.repeat(6000) + '乙'.repeat(500)
  const ctx = mockLLM((call) => call.slot === 1 ? '<prompt> </prompt>' : echo(call))
  const result = await optimizeAll(ctx, { ...base, prompt }, signal())
  assert.equal(ctx.calls.length, 3)
  assert.equal(ctx.calls[1].text, ctx.calls[2].text)
  assert.equal(result.items[0].prompt, prompt)
  const empty = mockLLM(() => '')
  await assert.rejects(optimizeAll(empty, base, signal()), /没有返回文本/u)
  assert.equal(empty.calls.length, 2)
})

test('permanent failures do not retry and cancellation interrupts the retry delay', async () => {
  const denied = mockLLM(() => ({ kind: 'error', failure: { status: 401, message: 'denied' } }))
  await assert.rejects(optimizeAll(denied, base, signal()), /denied/u)
  assert.equal(denied.calls.length, 1)
  const parent = new AbortController()
  const busy = mockLLM(() => { throw Object.assign(new Error('offline'), { code: 'ECONNRESET' }) })
  const work = optimizeAll(busy, base, parent.signal)
  await tick()
  parent.abort()
  await assert.rejects(work, { name: 'AbortError' })
  assert.equal(busy.calls.length, 1)
})

for (const timeout of ['candidateMs', 'totalMs']) {
  test(timeout + ' returns partial success, aborting a stalled first call even if the adapter ignores it', async () => {
    const ctx = mockLLM(({ slot }) => slot === 0 ? new Promise(() => {}) : 'done')
    const result = await optimizeAll(ctx, { ...base, candidates: 3 }, signal(), { [timeout]: 25 })
    assert.equal(result.partial, true)
    assert.deepEqual(result.items.map((entry) => entry.index), [1, 2])
    assert.equal(ctx.calls[0].signal.aborted, true)
  })
}

test('all timed out, provider failures, and parent cancellation are distinct', async () => {
  const stalled = mockLLM(() => new Promise(() => {}))
  await assert.rejects(optimizeAll(stalled, base, signal(), { candidateMs: 15 }), TimeoutError)
  const failed = mockLLM(() => ({ kind: 'error', failure: { message: 'offline' } }))
  await assert.rejects(optimizeAll(failed, base, signal()), /offline/)
  const ctx = mockLLM(({ slot }) => slot === 1 ? 'done' : new Promise(() => {}))
  const parent = new AbortController()
  const work = optimizeAll(ctx, { ...base, candidates: 3 }, parent.signal)
  await tick()
  parent.abort()
  await assert.rejects(work, { name: 'AbortError' })
  assert.ok(ctx.calls[0].signal.aborted && ctx.calls[2].signal.aborted)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

function echo({ text }) {
  return '<prompt>' + text.split('待改写草稿\n').at(-1) + '</prompt><changes>{"changed":["措辞"]}</changes>'
}

test('large drafts preserve order, Unicode, whitespace, and proportional budgets across calls', async () => {
  const prompt = '首' + '😀'.repeat(4000) + '\r\n\r\n' + markdown.repeat(130) + '\n结尾'
  const ctx = mockLLM(echo)
  const result = await optimizeAll(ctx, parseRequest({ ...base, prompt, budget: 13000 }), signal())
  assert.equal(result.items[0].prompt, prompt)
  assert.deepEqual(result.items[0].gaps.changed, ['措辞'])
  assert.ok(ctx.calls.length > 2)
  const totals = ctx.calls.map(({ text }) => Number(/不超过 (\d+) 字/u.exec(text)[1]))
  assert.equal(totals.reduce((a, b) => a + b, 0), 13000)
  for (const { start, end } of splitDraft(prompt)) {
    assert.doesNotMatch(prompt.slice(start, end), /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
  }
})

test('a code example fitting the next block stays together even with blank lines', async () => {
  const code = fence + 'js\n' + 'const x = {a: "1"}\n\n'.repeat(100) + fence
  const prompt = 'a'.repeat(5500) + '\r\n' + code + '\n\n' + 'b'.repeat(6000)
  const ranges = splitDraft(prompt)
  assert.ok(ranges.some(({ start, end }) => prompt.slice(start, end).includes(code)))
  assert.ok(ranges.every(({ start, end }) => end > start && end - start <= 6000))
  const result = await optimizeAll(mockLLM(echo), { ...base, prompt }, signal())
  assert.equal(result.items[0].prompt, prompt)
})

test('a truncated or oversized section is split locally without retrying successful ranges', async () => {
  const prompt = '甲'.repeat(6000) + '乙'.repeat(4500)
  for (const reason of [{ kind: 'max-tokens' }, { kind: 'error', failure: { code: 'context_length_exceeded' } }]) {
    const ctx = mockLLM((call) => call.slot === 1 ? reason : echo(call))
    const result = await optimizeAll(ctx, { ...base, prompt }, signal())
    assert.equal(result.items[0].prompt, prompt)
    assert.equal(ctx.calls.length, 4)
  }
})

test('persistent truncation never returns an incomplete draft or retries indefinitely', async () => {
  const ctx = mockLLM(() => ({ kind: 'max-tokens' }))
  await assert.rejects(optimizeAll(ctx, { ...base, prompt: 'X'.repeat(8000) }, signal()), LengthError)
  assert.ok(ctx.calls.length <= 7)
})
