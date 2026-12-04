/**
 * Host half of dsh-prompt-optimizer.
 *
 * Owns three kinds of fenced HTTP routes: one rewrite endpoint that returns one
 * to three structured candidates (prompt plus a short change list), one
 * clarification endpoint that asks the user the questions whose answers change
 * the outcome, and the saved-prompt library. No selection is stored here; the
 * composer stays the only owner of the model choice.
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
const MAX_BODY_BYTES = 128 * 1024

/** Output ceiling for one rewrite; covers an 8000-character draft plus structure. */
const MAX_OUTPUT_TOKENS = 8192

/** One candidate gets ninety seconds before it is abandoned. */
const CALL_TIMEOUT_MS = 90_000

/** The whole request, including every candidate, stops here. */
const TOTAL_TIMEOUT_MS = 240_000

/** One clarify round is cheap and must not hold the panel. */
const CLARIFY_TIMEOUT_MS = 60_000

/** Longest provider error text forwarded to the panel. */
const ERROR_LIMIT = 400

/** How many candidates one request may ask for. */
const CANDIDATE_LIMIT = 3

/** Saved prompts offered as writing references: count and per-item ceiling. */
const EXAMPLE_LIMIT = 2
const EXAMPLE_CHARS = 1800

/** Answers attached to one rewrite. */
const CLARIFICATION_LIMIT = 6
const ANSWER_CHARS = 1000
const QUESTION_CHARS = 240

/** Saved prompt library: how many entries one DSH home keeps. */
const LIBRARY_LIMIT = 200

/** Longest saved title stored and returned to the panel. */
const LIBRARY_TITLE_LIMIT = 60

/** Library bodies are tiny; anything larger is refused before parsing. */
const LIBRARY_BODY_BYTES = 128 * 1024

/** What each task type cares about beyond the generic dimensions. */
const TASK_BRIEF = {
  general:
    '任务类型：通用指令。围绕目标、背景与输入、期望交付物、约束与范围、输出要求组织。',
  writing:
    '任务类型：写作。围绕受众、语气、篇幅、结构与顺序、引用与事实依据、风格一致性组织；用户没有给的事实不要补。',
  coding:
    '任务类型：编码。围绕运行环境与依赖、输入输出契约、异常与边界情况、性能与规模、兼容性与既有行为、验收方式组织。',
  analysis:
    '任务类型：数据分析或调研。围绕数据与来源、口径与假设、方法与不确定性、结论的适用范围、输出形式（表格、图表、结论）组织。',
  agent:
    '任务类型：工具调用或 Agent 执行。围绕可用工具与权限、每一步的可观测产出、失败与重试处理、终止条件、最终输出格式组织。',
}

/** Rewrite depth. */
const MODE_BRIEF = {
  complete: '改写深度：补全。在用户意图范围内，补上会明显影响结果、但草稿没有写明的需求。',
  polish:
    '改写深度：保守润色。只做去歧义、去冗余、统一术语、整理结构与规范格式；不新增任何需求，不扩大范围，不改目标。草稿里没有的信息保持缺失，不要替用户补写。',
  compress:
    '改写深度：压缩。把给定的提示词压到字数上限以内：保留全部约束、专有名词、数字与用户提出的方法，删除重复、铺垫与可推导的废话；不新增任何要求，不改变目标。',
}

/** Shared rewrite rules; the numbering is fixed so the model sees one ladder. */
const RULES = [
  '保留原意。以用户的原始意图、事实、约束和语言为准；不改变目标，不虚构用户没有提供的具体事实、数据、文件、接口、预算或背景。',
  '分点列条。用清晰的分点组织，常用维度是目标、背景与输入、期望交付物、约束与边界、输出要求。分点覆盖草稿实际涉及的内容，不强行凑维度；短草稿用少量分点，复杂草稿再分节。',
  '主动补全。在用户意图范围内，补上用户可能没有考虑到、但会明显影响结果的需求点。只补与核心目标直接相关的点，不扩范围，不堆砌无关功能。',
  '保守补充。补充需求时使用通用、可接受的表述；涉及具体数值、技术方案或产品取舍且草稿没有依据时，写成条件式或范围（如「若需支持移动端，则…」），不要替用户拍板或编造具体值。',
  '不教实现。不写步骤、方法、技术选型、架构、代码、角色设定或思考指令；怎么实现由执行模型决定。用户自己提出的方法、技术栈或流程保留。',
  '不留待填。不要输出占位符、方括号待填项、TODO、问句或「请补充」之类的提示；信息不足时按草稿现有范围写成完整、自洽、可执行的请求。',
  '语言与风格。沿用用户的语言；保留专有名词、代码、路径、数字和命名；删除口语化重复与无关铺垫；草稿已经清楚时只做必要整理，长度与信息量匹配。',
  '不要添加角色扮演、情绪激励、逐步思考之类与任务无关的提示词技巧。',
]

