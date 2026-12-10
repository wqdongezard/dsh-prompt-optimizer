import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isTaskType } from './rewrite.js'

const LIBRARY_LIMIT = 200
export const TITLE_LIMIT = 60

function titleFor(title, prompt) {
  const first = prompt.split(/\r?\n/u, 1)[0]
  const stripped = first.replace(/^[\s>]+/u, '').replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.、)）]\s*)/u, '').trim()
  const explicit = typeof title === 'string' ? title.trim().replace(/[\r\n]+/gu, ' ') : ''
  const text = explicit || stripped || first
  if (text.length <= TITLE_LIMIT) return text
  return text.slice(0, TITLE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

function normalizeEntry(value) {
  if (typeof value?.id !== 'string' || !value.id || typeof value.prompt !== 'string') return null
  const prompt = value.prompt.trim()
  if (!prompt) return null
  const item = {
    id: value.id,
    title: titleFor(value.title, prompt),
    prompt,
    createdAt: typeof value.createdAt === 'string' && value.createdAt ? value.createdAt : new Date(0).toISOString(),
  }
  if (isTaskType(value.taskType)) item.taskType = value.taskType
  return item
}

async function readLibrary(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  let document
  try {
    document = JSON.parse(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (!Array.isArray(document?.items)) {
    // If isolation fails, propagate the error before any save can overwrite it.
    await rename(file, file + '.corrupt-' + Date.now() + '-' + randomUUID())
    return []
  }
  return document.items.map(normalizeEntry).filter(Boolean)
}

export async function writeLibrary(file, items) {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8')
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

export class LibraryConflict extends Error {}

// Serialize the entire read/modify/rename cycle, including corruption recovery.
let queue = Promise.resolve()

export function createLibrary(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  const file = join(home, 'prompt-optimizer', 'library.json')
  function transaction(action) {
    const result = queue.then(async () => action(await readLibrary(file)))
    queue = result.then(() => {}, () => {})
    return result
  }

  return {
    list: () => transaction((items) => items),
    save({ prompt, title, taskType, id }) {
      return transaction(async (items) => {
        if (id !== undefined) {
          const item = items.find((entry) => entry.id === id)
          if (!item || item.prompt !== prompt) throw new LibraryConflict('该提示词已变更，请重新读取提示词库')
          item.title = titleFor(title, prompt)
          await writeLibrary(file, items)
          return { item, items, duplicate: false }
        }
        const existing = items.find((entry) => entry.prompt === prompt)
        if (existing) return { item: existing, items, duplicate: true }
        if (items.length >= LIBRARY_LIMIT) throw new LibraryConflict('已保存的提示词达到 200 条上限，请先删除一些')
        const item = normalizeEntry({ id: randomUUID(), prompt, title, taskType, createdAt: new Date().toISOString() })
        if (!item) throw new Error('提示词为空')
        items.unshift(item)
        await writeLibrary(file, items)
        return { item, items, duplicate: false }
      })
    },
    remove(id) {
      return transaction(async (items) => {
        const next = items.filter((item) => item.id !== id)
        const removed = next.length !== items.length
        if (removed) await writeLibrary(file, next)
        return { items: next, removed }
      })
    },
  }
}
