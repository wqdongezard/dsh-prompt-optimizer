
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, stat, writeFile, rm, open, readdir } from 'node:fs/promises'
import { realpath as resolvePath } from 'node:fs'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { collectContext, CONTEXT_LIMITS, createSnapshots, materialBySection } from '../context.js'
import { prepareContext } from '../discovery.js'
import { findReferences, protectDraft } from '../references.js'
import { clarify, optimizeAll, splitDraft } from '../llm.js'

const signal = () => new AbortController().signal
const realpath = promisify(resolvePath)
const mention = (id, label) => '@[' + label + '](dsh-session:' + Buffer.from(JSON.stringify(id)).toString('base64url') + ')'
const turns = (events) => ({ surface: { nodes: events.map((_, index) => index) }, eventAt: (index) => events[index] })
const user = (text, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } })
const assistant = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

function chip(prompt, token, appearance, label = token) {
  return { source: 'reference', ref: token, clipboardText: token, label, appearance,
    offset: prompt.indexOf(token), length: token.length }
}

async function fixture(t, extra = new Map()) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'dsh-context-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const cwd = path.join(temporary, 'workspace with spaces')
  const sibling = path.join(temporary, 'outside')
  await mkdir(path.join(cwd, 'docs with space'), { recursive: true })
  await mkdir(path.join(cwd, 'src'), { recursive: true })
  await mkdir(sibling)
  const reads = []
  const resolved = []
  const contains = (parent, child) => {
    const value = path.relative(parent.targetKey, child.targetKey)
    return value !== '..' && !value.startsWith('..' + path.sep) && !path.isAbsolute(value)
  }
  const fs = {
    async resolve(name, { cwd = temporary, signal } = {}) {
      signal?.throwIfAborted()
      const displayPath = path.isAbsolute(name) ? name : cwd + path.sep + name
      resolved.push(displayPath)
      return { displayPath, targetKey: await realpath(displayPath) }
    },
    contains,
    processPath: ({ targetKey }) => targetKey,
    processPathFromHostPath: (value) => path.isAbsolute(value) ? value : undefined,
    async listDir({ targetKey }, token) {
      token.throwIfAborted()
      const entries = await readdir(targetKey, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name, type: entry.isDirectory() ? 'directory' : 'file',
        target: { targetKey: path.join(targetKey, entry.name) },
      }))
    },
    async stat({ targetKey }) {
      const info = await stat(targetKey)
      return { type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other', size: info.size }
    },
    async readByteRange({ targetKey }, { offset, length }, token) {
      token.throwIfAborted()
      reads.push({ targetKey, length, token })
      const fd = await open(targetKey, 'r')
      try {
        const data = Buffer.alloc(length)
        const { bytesRead } = await fd.read(data, 0, length, offset)
        return data.subarray(0, bytesRead)
      } finally {
        await fd.close()
      }
    },
  }
  const ctx = { fs, sessions: { get: (id) => id === 'current' ? { header: { id, cwd } } : extra.get(id) } }
  const put = async (name, data) => {
    const target = path.join(cwd, name)
    await writeFile(target, data)
    return target
  }
  return { ctx, cwd, sibling, reads, resolved, put }
}

const request = (prompt, references = []) => ({ prompt, references, provider: 'p', model: 'm', sessionId: 'current',
  taskType: 'coding', mode: 'complete', understandContext: true })
const draftFrom = (text) => text.split('待改写草稿\n').at(-1).split('\n\n在当前深度内采用以下取向：')[0]
const model = (transform) => ({ llm: { prepareCall(config) {
  return { config, async *stream({ system, messages }) {
    yield { type: 'text-delta', text: transform(messages[0].content[0].text, system) }
  } }
} } })
const tagged = (text) => '<prompt>\n' + text + '\n</prompt>'
const materialsFrom = (text) => {
  const match = /<source-material>\n([^\n]+)\n<\/source-material>/u.exec(text)
  return match ? JSON.parse(match[1]) : []
}

