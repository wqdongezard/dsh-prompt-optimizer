
import { opendir } from 'node:fs/promises'
import path, { win32 } from 'node:path'
import { randomUUID } from 'node:crypto'
import { findReferences } from './references.js'

export const CONTEXT_LIMITS = Object.freeze({
  sources: 12, fileBytes: 48 * 1024, coldSessionBytes: 256 * 1024, totalReadBytes: 768 * 1024,
  sessionEvents: 160, sessionTextBytes: 48 * 1024, entries: 64, depth: 2, directoryFiles: 3,
  sourceBytes: 1800, retainedBytes: 12 * 1024, messageBytes: 4096, timeoutMs: 8000,
  snapshotMs: 30 * 60_000, snapshots: 32,
})

// Match the installed LocalFileReferenceService defaults. Honor added
// exclusions from its configuration when that provider is exposed.
const DEFAULT_EXCLUDED = [
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target', '.next',
  '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle',
]
const bytes = (text) => Buffer.byteLength(text, 'utf8')
const windowsAbsolute = (value) => /^(?:[a-z]:[\\/]|\\\\[^\\?.][^\\/]*[\\/][^\\/]+)/iu.test(value)
const sameText = (value) => value.normalize('NFKC').toLowerCase()

class Skip extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

export function reasonFor(error) {
  if (error instanceof Skip) return error.reason
  if (/ENOENT|ENOTDIR|NOT_FOUND|not-found/iu.test(error?.code ?? '')) return 'missing'
  if (/EACCES|EPERM|DENIED|FORBIDDEN/iu.test(error?.code ?? '')) return 'denied'
  if (/NOT_TEXT/iu.test(error?.code ?? '')) return 'binary'
  return 'unavailable'
}

export function service(ctx, name) {
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
}

export function limitText(text, budget) {
  if (budget <= 0) return ''
  // UTF-8 never needs fewer bytes than the number of complete UTF-16 units.
  let sample = text.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, '')
  if (bytes(sample) <= budget) return sample
  const encoded = Buffer.from(sample)
  let end = budget
  while ((encoded[end] & 0xc0) === 0x80) end--
  return encoded.subarray(0, end).toString('utf8')
}

export function terms(text) {
  const result = new Set()
  for (const match of sameText(text).matchAll(/[a-z\d_-]{3,}|[\p{Script=Han}]{2,}/gu)) {
    const part = match[0]
    if (/^[\p{Script=Han}]+$/u.test(part)) {
      for (let index = 1; index < part.length; index++) result.add(part.slice(index - 1, index + 1))
    } else {
      for (const word of part.split(/[_-]+/u)) {
        if (word.length >= 3 && !/^(?:the|and|for|with|use|docs|src|file|path|prompt)$/u.test(word)) result.add(word)
      }
    }
    if (result.size >= 256) break
  }
  return result
}

export function overlap(query, text) {
  let score = 0
  for (const word of terms(text)) if (query.has(word)) score++
  return score
}

const DECISION = /已确认|已决定|最终|必须|约定|验收|方案|结论|accepted|agreed|decid(?:ed|ing)|acceptance|require|must|final|decision/iu

// Rank short line windows so an unrelated preamble cannot consume the entire
// allowance. Keep selected fragments in source order with visible omissions.
function excerpts(fragments, query, budget) {
  const best = fragments.map((text, index) => ({
    text, index, score: overlap(query, text) * 4 + (DECISION.test(text) ? 2 : 0),
  })).sort((a, b) => b.score - a.score || a.index - b.index)
  const selected = []
  let remaining = budget
  for (const item of best) {
    if (remaining <= 64 || (selected.length && best[0].score > 0 && !item.score)) break
    const text = limitText(item.text, remaining - 7)
    if (!text.trim()) continue
    selected.push({ ...item, text })
    remaining -= bytes(text) + 7
  }
  return {
    text: selected.sort((a, b) => a.index - b.index).map((item) => item.text).join('\n[…]\n'),
    cropped: selected.length < fragments.length || selected.some((item) => item.text !== fragments[item.index]),
  }
}