/** Shape of the machine-readable answer every rewrite must return. */
const OUTPUT_BRIEF = [
  '输出要求：只输出一个 JSON 对象，不要代码围栏，不要解释，不要复述规则。字段如下：',
  '{',
  '  "prompt": "改写后的完整提示词，可以直接替换原草稿",',
  '  "added": ["本次新增的需求点，每条不超过 12 字，最多 6 条"],',
  '  "changed": ["被改写或澄清的表达，每条不超过 12 字，最多 6 条"],',
  '  "removed": ["被删除的冗余或矛盾内容，每条不超过 12 字，最多 6 条"]',
  '}',
  '没有对应内容时用空数组。prompt 字段内不要出现这些标签或分析。',
].join('\n')

/** Instruction for the clarification round. */
const CLARIFY_BRIEF = [
  '你的任务是判断用户给出的提示词草稿在执行前，哪些信息缺口会让执行模型作出错误假设。',
  '',
  '只提出最关键、答案会改变最终结果的问题：',
  '- 问题直接问用户，简短、具体、可以一句话回答；',
  '- 优先问目标、交付形式、范围与禁止项、已有输入的真实情况；',
  '- 不要问草稿里已经写清楚的内容，不要问泛泛的开放问题；',
  '- 不要解释，不要复述草稿，不要给出建议答案。',
  '',
  '输出要求：只输出一个 JSON 对象，不要代码围栏：',
  '{"questions": ["问题1", "问题2"]}',
  '问题 2 到 4 条，按重要性排序。',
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

/**
 * Build the rewrite system prompt for one request.
 * @param {{ taskType: string, mode: string, budget?: number, examples: ReadonlyArray<{ title: string, prompt: string }> }} request - validated request.
 * @returns {string} system prompt.
 */
function systemPromptFor(request) {
  const parts = []
  if (request.mode === 'compress') {
    parts.push(MODE_BRIEF.compress)
  } else {
    parts.push('你的任务是改写用户的提示词草稿：保留用户真正想要的结果，把需求写完整、写明确，让执行这个提示词的模型能准确理解并交付。')
    parts.push(TASK_BRIEF[request.taskType] ?? TASK_BRIEF.general)
    parts.push(MODE_BRIEF[request.mode] ?? MODE_BRIEF.complete)
  }

  const rules =
    request.mode === 'compress'
      ? [RULES[0], RULES[4], RULES[6], RULES[7]]
      : RULES.filter((_, index) => index !== 2 || request.mode === 'complete')
  parts.push('要求：\n' + rules.map((rule, index) => index + 1 + '. ' + rule).join('\n'))

  if (request.budget !== undefined && request.mode !== 'polish') {
    parts.push('长度上限：改写结果连同标点不超过 ' + request.budget + ' 字。信息与长度冲突时优先保留信息。')
  }

  if (request.examples.length > 0) {
    const lines = request.examples.map(
      (item, index) => '示例' + (index + 1) + '：' + (item.title === '' ? '' : item.title + '\n') + item.prompt,
    )
    parts.push(
      '写法参考：下面是用户此前保存过的提示词，只借鉴它们的组织方式与措辞密度，不要照搬其中的事实、数字、专有名词或结论。\n' +
        lines.join('\n\n'),
    )
  }

  parts.push(OUTPUT_BRIEF)
  return parts.join('\n\n')
}

/**
 * Extract the first JSON object from a model answer, tolerating a fenced block
 * or a short preamble. Fences are matched through a hex escape so this file
 * never contains a literal three-backtick sequence.
 * @param {string} raw - assembled model text.
 * @returns {Record<string, unknown> | null} parsed object, or null.
 */
function extractJson(raw) {
  let text = raw.trim()
  const fenced = /^[\x60]{3}[^\n]*\n([\s\S]*?)\n?[\x60]{3}$/u.exec(text)
  if (fenced !== null && fenced[1] !== undefined) text = fenced[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch (error) {
    return null
  }
}

/**
 * Normalize one short change list.
 * @param {unknown} value - untrusted field.
 * @returns {string[]} at most six short strings.
 */
function shortList(value) {
  if (!Array.isArray(value)) return []
  const items = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const text = entry.trim().replace(/\s+/gu, ' ')
    if (text === '') continue
    items.push(text.length > 40 ? text.slice(0, 40) + '…' : text)
    if (items.length >= 6) break
  }
  return items
}

/**
 * Turn one model answer into a candidate.
 * @param {string} raw - assembled model text.
 * @returns {{ prompt: string, gaps: { added: string[], changed: string[], removed: string[] } }} candidate.
 */
/**
 * Read the prompt field out of a malformed JSON answer: models sometimes put
 * raw newlines inside the string, which JSON.parse rejects.
 * @param {string} text - model answer.
 * @returns {string} the prompt text, or an empty string.
 */
function loosePrompt(text) {
  const marker = text.indexOf('"prompt"')
  if (marker < 0) return ''
  const colon = text.indexOf(':', marker)
  if (colon < 0) return ''
  let index = text.indexOf('"', colon)
  if (index < 0) return ''
  index += 1
  let output = ''
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') {
      const next = text[index + 1]
      if (next === 'n') output += '\n'
      else if (next === 't') output += '\t'
      else if (next === 'r') output += ''
      else if (next !== undefined) output += next
      index += 2
      continue
    }
    if (char === '"') break
    output += char
    index += 1
  }
  return output.trim()
}