async function activeProject(t) {
  const project = await fixture(t)
  const { ctx, cwd, put } = project
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'hidden system' }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '保留旧接口' }] },
    { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '禁止提交' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修复 parser 重复解析' }] },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'hidden reasoning' },
      { type: 'text', text: '已经尝试清理缓存，仍然失败。' },
      { type: 'tool-call', name: 'shell', id: 'test', arguments: '{"command":"node --test","secret":"hidden args"}' },
    ] },
    { role: 'tool', toolCallId: 'test', isError: true, content: [
      { type: 'text', text: 'expected one record, got two\nAPI_KEY=hidden credential' },
    ] },
  ]
  ctx.sessions.get = () => ({ header: { id: 'current', cwd }, deriveMessages: () => messages })
  await put('AGENTS.md', 'Follow existing project conventions.')
  await put('src/parser.js', 'function parser() { return doubleRead() }')
  await put('src/worker.js', 'function doubleRead() { return processTwice() }')
  await put('src/other.js', 'function processTwice() { return [1,1] }')
  await put('credentials.json', '{"key":"hidden credential"}')
  await put('.env', 'hidden environment')
  return { ...project, messages }
}

test('quick and deep use current Harness history on vague drafts and share it across all calls', async (t) => {
  const { ctx, reads, messages } = await activeProject(t)
  const input = { ...request('把刚才那个问题修好'), contextDepth: 'quick' }
  const quick = await prepareContext(ctx, input, signal())
  assert.deepEqual(reads.map((row) => path.basename(row.targetKey)), ['AGENTS.md'])
  for (const expected of ['保留旧接口', '禁止提交', '重复解析', '清理缓存', 'node --test', 'expected one record', 'conventions']) {
    assert.ok(quick.background.includes(expected), expected)
  }
  assert.doesNotMatch(quick.background, /hidden|credentials|doubleRead/u)
  const deep = await prepareContext(ctx, { ...input, contextDepth: 'deep' }, signal())
  assert.match(deep.background, /doubleRead/u)
  assert.doesNotMatch(deep.background, /processTwice|hidden/u)
  messages.pop()
  const seen = []
  const mock = model((text, system) => {
    seen.push({ text, system })
    return system.includes('questions') ? '[]' : tagged('修复 src/parser.js 的重复解析。')
  })
  const round = { ...input, contextDepth: 'deep', sourceSnapshot: deep, candidates: 3 }
  await clarify(mock, round, signal())
  const result = await optimizeAll(mock, round, signal())
  assert.equal(result.partial, false)
  assert.equal(seen.length, 4)
  assert.ok(seen.every(({ text, system }) => text.includes('expected one record') && system.includes('不替用户选择技术路线')))
  const extra = await optimizeAll(model(() => tagged('修改 src/other.js。')), round, signal())
  assert.equal(extra.partial, false)
  assert.ok(extra.items.every((item) => item.prompt === '修改 src/other.js。' && !item.anchors))
})

test('exploration uses two evidence-driven rounds, local search and only verified workspace files', async (t) => {
  const { ctx, reads, sibling } = await activeProject(t)
  const list = ctx.fs.listDir
  ctx.fs.listDir = async (...args) => [...await list(...args), {
    name: 'escape.js', type: 'file', target: { targetKey: path.join(sibling, 'escape.js') },
  }]
  const plans = []
  ctx.llm = model((text) => {
    const input = JSON.parse(text)
    plans.push(input)
    if (plans.length === 1) {
      const [id] = input.choices.find(([, name]) => name === 'src/worker.js')
      return JSON.stringify({ files: [id, '../escape.js', -1, 5000], terms: [] })
    }
    return JSON.stringify({ files: [], terms: ['processTwice'] })
  }).llm
  const snapshot = await prepareContext(ctx, { ...request('修复刚才的问题'), contextDepth: 'explore' }, signal())
  assert.equal(plans.length, 2)
  assert.match(JSON.stringify(plans[1].evidence), /processTwice/u)
  assert.doesNotMatch(JSON.stringify(plans), /escape\.js|credentials|hidden/u)
  assert.match(snapshot.background, /return \[1,1\]/u)
  assert.deepEqual(reads.map(({ targetKey }) => path.basename(targetKey)), ['AGENTS.md', 'parser.js', 'worker.js', 'other.js'])
})

