import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// Mount the actual DSH slot using a small hook store. Network replies are
// released by the test, including stale replies after the signal was aborted.
async function panel(draft, library = [], occurrences = []) {
  let plugin, slot, dictionaries, cursor, tree
  const hooks = []
  const requests = []
  const draftWrites = []
  let persisted = 0
  let input = { draft, occurrences, phase: 'plain' }
  const listeners = new Map()
  const events = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const viewport = { ...events, innerWidth: 1024, innerHeight: 768 }
  const anchor = { getBoundingClientRect: () => ({ right: 600, top: 600 }), focus() {}, contains: () => false }
  const effects = []
  let layout
  const dialog = {
    focus() {},
    contains: () => false,
    getBoundingClientRect() {
      const { top, bottom, left, width, height } = layout
      return { left, right: left + width, top: top ?? viewport.innerHeight - bottom - (height ?? 320) }
    },
  }
  const react = {
    createElement(type, props, ...children) {
      if (props?.className === 'dsh-po-trigger') props.ref.current = anchor
      if (props?.role === 'dialog') {
        layout = props.style
        props.ref.current = dialog
      }
      return { type, props: props ?? {}, children: children.flat() }
    },
    useCallback: (fn) => fn,
    useEffect(setup) { effects.push(setup) },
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
    window: Object.assign(viewport, { __ModuleLoader__: loader }),
    document: { ...events, baseURI: 'http://mock.local/dsh/' }, fetch, AbortController, URL, queueMicrotask,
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
  const component = slot({
    sessionId: 'current',
    useInput: (select) => select(input),
    inputActions: {
      setDraft: (value) => draftWrites.push(JSON.parse(JSON.stringify(value))),
      persistDraft: () => { persisted++ },
    },
  })
  function render() {
    cursor = 0
    effects.length = 0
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
  function checkbox(label) {
    const text = find('span', label)
    return nodes().find((node) => node.type === 'label' && node.children.includes(text)).children[0]
  }
  function check(label) {
    return act(() => checkbox(label).props.onChange({ target: { checked: true } }))
  }
  function set(node, value) {
    return act(() => node.props.onChange({ target: { value } }))
  }
  render()
  await click('打开提示词优化面板')
  return {
    click, check, checkbox, find, requests, set, dictionaries, act, listeners, viewport, draftWrites,
    persisted: () => persisted,
    changeDraft: (draft, occurrences = []) => act(() => { input = { ...input, draft, occurrences } }),
    layout: () => layout,
    handle: () => nodes().find((node) => node.props.className === 'dsh-po-head-main').props,
    mountEffects() {
      const cleanups = effects.map((setup) => setup())
      return () => cleanups.forEach((cleanup) => cleanup?.())
    },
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

test('size controls step in both directions, stop at bounds, and preserve the edited prompt', async () => {
  const ui = await panel('原文')
  await ui.click('开始优化')
  await ui.reply({ candidates: [{ prompt: '结果' }] })
  await ui.set(ui.find('textarea'), '1. 第一项\n2. 第二项')
  assert.equal(ui.find('details').props.open, undefined)
  for (const width of [416, 352]) {
    await ui.click('缩小窗口')
    assert.equal(ui.layout().width, width)
  }
  assert.ok(ui.find('button', '缩小窗口').props.disabled)
  for (const width of [416, 480, 560, 656, 768, 896]) {
    await ui.click('放大窗口')
    const box = ui.layout()
    assert.equal(box.width, width)
    assert.ok(box.left >= 12 && box.left + width <= 1012)
    assert.ok(box.top >= 12 && box.top + box.height <= 756)
  }
  assert.ok(ui.find('button', '放大窗口').props.disabled)
  assert.equal(ui.find('textarea').props.value, '1. 第一项\n2. 第二项')
  assert.equal(ui.requests.length, 1)
})

test('title captures one pointer, constrains drag, stops on cancellation, and supports reset', async () => {
  const ui = await panel('原文')
  await ui.click('开始优化')
  await ui.reply({ candidates: [{ prompt: '结果' }] })
  const captured = []
  const pointer = {
    button: 0, isPrimary: true, pointerId: 8, clientX: 140, clientY: 58,
    currentTarget: { setPointerCapture(id) { captured.push(id) } },
  }
  ui.handle().onPointerDown({ ...pointer, button: 2 })
  ui.handle().onPointerDown(pointer)
  assert.deepEqual(captured, [8])
  const move = (clientX, clientY, pointerId = 8) =>
    ui.act(() => ui.handle().onPointerMove({ pointerId, clientX, clientY }))
  await move(240, 108, 9)
  assert.equal(ui.layout().left, 120)
  await move(240, 108)
  assert.equal(ui.layout().left, 220)
  await move(4000, -200)
  assert.equal(ui.layout().left, 532)
  assert.equal(ui.layout().top, 12)
  ui.handle().onPointerCancel(pointer)
  await move(500, 500)
  assert.equal(ui.layout().left, 532)
  const key = (key) => ui.act(() => ui.handle().onKeyDown({ key, preventDefault() {}, stopPropagation() {} }))
  await key('ArrowLeft')
  assert.equal(ui.layout().left, 520)
  await key('Home')
  assert.equal(ui.layout().left, 120)
  assert.equal(ui.layout().bottom, 178)
})

test('clicking the composer during optimization keeps the same request, selection and result', async () => {
  const ui = await panel('草稿')
  await ui.set(ui.find('select', '任务类型'), 'coding')
  await ui.set(ui.find('select', '深度'), 'polish')
  await ui.click('开始优化')
  const cleanup = ui.mountEffects()
  const request = ui.requests[0]
  for (const editor of ['textarea', '[contenteditable]', '[role="textbox"]']) {
    const target = { closest: (selector) => selector.includes(editor) ? target : null }
    await ui.act(() => ui.listeners.get('pointerdown')({ target }))
    assert.equal(request.signal.aborted, false)
    assert.ok(ui.find('button', '取消'))
  }
  await ui.reply({ candidates: [{ prompt: '本次改写结果' }] })
  assert.equal(ui.requests.length, 1)
  assert.equal(ui.find('textarea').props.value, '本次改写结果')
  assert.equal(ui.find('select', '任务类型').props.value, 'coding')
  assert.equal(ui.find('select', '深度').props.value, 'polish')
  cleanup()
})

test('outside clicks leave pending clarification, rewrite and compression running without blocking the page', async () => {
  const ui = await panel('草稿')
  await ui.check('先提问再改写')
  const cleanup = ui.mountEffects()

  async function interactOutside() {
    const request = ui.requests.at(-1)
    for (const target of [{}, { closest: () => null, tagName: 'BUTTON' }]) {
      await ui.act(() => ui.listeners.get('pointerdown')({
        target,
        preventDefault: () => assert.fail('outside interaction must remain usable'),
        stopPropagation: () => assert.fail('outside event must reach the page'),
      }))
      assert.equal(request.signal.aborted, false, request.route)
      assert.ok(ui.find('button', '取消'))
    }
  }

  await ui.click('开始优化')
  await interactOutside()
  await ui.reply({ questions: [] })
  await interactOutside()
  await ui.reply({ candidates: [{ prompt: '长'.repeat(500) }] })
  await ui.click('压缩到预算')
  await interactOutside()
  await ui.reply({ candidates: [{ prompt: '压缩结果' }] })
  assert.equal(ui.find('textarea').props.value, '压缩结果')
  assert.deepEqual(ui.requests.map(({ route }) => route), ['clarify', 'optimize', 'optimize'])
  await ui.act(() => ui.listeners.get('pointerdown')({ target: {} }))
  assert.equal(ui.find('textarea'), undefined)
  cleanup()
})

test('composer clicks preserve pending clarification and explicit Escape still aborts it', async () => {
  const ui = await panel('草稿')
  await ui.check('先提问再改写')
  await ui.click('开始优化')
  const cleanup = ui.mountEffects()
  await ui.act(() => ui.listeners.get('pointerdown')({ target: { closest: (selector) => selector.includes('textarea') } }))
  assert.equal(ui.requests[0].signal.aborted, false)
  await ui.act(() => ui.listeners.get('keydown')({ key: 'Escape', stopPropagation() {} }))
  assert.equal(ui.requests[0].signal.aborted, true)
  assert.equal(ui.find('button', '取消'), undefined)
  cleanup()
})

test('review stays visible on composer interaction and floating panels fit the resized viewport', async () => {
  const ui = await panel('原文')
  await ui.click('开始优化')
  await ui.reply({ candidates: [{ prompt: '结果' }] })
  await ui.click('放大窗口')
  const cleanup = ui.mountEffects()
  assert.ok(!ui.listeners.has('scroll'))
  await ui.act(() => ui.listeners.get('pointerdown')({ target: { closest: (selector) => selector.includes('textarea') } }))
  assert.equal(ui.find('textarea').props.value, '结果')
  ui.viewport.innerWidth = 375
  ui.viewport.innerHeight = 420
  await ui.act(ui.listeners.get('resize'))
  assert.equal(ui.layout().width, 351)
  assert.equal(ui.layout().height, 396)
  assert.equal(ui.layout().top, 12)
  assert.ok(ui.find('button', '放大窗口').props.disabled)
  assert.ok(ui.find('button', '缩小窗口').props.disabled)
  await ui.act(() => ui.listeners.get('pointerdown')({ target: {} }))
  assert.equal(ui.find('textarea'), undefined)
  cleanup()
  assert.equal(ui.listeners.size, 0)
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


test('context starts unchecked on each open and opting in never reads before submitting', async () => {
  const ui = await panel('Read ./src/parser.js')
  assert.equal(ui.checkbox('理解上下文').props.checked, false)
  assert.equal(ui.find('select', '上下文深度'), undefined)
  await ui.check('理解上下文')
  assert.equal(ui.find('select', '上下文深度').props.value, 'deep')
  assert.equal(ui.requests.length, 0)
  assert.equal(ui.checkbox('理解上下文').props.checked, true)
  await ui.click('关闭')
  await ui.click('打开提示词优化面板')
  assert.equal(ui.checkbox('理解上下文').props.checked, false)
  await ui.click('开始优化')
  assert.deepEqual(ui.requests.map(({ route }) => route), ['optimize'])
  assert.equal(ui.requests[0].body.understandContext, undefined)
  assert.equal(ui.requests[0].body.contextDepth, undefined)
})

test('explore is opt-in and sends the same depth with the prepared session snapshot', async () => {
  const ui = await panel('按刚才的要求继续')
  await ui.check('理解上下文')
  await ui.set(ui.find('select', '上下文深度'), 'explore')
  assert.match(ui.text(), /额外消耗模型额度/u)
  assert.equal(ui.requests.length, 0)
  await ui.click('开始优化')
  assert.equal(ui.requests[0].body.contextDepth, 'explore')
  await ui.reply({ contextId: 'explored', statuses: [{ kind: 'history', state: 'read' }] })
  assert.equal(ui.requests[1].body.contextDepth, 'explore')
  assert.equal(ui.requests[1].body.contextId, 'explored')
  assert.match(ui.text(), /当前对话与工具记录/u)
})

test('reading stays open on outside input, freezes the draft, and context handles survive answers and compression', async () => {
  const ui = await panel('Read src/parser.js')
  const unmount = ui.mountEffects()
  await ui.check('理解上下文')
  await ui.check('先提问再改写')
  await ui.check('生成多个候选')
  await ui.set(ui.find('select', '长度'), 'tight')
  await ui.click('开始优化')
  assert.equal(ui.requests[0].route, 'context')
  assert.equal(ui.requests[0].body.understandContext, true)
  assert.equal(ui.requests[0].body.contextDepth, 'deep')
  assert.equal(ui.requests[0].body.sessionId, 'current')
  assert.match(ui.text(), /正在读取/u)
  await ui.act(() => ui.listeners.get('pointerdown')({ target: { closest: () => null } }))
  assert.ok(ui.find('div', '提示词优化') || ui.find('button', '取消'))
  assert.equal(ui.requests[0].signal.aborted, false)
  await ui.changeDraft('A later, unrelated draft')
  await ui.reply({ contextId: 'round-handle', statuses: [{ label: 'src/parser.js', state: 'partial', reason: 'budget' }] })
  assert.match(ui.text(), /部分读取 1 项/u)
  assert.deepEqual(ui.requests.map(({ route }) => route), ['context', 'clarify'])
  assert.equal(ui.requests[1].body.prompt, 'Read src/parser.js')
  await ui.reply({ questions: ['How strict?'] })
  await ui.set(ui.input(), 'strict')
  await ui.click('按回答改写')
  assert.equal(ui.requests[2].body.contextId, 'round-handle')
  assert.equal(ui.requests[2].body.candidates, 3)
  assert.equal(ui.requests[2].body.prompt, 'Read src/parser.js')
  const text = 'A'.repeat(420) + ' src/parser.js'
  await ui.reply({ candidates: [{ prompt: text, anchors: [{ offset: 421, clipboardText: 'src/parser.js' }] }] })
  await ui.click('压缩到预算')
  assert.equal(ui.requests[3].body.contextId, 'round-handle')
  assert.equal(ui.requests[3].body.contextDepth, 'deep')
  assert.equal(ui.requests[3].body.prompt, text)
  assert.equal(ui.requests[3].body.budget, 240)
  assert.equal(ui.requests[3].body.mode, 'compress')
  await ui.reply({ candidates: [{ prompt: text, replaceable: false }] })
  assert.match(ui.text(), /压缩结果未通过引用校验/u)
  assert.equal(ui.find('textarea').props.value, text)
  unmount()
})

test('cancelling reading suppresses a late reply and does not start the model', async () => {
  const ui = await panel('Use docs/spec.md')
  await ui.check('理解上下文')
  await ui.click('开始优化')
  await ui.click('取消')
  assert.equal(ui.requests[0].signal.aborted, true)
  await ui.click('打开提示词优化面板')
  assert.equal(ui.checkbox('理解上下文').props.checked, false)
  await ui.reply({ contextId: 'late', statuses: [] }, 0)
  assert.equal(ui.requests.length, 1)
  assert.doesNotMatch(ui.text(), /正在读取/u)
})

test('the real replace action supplies the semantic draft, preserving duplicate chips, editable paths and send tokens', async () => {
  const token = '@[Decision](dsh-session:ImFscGhhIg)'
  const file = '@src/parser.js'
  const folder = '@"docs with space/'
  const path = '"E:\\Work Area\\docs\\acceptance.md"'
  const draft = 'Apply ' + token + ' and ' + file + ', inspect ' + folder + ' per ' + path + '. Again ' + token
  const chip = (clipboardText, appearance, label, offset, occurrenceId) =>
    ({ source: 'reference', ref: clipboardText, appearance, label, offset, length: clipboardText.length, clipboardText, occurrenceId })
  const occurrences = [
    chip(token, 'session', 'Decision', draft.indexOf(token), 10),
    chip(file, 'file', 'parser.js', draft.indexOf(file), 11),
    chip(folder, 'folder', 'docs with space/', draft.indexOf(folder), 12),
    chip(token, 'session', 'Decision', draft.lastIndexOf(token), 13),
  ]
  const ui = await panel(draft, [], occurrences)
  await ui.click('开始优化')
  const sent = ui.requests[0].body
  assert.equal(sent.references.length, 4)
  assert.ok(sent.references.every((r) => !Object.hasOwn(r, 'occurrenceId')))
  const result = 'Goal\n\n' + draft
  const anchors = sent.references.map((native) => ({
    offset: native.offset + 6, clipboardText: native.clipboardText, native,
  }))
  anchors.splice(3, 0, { offset: result.indexOf(path), clipboardText: path })
  await ui.reply({ candidates: [{ prompt: result, anchors }] })
  await ui.set(ui.find('textarea'), result.replace('parser.js', 'broken.js'))
  assert.match(ui.text(), /编辑触及受保护/u)
  assert.equal(ui.find('button', '替换原文').props.disabled, true)
  await ui.set(ui.find('textarea'), result)
  const edited = 'Review\n' + result
  await ui.set(ui.find('textarea'), edited)
  await ui.click('替换原文')
  assert.equal(ui.persisted(), 1)
  const written = ui.draftWrites[0]
  assert.equal(written.text, edited)
  assert.match(written.text, /"E:\\Work Area\\docs\\acceptance\.md"/u)
  assert.deepEqual(written.references.map(({ appearance, ref }) => [appearance, ref]),
    [['session', token], ['file', file], ['folder', folder], ['session', token]])
  // Harness serializes each chip through the owner codec. The native
  // reference source emits its ref string and leaves plain text spans intact.
  let cursor = 0
  let sendText = ''
  for (const reference of written.references) {
    assert.equal(written.text.slice(reference.offset, reference.offset + reference.length), reference.clipboardText)
    sendText += written.text.slice(cursor, reference.offset) + reference.ref
    cursor = reference.offset + reference.length
  }
  assert.equal(sendText + written.text.slice(cursor), edited)
})

test('mixed results open the first usable tab and count only usable candidates', async () => {
  const ui = await panel('修复登录流程')
  await ui.check('生成多个候选')
  await ui.click('开始优化')
  await ui.reply({ candidates: [
    { index: 0, prompt: '修复登录流程', replaceable: false },
    { index: 2, prompt: '修复登录失败的问题。' },
  ], partial: true })
  assert.equal(ui.find('textarea').props.value, '修复登录失败的问题。')
  assert.match(ui.text(), /已生成 1 个候选/u)
  assert.equal(ui.find('button', '替换原文').props.disabled, false)
  await ui.click('精炼直给')
  assert.equal(ui.find('button', '替换原文').props.disabled, true)
})

test('retrying missing styles preserves edits through cancellation, errors and late responses', async () => {
  const ui = await panel('修复登录流程')
  await ui.check('生成多个候选')
  await ui.check('理解上下文')
  await ui.click('开始优化')
  await ui.reply({ contextId: 'same-round', statuses: [] })
  await ui.reply({ candidates: [{ index: 1, prompt: '第二版' }], partial: true })
  await ui.set(ui.find('textarea'), '我的编辑')
  await ui.click('重试失败的候选')
  assert.deepEqual(ui.requests[2].body, { ...ui.requests[1].body, candidateIndices: [0, 2] })
  await ui.click('取消')
  assert.equal(ui.requests[2].signal.aborted, true)
  assert.equal(ui.find('textarea').props.value, '我的编辑')
  await ui.click('重试失败的候选')
  await ui.reply({ ok: false, error: '仍然不可用' })
  assert.equal(ui.find('textarea').props.value, '我的编辑')
  await ui.click('重试失败的候选')
  await ui.reply({ candidates: [{ index: 2, prompt: '第三版' }], partial: true })
  assert.equal(ui.find('textarea').props.value, '第三版')
  await ui.click('重试失败的候选')
  assert.deepEqual(ui.requests.at(-1).body.candidateIndices, [0])
  await ui.reply({ candidates: [{ index: 0, prompt: '第一版' }] })
  await ui.reply({ candidates: [{ index: 0, prompt: '已取消的请求' }] }, 2)
  assert.equal(ui.find('textarea').props.value, '第一版')
  assert.equal(ui.find('button', '重试失败的候选'), undefined)
  await ui.click('边界与验收')
  assert.equal(ui.find('textarea').props.value, '我的编辑')
})

test('invalid model candidates cannot replace or save the draft and can be retried', async () => {
  const ui = await panel('Use src/parser.js')
  await ui.click('开始优化')
  await ui.reply({ candidates: [{ prompt: 'Use src/parser.js', replaceable: false }] })
  assert.match(ui.text(), /未通过引用校验/u)
  assert.equal(ui.find('button', '替换原文').props.disabled, true)
  assert.equal(ui.find('button', '保存').props.disabled, true)
  assert.deepEqual(ui.draftWrites, [])
  await ui.click('重试')
  assert.equal(ui.requests[1].route, 'optimize')
  assert.equal(ui.requests[1].body.prompt, 'Use src/parser.js')
})
