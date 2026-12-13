
import { createHash } from 'node:crypto'

// The native session serializer recognizes canonical URIs even in ordinary text.
const SESSION_TOKEN = /@\[((?:\\.|[^\\\]])*)\]\((dsh-session:[^\s)]*)\)|(dsh-session:[A-Za-z0-9_-]+)/gu
const PLACEHOLDER = /⟦DSH_REF_[a-f0-9]{12}_\d+⟧/gu
const QUOTED = /@"([^"\r\n]+)"|"([^"\r\n]+)"|'([^'\r\n]+)'|\x60([^\x60\r\n]+)\x60|“([^”\r\n]+)”|‘([^’\r\n]+)’/gu
const WORD = /[^\s"'“”‘’\x60<>(){}\[\]，。；：！？、（）【】《》,;!?]+/gu
const PATH_SEPARATOR = /[\\/]/u
const UNC = /^\\\\[^\\?.][^\\/]*[\\/][^\\/]+/u
const QUOTED_FILENAME = /^[\p{L}\p{N}_. -]+\.(?:mdx?|txt|ya?ml|jsonc?|js|jsx|tsx?|py|toml|ini|html|css|csv|xml|rs|go|sh|ps1|java|sql|pdf)$/iu
const COMMON_FILENAME = /^(?:readme(?:\.md|\.txt)?|agents\.md|package(?:-lock)?\.json|tsconfig\.json|pyproject\.toml|cargo\.toml|dockerfile|makefile)$/iu
const PROJECT_DIRECTORY = /^(?:src|lib|apps?|packages|docs?|tests?|scripts|assets|config|public|include|bin)\//u
const APPEARANCES = new Set(['file', 'folder', 'session'])

function sessionId(uri) {
  try {
    const payload = uri.slice('dsh-session:'.length)
    const id = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof id === 'string' && id.length > 0 && id.length <= 512 &&
      Buffer.from(JSON.stringify(id)).toString('base64url') === payload ? id : undefined
  } catch {
    return undefined
  }
}

function nativeSession(text) {
  const match = [...text.matchAll(SESSION_TOKEN)][0]
  if (match?.[0] !== text) return undefined
  return sessionId(match[2] ?? match[3])
}

/** Validate host clipboard coordinates without relying on a DOM projection. */
export function draftReferences(text, input) {
  if (!Array.isArray(input)) return []
  const records = []
  for (const item of input) {
    if (typeof item?.source !== 'string' || !item.source || typeof item.ref !== 'string' ||
      typeof item.label !== 'string' || typeof item.clipboardText !== 'string' ||
      !Number.isSafeInteger(item.offset) || !Number.isSafeInteger(item.length) ||
      item.offset < 0 || item.length <= 0 || item.clipboardText.length !== item.length ||
      text.slice(item.offset, item.offset + item.length) !== item.clipboardText) continue
    const { source, ref, label, offset, length, clipboardText, appearance, invalid } = item
    // Harness serializes this native source using its clipboard token.
    if (source === 'reference' && ref !== clipboardText) continue
    records.push({ source, ref, label, offset, length, clipboardText,
      ...(APPEARANCES.has(appearance) ? { appearance } : {}), ...(invalid === true ? { invalid } : {}) })
  }
  records.sort((a, b) => a.offset - b.offset)
  if (records.some((item, i) => i && records[i - 1].offset + records[i - 1].length > item.offset)) return []
  return records
}

function filePath(text, native) {
  if (!text || text.length > 4096 || /[\x00-\x1f\x7f*?<>|"$%~]/u.test(text) ||
    /:\/\/|^\/\/|^[A-Za-z]:[^\\/]/u.test(text) || (text.startsWith('\\\\') && !UNC.test(text)) || /\{[^}]*,.*\}/u.test(text) ||
    /:/u.test(text.replace(/^[A-Za-z]:[\\/]/u, '')) ||
    /(?:^|[\\/])(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.[^\\/]*)?(?=[\\/]|$)/iu.test(text)) return undefined
  if (native || UNC.test(text) || COMMON_FILENAME.test(text) || /^(?:[A-Za-z]:[\\/]|\.\.?[\\/]|\/[^/])/u.test(text)) return text
  if (/^[\p{L}\p{N}_.-]/u.test(text) && PATH_SEPARATOR.test(text)) {
    const segments = text.split(PATH_SEPARATOR).filter(Boolean)
    const filename = segments.at(-1)
    const explicit = text.includes('\\') || text.endsWith('/') || PROJECT_DIRECTORY.test(text) ||
      segments.some((segment) => segment.startsWith('.')) || COMMON_FILENAME.test(filename) ||
      /\.[\p{L}\p{N}_-]+$/u.test(filename)
    if (explicit && segments.every((segment) => /^[\p{L}\p{N}_.@+ -]+$/u.test(segment))) return text
  }
  return undefined
}

function nativeSource(record) {
  if (record.source !== 'reference' || record.invalid) return { reason: 'unsupported' }
  const { ref, appearance } = record
  if (appearance === 'session') {
    const id = nativeSession(ref)
    return id ? { kind: 'session', value: id } : { reason: 'unsupported' }
  }
  if (appearance !== 'file' && appearance !== 'folder') return { reason: 'unsupported' }
  const token = ref.startsWith('@"')
    ? ref.endsWith('"') ? ref.slice(2, -1) : appearance === 'folder' && ref.endsWith('/') ? ref.slice(2) : ''
    : ref.slice(1)
  const path = ref.startsWith('@') && filePath(token, true)
  return path ? { kind: appearance, value: path } : { reason: 'unsupported' }
}

function codeRanges(text) {
  const ranges = []
  let fence
  let start = 0
  for (const line of text.matchAll(/[^\n]*(?:\n|$)/gu)) {
    const value = line[0]
    if (!value) break
    const match = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)/u.exec(value)
    if (fence) {
      if (match?.[1].startsWith(fence) && !match[2].trim()) {
        ranges.push({ start, end: line.index + value.length })
        fence = undefined
      }
    } else if (match) {
      fence = match[1]
      start = line.index
    } else if (/^(?: {4}|\t)\S/u.test(value)) {
      ranges.push({ start: line.index, end: line.index + value.length })
    }
  }
  if (fence) ranges.push({ start, end: text.length })
  return ranges
}

