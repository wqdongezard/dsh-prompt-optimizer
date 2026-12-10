import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// Mount the actual DSH slot using a small hook store. Network replies are
// released by the test, including stale replies after the signal was aborted.
async function panel(draft, library = []) {
  let plugin, slot, dictionaries, cursor, tree
  const hooks = []
  const requests = []
  const anchor = { getBoundingClientRect: () => ({ right: 600, top: 600 }), focus() {} }
  const react = {
    createElement(type, props, ...children) {
      if (props?.className === 'dsh-po-trigger') props.ref.current = anchor
      return { type, props: props ?? {}, children: children.flat() }
    },
    useCallback: (fn) => fn,
    useEffect() {},
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useRef(value) {
      const id = cursor++
      return hooks[id] ??= { current: value }
    },
    useState(initial) {
      const id = cursor++
      if (!(id in hooks)) hooks[id] = initial
      return [hooks[id], (next) => { hooks[id] = typeof next === 'function' ? next(hooks[id]) : next }]
    },
  }
  function fetch(url, options) {
    const route = new URL(url).pathname.split('/api/')[1]
    if (options.method === 'GET') return Promise.resolve({ ok: true, json: async () => ({ ok: true, items: library }) })
    return new Promise((resolve) => {
      requests.push({
        route, body: JSON.parse(options.body), signal: options.signal,
        reply: (data) => resolve({ ok: true, json: async () => ({ ok: true, ...data }) }),
      })
    })
  }
  const loader = {
    load({ factory }) {
      plugin = factory((name) => name === 'react' ? react : { createPortal: (node) => node })
    },
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: loader, innerWidth: 1024, innerHeight: 768 },
    document: { baseURI: 'http://mock.local/dsh/' }, fetch, AbortController, URL, queueMicrotask,
  })
  const model = { current: { provider: 'p', model: 'm' }, groups: [{ id: 'p', models: [{ id: 'm' }] }] }
  plugin.apply({
    effect(setup, key) { if (key.endsWith('locale')) setup() },
    slots: { inject: (_, fn) => fn(), register: (_, render) => { slot = render } },
    locale: {
      getLocale: () => 'zh',
      register: (_, dict) => { dictionaries = dict },
      bind: () => (key, params = {}) => dictionaries.zh[key].replace(/\{(\w+)\}/gu, (_, name) => params[name]),
    },
    modelDirectories: { directoryFor: () => ({ load() {}, store: { getSnapshot: () => model } }) },
  })
  const component = slot({ useInput: (select) => select({ draft }) })
  function render() {
    cursor = 0
    tree = component.type(component.props)
  }
  function nodes(node = tree) {
    if (!node || typeof node !== 'object') return []
    return [node, ...node.children.flatMap((child) => child ? nodes(child) : [])]
  }
  const find = (type, label) => nodes().find((node) => node.type === type &&
    (!label || node.children.includes(label) || node.props['aria-label'] === label))
  async function act(handler) {
    handler()
    await tick()
    render()
  }
  function click(label) {
    const button = find('button', label)
    assert.ok(button, 'button ' + label)
    assert.ok(!button.props.disabled, 'enabled ' + label)
    return act(button.props.onClick)
  }
  function check(label) {
    const input = find('span', label)
    const parent = nodes().find((node) => node.type === 'label' && node.children.includes(input))
    return act(() => parent.children[0].props.onChange({ target: { checked: true } }))
  }
  function set(node, value) {
    return act(() => node.props.onChange({ target: { value } }))
  }
  render()
  await click('打开提示词优化面板')
  return {
    click, check, find, requests, set, dictionaries,
    text: () => nodes().flatMap((node) => node.children.filter((child) => typeof child === 'string')).join(' '),
    input: () => nodes().find((node) => node.type === 'input' && node.props.type === 'text'),
    reply: (data, index = requests.length - 1) => act(() => requests[index].reply(data)),
  }
}

test('polish disables length, sends no budget and never offers compression for long results', async () => {
  const ui = await panel('草稿'.repeat(6000))
  await ui.set(ui.find('select', '深度'), 'polish')
  assert.equal(ui.find('select', '长度').props.disabled, true)
  assert.equal(ui.find('select', '长度').props.value, 'free')
  await ui.click('开始优化')
  assert.equal(ui.requests[0].body.prompt.length, 12000)
  assert.ok(!Object.hasOwn(ui.requests[0].body, 'budget'))
  await ui.reply({ candidates: [{ prompt: 'a'.repeat(30000) }] })
  assert.equal(ui.find('textarea').props.maxLength, undefined)
  assert.equal(ui.find('button', '压缩到预算'), undefined)
  await ui.set(ui.find('select', '深度'), 'complete')
  assert.doesNotMatch(ui.text(), /超出预算/)
})

test('budget presets use the original length and compression cancellation protects edited text', async () => {
  const ui = await panel('甲'.repeat(300))
  await ui.set(ui.find('select', '长度'), 'tight')
  await ui.click('开始优化')
  assert.equal(ui.requests[0].body.budget, 360)
  await ui.reply({ candidates: [{ prompt: '乙'.repeat(700) }] })
  assert.match(ui.text(), /超出预算 340 字/)
  await ui.set(ui.find('select', '长度'), 'standard')
  await ui.click('压缩到预算')
  assert.equal(ui.requests[1].body.budget, 360)
  assert.equal(ui.requests[1].body.mode, 'compress')
  await ui.click('取消')
  assert.equal(ui.requests[1].signal.aborted, true)
  await ui.set(ui.find('textarea'), '丙'.repeat(500))
  await ui.click('压缩到预算')
  await ui.reply({ candidates: [{ prompt: 'stale' }] }, 1)
  assert.equal(ui.find('textarea').props.readOnly, true)
  await ui.reply({ candidates: [{ prompt: '最终版本' }] })
  assert.equal(ui.find('textarea').props.value, '最终版本')
  assert.doesNotMatch(ui.text(), /超出预算/)
})

