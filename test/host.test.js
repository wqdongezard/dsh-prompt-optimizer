import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import path, { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { apply, inject, name } from '../index.js'
import { createLibrary, LibraryConflict, writeLibrary } from '../library.js'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-optimizer-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'prompt-optimizer')
  return { home, dir, file: join(dir, 'library.json'), library: createLibrary(home) }
}

test('legacy v1 files read without migration and retain optional task types', async (t) => {
  const { library, file } = await fixture(t)
  const legacy = { id: 'a', prompt: '# 第一行\n第二行', createdAt: '2020-01-01' }
  await writeLibrary(file, [legacy, { id: 'b', prompt: 'b', taskType: 'unknown' }])
  const original = await readFile(file, 'utf8')
  const entries = await library.list()
  assert.deepEqual(entries[0], { ...legacy, title: '第一行' })
  assert.equal(Object.hasOwn(entries[1], 'taskType'), false)
  assert.equal(await readFile(file, 'utf8'), original)
  const { item } = await library.save({ prompt: 'new', taskType: 'agent', title: '  自定  ' })
  assert.equal(item.title, '自定')
  assert.equal((await library.list())[0].taskType, 'agent')
  assert.equal((await library.list())[1].taskType, undefined)
})

test('queued atomic writes preserve concurrent saves and deduplicate without renaming', async (t) => {
  const { library, file, dir } = await fixture(t)
  assert.deepEqual(await library.list(), [])
  const results = await Promise.all(Array.from({ length: 15 }, (_, i) =>
    library.save({ prompt: 'draft ' + (i % 10), title: 'title ' + i })))
  assert.equal(results.filter((result) => result.duplicate).length, 5)
  assert.equal(results[10].item.title, 'title 0')
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.items.length, 10)
  assert.equal(new Set(disk.items.map((item) => item.id)).size, 10)
  assert.deepEqual(await readdir(dir), ['library.json'])
})

test('rename checks the id and original prompt, preserves metadata, and supports automatic titles', async (t) => {
  const { library } = await fixture(t)
  const { item } = await library.save({ prompt: '1. 测试\n内容', taskType: 'coding', title: 'X'.repeat(90) })
  assert.equal(item.title.length, 60)
  const result = await library.save({ ...item, title: '重命名' })
  assert.deepEqual(result.item, { ...item, title: '重命名' })
  assert.equal((await library.save({ ...item, title: '' })).item.title, '测试')
  await assert.rejects(library.save({ ...item, prompt: 'another' }), LibraryConflict)
  assert.equal((await library.remove(item.id)).removed, true)
  assert.equal((await library.remove(item.id)).removed, false)
  await assert.rejects(library.save(item), LibraryConflict)
  assert.deepEqual(await library.list(), [])
})

test('syntax and shape corruption are isolated byte-for-byte before recovery', async (t) => {
  const { library, dir, file } = await fixture(t)
  await mkdir(dir)
  const bad = ['not json', '{"items":false}']
  for (const text of bad) {
    await writeFile(file, text)
    assert.deepEqual(await library.list(), [])
    await library.save({ prompt: 'recovered' })
    assert.equal((await library.list()).length, 1)
  }
  const backups = (await readdir(dir)).filter((entry) => entry.startsWith('library.json.corrupt-'))
  const contents = await Promise.all(backups.map((entry) => readFile(join(dir, entry), 'utf8')))
  assert.deepEqual(contents.sort(), bad.sort())
})

test('failed replacement leaves no temporary file and a failed serialization preserves original data', async (t) => {
  const { library, dir, file } = await fixture(t)
  await library.save({ prompt: 'original' })
  await assert.rejects(writeLibrary(file, [1n]))
  assert.equal((await library.list())[0].prompt, 'original')
  await mkdir(join(dir, 'blocked'))
  await assert.rejects(writeLibrary(join(dir, 'blocked'), []))
  assert.deepEqual((await readdir(dir)).sort(), ['blocked', 'library.json'])
})