function textWindows(text) {
  return text.match(/[^\n]{1,360}(?:\n|$)?|\n/gu)?.filter((part) => part.trim()) ?? []
}

function within(paths, root, target) {
  const relative = paths.relative(root, target)
  return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)
}

function checkPath(policy, input) {
  const { cwd, paths, excluded } = policy
  const value = input.replace(/[\\/]/gu, paths.sep)
  // Drive-less Windows roots and NT alternate data streams must not inherit a
  // drive or be reinterpreted by Node/Harness.
  if (paths === win32 && value.startsWith('\\') && !windowsAbsolute(value)) throw new Skip('outside')
  if (paths !== win32 && windowsAbsolute(value)) throw new Skip('outside')
  for (const segment of value.split(paths.sep)) {
    if ((paths === win32 && /[. ]$/u.test(segment) && !/^\.{1,2}$/u.test(segment)) ||
      excluded.has(sameText(segment))) throw new Skip('filtered')
  }
}

async function targetFor(policy, spelling, signal) {
  const { fs, cwd, paths, excluded } = policy
  checkPath(policy, spelling)
  const input = spelling.replace(/[\\/]/gu, paths.sep)
  signal.throwIfAborted()
  const target = await fs.resolve(input, { cwd, signal })
  signal.throwIfAborted()
  const name = fs.processPath(target)
  if (name.split(paths.sep).some((part) => excluded.has(sameText(part)))) {
    throw new Skip('filtered')
  }
  const info = await fs.stat(target, signal)
  signal.throwIfAborted()
  if (!info) throw new Skip('missing')
  return { target, input, name, info }
}

function idFor(policy, info) {
  return policy.paths === win32 ? info.name.toLowerCase() : info.name
}

async function fileExcerpt(policy, entry, budget, query, signal, search = []) {
  const { fs, raw } = policy
  const length = Math.min(CONTEXT_LIMITS.fileBytes, raw.left, entry.info.size ?? Infinity)
  if (!length) throw new Skip(entry.info.size === 0 ? 'empty' : 'budget')
  // Resolve again at the read boundary and pass the exact confined target to
  // the host backend, which opens by its canonical key.
  const current = await targetFor(policy, entry.input, signal)
  if (idFor(policy, current) !== idFor(policy, entry) || current.info.type !== 'file') throw new Skip('unavailable')
  raw.left -= length
  const data = await fs.readByteRange(current.target, { offset: 0, length }, signal)
  signal.throwIfAborted()
  const partial = current.info.size === undefined ? data.length >= length : data.length < current.info.size
  if (data.includes(0)) throw new Skip('binary')
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: partial })
  } catch {
    throw new Skip('binary')
  }
  const windows = textWindows(text)
  const matches = search.length ? windows.filter((line) => search.some((word) => sameText(line).includes(word))) : []
  if (search.length && !matches.length) return undefined
  const selected = excerpts(search.length ? matches : windows, query, budget)
  if (!selected.text) throw new Skip('empty')
  return { ...selected, cropped: selected.cropped || partial || matches.length > 0 && matches.length < windows.length }
}