function commandRanges(text) {
  const ranges = []
  // Explicit shell/code examples are illustrative. A standalone inline
  // backtick containing only a path is intentionally accepted as a citation.
  const examples = /(?:^|\n)[ \t]*(?:(?:PS [^\r\n>]*>|[$>])\s+|(?:cd|Set-Location|Get-Content|cat|type|ls|dir|git|rg|grep|node|python\d*|npm|pnpm|yarn|echo|cp|mv|rm|Copy-Item|Move-Item|Remove-Item|curl|docker|kubectl|make|bash|sh|pwsh)\s+)[^\r\n]*/giu
  for (const match of text.matchAll(examples)) ranges.push({ start: match.index, end: match.index + match[0].length })
  const variables = /(?:\$\{[^}\r\n]+\}|\$[\p{L}\p{N}_]+(?::[\p{L}\p{N}_]+)?|%[\p{L}\p{N}_]+%)[^\s"'“”‘’\x60，。；：！？、,;!?]*/gu
  for (const match of text.matchAll(variables)) ranges.push({ start: match.index, end: match.index + match[0].length })
  return ranges
}

function overlaps(ranges, start, end) {
  let low = 0
  let high = ranges.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (ranges[middle].end <= start) low = middle + 1
    else high = middle
  }
  return low < ranges.length && ranges[low].start < end
}

function mergeRanges(ranges) {
  const merged = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const tail = merged.at(-1)
    if (tail && range.start < tail.end) tail.end = Math.max(tail.end, range.end)
    else merged.push({ start: range.start, end: range.end })
  }
  return merged
}

function plainPathToken(word) {
  const at = word.startsWith('@')
  const token = at ? word.slice(1) : word
  // Trim ASCII sentence endings. Quotes are the unambiguous way to retain a
  // filename with a terminal period or a path containing spaces.
  const value = token.replace(/[.:]+$/u, '')
  if (/^[./-]?\d+(?:[./-]\d+)+$/u.test(value) || value.includes('@')) return undefined
  if (at && !PATH_SEPARATOR.test(value) && !/\.[\p{L}\p{N}_-]+$/u.test(value)) return undefined
  const path = filePath(value, at)
  return path ? { value: path, marker: (at ? '@' : '') + value, kind: value.endsWith('/') || value.endsWith('\\') ? 'folder' : 'path' } : undefined
}