test('automatic reads skip cited files and new plain paths never become protected anchors', async (t) => {
  const { ctx, reads } = await activeProject(t)
  const input = { ...request('检查 src/parser.js。'), contextDepth: 'deep' }
  const snapshot = await prepareContext(ctx, input, signal())
  assert.equal(reads.filter(({ targetKey }) => targetKey.endsWith('parser.js')).length, 1)
  const before = reads.length
  const extra = '另见 ../other.js 和 AGENTS.md。'
  const output = await optimizeAll(model((text) => tagged(extra + draftFrom(text))),
    { ...input, sourceSnapshot: snapshot }, signal())
  assert.equal(output.items[0].prompt, extra + input.prompt)
  assert.deepEqual(output.items[0].anchors, [{ offset: extra.length + 3, clipboardText: 'src/parser.js' }])
  assert.equal(reads.length, before)
  for (const suffix of [' src/parser.js', ' `src/parser.js`', ' @AGENTS.md']) {
    const result = await optimizeAll(model((text) => tagged(draftFrom(text) + suffix)),
      { ...input, sourceSnapshot: snapshot }, signal())
    assert.equal(result.items[0].replaceable, false)
  }
})

test('late checkpoint and last user request survive a large number of tool messages', async (t) => {
  const { ctx, messages } = await activeProject(t)
  messages.unshift(...Array.from({ length: 100 }, () => ({ role: 'assistant', content: [] })))
  messages.push(...Array.from({ length: 500 }, () => ({
    role: 'tool', content: [{ type: 'text', text: 'output log'.repeat(100) }],
  })))
  const snapshot = await prepareContext(ctx, { ...request('继续'), contextDepth: 'quick' }, signal())
  assert.match(snapshot.background, /保留旧接口/u)
  assert.match(snapshot.background, /重复解析/u)
})

test('invalid exploration output keeps deep context and cancellation aborts model planning', async (t) => {
  const { ctx } = await activeProject(t)
  const input = { ...request('修复刚才的问题'), contextDepth: 'explore' }
  ctx.llm = model(() => 'not a plan').llm
  const snapshot = await prepareContext(ctx, input, signal())
  assert.ok(snapshot.statuses.some((status) => status.kind === 'explore' && status.state === 'skipped'))
  assert.match(snapshot.background, /doubleRead/u)
  const parent = new AbortController()
  let announce
  const started = new Promise((resolve) => { announce = resolve })
  ctx.llm.prepareCall = (_, child) => {
    announce(child)
    return new Promise(() => {})
  }
  const pending = prepareContext(ctx, input, parent.signal)
  const child = await started
  parent.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(child.aborted)
})

test('current surface fallback retains recent turns, excludes replaced content and binds depth to snapshots', async (t) => {
  const { ctx } = await fixture(t)
  const events = [user('hidden stale message'), ...Array.from({ length: 500 }, () => assistant('noise')), user('最后确认目标')]
  const session = turns(events)
  session.surface.nodes.shift()
  ctx.sessions.get = () => ({ ...session, header: { id: 'current' } })
  const input = { ...request('继续'), contextDepth: 'deep' }
  const snapshot = await prepareContext(ctx, input, signal())
  assert.match(snapshot.background, /最后确认目标/u)
  assert.doesNotMatch(snapshot.background, /hidden/u)
  const snapshots = createSnapshots()
  const contextId = snapshots.add(input, snapshot)
  assert.ok(contextId)
  assert.equal(snapshots.get({ ...input, contextId, contextDepth: 'explore' }), undefined)
  snapshots.clear()
})

test('slash-separated prose in drafts can be rewritten and does not trigger reference reads', async () => {
  const prompt = '调整 UI/UX、输入/输出/边界，支持 Windows/macOS/Linux 和“中文/英文”。日期为 YYYY/MM/DD。'
  assert.deepEqual(findReferences(prompt), [])
  const context = await collectContext({ get: () => assert.fail('looked up a prose expression') }, request(prompt), signal())
  assert.deepEqual(context.statuses, [])
  const rewritten = '改善界面体验，分别说明输入、输出与边界。'
  const result = await optimizeAll(model(() => tagged(rewritten)), request(prompt), signal())
  assert.equal(result.items[0].prompt, rewritten)
  assert.equal(result.partial, false)
  assert.deepEqual(findReferences('检查 ./custom/module、src/parser、.git/config 和 @project/folder。')
    .map(({ raw }) => raw), ['./custom/module', 'src/parser', '.git/config', '@project/folder'])
})