async function directoryExcerpt(policy, entry, budget, query, signal, readFile, explicitlyCited) {
  const { fs, paths, excluded, raw } = policy
  const queue = [{ input: entry.input, rel: '', depth: 1 }]
  const files = []
  const listing = []
  let remaining = CONTEXT_LIMITS.entries
  let cropped = false
  let omittedReason
  while (queue.length && remaining > 0) {
    const directory = queue.shift()
    const fresh = await targetFor(policy, directory.input, signal)
    if (fresh.info.type !== 'directory' || !fs.contains(entry.target, fresh.target)) throw new Skip('unavailable')
    const localPath = fs.processPathFromHostPath?.(fresh.name)
    if (typeof localPath !== 'string' || !path.isAbsolute(localPath)) throw new Skip('unsupported')
    signal.throwIfAborted()
    const dir = await opendir(localPath, { bufferSize: 16 })
    try {
      while (remaining > 0) {
        signal.throwIfAborted()
        const child = await dir.read()
        signal.throwIfAborted()
        if (!child) break
        remaining--
        if (child.name.startsWith('.') || excluded.has(sameText(child.name)) || /[\x00-\x1f\x7f]/u.test(child.name) ||
          !(child.isFile() || child.isDirectory())) continue
        const rel = directory.rel + child.name
        const input = directory.input.replace(/[\\/]+$/u, '') + paths.sep + child.name
        if (child.isDirectory()) {
          listing.push(rel + '/')
          if (directory.depth < CONTEXT_LIMITS.depth) queue.push({ input, rel: rel + '/', depth: directory.depth + 1 })
          else cropped = true
        } else {
          listing.push(rel)
          const score = overlap(query, child.name)
          if (score > 0 || /^readme(?:\.|$)/iu.test(child.name)) files.push({ rel, input, score })
        }
      }
    } finally {
      await dir.close()
    }
  }
  cropped ||= remaining === 0
  const overview = listing.sort().join('\n')
  const head = limitText(overview, Math.min(650, budget))
  let text = head ? '目录条目\n' + head : ''
  cropped ||= head.length < overview.length || files.length > CONTEXT_LIMITS.directoryFiles
  files.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
  const shortlist = files.slice(0, CONTEXT_LIMITS.directoryFiles)
  for (const [index, file] of shortlist.entries()) {
    const label = '\n\n' + file.rel + '\n'
    const allowance = Math.floor((budget - bytes(text)) / (shortlist.length - index)) - bytes(label)
    if (allowance < 80 || raw.left === 0) { cropped = true; break }
    try {
      const target = await targetFor(policy, file.input, signal)
      if (target.info.type !== 'file' || !fs.contains(entry.target, target.target)) throw new Skip('outside')
      if (explicitlyCited.has('fs:' + idFor(policy, target))) continue
      const selected = await readFile(target, query)
      text += label + limitText(selected.text, allowance)
      cropped ||= selected.cropped || bytes(selected.text) > allowance
    } catch (error) {
      signal.throwIfAborted()
      cropped = true
      omittedReason ??= reasonFor(error)
    }
  }
  if (!text) throw new Skip(cropped ? 'budget' : 'empty')
  return { text, cropped, reason: omittedReason }
}

function sessionExcerpt(session, budget, query) {
  const nodes = session.surface.nodes
  const first = nodes.length > CONTEXT_LIMITS.sessionEvents ? 16 : 0
  const start = Math.max(first, nodes.length - CONTEXT_LIMITS.sessionEvents + first)
  // Sample the earliest requirements and compaction checkpoints before
  // walking backward through recent conversation.
  const indices = [...nodes.slice(0, first), ...nodes.slice(start).reverse()]
  const fragments = []
  let remaining = CONTEXT_LIMITS.sessionTextBytes
  let cropped = start > first
  for (const seq of indices) {
    if (!remaining) { cropped = true; break }
    const event = session.eventAt(seq)
    const isUser = event?.type === 'user/message' && ['user', 'compact-checkpoint'].includes(event.data?.source?.kind)
    const isAssistant = event?.type === 'assistant/message'
    if (!isUser && !isAssistant) continue
    const blocks = isUser ? event.data.content : event.data.message?.content
    for (const block of blocks ?? []) {
      if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue
      if (!remaining) { cropped = true; break }
      const message = limitText(block.text, Math.min(4096, remaining))
      remaining -= bytes(message)
      cropped ||= message.length < block.text.length
      fragments.push(...textWindows(message).map((part) => ({ seq, text: (isUser ? '用户 ' : '助手 ') + part })))
    }
  }
  const selected = excerpts(fragments.sort((a, b) => a.seq - b.seq).map((item) => item.text), query, budget)
  if (!selected.text) throw new Skip(cropped ? 'budget' : 'empty')
  return { ...selected, cropped: selected.cropped || cropped }
}