function hideReferences(text, hits) {
  const pieces = []
  let offset = 0
  for (const { start, end } of hits) {
    pieces.push(text.slice(offset, start), text.slice(start, end).replace(/[^\r\n]/gu, (char) => ' '.repeat(char.length)))
    offset = end
  }
  pieces.push(text.slice(offset))
  return pieces.join('')
}

/** Locate only explicit sources. Ordinary @handles do not carry source identity. */
export function findReferences(text, references = []) {
  const hits = references.map((native) => ({
    start: native.offset, end: native.offset + native.length, native, ...nativeSource(native),
  }))
  const occupied = [...hits]
  const withoutChips = hideReferences(text, occupied)
  const urls = [...withoutChips.matchAll(/[a-z][a-z\d+.-]*:\/\/[^\s<>"'\x60]+/giu)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }))
  const noRead = mergeRanges([...codeRanges(text), ...commandRanges(text), ...urls])
  // URI recognition in the send path is global. Preserve such spellings even
  // inside code, but do not use them as optimizer read instructions there.
  for (const match of text.matchAll(SESSION_TOKEN)) {
    const start = match.index
    const end = start + match[0].length
    if (overlaps(occupied, start, end)) continue
    const value = sessionId(match[2] ?? match[3])
    hits.push({ start, end, ...(value && !overlaps(noRead, start, end)
      ? { kind: 'session', value } : { reason: value ? 'example' : 'unsupported' }) })
  }

  const remaining = hideReferences(text, hits.sort((a, b) => a.start - b.start))
  const quotes = []
  for (const match of remaining.matchAll(QUOTED)) {
    const start = match.index
    const end = start + match[0].length
    quotes.push({ start, end })
    if (overlaps(occupied, start, end) || overlaps(noRead, start, end)) continue
    const raw = match.slice(1).find((group) => group !== undefined)
    // Inline code may be a path; inline commands, strings with variables and
    // nested Markdown are not input paths. Spaces require a path separator.
    const at = match[1] !== undefined
    if (start && /[\p{L}\p{N}_@:\/\\]/u.test(text[start - 1]) &&
      (at || /[@:\/\\]/u.test(text[start - 1]))) continue
    if (!at && /^(?:cd|cat|ls|dir|git|rg|node|python|npm|echo|rm|cp|mv|type|Get-Content|Set-Location)\s/iu.test(raw)) continue
    const value = filePath(raw, at ? PATH_SEPARATOR.test(raw) || /\.[\p{L}\p{N}_-]+$/u.test(raw) : QUOTED_FILENAME.test(raw))
    if (value) hits.push({ start, end, kind: 'path', value })
  }

  const skip = mergeRanges([...hits, ...quotes, ...noRead])
  for (const match of remaining.matchAll(WORD)) {
    const start = match.index
    if (overlaps(skip, start, start + match[0].length)) continue
    const next = remaining[start + match[0].length]
    const previous = remaining[start - 1]
    // Do not read the literal prefix/suffix of a glob that contains a
    // bracket, brace expansion, or question mark.
    if (next === '[' || next === '{' || next === '?' ||
      ((previous === ']' || previous === '}') && PATH_SEPARATOR.test(match[0][0]))) continue
    const path = plainPathToken(match[0])
    if (path) hits.push({ start, end: start + path.marker.length, kind: path.kind, value: path.value })
  }
  return hits.sort((a, b) => a.start - b.start).map((item) => ({ ...item, raw: text.slice(item.start, item.end) }))
}

export function protectDraft(prompt, references) {
  let salt = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
  while (prompt.includes('⟦DSH_REF_' + salt + '_')) {
    salt = createHash('sha256').update(salt).digest('hex').slice(0, 12)
  }
  return findReferences(prompt, references).map((item, index) => ({ ...item, token: '⟦DSH_REF_' + salt + '_' + index + '⟧' }))
}

export function protectRange(prompt, start, end, entries) {
  const chunks = []
  let cursor = start
  for (const entry of entries) {
    chunks.push(prompt.slice(cursor, entry.start), entry.token)
    cursor = entry.end
  }
  chunks.push(prompt.slice(cursor, end))
  return chunks.join('')
}

export function referenceBoundary(entries, position, start) {
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (entries[middle].end <= position) low = middle + 1
    else high = middle
  }
  const entry = entries[low]
  return entry && entry.start < position ? (entry.start > start ? entry.start : entry.end) : position
}

export function rangeReferences(entries, start, end) {
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (entries[middle].end <= start) low = middle + 1
    else high = middle
  }
  const selected = []
  while (low < entries.length && entries[low].start < end) selected.push(entries[low++])
  return selected
}

export function referenceHints(entries) {
  if (!entries.length) return ''
  const rows = []
  let remaining = 3000
  for (const { token, raw } of entries) {
    const row = JSON.stringify([token, raw.slice(0, 300)]).replace(/</gu, '\\u003c')
    remaining -= row.length
    if (remaining < 0) break
    rows.push(row)
  }
  return '引用标记（每个占位符按原样保留一次，留在对应要求处）\n' + rows.join('\n')
}

export function restoreReferences(text, entries, verifyPaths = true) {
  const restored = restoreExact(text, entries, verifyPaths)
  if (restored || !verifyPaths || !entries.length) return restored
  const paths = new Set(entries.filter((entry) => !entry.native && (entry.kind === 'path' || entry.kind === 'folder'))
    .map((entry) => entry.token))
  if (!paths.size) return undefined
  const unwrapped = text.replace(QUOTED, (quote) => paths.has(quote.slice(1, -1)) ? quote.slice(1, -1) : quote)
  const spaced = unwrapped.replace(PLACEHOLDER, (token, offset) => {
    if (!paths.has(token)) return token
    const before = /\p{Script=Han}/u.test(unwrapped[offset - 1] ?? '') ? ' ' : ''
    const after = /\p{Script=Han}/u.test(unwrapped[offset + token.length] ?? '') ? ' ' : ''
    return before + token + after
  })
  return spaced === text ? undefined : restoreExact(spaced, entries, true)
}

function restoreExact(text, entries, verifyPaths) {
  const lookup = new Map(entries.map((entry) => [entry.token, entry]))
  const anchors = []
  const plainPieces = []
  let result = ''
  let cursor = 0
  for (const match of text.matchAll(PLACEHOLDER)) {
    const entry = lookup.get(match[0])
    if (!entry) return undefined
    lookup.delete(match[0])
    const plain = text.slice(cursor, match.index)
    plainPieces.push(plain, ' ')
    result += plain
    anchors.push({ offset: result.length, clipboardText: entry.raw, ...(entry.native ? { native: entry.native } : {}) })
    result += entry.raw
    cursor = match.index + match[0].length
  }
  const suffix = text.slice(cursor)
  const plain = plainPieces.join('') + suffix
  if (lookup.size || /⟦\s*DSH[_ -]?REF/i.test(plain)) return undefined
  result += suffix
  if (verifyPaths && !validateReferences(result, anchors)) return undefined
  return { prompt: result, anchors }
}

export function validateReferences(text, anchors) {
  if (!anchors.length && !text.includes('@') && !text.includes('dsh-session:')) return true
  const native = anchors.filter((entry) => entry.native)
    .map((entry) => ({ ...entry.native, offset: entry.offset }))
  // Reparse the restored spelling too. This catches placeholders joined to
  // adjacent text or wrapped in quotes/fences that change path recognition.
  const actual = findReferences(text, native)
  const expected = new Map(anchors.map((anchor) => [anchor.offset, anchor.clipboardText]))
  const protectedValues = new Set()
  const additions = []
  for (const item of actual) {
    if (expected.has(item.start)) {
      if (expected.get(item.start) !== item.raw) return false
      expected.delete(item.start)
      protectedValues.add(item.value)
    } else {
      if (item.raw.startsWith('@') || (item.kind !== 'path' && item.kind !== 'folder')) return false
      additions.push(item.value)
    }
  }
  return !expected.size && additions.every((value) => !protectedValues.has(value))
}

export function showReferenceLabels(text, entries) {
  const lookup = new Map(entries.map((entry) => [entry.token, entry.raw]))
  return text.replace(PLACEHOLDER, (token) => lookup.get(token) ?? '')
}
