import { json } from 'node:stream/consumers'
import { createLibrary, LibraryConflict, TITLE_LIMIT } from './library.js'
import { clarify, optimizeAll, TimeoutError } from './llm.js'
import { createSnapshots } from './context.js'
import { isContextDepth, prepareContext } from './discovery.js'
import { draftReferences } from './references.js'
import { EXAMPLE_CHARS, isTaskType, QUESTION_CHARS } from './rewrite.js'

export const name = 'dsh-prompt-optimizer'
export const inject = ['webServer', 'connection', 'llm']

const ROUTE_PATH = '/dsh-prompt-optimizer'
const API = ROUTE_PATH + '/api/'
const CANDIDATE_LIMIT = 3
const EXAMPLE_LIMIT = 2
const CLARIFICATION_LIMIT = 6
const ANSWER_CHARS = 1000
const ERROR_LIMIT = 400

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * Write one failure envelope.
 * @param {import('node:http').ServerResponse} res - response to complete.
 * @param {number} status - HTTP status.
 * @param {string} message - human-readable reason.
 */
function writeError(res, status, message) {
  writeJson(res, status, { ok: false, error: message })
}

function errorMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > ERROR_LIMIT ? text.slice(0, ERROR_LIMIT) + '…' : text
}

/**
 * Trim one bounded non-empty string.
 * @param {unknown} value - untrusted field.
 * @param {number} max - maximum accepted length.
 * @returns {string | undefined} the trimmed value, or undefined when unusable.
 */
function boundedText(value, max) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > max) return undefined
  return trimmed
}

/**
 * Clamp one untrusted integer.
 * @param {unknown} value - untrusted field.
 * @param {number} min - lower bound.
 * @param {number} max - upper bound.
 * @returns {number | undefined} the clamped integer, or undefined when absent.
 */
function boundedInteger(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function parseRequest(body) {
  if (body === null || typeof body !== 'object') return { error: '请求格式不正确' }
  const raw = typeof body.prompt === 'string' ? body.prompt : ''
  const prompt = raw.trim()
  if (prompt === '') return { error: '提示词为空' }
  const provider = boundedText(body.provider, 200)
  const model = boundedText(body.model, 200)
  if (provider === undefined || model === undefined) return { error: '缺少模型信息，请先在右侧选择模型' }

  const taskType = isTaskType(body.taskType) ? body.taskType : 'general'
  const mode = body.mode === 'polish' || body.mode === 'compress' ? body.mode : 'complete'
  const effort = boundedText(body.effort, 100)
  const budget = mode === 'polish' ? undefined : boundedInteger(body.budget, 200, Number.MAX_SAFE_INTEGER)
  const candidates = boundedInteger(body.candidates, 1, CANDIDATE_LIMIT) ?? 1
  if (body.contextDepth !== undefined && !isContextDepth(body.contextDepth)) return { error: '上下文档位不正确' }
  const indices = body.candidateIndices
  if (indices !== undefined && (!Array.isArray(indices) || !indices.length || indices.length > candidates ||
    indices.some((index) => !Number.isInteger(index) || index < 0 || index >= candidates) ||
    new Set(indices).size !== indices.length)) return { error: '候选编号不正确' }

  const examples = []
  if (Array.isArray(body.examples)) {
    for (const entry of body.examples) {
      if (entry === null || typeof entry !== 'object') continue
      const text = typeof entry.prompt === 'string' ? entry.prompt.trim() : ''
      if (text === '') continue
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, TITLE_LIMIT) : ''
      examples.push({ title, prompt: text.slice(0, EXAMPLE_CHARS) })
      if (examples.length >= EXAMPLE_LIMIT) break
    }
  }

  const clarifications = []
  if (Array.isArray(body.clarifications)) {
    for (const entry of body.clarifications) {
      if (entry === null || typeof entry !== 'object') continue
      const question = boundedText(entry.question, QUESTION_CHARS)
      const answer = boundedText(entry.answer, ANSWER_CHARS)
      if (question === undefined || answer === undefined) continue
      clarifications.push({ question, answer })
      if (clarifications.length >= CLARIFICATION_LIMIT) break
    }
  }

  const leading = raw.length - raw.trimStart().length
  const references = draftReferences(prompt, Array.isArray(body.references) ? body.references
    .filter((entry) => Number.isSafeInteger(entry?.offset))
    .map((entry) => ({ ...entry, offset: entry.offset - leading })) : [])
  if (Array.isArray(body.references) && references.length !== body.references.length) {
    return { error: '草稿引用与文本不一致，请重新打开优化面板' }
  }
  return { prompt, provider, model, taskType, mode, effort, budget, candidates, examples, clarifications, references,
    ...(indices ? { candidateIndices: indices } : {}),
    ...(body.understandContext === true && body.contextDepth ? { contextDepth: body.contextDepth } : {}),
    sessionId: boundedText(body.sessionId, 512), contextId: boundedText(body.contextId, 64),
    understandContext: body.understandContext === true }
}