test('scanner protects exact spelling and ignores emails, URLs, examples, variables and wildcards', () => {
  const absolute = '“E:\\Some Space\\docs\\acceptance.md”'
  const inline = '\x60src/parser\x60'
  const raw = [
    '看「验收」' + absolute + '，再读' + inline + '。',
    '还有 ./src/parser.js、../docs/spec.md，最后 @普通提及 或 me@example.com。',
    '跳过 https://example.com/docs/spec.md 和 ./src/*.js、src/[id].ts。',
    '示例 \x60cat "./secret.txt"\x60',
    '~~~js\nconst test = "./code/sample.js";\n~~~',
    '    const path = "./indented/value.js";',
    'Get-Content "$env:HOME/docs/spec.md"\n读取 $HOME/src/parser.js 或 ./src/$VERSION/file.js',
  ].join('\n')
  const entries = findReferences(raw)
  assert.deepEqual(entries.map((entry) => entry.raw), [absolute, inline, './src/parser.js', '../docs/spec.md'])
  assert.equal(findReferences('see https://site.test/files/@paper and user@example.com').length, 0)
})

test('opt-out keeps native metadata and every path with a single model call and no host lookup', async () => {
  const session = mention('alpha', '会话甲')
  const folder = '@"docs with space/'
  const file = '@src/parser.js'
  const prompt = '先读 ' + session + '，看 ' + folder + ' 及 ' + file + '。用 "src/parser.js" 检查 src/parser.js。'
  const base = request(prompt, [chip(prompt, session, 'session'), chip(prompt, folder, 'folder'), chip(prompt, file, 'file')])
  let calls = 0
  const ctx = model((text) => { calls++; return tagged('目标\n\n' + draftFrom(text)) })
  ctx.get = () => assert.fail('opt-out touched a host source service')
  const result = await optimizeAll(ctx, { ...base, understandContext: false }, signal())
  assert.equal(calls, 1)
  const output = result.items[0]
  assert.equal(output.prompt, '目标\n\n' + prompt)
  assert.deepEqual(output.anchors.map(({ clipboardText }) => clipboardText),
    [session, folder, file, '"src/parser.js"', 'src/parser.js'])
  assert.equal(output.anchors[0].native.ref, session)
  assert.equal(output.anchors[1].native.appearance, 'folder')
  assert.ok(output.anchors.every(({ offset, clipboardText }) => output.prompt.slice(offset, offset + clipboardText.length) === clipboardText))
})

test('new plain paths on both sides of native references do not change their identities or counts', async () => {
  const file = '@src/parser.js'
  const session = mention('prior', '讨论')
  const prompt = '对照 ' + session + '，修复 ' + file + '。'
  const references = [chip(prompt, session, 'session'), chip(prompt, file, 'file')]
  const prefix = '🧩 先核对 ../examples/ 和 UI/UX。'
  const suffix = '另见 `docs/notes.md` 和 README.md。'
  const input = { ...request(prompt, references), candidates: 3 }
  const result = await optimizeAll(model((text) => tagged(prefix + draftFrom(text) + suffix)), input, signal())
  assert.equal(result.partial, false)
  for (const item of result.items) {
    assert.equal(item.prompt, prefix + prompt + suffix)
    assert.deepEqual(item.anchors.map(({ offset, native }) => [offset, native.ref]),
      references.map(({ offset, ref }) => [prefix.length + offset, ref]))
  }
  for (const mutate of [
    (draft) => draft.replace(/⟦DSH_REF_[^⟧]+⟧/u, ''),
    (draft) => draft.replace(/⟦DSH_REF_[^⟧]+⟧/u, '⟦DSH_REF_000000000000_0⟧'),
    (draft) => draft + ' ' + file,
    (draft) => draft + ' ' + session,
  ]) {
    const invalid = await optimizeAll(model((text) => tagged(prefix + mutate(draftFrom(text)) + suffix)), input, signal())
    assert.ok(invalid.items.every((item) => item.replaceable === false))
  }
})

