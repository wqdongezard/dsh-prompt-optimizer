import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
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

async function host(t, llm) {
  const { home } = await fixture(t)
  const previous = process.env.DSH_HOME
  let route
  try {
    process.env.DSH_HOME = home
    apply({
      effect: (setup) => setup(),
      webServer: { register: (registration) => { route = registration } },
      connection: { requestRejection: (request) => request.blocked ? 'denied' : undefined },
      llm,
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  assert.equal(name, 'dsh-prompt-optimizer')
  assert.deepEqual(inject, ['webServer', 'connection', 'llm'])
  assert.equal(route.path, '/' + name)
  return (path, body, blocked = false) => {
    const bytes = Buffer.from(JSON.stringify(body ?? null))
    const req = Readable.from([bytes.subarray(0, 13), bytes.subarray(13)])
    req.method = body === undefined ? 'GET' : 'POST'
    req.url = route.path + '/api/' + path
    req.blocked = blocked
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