async function host(t, llm, services = {}) {
  const { home } = await fixture(t)
  const previous = process.env.DSH_HOME
  let route
  try {
    process.env.DSH_HOME = home
    apply({
      effect: (setup) => t.after(setup()),
      webServer: { register: (registration) => { route = registration } },
      connection: {
        requestRejection: (request) => request.blocked ? 'denied' : undefined,
        admit: (request) => ({ peer: { principal: { kind: request.principal } } }),
      },
      ...services,
      llm,
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  assert.equal(name, 'dsh-prompt-optimizer')
  assert.deepEqual(inject, ['webServer', 'connection', 'llm'])
  assert.equal(route.path, '/' + name)
  return (path, body, blocked = false, principal = 'owner') => {
    const bytes = Buffer.from(JSON.stringify(body ?? null))
    const req = Readable.from([bytes.subarray(0, 13), bytes.subarray(13)])
    req.method = body === undefined ? 'GET' : 'POST'
    req.url = route.path + '/api/' + path
    req.blocked = blocked
    req.principal = principal
    const res = new EventEmitter()
    res.writeHead = (status) => { res.status = status }
    res.end = (text) => {
      res.writableEnded = true
      res.data = JSON.parse(text)
    }
    const done = route.handler(req, res)
    return { res, done: done.then(() => res) }
  }
}

test('Cordis routes preserve the fence, required fields, library and response contracts', async (t) => {
  const request = await host(t)
  assert.equal((await request('health', undefined, true).done).status, 403)
  assert.deepEqual((await request('health').done).data, { ok: true })
  assert.equal((await request('clarify', { prompt: 'missing model' }).done).status, 400)
  assert.equal((await request('optimize', { prompt: '' }).done).status, 400)
  assert.equal((await request('library/delete', {}).done).status, 400)
  const prompt = '正文'.repeat(25000)
  const saved = (await request('library', { prompt, title: 'Ref', taskType: 'coding' }).done).data
  assert.equal(saved.item.prompt, prompt)
  assert.equal((await request('library', { prompt }).done).data.duplicate, true)
  assert.deepEqual((await request('library').done).data.items, [saved.item])
  const renamed = (await request('library', { ...saved.item, title: '更新' }).done).data
  assert.equal(renamed.item.title, '更新')
  assert.equal(renamed.item.taskType, 'coding')
  assert.equal((await request('library/delete', { id: saved.item.id }).done).data.removed, true)
  assert.equal((await request('library', saved.item).done).status, 409)
})

test('model routes accept more than 128 KiB, preserve the last section and handle clear drafts', async (t) => {
  const request = await host(t, {
    prepareCall: () => ({
      async *stream({ system, messages }) {
        const draft = messages[0].content[0].text.split('待改写草稿\n').at(-1)
        yield { type: 'text-delta', text: system.includes('questions') ? '[]' : '<prompt>' + draft + '</prompt>' }
      },
    }),
  })
  const body = { prompt: '段落\n'.repeat(22000) + '末尾', provider: 'p', model: 'm' }
  const result = await request('optimize', body).done
  assert.equal(result.status, 200)
  assert.equal(result.data.candidates[0].prompt, body.prompt)
  assert.equal(result.data.partial, false)
  assert.equal(result.listenerCount('close'), 0)
  assert.deepEqual((await request('clarify', body).done).data, { ok: true, questions: [] })
})

test('selective retries validate indices, preserve style and report failures outside slot zero', async (t) => {
  const calls = []
  const request = await host(t, {
    prepareCall: () => ({
      async *stream({ messages }) {
        const text = messages[0].content[0].text
        calls.push(text)
        if (text.includes('边界与验收')) throw new Error('denied')
        yield { type: 'text-delta', text: '修复登录失败的问题。' }
      },
    }),
  })
  const retry = (candidateIndices) => request('optimize', {
    provider: 'p', model: 'm', prompt: '修复登录错误', candidates: 3, candidateIndices,
  }).done
  for (const invalid of [[], [3], [-1], [1, 1], ['2'], [0.5], 1]) {
    assert.equal((await retry(invalid)).status, 400)
  }
  assert.equal(calls.length, 0)
  const result = await retry([2])
  assert.equal(result.data.partial, false)
  assert.deepEqual(result.data.candidates.map((item) => item.index), [2])
  assert.equal(calls.length, 1)
  assert.match(calls[0], /目标驱动/u)
  const failed = await retry([1])
  assert.equal(failed.status, 502)
  assert.equal(failed.data.error, 'denied')
})

for (const route of ['clarify', 'optimize']) {
  test(route + ' socket closure aborts the host call and removes listeners', async (t) => {
    const signals = []
    const request = await host(t, {
      prepareCall(config, signal) {
        signals.push(signal)
        return new Promise(() => {})
      },
    })
    const { res, done } = request(route, { prompt: 'x', provider: 'p', model: 'm', candidates: 3 })
    await tick()
    assert.equal(signals.length, route === 'clarify' ? 1 : 3)
    res.emit('close')
    await done
    assert.ok(signals.every((signal) => signal.aborted))
    assert.equal(res.listenerCount('close'), 0)
    assert.equal(res.writableEnded, undefined)
  })
}


function contextHost() {
  const cwd = process.platform === 'win32' ? 'E:\\test workspace' : '/test workspace'
  const calls = { lookups: [], reads: 0, models: [] }
  let material = 'first acceptance: output reproducible diagnostics'
  const services = {
    sessions: { get(id) { calls.lookups.push(id); return { header: { id, cwd } } } },
    fs: {
      resolve: (name) => path.isAbsolute(name) ? name : path.join(cwd, name),
      contains: (_root, target) => target.startsWith(cwd),
      processPath: (name) => name,
      stat: (name) => name === cwd ? { type: 'directory' } : { type: 'file', size: Buffer.byteLength(material) },
      readByteRange: () => { calls.reads++; return Buffer.from(material) },
    },
  }
  const llm = { prepareCall: (config) => ({
    config,
    async *stream({ messages, system }) {
      const text = messages[0].content[0].text
      calls.models.push({ text, system })
      const draft = text.split('待改写草稿\n').at(-1).split('\n\n在当前深度内采用以下取向：')[0]
      yield { type: 'text-delta', text: system.includes('questions') ? '[]' : '<prompt>' + draft + '</prompt>' }
    },
  }) }
  return { services, llm, calls, updateMaterial: (text) => { material = text } }
}

test('context endpoint returns only statuses and a handle reused by clarify, parallel rewrite and compression', async (t) => {
  const { services, llm, calls, updateMaterial } = contextHost()
  const post = await host(t, llm, services)
  const base = { prompt: '  Read @src/parser.js.', provider: 'p', model: 'm', sessionId: 'current', understandContext: true }
  const marker = '@src/parser.js'
  base.references = [{ source: 'reference', appearance: 'file', label: 'parser.js', ref: marker,
    clipboardText: marker, offset: base.prompt.indexOf(marker), length: marker.length }]

  const disabled = await post('optimize', { ...base, understandContext: false }).done
  assert.equal(disabled.data.candidates[0].anchors[0].offset, 5)
  assert.equal(calls.models.length, 1)
  assert.deepEqual(calls.lookups, [])
  assert.equal(calls.reads, 0)
  const unset = await post('context', { ...base, understandContext: false }).done
  assert.deepEqual(unset.data.statuses, [])
  const noSources = await post('context', { ...base, prompt: 'Hi @friend', references: [] }).done
  assert.deepEqual(noSources.data.statuses, [])
  assert.equal(noSources.data.contextId, undefined)
  assert.deepEqual(calls.lookups, [])
  assert.equal((await post('context', base, false, 'viewer').done).status, 403)

  const prepared = await post('context', base).done
  assert.ok(prepared.data.contextId)
  assert.deepEqual(prepared.data.statuses, [{ label: 'parser.js', state: 'read' }])
  assert.doesNotMatch(JSON.stringify(prepared.data), /first acceptance/u)
  assert.equal(calls.reads, 1)
  assert.equal(calls.models.length, 1)
  updateMaterial('new version must not appear until another round')
  const withContext = { ...base, contextId: prepared.data.contextId }
  assert.deepEqual((await post('clarify', withContext).done).data.questions, [])
  const rewrite = await post('optimize', { ...withContext, candidates: 3 }).done
  assert.deepEqual(rewrite.data.candidates.map(({ prompt }) => prompt), Array(3).fill(base.prompt.trim()))
  const first = rewrite.data.candidates[0]
  const compressed = await post('optimize', {
    ...withContext, prompt: first.prompt, mode: 'compress', budget: 200,
    references: first.anchors.map(({ native, offset }) => ({ ...native, offset })),
  }).done
  assert.equal(compressed.data.candidates[0].prompt, first.prompt)
  assert.equal(calls.models.length, 6)
  assert.equal(calls.reads, 1)
  assert.deepEqual(calls.lookups, ['current'])
  assert.ok(calls.models.slice(1).every(({ text, system }) =>
    text.includes('first acceptance') && !text.includes('new version') && !system.includes('first acceptance')))

  const expired = await post('optimize', { ...withContext, model: 'different' }).done
  assert.equal(expired.data.contextExpired, true)
  const optedOut = await post('optimize', { ...withContext, understandContext: false }).done
  assert.equal(optedOut.data.contextExpired, undefined)
  assert.ok(calls.models.slice(-2).every(({ text }) => !text.includes('first acceptance')))
  assert.equal(calls.reads, 1)
  const library = await post('library').done
  assert.deepEqual(library.data.items, [])
})

test('Harness owner can prepare context without citations and reuse it without exposing messages to the browser', async (t) => {
  const { services, llm, calls } = contextHost()
  const session = services.sessions.get('current')
  let reads = 0
  session.deriveMessages = () => {
    reads++
    return [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SESSION_DECISION' }] }]
  }
  services.sessions.get = () => session
  services.fs.listDir = () => []
  const post = await host(t, llm, services)
  const base = { prompt: '按刚才的要求继续', provider: 'p', model: 'm', sessionId: 'current',
    understandContext: true, contextDepth: 'deep' }
  assert.equal((await post('context', base, false, 'viewer').done).status, 403)
  assert.equal((await post('context', { ...base, contextDepth: 'constructor' }).done).status, 400)
  assert.equal(reads, 0)
  const prepared = await post('context', base).done
  const { contextId } = prepared.data
  assert.ok(contextId)
  assert.doesNotMatch(JSON.stringify(prepared.data), /SESSION_DECISION/u)
  assert.equal((await post('optimize', { ...base, contextId }, false, 'viewer').done).status, 403)
  const response = await post('optimize', { ...base, contextId, candidates: 3 }).done
  assert.equal(response.data.partial, false)
  assert.equal(reads, 1)
  assert.equal(calls.models.length, 3)
  assert.ok(calls.models.every(({ text, system }) => text.includes('SESSION_DECISION') && !system.includes('SESSION_DECISION')))
  const expired = await post('optimize', { ...base, contextId, contextDepth: 'quick' }).done
  assert.equal(expired.data.contextExpired, true)
  assert.doesNotMatch(calls.models.at(-1).text, /SESSION_DECISION/u)
})

test('native identity must match its visible token before reading or rewriting', async (t) => {
  const { services, llm, calls } = contextHost()
  const post = await host(t, llm, services)
  const marker = '@src/visible.js'
  const body = { prompt: marker, provider: 'p', model: 'm', sessionId: 'current', understandContext: true,
    references: [{ source: 'reference', appearance: 'file', label: 'visible.js', ref: '@src/other.js',
      clipboardText: marker, offset: 0, length: marker.length }] }
  for (const route of ['context', 'clarify', 'optimize']) assert.equal((await post(route, body).done).status, 400)
  assert.deepEqual(calls, { lookups: [], reads: 0, models: [] })
})

test('disconnect during context preparation forwards cancellation and never writes a late response', async (t) => {
  const { services, llm, calls } = contextHost()
  let onRead
  const started = new Promise((resolve) => { onRead = resolve })
  let late
  services.fs.readByteRange = (_target, _range, signal) => new Promise((resolve) => {
    late = resolve
    onRead(signal)
  })
  const post = await host(t, llm, services)
  const response = post('context', { prompt: 'Read src/parser.js', provider: 'p', model: 'm', sessionId: 'current', understandContext: true })
  const token = await started
  response.res.emit('close')
  await response.done
  assert.equal(token.aborted, true)
  late(Buffer.from('late material'))
  await tick()
  assert.equal(response.res.writableEnded, undefined)
  assert.equal(response.res.listenerCount('close'), 0)
  assert.equal(calls.models.length, 0)
})