async function handleModel(ctx, res, body, operation, snapshots) {
  const request = parseRequest(body)
  if (request.error) return writeError(res, 400, request.error)
  if (res.destroyed || res.writableEnded) return
  const controller = new AbortController()
  const onClose = () => {
    if (!res.writableEnded) controller.abort()
  }
  res.once('close', onClose)
  try {
    const signal = controller.signal
    if (operation === 'context') {
      if (!request.understandContext) return writeJson(res, 200, { ok: true, statuses: [], omitted: 0 })
      const snapshot = await prepareContext(ctx, request, signal)
      signal.throwIfAborted()
      return writeJson(res, 200, { ok: true, statuses: snapshot.statuses, omitted: snapshot.omitted,
        contextId: snapshots.add(request, snapshot) })
    }

    const useSnapshot = request.understandContext && request.contextId
    request.sourceSnapshot = useSnapshot ? snapshots.get(request) : undefined
    const contextExpired = useSnapshot && !request.sourceSnapshot ? { contextExpired: true } : {}
    if (operation === 'clarify') {
      const questions = await clarify(ctx, request, signal)
      if (!signal.aborted) writeJson(res, 200, { ok: true, questions, ...contextExpired })
    } else {
      const result = await optimizeAll(ctx, request, signal)
      if (!signal.aborted) writeJson(res, 200, { ok: true, candidates: result.items, partial: result.partial, ...contextExpired })
    }
  } catch (error) {
    if (!controller.signal.aborted) writeError(res, error instanceof TimeoutError ? 504 : 502, errorMessage(error))
  } finally {
    res.off('close', onClose)
  }
}

function routes(ctx, library, snapshots) {
  return async (req, res) => {
    if (ctx.connection.requestRejection(req) !== undefined) return writeError(res, 403, '请求未通过宿主校验')
    const { pathname } = new URL(req.url ?? '/', 'http://dsh.internal')
    const method = req.method ?? 'GET'
    if (pathname === API + 'health' && method === 'GET') return writeJson(res, 200, { ok: true })
    if (pathname === API + 'library' && method !== 'POST' && method !== 'GET') {
      return writeError(res, 405, '不支持该请求方法')
    }
    const listing = pathname === API + 'library' && method === 'GET'
    const posts = ['optimize', 'clarify', 'context', 'library', 'library/delete']
    if (!listing && (method !== 'POST' || !posts.some((path) => pathname === API + path))) {
      return writeError(res, 404, '未知接口')
    }

    // Legacy calls keep the existing fence. Reading and reusing materials
    // also require the host's owner Peer, as do its native file fetch routes.
    const owner = () => ctx.connection.admit?.(req)?.peer?.principal?.kind === 'owner'
    if (pathname === API + 'context' && !owner()) return writeError(res, 403, '当前连接无权读取上下文')

    // Only authenticated, recognized routes read a body. Decode UTF-8 across
    // network chunks without an extra concatenated Buffer or a draft-size cap.
    let body
    if (!listing) {
      try {
        body = await json(req)
      } catch (error) {
        if (!res.destroyed) writeError(res, 400, errorMessage(error))
        return
      }
      if (!body || typeof body !== 'object') return writeError(res, 400, '请求格式不正确')
    }
    const operation = pathname.slice(API.length)
    if (operation === 'optimize' || operation === 'clarify' || operation === 'context') {
      if (body.contextId && !owner()) return writeError(res, 403, '当前连接无权使用上下文')
      return handleModel(ctx, res, body, operation, snapshots)
    }
    try {
      if (listing) return writeJson(res, 200, { ok: true, items: await library.list() })
      if (pathname === API + 'library/delete') {
        if (typeof body.id !== 'string' || !body.id) return writeError(res, 400, '缺少要删除的提示词')
        return writeJson(res, 200, { ok: true, ...await library.remove(body.id) })
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      if (!prompt) return writeError(res, 400, '提示词为空')
      const saved = await library.save({ prompt, title: body.title, taskType: body.taskType, id: body.id })
      writeJson(res, 200, { ok: true, ...saved })
    } catch (error) {
      writeError(res, error instanceof LibraryConflict ? 409 : 500, errorMessage(error))
    }
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const snapshots = createSnapshots()
    const dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE_PATH, handler: routes(ctx, createLibrary(), snapshots) })
    return () => {
      snapshots.clear()
      return dispose?.()
    }
  }, 'dsh-prompt-optimizer: fenced routes')
}