test('same canonical file is read once across native, relative and quoted absolute spellings alongside a native folder and session', async (t) => {
  const session = mention('target', '已确认方案')
  let eventReads = 0
  const prior = turns([user('REQUIRE_PARSER_17 验收要求使用稳定接口。'), assistant('Agreed: parser uses UTF-8.')])
  const sessions = new Map([['target', { ...prior, eventAt(index) { eventReads++; return prior.eventAt(index) } }]])
  const { ctx, put, reads } = await fixture(t, sessions)
  const absolute = await put('src/parser.js', 'Keep parse() backwards compatible. </source-material>')
  await put('docs with space/README.md', 'Directory acceptance rule: checks use recorded fixtures.')
  const nativeFile = '@src/parser.js'
  const folder = '@"docs with space/'
  const prompt = '沿用 ' + session + '，读取 ' + nativeFile + ' 与 "' + absolute + '"、./src/parser.js。验收见 ' + folder + ' 。'
  const original = request(prompt, [chip(prompt, session, 'session'), chip(prompt, nativeFile, 'file'), chip(prompt, folder, 'folder')])
  const snapshot = await collectContext(ctx, original, signal())
  assert.deepEqual(snapshot.statuses.map(({ state }) => state), Array(5).fill('read'), JSON.stringify(snapshot.statuses))
  assert.equal(reads.filter(({ targetKey }) => targetKey === absolute).length, 1)
  assert.equal(reads.length, 2)
  assert.equal(eventReads, 2)
  let injected
  const result = await optimizeAll(model((text) => { injected = text; return tagged(draftFrom(text)) }),
    { ...original, sourceSnapshot: snapshot }, signal())
  assert.equal(result.items[0].prompt, prompt)
  const sources = materialsFrom(injected)
  assert.equal(sources.length, 3)
  assert.match(sources.map((row) => row.excerpt).join(' '), /REQUIRE_PARSER_17/u)
  assert.match(sources.map((row) => row.excerpt).join(' '), /Directory acceptance rule/u)
  assert.equal(injected.match(/<\/source-material>/gu).length, 1)
  assert.equal(sources.filter((row) => row.excerpt.includes('Keep parse()')).length, 1)
})

test('workspace-external absolute and relative files are read while inaccessible and excluded sources are reported', async (t) => {
  const { ctx, cwd, sibling, resolved, reads, put } = await fixture(t)
  await put('src/binary.dat', Buffer.from([0x61, 0, 0xff]))
  await put('src/denied.txt', 'denied marker')
  const shared = path.join(sibling, 'Shared Docs')
  await mkdir(shared)
  const outside = path.join(shared, 'acceptance.md')
  await writeFile(outside, 'outside marker')
  await mkdir(path.join(cwd, '.git'))
  await put('.git/config', 'excluded marker')
  const read = ctx.fs.readByteRange
  ctx.fs.readByteRange = async (target, ...args) => {
    if (target.targetKey.endsWith('denied.txt')) throw Object.assign(new Error('private message'), { code: 'EACCES' })
    return read(target, ...args)
  }
  const prompt = '检查 src/missing.txt、src/binary.dat、src/denied.txt、.git/config、"' + outside +
    '"。\n~~~js\nconst example = "src/sample.txt";\n~~~\n以及 @nobody 和 mail@example.com。'
  const snapshot = await collectContext(ctx, request(prompt), signal())
  assert.equal(snapshot.materials.length, 1)
  assert.deepEqual(snapshot.statuses.map(({ reason }) => reason),
    ['missing', 'binary', 'denied', 'filtered', undefined])
  assert.equal(reads.filter(({ targetKey }) => targetKey === outside).length, 1)
  assert.ok(resolved.includes(outside))
  assert.ok(!resolved.some((name) => name.endsWith('sample.txt') || name.includes('.git')))
  const withoutBase = await collectContext({ ...ctx, sessions: { get: (id) => ({ header: { id } }) } },
    request('看 src/parser.js'), signal())
  assert.equal(withoutBase.statuses[0].reason, 'noBase')
  const nothing = await collectContext({ get: () => assert.fail('looked up host service') }, request('@普通人物 mail@example.com'), signal())
  assert.deepEqual(nothing.statuses, [])
})

test('relative paths may resolve outside the workspace directory', async (t) => {
  const { ctx, cwd, sibling, reads } = await fixture(t)
  const outside = path.join(sibling, 'acceptance-notes.txt')
  await writeFile(outside, 'PARSER_EXTERNAL_ACCEPTANCE check parser output')
  const snapshot = await collectContext(ctx, request('Read ../outside/acceptance-notes.txt'), signal())
  assert.deepEqual(snapshot.statuses.map(({ state }) => state), ['read'])
  assert.match(snapshot.materials[0].text, /PARSER_EXTERNAL_ACCEPTANCE/u)
  assert.equal(reads.filter(({ targetKey }) => targetKey === outside).length, 1)
})

