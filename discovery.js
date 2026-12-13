import {
  abortable, collectContext, CONTEXT_LIMITS, inspectSession, limitText, overlap, projectAccess,
  reasonFor, service, tagSafeJson, terms,
} from './context.js'
import { planSearch } from './llm.js'

const PROFILES = {
  quick: { events: 40, history: 5000, entries: 64, levels: 1, files: 0, timeout: 4000 },
  deep: { events: 240, history: 14000, entries: 320, levels: 3, files: 4, timeout: 9000 },
  explore: { events: 480, history: 22000, entries: 720, levels: 5, files: 8, timeout: 60000 },
}

export const isContextDepth = (value) => typeof value === 'string' && Object.hasOwn(PROFILES, value)

const PRIVATE = /(?:^|[._-])(?:env|secrets?|credentials?|private|passwd|passwords?|tokens?|keys?|id_rsa|id_ed25519|cookies?|sessions?|userdata|backups?)(?:[._-]|$)|^auth\.json$/iu
const SOURCE = /\.(?:mdx?|txt|rst|toml|ya?ml|jsonc?|xml|[cm]?[jt]sx?|vue|svelte|css|scss|html?|pyi?|go|rs|java|kt|cs|cpp|cc|[ch]|hpp|rb|php|swift|sh|ps1|sql|dart|lua|m|r|tex)$/iu
const IMPORTANT = /已确认|决定|验收|禁止|不要|必须|失败|报错|尝试|结论|确认|error|failed|agreed|must|acceptance/iu
const SECRET_LINE = /(?:authorization|api[_-]?key|access[_-]?token|password|secret|cookie|密钥|密码)\s*["']?\s*[:=]|bearer\s+\S+|(?:sk-|gh[pousr]_)[\w-]{12,}|-----BEGIN .*PRIVATE KEY-----/iu

function clean(text) {
  if (/-----BEGIN .*PRIVATE KEY-----/iu.test(text)) return ''
  return text.split(/\r?\n/u).filter((line) => !SECRET_LINE.test(line)).join('\n').trim()
}

function messagesOf(session, limit) {
  const messages = session.deriveMessages?.()
  const nodes = messages ?? session.surface?.nodes ?? []
  const early = nodes.length > limit ? Math.floor(limit / 8) : 0
  const selected = [...nodes.slice(0, early), ...nodes.slice(Math.max(early, nodes.length - limit + early))]
  if (messages) {
    if (!early) return selected
    const middle = nodes.slice(early, nodes.length - limit + early)
    const recent = selected.slice(early)
    const kinds = new Set(recent.map((message) => message.source?.kind))
    const remembered = ['compact-checkpoint', 'agent-instructions', 'user'].filter((kind) => !kinds.has(kind))
      .map((kind) => middle.findLastIndex((message) => message.role === 'user' && message.source?.kind === kind))
      .filter((index) => index >= 0).sort((left, right) => left - right)
    return [...selected.slice(0, early), ...remembered.map((index) => middle[index]), ...recent]
  }
  return selected.map((seq) => {
    const event = session.eventAt(seq)
    if (!event) return null
    if (session.deriveEventMessage) return session.deriveEventMessage(event)
    if (event.type === 'user/message') return { ...event.data, role: 'user' }
    if (event.type === 'assistant/message') return { ...event.data.message, role: 'assistant' }
    if (event.type === 'tool/result') return { ...event.data.message, role: 'tool' }
    return null
  })
}

function toolSummary(block) {
  const name = String(block.name ?? '').slice(0, 100)
  try {
    const args = JSON.parse(block.arguments.slice(0, 4096))
    const fields = ['path', 'file_path', 'pattern', 'query', 'command', 'cmd']
    const detail = fields.map((key) => args[key]).find((value) => typeof value === 'string')
    return name + (detail ? ' ' + clean(detail.slice(0, 240)) : '')
  } catch {
    return name
  }
}

function currentHistory(session, profile, query) {
  const messages = messagesOf(session, profile.events)
  const rows = []
  const calls = new Map()
  for (const [index, message] of messages.entries()) {
    if (!message) continue
    const source = message.source?.kind
    const checkpoint = message.role === 'user' && source === 'compact-checkpoint'
    const rules = message.role === 'user' && source === 'agent-instructions'
    const user = message.role === 'user' && source === 'user'
    const tool = message.role === 'tool'
    if (!user && !rules && !checkpoint && !tool && message.role !== 'assistant') continue
    const content = []
    for (const block of message.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = block.text
        content.push(text.length > 4800 ? text.slice(0, 2800) + '\n[…]\n' + text.slice(-2000) : text)
      } else if (message.role === 'assistant' && block.type === 'tool-call') {
        calls.set(block.id, toolSummary(block))
        content.push('调用 ' + calls.get(block.id))
      }
      if (content.length >= 12) break
    }
    const text = clean(content.join('\n'))
    if (!text) continue
    const label = user ? '用户' : checkpoint ? '会话摘要' : rules ? '项目规则'
      : tool ? (message.isError ? '工具报错 ' : '工具结果 ') + (calls.get(message.toolCallId) ?? '') : '助手'
    const recent = Math.max(0, 14 - (messages.length - index))
    const score = recent + Math.min(14, overlap(query, text) * 3) + (IMPORTANT.test(text) ? 4 : 0)
      + (user ? 8 : checkpoint ? 12 : rules || message.isError ? 6 : 0)
    const cap = checkpoint ? 4200 : tool ? 1000 : 1800
    const head = limitText(text, Math.min(cap, profile.history / 3))
    const excerpt = head.length === text.length ? text : head + ' […] ' + text.slice(-140)
    rows.push({ index, score, text: label + '：' + excerpt, user, checkpoint, tool, assistant: message.role === 'assistant' })
  }
  for (const key of ['user', 'assistant', 'checkpoint', 'tool']) {
    const last = rows.findLast((row) => row[key])
    if (last) last.score += key === 'checkpoint' ? 18 : 30
  }
  let remaining = profile.history
  const kept = []
  for (const row of rows.sort((left, right) => right.score - left.score || right.index - left.index)) {
    if (remaining < 80) break
    row.text = limitText(row.text, remaining - 1)
    remaining -= Buffer.byteLength(row.text) + 1
    kept.push(row)
  }
  return kept.sort((left, right) => left.index - right.index).map((row) => row.text).join('\n')
}