async function sourceSession(ctx, request, id, raw, query, signal) {
  if (id === request.sessionId) throw new Skip('self')
  return inspectSession(ctx, id, raw, signal, (session) => sessionExcerpt(session, CONTEXT_LIMITS.sourceBytes, query))
}

export async function inspectSession(ctx, id, raw, signal, read) {
  const live = service(ctx, 'sessions')?.get(id)
  if (live) {
    if (raw.left < CONTEXT_LIMITS.sessionTextBytes) throw new Skip('budget')
    raw.left -= CONTEXT_LIMITS.sessionTextBytes
    return read(live)
  }
  const persistence = service(ctx, 'sessionPersistence')
  const queryService = service(ctx, 'sessionQuery')
  if (!persistence || !queryService?.inspectSession) throw new Skip('unsupported')
  const meta = await persistence.stat(id, { signal })
  signal.throwIfAborted()
  if (meta?.header?.id !== id) throw new Skip('missing')
  if (meta.formatStatus !== 'current' || !Number.isSafeInteger(meta.sizeBytes) ||
    meta.sizeBytes < 0 || meta.sizeBytes > Math.min(CONTEXT_LIMITS.coldSessionBytes, raw.left)) throw new Skip('budget')
  raw.left -= meta.sizeBytes
  return queryService.inspectSession(id, (session) => {
    signal.throwIfAborted()
    return read(session)
  }, signal)
}

async function filePolicy(ctx, header, raw, signal) {
  let cwd = header.cwd
  if (!cwd) throw new Skip('noBase')
  if (!path.isAbsolute(cwd) && !windowsAbsolute(cwd)) throw new Skip('noBase')
  const paths = windowsAbsolute(cwd) ? win32 : path
  if (paths === win32 && !windowsAbsolute(cwd)) throw new Skip('noBase')
  cwd = paths.resolve(cwd)
  const fs = service(ctx, 'fs')
  if (!fs?.resolve || !fs.contains || !fs.readByteRange || !fs.processPath) throw new Skip('unsupported')
  const base = await fs.resolve(cwd, { signal })
  signal.throwIfAborted()
  if ((await fs.stat(base, signal))?.type !== 'directory') throw new Skip('noBase')
  const config = service(ctx, 'fileReferences')?.config?.excludedDirectories
  const excluded = new Set([...DEFAULT_EXCLUDED, ...(Array.isArray(config) ? config : [])].map(sameText))
  return { fs, cwd, paths, excluded, raw, base }
}

export async function projectAccess(ctx, header, raw, signal, cited) {
  const policy = await filePolicy(ctx, header, raw, signal)
  const { fs, paths, base, excluded } = policy
  const root = fs.processPath(base)
  if (!fs.listDir || paths.parse(root).root === root) throw new Skip('unsupported')
  const matches = (target, relative) => fs.contains(base, target) &&
    paths.relative(paths.resolve(root, relative), fs.processPath(target)) === ''
  return {
    async list(directory, limit) {
      signal.throwIfAborted()
      const target = directory ? (await targetFor(policy, directory, signal)).target : base
      if (!matches(target, directory)) throw new Skip('outside')
      const children = await fs.listDir(target, signal)
      signal.throwIfAborted()
      return children.slice(0, limit + 1).filter(({ name, target }) => !name.startsWith('.') && !excluded.has(sameText(name)) &&
        !/[\x00-\x1f\x7f/\\:]/u.test(name) && matches(target, paths.join(directory, name)) &&
        !cited.has('fs:' + idFor(policy, { name: fs.processPath(target) })))
    },
    async read(relative, budget, query, search) {
      const entry = await targetFor(policy, relative, signal)
      if (!matches(entry.target, relative) || entry.info.type !== 'file') throw new Skip('outside')
      return fileExcerpt(policy, entry, budget, query, signal, search)
    },
  }
}

function keyFor(entry) {
  return entry.kind === 'session' ? 'session:' + entry.value
    : entry.value ? 'path:' + entry.value : 'raw:' + entry.raw
}

function labelFor(entry) {
  return (entry.native?.label || entry.raw).slice(0, 200)
}