test('clarification cancels on close and an empty array continues once, preserving settings', async () => {
  const ui = await panel('写一份摘要')
  await ui.check('先提问再改写')
  await ui.set(ui.find('select', '任务类型'), 'writing')
  await ui.click('开始优化')
  assert.equal(ui.requests[0].body.taskType, 'writing')
  await ui.click('取消')
  assert.ok(ui.requests[0].signal.aborted)
  await ui.click('打开提示词优化面板')
  await ui.click('开始优化')
  await ui.reply({ questions: [] }, 0)
  assert.equal(ui.requests.length, 2)
  await ui.reply({ questions: [] })
  assert.deepEqual(ui.requests.map((r) => r.route), ['clarify', 'clarify', 'optimize'])
  assert.equal(ui.requests[2].body.taskType, 'writing')
  assert.equal(ui.requests[2].body.budget, 400)
  assert.match(ui.text(), /无需追问/)
  await ui.reply({ candidates: [{ prompt: '回答' }] })
  assert.match(ui.text(), /无需追问/)
})

test('answer submission includes only nonempty replies and retains the original draft', async () => {
  const ui = await panel('写一份摘要')
  await ui.check('先提问再改写')
  await ui.click('开始优化')
  await ui.reply({ questions: ['给谁看？', '字数？'] })
  await ui.set(ui.input(), '  新用户  ')
  await ui.click('按回答改写')
  assert.deepEqual(ui.requests[1].body.clarifications, [{ question: '给谁看？', answer: '新用户' }])
  assert.equal(ui.requests[1].body.prompt, '写一份摘要')
})

test('retrieval drops generic overlap and exact duplicates, ranks same type first, and reports hits', async () => {
  const draft = '输出要求：修复数据库连接超时错误'
  const ui = await panel(draft, [
    { prompt: draft },
    { prompt: '输出要求：设计海报', taskType: 'coding' },
    { prompt: '修复数据库连接超时错误！', title: '旧条目' },
    { prompt: '修复数据库连接失败', title: '同类', taskType: 'coding' },
    { prompt: '修复数据库连接中的异常', taskType: 'writing' },
  ])
  await ui.set(ui.find('select', '任务类型'), 'coding')
  await ui.check('参考已保存提示词')
  await ui.check('生成多个候选')
  await ui.click('开始优化')
  assert.deepEqual(ui.requests[0].body.examples.map((entry) => entry.title), ['同类', '旧条目'])
  await ui.reply({ candidates: [{ index: 1, prompt: 'A' }, { index: 2, prompt: 'B' }], partial: true })
  assert.match(ui.text(), /已向模型提供 2 条参考/)
  assert.equal(ui.find('button', '精炼直给'), undefined)
  await ui.set(ui.find('textarea'), 'edit')
  await ui.click('目标驱动')
  assert.equal(ui.find('textarea').props.value, 'B')
  await ui.click('边界与验收')
  assert.equal(ui.find('textarea').props.value, 'edit')
})

test('threshold excludes weak matches even when the task type matches', async () => {
  const ui = await panel('输出要求：修复数据库连接超时错误', [
    { prompt: '输出要求：列出数据库相关的金融公司和近五年财报', taskType: 'general' },
    { prompt: '输出要求：请用以下格式', taskType: 'general' },
  ])
  await ui.check('参考已保存提示词')
  await ui.click('开始优化')
  assert.equal(ui.requests[0].body.examples, undefined)
  await ui.reply({ candidates: [{ prompt: 'ok' }] })
  assert.match(ui.text(), /没有找到足够相似/)
})

test('draft and edited results can be titled, and saved rows can be renamed', async () => {
  const ui = await panel('draft')
  await ui.set(ui.find('select', '任务类型'), 'agent')
  await ui.click('保存')
  assert.equal(ui.input().props.maxLength, 60)
  await ui.set(ui.input(), 'my title')
  await ui.click('保存')
  assert.deepEqual(ui.requests[0].body, { prompt: 'draft', title: 'my title', taskType: 'agent' })
  const item = { id: 'one', ...ui.requests[0].body }
  await ui.reply({ items: [item] })
  await ui.click('已保存')
  await ui.click('修改标题')
  assert.equal(ui.input().props.value, 'my title')
  await ui.set(ui.input(), 'renamed')
  await ui.click('保存')
  assert.deepEqual(ui.requests[1].body, { ...item, title: 'renamed' })
  await ui.reply({ items: [ui.requests[1].body] })
  await ui.click('优化')
  await ui.click('开始优化')
  await ui.reply({ candidates: [{ prompt: 'result' }] })
  await ui.set(ui.find('textarea'), 'edited')
  await ui.click('保存')
  await ui.click('保存')
  assert.deepEqual(ui.requests[3].body, { title: '', taskType: 'agent', prompt: 'edited' })
})

test('Chinese and English panel keys, substitutions and plugin metadata match', async () => {
  const { dictionaries } = await panel('x')
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort())
  for (const key of Object.keys(dictionaries.zh)) {
    const params = (text) => (text.match(/\{\w+\}/gu) ?? []).sort()
    assert.deepEqual(params(dictionaries.zh[key]), params(dictionaries.en[key]), key)
  }
  const keys = async (language) => JSON.parse(await readFile(new URL('../locale/' + language + '.json', import.meta.url)))
  const zh = await keys('zh')
  const en = await keys('en')
  assert.deepEqual(Object.keys(zh), Object.keys(en))
  assert.deepEqual(Object.keys(zh.meta), Object.keys(en.meta))
})
