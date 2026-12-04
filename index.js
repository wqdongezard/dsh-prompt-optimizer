/**
 * Host half of dsh-prompt-optimizer.
 *
 * Owns one fenced HTTP route: the browser half sends the composer draft plus
 * the provider/model/reasoning effort the composer's model selector currently
 * shows, and this half asks the shared `llm` service for one auxiliary
 * completion. No selection is stored here; the composer stays the only owner
 * of the model choice.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Stable Cordis plugin name. */
export const name = 'dsh-prompt-optimizer'

/** Services the route depends on: HTTP server, trust fence, and the LLM registry. */
export const inject = ['webServer', 'connection', 'llm']

/** Every route this plugin owns lives under this root. */
const ROUTE_PATH = '/dsh-prompt-optimizer'

/** Matches the browser half's limit so both sides reject the same drafts. */
const MAX_PROMPT_CHARS = 8000

/** Whole JSON body ceiling; larger bodies are drained and refused. */
const MAX_BODY_BYTES = 64 * 1024

/** Output ceiling for one rewrite; covers an 8000-character draft plus structure. */
const MAX_OUTPUT_TOKENS = 8192

/** One rewrite gets two minutes before the request is aborted. */
const TIMEOUT_MS = 120_000

/** Longest provider error text forwarded to the panel. */
const ERROR_LIMIT = 400

/** Saved prompt library: how many entries one DSH home keeps. */
const LIBRARY_LIMIT = 200

/** Longest saved title stored and returned to the panel. */
const LIBRARY_TITLE_LIMIT = 60

/** Library bodies are tiny; anything larger is refused before parsing. */
const LIBRARY_BODY_BYTES = 128 * 1024

/**
 * The rewrite instruction. It clarifies what the user actually wants, leaves
 * implementation choices to the executing model, forbids placeholders and
 * commentary, and produces a directly replaceable prompt.
 */
const SYSTEM_PROMPT = [
  '你的任务是改写用户的提示词草稿：保留用户真正想要的结果，把需求写完整、写明确，让执行这个提示词的模型能准确理解并交付。',
  '',
  '要求：',
  '1. 保留原意。以用户的原始意图、事实、约束和语言为准；不改变目标，不虚构用户没有提供的具体事实、数据、文件、接口、预算或背景。',
  '2. 分点列条。改写后的提示词用清晰的分点组织，常用维度包括目标、背景与输入、期望交付物、约束与边界、输出要求。分点覆盖草稿实际涉及的内容，不强行凑维度；短草稿用少量分点，复杂草稿再分节。',
  '3. 主动补全。在用户意图范围内，补上用户可能没有考虑到、但会明显影响结果的需求点。软件或产品类可考虑：配套功能、异常与边界、空状态与失败处理、性能与规模、兼容性、权限与安全、可访问性、验收标准；写作或分析类可考虑：受众、语气、篇幅、结构、引用与事实要求。只补与核心目标直接相关的点，不扩范围，不堆砌无关功能。',
  '4. 保守补充。补充需求时使用通用、可接受的表述；涉及具体数值、技术方案或产品取舍且草稿没有依据时，写成条件式或范围（如「若需支持移动端，则…」），不要替用户拍板或编造具体值。',
  '5. 不教实现。不写步骤、方法、技术选型、架构、代码、角色设定或思考指令；怎么实现由执行模型决定。用户自己提出的方法、技术栈或流程保留。',
  '6. 不留待填。不要输出占位符、方括号待填项、TODO、问句或「请补充」之类的提示；信息不足时按草稿现有范围写成完整、自洽、可执行的请求。',
  '7. 语言与风格。沿用用户的语言；保留专有名词、代码、路径、数字和命名；删除口语化重复与无关铺垫；草稿已经清楚时只做必要整理，长度与信息量匹配。',
  '8. 只输出改写后的提示词本身。不要解释、前言、结尾、Markdown 代码围栏，也不要复述这些规则。',
].join('\n')

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - response to complete.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable body.
 */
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

/**
 * Drain a request body into one buffer, refusing oversized bodies.
 * @param {import('node:http').IncomingMessage} req - request stream.
 * @param {number} limit - byte ceiling.
 * @returns {Promise<Buffer>} the complete body.
 */
async function readBody(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) throw new Error('请求体超过大小上限')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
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
 * Drain and parse one JSON request body.
 * @param {import('node:http').IncomingMessage} req - request stream.
 * @param {number} limit - byte ceiling.
 * @returns {Promise<unknown>} the parsed body, or null for an empty body.
 */