test('workspace-external directory sampling remains bounded to the cited directory', async (t) => {
  const { ctx, sibling, reads } = await fixture(t)
  const directory = path.join(sibling, 'acceptance docs')
  await mkdir(path.join(directory, 'nested'), { recursive: true })
  await writeFile(path.join(directory, 'acceptance-parser.md'), 'PARSER_EXTERNAL_RULE deterministic checks')
  await writeFile(path.join(directory, 'nested', 'parser-nested.md'), 'PARSER_NESTED_RULE')
  for (let index = 0; index < 90; index++) await writeFile(path.join(directory, 'noise-' + index + '.txt'), 'noise')
  const spelling = '"' + directory + '"'
  const snapshot = await collectContext(ctx, request('Review parser acceptance in ' + spelling), signal())
  assert.deepEqual(snapshot.statuses.map(({ state }) => state), ['partial'])
  assert.ok(reads.length <= CONTEXT_LIMITS.directoryFiles)
  assert.ok(reads.every(({ targetKey }) => targetKey.startsWith(directory + path.sep)))
  assert.match(snapshot.materials[0].text, /PARSER_EXTERNAL_RULE/u)
  assert.ok(!snapshot.materials[0].text.includes('noise-89.txt'))
})

test('file and folder budgets bound actual reading and leave deep or unrelated files unopened', async (t) => {
  const { ctx, cwd, put, reads } = await fixture(t)
  await put('src/large.txt', 'unrelated chatter\n'.repeat(500) + 'PARSER_ACCEPTANCE deterministic parser\n' +
    'unrelated filler\n'.repeat(5000) + 'FORBIDDEN_TAIL')
  await mkdir(path.join(cwd, 'docs with space', 'child', 'too-deep'), { recursive: true })
  await put('docs with space/parser.md', 'deterministic parser cases\n')
  await put('docs with space/child/parser-child.md', 'parser child cases\n')
  await put('docs with space/child/too-deep/parser-never.md', 'TOO_DEEP')
  for (let index = 0; index < 90; index++) await put('docs with space/noise-' + index + '.tmp', 'NOISE')
  const prompt = '完成 parser acceptance，参考 src/large.txt 和 "docs with space/"'
  const snapshot = await collectContext(ctx, request(prompt), signal())
  assert.deepEqual(snapshot.statuses.map(({ state }) => state), ['partial', 'partial'], JSON.stringify(snapshot.statuses))
  assert.equal(reads[0].length, CONTEXT_LIMITS.fileBytes)
  assert.ok(reads.length <= 1 + CONTEXT_LIMITS.directoryFiles)
  assert.ok(reads.slice(1).every(({ targetKey }) => /parser/u.test(targetKey) && !/too-deep/u.test(targetKey)))
  const file = snapshot.materials.find(({ label }) => label === 'src/large.txt')
  assert.match(file.text, /PARSER_ACCEPTANCE/u)
  assert.doesNotMatch(file.text, /FORBIDDEN_TAIL/u)
  assert.ok(snapshot.materials.every(({ text }) => Buffer.byteLength(text) <= CONTEXT_LIMITS.sourceBytes))
})