function parseCandidate(raw) {
  const parsed = extractJson(raw)
  if (parsed !== null) {
    const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : ''
    if (prompt !== '') {
      return {
        prompt,
        gaps: {
          added: shortList(parsed.added),
          changed: shortList(parsed.changed),
          removed: shortList(parsed.removed),
        },
      }
    }
  }
  // The envelope may still be readable even when JSON.parse rejected it.
  const loose = loosePrompt(raw)
  if (loose !== '') return { prompt: loose, gaps: { added: [], changed: [], removed: [] } }

  // A model that ignored the envelope still produced usable text; keep it and
  // show no change list rather than failing the whole request.
  const fallback = raw
    .trim()
    .replace(/^[\x60]{3}[^\n]*\n([\s\S]*?)\n?[\x60]{3}$/u, '$1')
    .replace(/^(?:优化后的提示词|优化后提示词|Optimized prompt)\s*[:：]\s*/iu, '')
    .trim()
  return { prompt: fallback, gaps: { added: [], changed: [], removed: [] } }
}

/**
 * Parse the clarification answer into questions.
 * @param {string} raw - assembled model text.
 * @returns {string[]} one to four questions.
 */
function parseQuestions(raw) {
  const parsed = extractJson(raw)
  const source = parsed !== null && Array.isArray(parsed.questions) ? parsed.questions : []
  const questions = []
  for (const entry of source) {
    if (typeof entry !== 'string') continue
    const text = entry.trim()
    if (text === '') continue
    questions.push(text.length > QUESTION_CHARS ? text.slice(0, QUESTION_CHARS) + '…' : text)
    if (questions.length >= 4) break
  }
  if (questions.length === 0) {
    for (const line of raw.split(/\r?\n/u)) {
      const text = line
        .replace(/^\s*(?:[-*]|\d+[.)、])?\s*/u, '')
        .replace(/^["\s]+|["',\s]+$/gu, '')
        .trim()
      if (text.length < 6) continue
      if (!/[？?]$/u.test(text)) continue
      questions.push(text.length > QUESTION_CHARS ? text.slice(0, QUESTION_CHARS) + '…' : text)
      if (questions.length >= 4) break
    }
  }
  if (questions.length === 0) throw new Error('模型没有返回可用的澄清问题')
  return questions
}

/**
 * Validate one optimize request body.
 * @param {unknown} body - parsed JSON body.
 * @returns {object | { error: string }} validated request or reason.
 */
function parseRequest(body) {
  if (body === null || typeof body !== 'object') return { error: '请求格式不正确' }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return { error: '提示词为空' }
  if (prompt.length > MAX_PROMPT_CHARS) return { error: '提示词超过 ' + MAX_PROMPT_CHARS + ' 字上限' }
  const provider = boundedText(body.provider, 200)
  const model = boundedText(body.model, 200)
  if (provider === undefined || model === undefined) return { error: '缺少模型信息，请先在右侧选择模型' }

  const taskType = typeof body.taskType === 'string' && TASK_BRIEF[body.taskType] !== undefined ? body.taskType : 'general'
  const mode = body.mode === 'polish' || body.mode === 'compress' || body.mode === 'complete' ? body.mode : 'complete'
  const effort = boundedText(body.effort, 100)
  const budget = boundedInteger(body.budget, 200, MAX_PROMPT_CHARS)
  const candidates = boundedInteger(body.candidates, 1, CANDIDATE_LIMIT) ?? 1

  const examples = []
  if (Array.isArray(body.examples)) {
    for (const entry of body.examples) {
      if (entry === null || typeof entry !== 'object') continue
      const text = typeof entry.prompt === 'string' ? entry.prompt.trim() : ''
      if (text === '') continue
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, LIBRARY_TITLE_LIMIT) : ''
      examples.push({ title, prompt: text.length > EXAMPLE_CHARS ? text.slice(0, EXAMPLE_CHARS) : text })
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

  return { prompt, provider, model, taskType, mode, effort, budget, candidates, examples, clarifications }
}

/**
 * Validate one clarify request body.
 * @param {unknown} body - parsed JSON body.
 * @returns {{ prompt: string, provider: string, model: string, taskType: string, effort?: string } | { error: string }} validated request or reason.
 */
function parseClarifyRequest(body) {
  if (body === null || typeof body !== 'object') return { error: '请求格式不正确' }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return { error: '提示词为空' }
  if (prompt.length > MAX_PROMPT_CHARS) return { error: '提示词超过 ' + MAX_PROMPT_CHARS + ' 字上限' }
  const provider = boundedText(body.provider, 200)
  const model = boundedText(body.model, 200)
  if (provider === undefined || model === undefined) return { error: '缺少模型信息，请先在右侧选择模型' }
  const taskType = typeof body.taskType === 'string' && TASK_BRIEF[body.taskType] !== undefined ? body.taskType : 'general'
  const effort = boundedText(body.effort, 100)
  return { prompt, provider, model, taskType, effort }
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
 * Assemble the user text for one rewrite, folding in clarification answers.
 * @param {{ prompt: string, clarifications: ReadonlyArray<{ question: string, answer: string }> }} request - validated request.
 * @returns {string} user message text.
 */
function userTextFor(request) {
  if (request.clarifications.length === 0) return request.prompt
  const lines = request.clarifications.map((item) => '问：' + item.question + '\n答：' + item.answer)
  return request.prompt + '\n\n--- 用户补充的回答 ---\n' + lines.join('\n')
}

/**
 * Run one completion and collect its text.
 * @param {object} ctx - host context.
 * @param {{ provider: string, model: string, effort?: string }} target - model selection.
 * @param {string} system - system prompt.
 * @param {string} text - user text.
 * @param {AbortSignal} signal - cancellation.
 * @param {number} maxTokens - output ceiling.
 * @returns {Promise<string>} assembled text.
 */
async function complete(ctx, target, system, text, signal, maxTokens) {
  const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
  const config = { provider: target.provider, model: target.model, maxTokens }
  if (target.effort !== undefined) config.reasoningEffort = target.effort

  // Prepare first: the call is validated against the exact model capability
  // (including whether the selected reasoning effort exists) and adapter
  // defaults are materialized before any provider I/O.
  const call = await ctx.llm.prepareCall(config, signal)
  const options = { ...call.config, messages, system, signal }

  let output = ''
  let finish
  for await (const chunk of call.stream(options)) {
    if (chunk !== null && typeof chunk === 'object') {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  }

  if (signal.aborted) throw new Error('优化已取消')
  if (finish !== undefined) {
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(failureText(finish))
    if (finish.kind === 'max-tokens') throw new Error('模型输出达到长度上限，请缩短提示词后重试')
    if (finish.kind === 'tool-calls') throw new Error('模型未返回文本结果')
  }
  if (output.trim() === '') throw new Error('模型没有返回文本结果')
  return output
}

/**
 * Produce one candidate.
 * @param {object} ctx - host context.
 * @param {object} request - validated request.
 * @param {AbortSignal} signal - cancellation.
 * @param {number} index - candidate index, shown to the panel as the tab order.
 * @returns {Promise<object>} candidate.
 */
async function optimizeOne(ctx, request, signal, index) {
  const system = systemPromptFor(request)
  const raw = await complete(
    ctx,
    { provider: request.provider, model: request.model, effort: request.effort },
    system,
    userTextFor(request),
    signal,
    MAX_OUTPUT_TOKENS,
  )
  const candidate = parseCandidate(raw)
  if (candidate.prompt.trim() === '') throw new Error('模型没有返回可用的提示词')
  return { index, prompt: candidate.prompt, gaps: candidate.gaps }
}

/**
 * Produce every requested candidate, keeping earlier ones when a later one fails.
 * @param {object} ctx - host context.
 * @param {object} request - validated request.
 * @param {AbortSignal} signal - cancellation for the whole request.
 * @returns {Promise<{ items: object[], partial: boolean }>} candidates and whether some were dropped.
 */
async function optimizeAll(ctx, request, signal) {
  const items = []
  let partial = false
  for (let index = 0; index < request.candidates; index += 1) {
    if (signal.aborted) throw new Error('优化已取消')
    const child = new AbortController()
    const forward = () => child.abort()
    signal.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => child.abort(), CALL_TIMEOUT_MS)
    try {
      items.push(await optimizeOne(ctx, request, child.signal, index))
    } catch (error) {
      if (signal.aborted) throw new Error('优化已取消')
      if (child.signal.aborted) {
        if (items.length > 0) {
          partial = true
          break
        }
        throw new Error('模型响应超时（' + Math.round(CALL_TIMEOUT_MS / 1000) + ' 秒），请重试')
      }
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', forward)
    }
  }
  return { items, partial }
}

/**
 * Ask the clarifying questions for one draft.
 * @param {object} ctx - host context.
 * @param {{ prompt: string, provider: string, model: string, taskType: string, effort?: string }} request - validated request.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<string[]>} questions.
 */
async function clarify(ctx, request, signal) {
  const raw = await complete(
    ctx,
    { provider: request.provider, model: request.model, effort: request.effort },
    CLARIFY_BRIEF,
    request.prompt,
    signal,
    1024,
  )
  return parseQuestions(raw)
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
  const stripped = first.replace(/^[\s>]+/u, '').replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.、)）]\s*)/u, '').trim()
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
    typeof value.title === 'string' && value.title.trim() !== '' ? value.title.trim().slice(0, LIBRARY_TITLE_LIMIT) : deriveTitle(prompt)
  const createdAt = typeof value.createdAt === 'string' && value.createdAt !== '' ? value.createdAt : new Date(0).toISOString()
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
  const items = parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.items) ? parsed.items : []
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
 * Register the fenced routes and keep them alive for this plugin fiber.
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

          if (pathname === ROUTE_PATH + '/api/clarify' && method === 'POST') {
            let body
            try {
              body = await readJsonBody(req, MAX_BODY_BYTES)
            } catch (error) {
              writeError(res, 400, errorMessage(error))
              return
            }
            const request = parseClarifyRequest(body)
            if (request.error !== undefined) {
              writeError(res, 400, request.error)
              return
            }
            const controller = new AbortController()
            let timedOut = false
            const timer = setTimeout(() => {
              timedOut = true
              controller.abort()
            }, CLARIFY_TIMEOUT_MS)
            const onClose = () => {
              if (!res.writableEnded) controller.abort()
            }
            res.on('close', onClose)
            try {
              const questions = await clarify(ctx, request, controller.signal)
              clearTimeout(timer)
              res.off('close', onClose)
              if (!res.writableEnded) writeJson(res, 200, { ok: true, questions })
            } catch (error) {
              clearTimeout(timer)
              res.off('close', onClose)
              if (res.writableEnded) return
              if (timedOut) {
                writeError(res, 504, '提问超时（超过 ' + Math.round(CLARIFY_TIMEOUT_MS / 1000) + ' 秒），请重试')
                return
              }
              if (controller.signal.aborted) return
              writeError(res, 502, errorMessage(error))
            }
            return
          }

          if (pathname !== ROUTE_PATH + '/api/optimize' || method !== 'POST') {
            writeError(res, 404, '未知接口')
            return
          }

          let body
          try {
            body = await readJsonBody(req, MAX_BODY_BYTES)
          } catch (error) {
            writeError(res, 400, errorMessage(error))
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
          }, TOTAL_TIMEOUT_MS)
          // The connection closing early means the panel is gone or the page
          // navigated; stop paying for tokens nobody will read.
          const onClose = () => {
            if (!res.writableEnded) controller.abort()
          }
          res.on('close', onClose)

          try {
            const result = await optimizeAll(ctx, request, controller.signal)
            clearTimeout(timer)
            res.off('close', onClose)
            if (!res.writableEnded) writeJson(res, 200, { ok: true, candidates: result.items, partial: result.partial })
          } catch (error) {
            clearTimeout(timer)
            res.off('close', onClose)
            if (res.writableEnded) return
            if (timedOut) {
              writeError(res, 504, '优化超时（超过 ' + Math.round(TOTAL_TIMEOUT_MS / 1000) + ' 秒），请重试')
              return
            }
            if (controller.signal.aborted) return
            writeError(res, 502, errorMessage(error))
          }
        },
      }),
    'dsh-prompt-optimizer: fenced routes',
  )
}