async function readJsonBody(req, limit) {
  const bytes = await readBody(req, limit)
  if (bytes.length === 0) return null
  return JSON.parse(bytes.toString('utf8'))
}

/**
 * Reduce any thrown value to one short message the panel can show.
 * @param {unknown} error - caught value.
 * @returns {string} message text.
 */
function errorMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > ERROR_LIMIT ? text.slice(0, ERROR_LIMIT) + '…' : text
}

/**
 * Directory holding this plugin's data inside the DSH home.
 * @returns {string} absolute directory path.
 */
function libraryDirectory() {
  const home =
    typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
  return join(home, 'prompt-optimizer')
}

/**
 * Absolute path of the library document.
 * @returns {string} file path.
 */
function libraryFile() {
  return join(libraryDirectory(), 'library.json')
}

// One in-process queue per host: read-modify-write cycles on the library file
// must not interleave, otherwise two saves can drop one entry.
let libraryQueue = Promise.resolve()

/**
 * Run one library task after every earlier task settled.
 * @template T
 * @param {() => Promise<T>} task - exclusive task.
 * @returns {Promise<T>} the task result.
 */
function withLibraryLock(task) {
  const run = libraryQueue.then(task, task)
  libraryQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Derive a one-line title from the prompt's first meaningful line.
 * @param {string} prompt - saved prompt text.
 * @returns {string} display title.
 */
function deriveTitle(prompt) {
  const lines = prompt.split(/\r?\n/u)
  let first = ''
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed !== '') {
      first = trimmed
      break
    }
  }
  const stripped = first
    .replace(/^[\s>]+/u, '')
    .replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.、)）]\s*)/u, '')
    .trim()
  const text = stripped === '' ? first : stripped
  return text.length > LIBRARY_TITLE_LIMIT ? text.slice(0, LIBRARY_TITLE_LIMIT - 1) + '…' : text
}

/**
 * Normalize one stored entry; anything unusable is dropped instead of shown.
 * @param {unknown} value - stored entry.
 * @returns {{ id: string, title: string, prompt: string, createdAt: string } | null} entry or null.
 */
function normalizeEntry(value) {
  if (value === null || typeof value !== 'object') return null
  const id = typeof value.id === 'string' && value.id !== '' ? value.id : ''
  const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : ''
  if (id === '' || prompt === '') return null
  const title =
    typeof value.title === 'string' && value.title.trim() !== ''
      ? value.title.trim().slice(0, LIBRARY_TITLE_LIMIT)
      : deriveTitle(prompt)
  const createdAt =
    typeof value.createdAt === 'string' && value.createdAt !== ''
      ? value.createdAt
      : new Date(0).toISOString()
  return { id, title, prompt, createdAt }
}

/**
 * Read the library document. A missing file is an empty library; a corrupt
 * document is moved aside so the next save cannot silently destroy it.
 * @param {string} file - library path.
 * @returns {Promise<Array<{ id: string, title: string, prompt: string, createdAt: string }>>} entries, newest first.
 */