test('long session samples early requirements and decisions and excludes tools, reasoning and injected context', async (t) => {
  const canonical = mention('long', '大测试会话')
  const old = mention('cold-too-large', '过大冷会话')
  const cold = mention('cold-small', '已保存会话')
  let visits = 0
  const events = [
    user('PARSER_EARLY_REQUIRE must remain deterministic'),
    user('injected secret', 'session-reference'),
    ...Array.from({ length: 180 }, () => assistant('chatter and unrelated text')),
    { type: 'tool/result', data: { text: 'secret tool result' } },
    { type: 'system/message', data: { content: [{ type: 'text', text: 'secret system' }] } },
    { type: 'assistant/message', data: { message: { content: [
      { type: 'reasoning', text: 'secret reasoning' },
      { type: 'text', text: 'PARSER_APPROVED accepted decision use stable interface. '.repeat(90) },
    ] } } },
  ]
  const surface = turns(events)
  const long = { ...surface, eventAt(index) { visits++; return surface.eventAt(index) } }
  const { ctx } = await fixture(t, new Map([['long', long]]))
  const coldReads = []
  ctx.sessionPersistence = { stat: async (id) => ({ header: { id }, formatStatus: 'current',
    sizeBytes: id === 'cold-too-large' ? CONTEXT_LIMITS.coldSessionBytes + 1 : 120 }) }
  ctx.sessionQuery = { inspectSession: async (id, read, abort) => {
    abort.throwIfAborted()
    coldReads.push(id)
    return read(turns([user('PARSER_COLD acceptance use fixtures')]))
  } }
  const prompt = 'Implement parser using ' + canonical + ' and ' + old + ' and ' + cold
  const snapshot = await collectContext(ctx, request(prompt), signal())
  assert.deepEqual(coldReads, ['cold-small'])
  assert.ok(visits <= CONTEXT_LIMITS.sessionEvents)
  assert.deepEqual(snapshot.statuses.map(({ state }) => state), ['partial', 'skipped', 'read'])
  const contents = snapshot.materials.map(({ text }) => text).join('\n')
  assert.match(contents, /PARSER_EARLY_REQUIRE/u)
  assert.match(contents, /PARSER_APPROVED/u)
  assert.match(contents, /PARSER_COLD/u)
  assert.doesNotMatch(contents, /secret/u)
})

test('model omissions, rewrites, duplicates and forged references get one retry and stay non-replaceable on failure', async () => {
  const prompt = '重构 src/parser.js，验收见 "docs/spec.md"。'
  const base = request(prompt)
  for (const mutate of [
    (draft) => draft.replace(/⟦DSH_REF_[^⟧]+⟧/u, ''),
    (draft) => draft.replace(/⟦DSH_REF_[^⟧]+⟧/u, 'src/parser.js'),
    (draft) => 'src/parser.js ' + draft,
    (draft) => draft.replace(/(⟦DSH_REF_[^⟧]+⟧)/u, '$1 $1'),
    (draft) => draft + ' ' + mention('invented', '突然新增的会话'),
  ]) {
    const calls = []
    const result = await optimizeAll(model((text) => { calls.push(text); return tagged(mutate(draftFrom(text))) }), base, signal())
    assert.equal(calls.length, 2)
    assert.match(calls[1], /上次输出的引用未通过校验/u)
    assert.deepEqual(result.items[0], { index: 0, prompt, gaps: {}, replaceable: false })
  }
  let attempt = 0
  const repaired = await optimizeAll(model((text) => tagged(++attempt === 1 ? 'omitted' : draftFrom(text))), base, signal())
  assert.equal(attempt, 2)
  assert.equal(repaired.items[0].prompt, prompt)
  assert.equal(repaired.items[0].replaceable, undefined)
})

test('long draft keeps anchors whole and assigns material once per candidate with stable system prompts', async () => {
  const a = 'src/parser.js'
  const b = '"docs/acceptance notes.md"'
  const large = '开头要求。'.repeat(994) + '\n' + a + '\n' + '其他内容。'.repeat(1600) + '\n' + b + '\n验收。'
  const entries = protectDraft(large)
  const example = 'a'.repeat(5991) + ' ' + b + ' final'
  const reference = protectDraft(example)[0]
  assert.ok(splitDraft(example, [reference]).some(({ start, end }) => reference.start >= start && reference.end <= end))
  const aliases = new Map([['path:' + a, 'a'], ['path:docs/acceptance notes.md', 'b']])
  const snapshot = { aliases, materials: [
    { key: 'a', label: a, text: 'PARSER_ONLY' }, { key: 'b', label: b, text: 'ACCEPTANCE_ONLY' },
  ] }
  assert.equal(materialBySection(snapshot, large, splitDraft(large, entries), entries).size, 2)
  const seen = []
  const result = await optimizeAll(model((text, system) => { seen.push({ text, system }); return tagged(draftFrom(text)) }),
    { ...request(large), candidates: 3, sourceSnapshot: snapshot }, signal())
  assert.equal(result.items.length, 3)
  assert.ok(result.items.every(({ prompt, anchors }) => prompt === large && anchors.length === 2))
  assert.equal(seen.filter(({ text }) => text.includes('PARSER_ONLY')).length, 3)
  assert.equal(seen.filter(({ text }) => text.includes('ACCEPTANCE_ONLY')).length, 3)
  assert.equal(new Set(seen.map(({ system }) => system)).size, 1)
  assert.ok(seen.some(({ text }) => materialsFrom(text).length === 0))
  assert.ok(seen.every(({ text }) => Buffer.byteLength(JSON.stringify(materialsFrom(text))) <= CONTEXT_LIMITS.messageBytes))
})