export function abortable(signal, action) {
  signal.throwIfAborted()
  let stop
  const stopped = new Promise((_, reject) => { stop = () => reject(signal.reason) })
  signal.addEventListener('abort', stop, { once: true })
  return Promise.race([Promise.resolve().then(action), stopped])
    .finally(() => signal.removeEventListener('abort', stop))
}

export async function collectContext(ctx, request, signal) {
  const selected = new Map()
  const extra = new Set()
  for (const entry of findReferences(request.prompt, request.references)) {
    const key = keyFor(entry)
    if (selected.has(key)) continue
    if (selected.size < CONTEXT_LIMITS.sources) selected.set(key, entry)
    else extra.add(key)
  }
  const result = { statuses: [], omitted: extra.size, materials: [], aliases: new Map() }
  if (!selected.size) return result

  signal.throwIfAborted()
  const stop = new AbortController()
  const cancel = () => stop.abort(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => stop.abort(), CONTEXT_LIMITS.timeoutMs)
  const child = stop.signal
  const raw = { left: CONTEXT_LIMITS.totalReadBytes }
  let header
  let policy
  let retained = CONTEXT_LIMITS.retainedBytes
  const query = terms(request.prompt.slice(0, 32_000) + [...selected.values()].map(labelFor).join(' '))
  const cache = new Map()
  const readFile = (target, keywords) => {
    const key = idFor(policy, target)
    if (!cache.has(key)) cache.set(key, fileExcerpt(policy, target, CONTEXT_LIMITS.sourceBytes, keywords, child))
    return cache.get(key)
  }
  try {
    if (request.sessionId && [...selected.values()].some((entry) => entry.value)) {
      try {
        header = await abortable(child, async () => service(ctx, 'sessions')?.get(request.sessionId)?.header ??
          (await service(ctx, 'sessionPersistence')?.stat(request.sessionId, { signal: child }))?.header)
      } catch { signal.throwIfAborted() }
    }

    const ready = []
    for (const [alias, entry] of selected) {
      const status = { label: labelFor(entry), state: 'skipped' }
      result.statuses.push(status)
      try {
        if (child.aborted) throw new Skip('timeout')
        if (!entry.value) throw new Skip(entry.reason ?? 'unsupported')
        if (!header || header.id !== request.sessionId) throw new Skip(entry.kind === 'session' ? 'noSession' : 'noBase')
        if (entry.kind === 'session') {
          ready.push({ key: alias, alias, entry, status })
          continue
        }
        policy ??= await abortable(child, () => filePolicy(ctx, header, raw, child))
        const target = await abortable(child, () => targetFor(policy, entry.value, child))
        if (!['directory', 'file'].includes(target.info.type) ||
          (entry.kind === 'folder' && target.info.type !== 'directory') ||
          (entry.kind === 'file' && target.info.type !== 'file')) throw new Skip('unsupported')
        ready.push({ target, key: 'fs:' + idFor(policy, target), alias, entry, status })
      } catch (error) {
        signal.throwIfAborted()
        status.reason = child.aborted ? 'timeout' : reasonFor(error)
      }
    }

    // Read explicit files before folder samples so an alias cannot cause
    // a second read or choose a different excerpt for an explicitly cited file.
    ready.sort((a, b) => Number(a.target?.info.type === 'directory') - Number(b.target?.info.type === 'directory'))
    const explicitlyCited = new Set(ready.filter(({ target }) => target?.info.type === 'file').map(({ key }) => key))
    const rendered = new Map()
    const failures = new Map()
    for (const { alias, entry, key, status, target } of ready) {
      try {
        let material = rendered.get(key)
        if (!material) {
          if (failures.has(key)) throw failures.get(key)
          if (child.aborted) throw new Skip('timeout')
          if (retained < 80) throw new Skip('budget')
          const selected = await abortable(child, () => !target
            ? sourceSession(ctx, request, entry.value, raw, query, child)
            : target.info.type === 'file'
              ? readFile(target, query)
              : directoryExcerpt(policy, target, CONTEXT_LIMITS.sourceBytes, query, child, readFile, explicitlyCited))
          child.throwIfAborted()
          const text = limitText(selected.text, retained)
          retained -= bytes(text)
          material = { key, label: status.label, text, cropped: selected.cropped || text !== selected.text, reason: selected.reason }
          result.materials.push(material)
          rendered.set(key, material)
        }
        result.aliases.set(alias, key)
        status.state = material.cropped ? 'partial' : 'read'
        if (material.cropped) status.reason = material.reason ?? 'budget'
      } catch (error) {
        failures.set(key, error)
        signal.throwIfAborted()
        status.reason = child.aborted ? 'timeout' : reasonFor(error)
      }
    }
    signal.throwIfAborted()
    return result
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export function tagSafeJson(value) {
  return JSON.stringify(value).replace(/[<>&]/gu, (char) => '\\u00' + char.charCodeAt(0).toString(16))
}

/** Assign each source to one section, favoring an exact citation, then text overlap. */
export function materialBySection(snapshot, prompt, ranges, references) {
  const assigned = new Map()
  if (!snapshot?.materials.length) return assigned
  const direct = new Map()
  let index = 0
  for (const entry of references) {
    while (ranges[index] && entry.start >= ranges[index].end) index++
    if (!ranges[index]) break
    const key = snapshot.aliases.get(keyFor(entry))
    if (!key) continue
    if (!direct.has(key)) direct.set(key, new Set())
    direct.get(key).add(index)
  }
  const partTerms = ranges.map(({ start, end }) => terms(prompt.slice(start, end)))
  const groups = new Map()
  for (const material of snapshot.materials) {
    const preferred = direct.get(material.key) ?? partTerms.keys()
    let winner
    let highest = -1
    for (const candidate of preferred) {
      const score = overlap(partTerms[candidate], material.label + '\n' + material.text)
      if (score > highest) { winner = candidate; highest = score }
    }
    if (winner === undefined || (!direct.has(material.key) && highest < 2)) continue
    if (!groups.has(winner)) groups.set(winner, [])
    groups.get(winner).push({ material, score: highest + (direct.has(material.key) ? 100 : 0) })
  }
  for (const [index, group] of groups) {
    const retained = []
    group.sort((a, b) => b.score - a.score)
    for (const [index, { material: { label, text } }] of group.entries()) {
      const remaining = CONTEXT_LIMITS.messageBytes - bytes(tagSafeJson(retained)) - 2
      const share = Math.floor(remaining / (group.length - index))
      const source = limitText(label, Math.floor(share / 4))
      for (let max = Math.min(share, bytes(text)); max > 0; max = Math.floor(max / 2)) {
        const row = { source, excerpt: limitText(text, max) }
        if (!row.excerpt) break
        if (bytes(tagSafeJson(row)) > share) continue
        retained.push(row)
        break
      }
    }
    if (retained.length) assigned.set(ranges[index].start, '<source-material>\n' + tagSafeJson(retained) + '\n</source-material>')
  }
  return assigned
}

export function createSnapshots() {
  const entries = new Map()
  const remove = (id) => {
    clearTimeout(entries.get(id)?.timer)
    entries.delete(id)
  }
  return {
    add(request, snapshot) {
      if (!snapshot.materials.length && !snapshot.background) return undefined
      if (entries.size >= CONTEXT_LIMITS.snapshots) remove(entries.keys().next().value)
      const id = randomUUID()
      const timer = setTimeout(() => remove(id), CONTEXT_LIMITS.snapshotMs)
      timer.unref()
      const { sessionId, provider, model, effort, contextDepth } = request
      entries.set(id, { sessionId, provider, model, effort, contextDepth, snapshot, timer })
      return id
    },
    get(request) {
      const entry = entries.get(request.contextId)
      return entry && entry.sessionId === request.sessionId && entry.provider === request.provider &&
        entry.model === request.model && entry.effort === request.effort && entry.contextDepth === request.contextDepth
        ? entry.snapshot : undefined
    },
    clear() {
      for (const id of entries.keys()) remove(id)
    },
  }
}