async function readLibrary(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return []
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    try {
      await rename(file, file + '.corrupt-' + Date.now())
    } catch (moveError) {
      // Keeping the unreadable file is better than deleting it.
    }
    return []
  }
  const items =
    parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.items) ? parsed.items : []
  const entries = []
  for (const item of items) {
    const entry = normalizeEntry(item)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

/**
 * Replace the library document atomically.
 * @param {string} file - library path.
 * @param {ReadonlyArray<object>} items - entries to store, newest first.
 * @returns {Promise<void>} resolves once the new document is in place.
 */
async function writeLibrary(file, items) {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '-' + Date.now() + '.tmp'
  await writeFile(temp, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8')
  await rename(temp, file)
}

/**
 * List saved prompts, newest first.
 * @returns {Promise<ReadonlyArray<object>>} entries.
 */
async function listPrompts() {
  return withLibraryLock(async () => readLibrary(libraryFile()))
}

/**
 * Save one prompt. A byte-identical prompt returns the stored entry instead of
 * adding a duplicate, so saving twice is harmless.
 * @param {string} prompt - prompt text, already trimmed and length-checked.
 * @param {string | undefined} title - explicit title.
 * @returns {Promise<{ item: object, items: ReadonlyArray<object>, duplicate: boolean }>} stored entry and the new list.
 */
async function savePrompt(prompt, title) {
  return withLibraryLock(async () => {
    const file = libraryFile()
    const items = await readLibrary(file)
    const existing = items.find((item) => item.prompt === prompt)
    if (existing !== undefined) return { item: existing, items, duplicate: true }
    if (items.length >= LIBRARY_LIMIT) {
      throw new Error('已保存的提示词达到 ' + LIBRARY_LIMIT + ' 条上限，请先删除一些')
    }
    const item = {
      id: randomUUID(),
      title: title !== undefined ? title : deriveTitle(prompt),
      prompt,
      createdAt: new Date().toISOString(),
    }
    const next = [item, ...items]
    await writeLibrary(file, next)
    return { item, items: next, duplicate: false }
  })
}

/**
 * Remove one saved prompt by id.
 * @param {string} id - entry id.
 * @returns {Promise<{ items: ReadonlyArray<object>, removed: boolean }>} the new list and whether anything was removed.
 */
async function removePrompt(id) {
  return withLibraryLock(async () => {
    const file = libraryFile()
    const items = await readLibrary(file)
    const next = items.filter((item) => item.id !== id)
    if (next.length === items.length) return { items, removed: false }
    await writeLibrary(file, next)
    return { items: next, removed: true }
  })
}

/**
 * Validate one optimize request body.
 * @param {unknown} body - parsed JSON body.
 * @returns {{ prompt: string, provider: string, model: string, effort?: string } | { error: string }} validated request or reason.
 */
function parseRequest(body) {
  if (body === null || typeof body !== 'object') return { error: '请求格式不正确' }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return { error: '提示词为空' }
  if (prompt.length > MAX_PROMPT_CHARS) return { error: '提示词超过 ' + MAX_PROMPT_CHARS + ' 字上限' }
  const provider = boundedText(body.provider, 200)
  const model = boundedText(body.model, 200)
  if (provider === undefined || model === undefined) return { error: '缺少模型信息，请先在右侧选择模型' }
  const effort = boundedText(body.effort, 100)
  return effort === undefined ? { prompt, provider, model } : { prompt, provider, model, effort }
}

/**
 * Turn one terminal failure reason into a message the panel can show.
 * @param {{ kind: string, failure?: { message?: string, code?: string } }} reason - finish reason.
 * @returns {string} failure text.
 */
function failureText(reason) {
  const failure = reason.failure
  const message = failure !== undefined && typeof failure.message === 'string' && failure.message !== '' ? failure.message : undefined
  if (message !== undefined) return message
  if (failure !== undefined && typeof failure.code === 'string' && failure.code !== '') return failure.code
  return reason.kind === 'aborted' ? '模型调用已中断' : '模型调用失败'
}

/**
 * Strip a wrapping Markdown fence or a leading label line the model sometimes
 * adds despite the instruction; keep everything else verbatim.
 * @param {string} raw - assembled model text.
 * @returns {string} the prompt to show.
 */
function cleanOutput(raw) {
  let text = raw.trim()
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/u.exec(text)
  if (fenced !== null && fenced[1] !== undefined) text = fenced[1].trim()
  text = text.replace(/^(?:优化后的提示词|优化后提示词|Optimized prompt)\s*[:：]\s*/iu, '')
  return text.trim()
}

/**
 * Ask the current model for one rewritten prompt and collect its text.
 * @param {{ llm: { prepareCall: (config: unknown, signal?: AbortSignal) => Promise<{ config: object, stream: (options: object) => AsyncIterable<unknown> }> } }} ctx - host context.
 * @param {{ prompt: string, provider: string, model: string, effort?: string }} request - validated request.
 * @param {AbortSignal} signal - cancellation for the whole call.
 * @returns {Promise<string>} the optimized prompt.
 */
async function optimize(ctx, request, signal) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }]
  const config = { provider: request.provider, model: request.model, maxTokens: MAX_OUTPUT_TOKENS }
  if (request.effort !== undefined) config.reasoningEffort = request.effort

  // Prepare first: the call is validated against the exact model capability
  // (including whether the selected reasoning effort exists) and adapter
  // defaults are materialized before any provider I/O.
  const call = await ctx.llm.prepareCall(config, signal)
  const options = { ...call.config, messages, system: SYSTEM_PROMPT, signal }

  let text = ''
  let finish
  for await (const chunk of call.stream(options)) {
    if (chunk !== null && typeof chunk === 'object') {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  }

  if (signal.aborted) throw new Error('优化已取消')
  if (finish !== undefined) {
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(failureText(finish))
    if (finish.kind === 'max-tokens') throw new Error('优化结果达到长度上限，请缩短提示词后重试')
    if (finish.kind === 'tool-calls') throw new Error('模型未返回文本结果')
  }
  const cleaned = cleanOutput(text)
  if (cleaned === '') throw new Error('模型没有返回文本结果')
  return cleaned
}