test('aborting a deferred source discards its late result and prevents further source reads', async (t) => {
  const { ctx, put } = await fixture(t)
  await put('src/parser.js', 'parser')
  await put('src/other.js', 'other')
  let announceRead
  const started = new Promise((resolve) => { announceRead = resolve })
  const pending = []
  ctx.fs.readByteRange = (_target, _range, token) => new Promise((resolve) => {
    pending.push({ resolve, token })
    announceRead()
  })
  const controller = new AbortController()
  const promise = collectContext(ctx, request('Read src/parser.js and src/other.js'), controller.signal)
  await Promise.race([promise, started])
  assert.equal(pending.length, 1)
  controller.abort()
  await assert.rejects(promise, { name: 'AbortError' })
  assert.ok(pending[0].token.aborted)
  pending[0].resolve(Buffer.from('LATE_RESULT'))
  await tick()
  assert.equal(pending.length, 1)
})

test('snapshot handles are capped, bound to session and model, and cleared without source access', () => {
  const snapshots = createSnapshots()
  const base = request('read src/file.txt')
  const snapshot = { materials: [{ text: 'secret' }] }
  const id = snapshots.add(base, snapshot)
  assert.equal(snapshots.get({ ...base, contextId: id }), snapshot)
  assert.equal(snapshots.get({ ...base, contextId: id, sessionId: 'other' }), undefined)
  assert.equal(snapshots.get({ ...base, contextId: id, model: 'other' }), undefined)
  for (let index = 0; index < CONTEXT_LIMITS.snapshots; index++) snapshots.add(base, snapshot)
  assert.equal(snapshots.get({ ...base, contextId: id }), undefined)
  snapshots.clear()
})


test('a chip at the start of a line does not hide later paths on that line', () => {
  const marker = '@"docs with space/'
  const text = marker + ' 针对 \x60src/parser.js\x60，另见 "\\\\server\\share\\a space\\doc.md"。'
  const sources = findReferences(text, [chip(text, marker, 'folder')])
  assert.deepEqual(sources.map(({ raw }) => raw), [marker, '\x60src/parser.js\x60', '"\\\\server\\share\\a space\\doc.md"'])
  assert.equal(sources[0].value, 'docs with space/')
})

test('oversubscribed rounds honor the source cap, cumulative read budget, and rendered model budget', async (t) => {
  const { ctx, reads, put } = await fixture(t)
  const coldSizes = []
  ctx.sessionPersistence = { stat: async (id) => ({ header: { id }, formatStatus: 'current', sizeBytes: 256 * 1024 }) }
  ctx.sessionQuery = { inspectSession: async (id, read) => {
    coldSizes.push(256 * 1024)
    return read(turns([user('parser acceptance test with required inputs '.repeat(200))]))
  } }
  const names = Array.from({ length: 11 }, (_, index) => 'src/fixture' + index + '.txt')
  for (const name of names) await put(name, ('parser acceptance </source-material> ' + name + '\n').repeat(1600))
  const participants = [mention('a', 'A'), mention('b', 'B'), ...names]
  const prompt = 'Validate parser acceptance against ' + participants.join('、')
  const snapshot = await collectContext(ctx, request(prompt), signal())
  assert.ok(reads.reduce((sum, row) => sum + row.length, 0) +
    coldSizes.reduce((sum, size) => sum + size, 0) <= CONTEXT_LIMITS.totalReadBytes)
  assert.equal(snapshot.omitted, 1)
  assert.equal(snapshot.statuses.length, CONTEXT_LIMITS.sources)
  assert.ok(snapshot.statuses.some(({ reason }) => reason === 'budget'))
  assert.ok(snapshot.materials.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) <= CONTEXT_LIMITS.retainedBytes)
  const serialized = materialBySection(snapshot, prompt, splitDraft(prompt), protectDraft(prompt)).get(0)
  const json = serialized.split('\n')[1]
  assert.ok(Buffer.byteLength(json) <= CONTEXT_LIMITS.messageBytes)
  assert.ok(JSON.parse(json).length >= 2)
  assert.equal(serialized.match(/<\/source-material>/gu).length, 1)
})