async function inventory(access, profile, query, signal) {
  const queue = [{ directory: '', score: 0 }]
  const files = []
  const listing = []
  let remaining = profile.entries
  while (queue.length && remaining > 0) {
    const { directory } = queue.shift()
    let children
    try {
      children = await access.list(directory, remaining)
    } catch (error) {
      signal.throwIfAborted()
      if (!directory) throw error
      continue
    }
    for (const { name, type } of children) {
      if (remaining-- <= 0) break
      if (PRIVATE.test(name) || name.length > 150) continue
      const relative = directory ? directory + '/' + name : name
      if (type === 'directory') {
        listing.push(relative + '/')
        if (relative.split('/').length < profile.levels) queue.push({ directory: relative, score: overlap(query, relative) })
      } else if (type === 'file' && SOURCE.test(name) && !/(?:\.min\.|lock\.json$|\.lock\.|\.generated\.)/iu.test(name)) {
        listing.push(relative)
        const score = overlap(query, relative) * 3 + (/^readme\.md$/iu.test(relative) ? 2 : 0)
        files.push({ relative, score })
      }
    }
    queue.sort((left, right) => right.score - left.score)
  }
  files.sort((left, right) => right.score - left.score)
  return { files, listing, cropped: remaining <= 0 }
}

async function explore(ctx, request, state, files, read, signal) {
  const options = files.slice(0, 240)
  for (let round = 0; round < 2; round++) {
    const choices = options.flatMap(({ relative }, index) => state.used.has(relative) ? [] : [[index, relative]])
    if (!choices.length || !state.remaining) break
    const plan = await planSearch(ctx, request, {
      draft: limitText(request.prompt, 6000), history: state.history,
      references: state.snapshot.materials.map(({ label, text }) => ({ label, text })),
      evidence: state.evidence, choices,
    }, signal)
    const selected = plan.files.filter((index) => Number.isInteger(index) && options[index] && !state.used.has(options[index].relative))
    const search = plan.terms.filter((word) => typeof word === 'string' && word.trim().length >= 2 &&
      word.length <= 60 && !/[\x00-\x1f]/u.test(word)).slice(0, 3).map((word) => word.trim().normalize('NFKC').toLowerCase())
    if (!selected.length && !search.length) break
    for (const index of selected.slice(0, 3)) await read(options[index])
    if (search.length) {
      let scans = 0
      for (const file of options) {
        if (!state.remaining || scans >= 10) break
        if (state.used.has(file.relative)) continue
        scans++
        await read(file, search)
      }
    }
  }
}