/**
 * Register the fenced route and keep it alive for this plugin fiber.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context (webServer, connection, llm).
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PATH,
        handler: async (req, res) => {
          // Same fence the shell and bundled plugins use: Host/Origin
          // allow-list plus the browser authentication cookie.
          if (ctx.connection.requestRejection(req) !== undefined) {
            writeError(res, 403, '请求未通过宿主校验')
            return
          }
          const url = new URL(req.url ?? '/', 'http://dsh.internal')
          const pathname = url.pathname
          const method = req.method ?? 'GET'

          if (pathname === ROUTE_PATH + '/api/health' && method === 'GET') {
            writeJson(res, 200, { ok: true })
            return
          }

          if (pathname === ROUTE_PATH + '/api/library') {
            if (method !== 'GET' && method !== 'POST') {
              writeError(res, 405, '不支持该请求方法')
              return
            }
            if (method === 'GET') {
              try {
                writeJson(res, 200, { ok: true, items: await listPrompts() })
              } catch (error) {
                writeError(res, 500, errorMessage(error))
              }
              return
            }
            let body
            try {
              body = await readJsonBody(req, LIBRARY_BODY_BYTES)
            } catch (error) {
              writeError(res, 400, errorMessage(error))
              return
            }
            if (body === null || typeof body !== 'object') {
              writeError(res, 400, '请求格式不正确')
              return
            }
            const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
            if (prompt === '') {
              writeError(res, 400, '提示词为空')
              return
            }
            if (prompt.length > MAX_PROMPT_CHARS) {
              writeError(res, 400, '提示词超过 ' + MAX_PROMPT_CHARS + ' 字上限')
              return
            }
            const title = boundedText(body.title, LIBRARY_TITLE_LIMIT)
            try {
              const saved = await savePrompt(prompt, title)
              writeJson(res, 200, { ok: true, item: saved.item, items: saved.items, duplicate: saved.duplicate })
            } catch (error) {
              writeError(res, error instanceof Error && error.message.includes('上限') ? 409 : 500, errorMessage(error))
            }
            return
          }

          if (pathname === ROUTE_PATH + '/api/library/delete' && method === 'POST') {
            let body
            try {
              body = await readJsonBody(req, LIBRARY_BODY_BYTES)
            } catch (error) {
              writeError(res, 400, errorMessage(error))
              return
            }
            const id = body !== null && typeof body === 'object' && typeof body.id === 'string' ? body.id : ''
            if (id === '') {
              writeError(res, 400, '缺少要删除的提示词')
              return
            }
            try {
              const removed = await removePrompt(id)
              writeJson(res, 200, { ok: true, items: removed.items, removed: removed.removed })
            } catch (error) {
              writeError(res, 500, errorMessage(error))
            }
            return
          }

          if (pathname !== ROUTE_PATH + '/api/optimize' || method !== 'POST') {
            writeError(res, 404, '未知接口')
            return
          }

          let body
          try {
            const bytes = await readBody(req, MAX_BODY_BYTES)
            body = bytes.length === 0 ? null : JSON.parse(bytes.toString('utf8'))
          } catch (error) {
            writeError(res, 400, error instanceof Error ? error.message : '请求体不是合法 JSON')
            return
          }

          const request = parseRequest(body)
          if (request.error !== undefined) {
            writeError(res, 400, request.error)
            return
          }

          const controller = new AbortController()
          let timedOut = false
          const timer = setTimeout(() => {
            timedOut = true
            controller.abort()
          }, TIMEOUT_MS)
          // The connection closing early means the panel is gone or the page
          // navigated; stop paying for tokens nobody will read.
          const onClose = () => {
            if (!res.writableEnded) controller.abort()
          }
          res.on('close', onClose)

          try {
            const prompt = await optimize(ctx, request, controller.signal)
            clearTimeout(timer)
            res.off('close', onClose)
            if (!res.writableEnded) writeJson(res, 200, { ok: true, prompt })
          } catch (error) {
            clearTimeout(timer)
            res.off('close', onClose)
            if (res.writableEnded) return
            if (timedOut) {
              writeError(res, 504, '优化超时（超过 ' + Math.round(TIMEOUT_MS / 1000) + ' 秒），请重试')
              return
            }
            if (controller.signal.aborted) return
            const message = error instanceof Error ? error.message : String(error)
            writeError(res, 502, message.length > ERROR_LIMIT ? message.slice(0, ERROR_LIMIT) + '…' : message)
          }
        },
      }),
    'dsh-prompt-optimizer: fenced routes',
  )
}