async function gatherProject(ctx, request, state, header, raw, signal) {
  const { profile, snapshot, evidence, history } = state
  const access = await projectAccess(ctx, header, raw, signal, new Set(snapshot.aliases.values()))
  const query = terms(request.prompt.slice(0, 6000) + '\n' + history.slice(-4000))
  const { files, listing, cropped } = await inventory(access, profile, query, signal)
  const overview = listing.join('\n')
  const structure = limitText(overview, profile.files ? 2400 : 800)
  if (structure) evidence.push({ source: '项目结构', excerpt: structure })
  snapshot.statuses.push({ kind: 'project', state: cropped || structure.length < overview.length ? 'partial' : 'read' })
  const read = async (file, search = []) => {
    signal.throwIfAborted()
    const { relative } = file
    if (!state.remaining || state.used.has(relative)) return
    try {
      const selected = await access.read(relative, 2200, query, search)
      signal.throwIfAborted()
      if (!selected) return
      const text = clean(selected.text)
      if (!text) return
      state.used.add(relative)
      state.remaining--
      evidence.push({ source: relative, excerpt: text })
      snapshot.statuses.push({ label: relative, state: selected.cropped ? 'partial' : 'read' })
    } catch (error) {
      signal.throwIfAborted()
      if (!search.length) snapshot.statuses.push({ label: relative, state: 'skipped', reason: reasonFor(error) })
    }
  }
  const instructions = files.find(({ relative }) => /^agents\.md$/iu.test(relative)) ??
    files.find(({ relative }) => /^claude\.md$/iu.test(relative))
  if (instructions) {
    state.remaining++
    await read(instructions)
    state.remaining = profile.files
  }
  const related = files.filter((file) => file.score > 0 && !state.used.has(file.relative))
  const planning = request.contextDepth === 'explore'
  for (const file of related.slice(0, planning ? 2 : profile.files)) await read(file)
  if (planning) {
    try {
      await explore(ctx, request, state, files, read, signal)
    } catch (error) {
      signal.throwIfAborted()
      snapshot.statuses.push({ kind: 'explore', state: 'skipped', reason: reasonFor(error) })
      for (const file of related.slice(2, 4)) await read(file)
    }
  }
}

export async function prepareContext(ctx, request, signal) {
  if (!request.understandContext) return { statuses: [], omitted: 0, materials: [], aliases: new Map() }
  const snapshot = await collectContext(ctx, request, signal)
  if (!isContextDepth(request.contextDepth) || !request.sessionId) return snapshot
  const profile = PROFILES[request.contextDepth]
  signal.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), profile.timeout)
  const child = controller.signal
  const raw = { left: CONTEXT_LIMITS.totalReadBytes * (request.contextDepth === 'explore' ? 2 : 1) }
  const state = { profile, snapshot, history: '', evidence: [], used: new Set(), remaining: profile.files }
  const failed = (kind, error) => {
    signal.throwIfAborted()
    snapshot.statuses.push({ kind, state: 'skipped', reason: child.aborted ? 'timeout' : reasonFor(error) })
  }
  let header
  try {
    try {
      state.history = await abortable(child, () => inspectSession(ctx, request.sessionId, raw, child, (session) => {
        if (session.header?.id !== request.sessionId) throw new Error('Session mismatch')
        header = session.header
        return currentHistory(session, profile, terms(request.prompt.slice(0, 6000)))
      }))
      snapshot.statuses.push(state.history ? { kind: 'history', state: 'read' } :
        { kind: 'history', state: 'skipped', reason: 'empty' })
    } catch (error) { failed('history', error) }
    try {
      header ??= (await abortable(child, () => service(ctx, 'sessionPersistence')?.stat(request.sessionId, { signal: child })))?.header
      if (header?.id !== request.sessionId) throw new Error('Session mismatch')
      await abortable(child, () => gatherProject(ctx, request, state, header, raw, child))
    } catch (error) { failed('project', error) }
    signal.throwIfAborted()
    if (state.history || state.evidence.length) {
      snapshot.background = '<session-context>\n' + tagSafeJson({ history: state.history, project: state.evidence }) + '\n</session-context>'
      snapshot.knownPaths = state.used
    }
    return snapshot
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
