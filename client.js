/**
 * Client half of dsh-prompt-optimizer.
 *
 * Contributes a compact button in `conversation.input.right`, which the composer
 * renders immediately before the model selector. The button reads the current
 * draft from the composer input machine and the current provider/model/reasoning
 * effort from the shared model directory, asks the host route for one rewrite,
 * and shows the editable result in a popover with a one-click replace action.
 *
 * The model selection is never stored here: the owner of the composer model
 * seat stays the single writer, and this plugin only reads the published
 * directory snapshot at request time.
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-optimizer',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

    /** `<style>` element id; a stable id de-duplicates plugin reloads. */
    const STYLE_ID = 'dsh-prompt-optimizer-style'

    /** Locale namespace owned by this plugin. */
    const NS = 'promptOptimizer'

    /** Route below the page root, served by the host half. */
    const OPTIMIZE_PATH = 'dsh-prompt-optimizer/api/optimize'

    /** Library routes: the saved prompts live on the host, not in this tab. */
    const LIBRARY_PATH = 'dsh-prompt-optimizer/api/library'
    const LIBRARY_DELETE_PATH = 'dsh-prompt-optimizer/api/library/delete'

    /** Clarification route and the option space the panel exposes. */
    const CLARIFY_PATH = 'dsh-prompt-optimizer/api/clarify'
    const CONTEXT_PATH = 'dsh-prompt-optimizer/api/context'
    const MAX_CANDIDATES = 3
    const EXAMPLE_CHARS = 1800
    const MIN_SIMILARITY = 0.2
    const TASK_TYPES = ['general', 'writing', 'coding', 'analysis', 'agent']
    const MODES = ['complete', 'polish']
    const CONTEXT_DEPTHS = ['quick', 'deep', 'explore']
    const BUDGET_PRESETS = ['free', 'standard', 'tight']

    const PANEL_SIZES = [
      [352, 432], [416, 492], [480, 552], [560, 624], [656, 704], [768, 792], [896, 896],
    ]
    const DEFAULT_SIZE = 2
    const EDGE = 12

    /** Locale dictionaries; `ctx.locale` registers these and resolves the active one. */
    const DICT = {
      zh: {
        'button.label': '提示词优化',
        'button.busy': '优化中',
        'button.title': '打开提示词优化面板，用当前模型改写草稿',
        'button.aria': '打开提示词优化面板',
        'panel.title': '提示词优化',
        'panel.move': '拖动窗口，方向键微调，双击或按 Home 复位',
        'panel.smaller': '缩小窗口',
        'panel.larger': '放大窗口',
        'panel.settings': '调整改写选项',
        'panel.using': '使用 {model}',
        'panel.modelLabel': '模型',
        'panel.effortLabel': '强度',
        'panel.start': '开始优化',
        'panel.readyHint': '确认草稿后点“开始优化”；需要时先选择模型与强度。',
        'panel.draftCounts': '当前草稿 {count} 字',
        'panel.modelError': '无法读取模型列表：{error}',
        'panel.modelRetry': '重新读取',
        'panel.defaultEffort': '默认',
        'panel.loading': '正在优化提示词…',
        'panel.empty': '输入框为空。请先填写需要优化的提示词。',
        'panel.long': '长稿会分段处理，可能需要多次模型调用。',
        'panel.modelLoading': '正在读取模型信息，请稍后再试。',
        'panel.modelUnavailable': '当前模型不可用，请在右侧重新选择模型。',
        'panel.errorTitle': '优化失败',
        'panel.retry': '重试',
        'panel.replace': '替换原文',
        'panel.regenerate': '继续优化',
        'panel.cancel': '取消',
        'panel.close': '关闭',
        'panel.editorLabel': '优化结果，可直接编辑',
        'panel.editHint': '可直接修改后再替换',
        'panel.counts': '输入 {before} 字 · 当前 {after} 字',
        'panel.networkError': '无法连接到宿主，请确认界面连接正常后重试。',
        'panel.unknownError': '优化失败，请重试。',
        'tab.optimize': '优化',
        'tab.library': '已保存',
        'options.task': '任务类型',
        'options.task.general': '通用',
        'options.task.writing': '写作',
        'options.task.coding': '编码',
        'options.task.analysis': '分析',
        'options.task.agent': 'Agent',
        'options.mode': '深度',
        'options.mode.complete': '补全',
        'options.mode.polish': '润色',
        'options.budget': '长度',
        'options.budget.free': '不限',
        'options.budget.standard': '标准',
        'options.budget.tight': '紧凑',
        'options.ask': '先提问再改写',
        'options.multi': '生成多个候选',
        'options.examples': '参考已保存提示词',
        'options.context': '理解上下文',
        'options.contextHint': '提交后，将当前对话、工具结果、项目规则和草稿引用的相关节选发给所选模型。',
        'options.contextDepth': '上下文深度',
        'options.context.quick': '快速',
        'options.context.deep': '深入',
        'options.context.explore': '探索',
        'options.contextHint.quick': '读取近期对话、工具结果、项目概览、规则和草稿引用，将节选发给所选模型。',
        'options.contextHint.deep': '结合会话摘要、历史要求和工具结果，查找相关代码、文档、规则和草稿引用，将节选发给所选模型。',
        'options.contextHint.explore': '在深入模式的基础上，所选模型可再用两轮查阅项目文件、搜索关键词。只读，会额外消耗模型额度。',
        'context.loading': '正在读取会话和项目资料…',
        'context.exploring': '正在结合会话探索项目…',
        'context.source.history': '当前对话与工具记录',
        'context.source.project': '项目结构',
        'context.source.explore': '模型探索',
        'context.none': '未找到可用的会话或项目资料。',
        'context.summary': '来源已读 {read} 项，部分读取 {partial} 项，跳过 {skipped} 项',
        'context.read': '已读',
        'context.partial': '部分读取',
        'context.skipped': '跳过',
        'context.failed': '未能读取上下文，将按草稿改写。',
        'context.expired': '资料快照已过期，本次调用使用草稿继续。',
        'context.reason.missing': '目标不存在',
        'context.reason.denied': '无访问权限',
        'context.reason.outside': '目标超出所指目录',
        'context.reason.noBase': '会话未提供有效工作目录',
        'context.reason.noSession': '当前会话无法确认',
        'context.reason.binary': '非 UTF-8 文本',
        'context.reason.unsupported': '此引用无法读取',
        'context.reason.example': '位于示例中',
        'context.reason.budget': '超出读取或保留预算',
        'context.reason.timeout': '读取超时',
        'context.reason.filtered': '宿主目录过滤规则或路径限制',
        'context.reason.empty': '没有可用文本',
        'context.reason.self': '引用了当前会话',
        'context.reason.unavailable': '读取失败',
        'context.invalidResult': '此候选未通过引用校验，显示原稿。请重试。',
        'context.editedReference': '编辑触及受保护的引用或路径。撤销该修改后即可替换。',
        'context.invalidCompression': '压缩结果未通过引用校验，已保留压缩前的正文。',
        'options.examplesDisabled': '提示词库为空，先保存几条再用',
        'clarify.heading': '这几个问题的答案会改变改写结果',
        'clarify.hint': '回答会作为改写依据，留空可跳过。',
        'clarify.placeholder': '用一句话回答',
        'clarify.submit': '按回答改写',
        'clarify.skip': '跳过，直接改写',
        'clarify.loading': '正在整理关键问题…',
        'clarify.retry': '重新提问',
        'clarify.none': '草稿已清楚，无需追问。',
        'candidate.0': '精炼直给',
        'candidate.1': '边界与验收',
        'candidate.2': '目标驱动',
        'budget.failed': '压缩失败：{error}',
        'gaps.none': '没有找到足够相似的参考。',
        'library.rename': '修改标题',
        'save.title': '标题（选填）',
        'save.auto': '留空使用正文首行，最多 60 字',
        'candidate.partial': '已生成 {count} 个候选，其余超时或生成失败。',
        'candidate.retry': '重试失败的候选',
        'gaps.added': '补充',
        'gaps.changed': '调整',
        'gaps.removed': '删除',
        'gaps.used': '已向模型提供 {count} 条参考提示词',
        'budget.over': '超出预算 {count} 字',
        'budget.compress': '压缩到预算',
        'budget.compressing': '正在压缩…',
        'library.loading': '正在读取已保存的提示词…',
        'library.empty': '还没有保存的提示词。在“优化”页把草稿或优化结果保存到这里。',
        'library.chars': '{count} 字',
        'library.count': '共 {count} 条',
        'library.insert': '填入输入框',
        'library.refine': '继续优化',
        'library.delete': '删除',
        'library.confirmDelete': '删除后无法恢复，确认删除？',
        'library.cancel': '取消',
        'library.replaceBody': '输入框已有内容，填入会覆盖当前草稿。',
        'library.replaceConfirm': '替换',
        'library.replaceCancel': '取消',
        'library.restart': '宿主还在运行没有提示词库的版本，重启 Harness 后即可保存与填入。',
        'save.action': '保存',
        'save.saving': '保存中',
        'save.done': '已保存',
        'save.failed': '保存失败：{error}',
        'save.duplicate': '这条提示词已保存。可在“已保存”页修改标题。',
      },
      en: {
        'button.label': 'Optimize prompt',
        'button.busy': 'Optimizing',
        'button.title': 'Open the prompt optimization panel to rewrite the draft',
        'button.aria': 'Open the prompt optimization panel',
        'panel.title': 'Prompt optimization',
        'panel.move': 'Drag to move, use arrow keys to adjust, double-click or press Home to reset',
        'panel.smaller': 'Shrink panel',
        'panel.larger': 'Enlarge panel',
        'panel.settings': 'Rewrite settings',
        'panel.using': 'Using {model}',
        'panel.modelLabel': 'Model',
        'panel.effortLabel': 'Effort',
        'panel.start': 'Optimize',
        'panel.readyHint': 'Review the draft, then start. Pick the model and effort first if needed.',
        'panel.draftCounts': '{count} characters in the draft',
        'panel.modelError': 'Cannot read the model list: {error}',
        'panel.modelRetry': 'Reload models',
        'panel.defaultEffort': 'Default',
        'panel.loading': 'Optimizing the prompt…',
        'panel.empty': 'The composer is empty. Write a draft first.',
        'panel.long': 'Long drafts are processed in sections and may require several calls.',
        'panel.modelLoading': 'The model catalog is still loading. Try again in a moment.',
        'panel.modelUnavailable': 'The current model is unavailable. Choose another one on the right.',
        'panel.errorTitle': 'Optimization failed',
        'panel.retry': 'Retry',
        'panel.replace': 'Replace draft',
        'panel.regenerate': 'Refine again',
        'panel.cancel': 'Cancel',
        'panel.close': 'Close',
        'panel.editorLabel': 'Optimized prompt, editable',
        'panel.editHint': 'Edit before replacing',
        'panel.counts': '{before} chars in · {after} now',
        'panel.networkError': 'Cannot reach the host. Check the connection and retry.',
        'panel.unknownError': 'Optimization failed. Please retry.',
        'tab.optimize': 'Optimize',
        'tab.library': 'Saved',
        'options.task': 'Task',
        'options.task.general': 'General',
        'options.task.writing': 'Writing',
        'options.task.coding': 'Coding',
        'options.task.analysis': 'Analysis',
        'options.task.agent': 'Agent',
        'options.mode': 'Depth',
        'options.mode.complete': 'Expand',
        'options.mode.polish': 'Polish',
        'options.budget': 'Length',
        'options.budget.free': 'Free',
        'options.budget.standard': 'Standard',
        'options.budget.tight': 'Tight',
        'options.ask': 'Ask first',
        'options.multi': 'Multiple candidates',
        'options.examples': 'Use saved prompts',
        'options.context': 'Understand context',
        'options.contextHint': 'On submit, send excerpts from this conversation, tool results, project rules and cited sources to the selected model.',
        'options.contextDepth': 'Context depth',
        'options.context.quick': 'Quick',
        'options.context.deep': 'Deep',
        'options.context.explore': 'Explore',
        'options.contextHint.quick': 'Send excerpts from recent messages, tool results, the project outline, rules and cited sources to the selected model.',
        'options.contextHint.deep': 'Use session summaries, prior requirements and tool results to find relevant code, docs, rules and cited sources. Send excerpts to the selected model.',
        'options.contextHint.explore': 'Start with Deep and let the selected model inspect project files and search keywords for up to two more rounds. Read-only. Uses extra model quota.',
        'context.loading': 'Reading conversation and project context…',
        'context.exploring': 'Exploring the project using this conversation…',
        'context.source.history': 'Current conversation and tool activity',
        'context.source.project': 'Project outline',
        'context.source.explore': 'Model exploration',
        'context.none': 'No conversation or project context was available.',
        'context.summary': 'Sources read {read}, partly read {partial}, skipped {skipped}',
        'context.read': 'Read',
        'context.partial': 'Partly read',
        'context.skipped': 'Skipped',
        'context.failed': 'Context unavailable. Rewriting the draft alone.',
        'context.expired': 'The source snapshot expired. This call uses the draft alone.',
        'context.reason.missing': 'Target does not exist',
        'context.reason.denied': 'Access denied',
        'context.reason.outside': 'Target is outside the cited directory',
        'context.reason.noBase': 'No valid session working directory',
        'context.reason.noSession': 'Current session could not be verified',
        'context.reason.binary': 'Not UTF-8 text',
        'context.reason.unsupported': 'Unsupported source',
        'context.reason.example': 'Inside an example',
        'context.reason.budget': 'Read or excerpt limit reached',
        'context.reason.timeout': 'Read timed out',
        'context.reason.filtered': 'Excluded by folder or path rules',
        'context.reason.empty': 'No usable text',
        'context.reason.self': 'Refers to the current session',
        'context.reason.unavailable': 'Could not read source',
        'context.invalidResult': 'This candidate failed reference validation. The original draft is shown. Try again.',
        'context.editedReference': 'An edit touched a protected reference or path. Undo the change to replace the draft.',
        'context.invalidCompression': 'Compression failed reference validation. The previous text was kept.',
        'options.examplesDisabled': 'The library is empty; save a prompt first',
        'clarify.heading': 'These answers change the rewrite',
        'clarify.hint': 'Answers guide the rewrite. Leave a field blank to skip it.',
        'clarify.placeholder': 'One-line answer',
        'clarify.submit': 'Rewrite with answers',
        'clarify.skip': 'Skip and rewrite',
        'clarify.loading': 'Finding the questions that matter…',
        'clarify.retry': 'Ask again',
        'clarify.none': 'The draft is clear. No questions needed.',
        'candidate.0': 'Concise',
        'candidate.1': 'Scope & acceptance',
        'candidate.2': 'Goal-driven',
        'budget.failed': 'Compression failed: {error}',
        'gaps.none': 'No close matches in your library.',
        'library.rename': 'Rename',
        'save.title': 'Title (optional)',
        'save.auto': 'First line by default, up to 60 characters',
        'candidate.partial': 'Only {count} candidates came back; the rest failed or timed out.',
        'candidate.retry': 'Retry failed candidates',
        'gaps.added': 'Added',
        'gaps.changed': 'Changed',
        'gaps.removed': 'Removed',
        'gaps.used': 'Sent {count} saved prompts as references',
        'budget.over': '{count} chars over budget',
        'budget.compress': 'Compress to budget',
        'budget.compressing': 'Compressing…',
        'library.loading': 'Reading saved prompts…',
        'library.empty': 'No saved prompts yet. Save a draft or a result from the Optimize tab.',
        'library.chars': '{count} chars',
        'library.count': '{count} saved',
        'library.insert': 'Insert',
        'library.refine': 'Refine',
        'library.delete': 'Delete',
        'library.confirmDelete': 'Delete this prompt? This cannot be undone.',
        'library.cancel': 'Cancel',
        'library.replaceBody': 'The composer already has text. Inserting overwrites the draft.',
        'library.replaceConfirm': 'Replace',
        'library.replaceCancel': 'Cancel',
        'library.restart': 'The host still runs a build without the prompt library. Restart Harness to enable saving and inserting.',
        'save.action': 'Save',
        'save.saving': 'Saving',
        'save.done': 'Saved',
        'save.failed': 'Cannot save: {error}',
        'save.duplicate': 'Already saved. Rename it in the Saved tab.',
      },
    }

    /** Stable empty value used while no session directory is available. */
    const EMPTY_MODEL_STATE = Object.freeze({
      current: null,
      retainedEffort: undefined,
      routable: null,
      groups: [],
      failures: [],
      status: 'idle',
      pending: null,
      error: null,
    })

    /**
     * Styles for the trigger and the popover. Every color comes from a theme
     * token so light, dark, and custom themes follow the host; the literal
     * fallbacks only keep the control visible if a token is missing.
     */
    const CSS = `
.dsh-po-root{position:relative;display:flex;align-items:center;min-width:0}
.dsh-po-trigger{box-sizing:border-box;display:flex;align-items:center;gap:6px;height:28px;min-width:0;max-width:100%;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font-family:inherit;font-size:13px;font-weight:400;line-height:20px;cursor:pointer;transition:background-color .12s,color .12s}
.dsh-po-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-trigger-spinner{color:var(--dsw-alias-label-tertiary,#8a8f98)}
.dsh-po-icon{flex:none;display:block}
.dsh-po-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-po-panel{box-sizing:border-box;display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#fff));border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:14px;box-shadow:var(--dsw-elevation-prominent,0 16px 40px rgba(0,0,0,.18));color:var(--dsw-alias-label-primary,#111);font-family:inherit;font-size:13px;line-height:21px;overflow:hidden;outline:none;animation:dsh-po-in .14s ease-out}
@keyframes dsh-po-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
@media (prefers-reduced-motion: reduce){.dsh-po-panel{animation:none}.dsh-po-spinner{animation-duration:2s}}
.dsh-po-head{flex:none;display:flex;align-items:center;gap:8px;padding:8px 10px 2px 14px}
.dsh-po-head-main{display:flex;align-items:center;flex:1;gap:9px;min-width:0;min-height:32px;cursor:grab;touch-action:none;user-select:none;border-radius:6px}
.dsh-po-head-main:active{cursor:grabbing}
.dsh-po-grip{flex:none;width:10px;height:16px;color:var(--dsw-alias-label-tertiary,#8a8f98);background:radial-gradient(circle,currentColor 1.15px,transparent 1.4px) 0 center/5px 5px}
.dsh-po-head-main:hover .dsh-po-grip{color:var(--dsw-alias-label-primary,#111)}
.dsh-po-title{font-size:14px;font-weight:600;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-po-controls{display:flex;align-items:center;gap:2px}
.dsh-po-control{display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);cursor:pointer}
.dsh-po-control:last-child{margin-left:5px}
.dsh-po-control:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-control:disabled{opacity:.38;cursor:default}
.dsh-po-control:focus-visible,.dsh-po-head-main:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa));outline-offset:-2px}
@media (pointer:coarse){.dsh-po-control{width:36px;height:36px}.dsh-po-head-main{min-height:36px}}
.dsh-po-scroll{display:flex;flex-direction:column;min-height:0;flex:1 1 auto;overflow:auto;overscroll-behavior:contain;padding:12px 0 8px}
.dsh-po-scroll>*{flex-shrink:0}
.dsh-po-settings{margin-bottom:10px}
.dsh-po-settings summary{margin:0 16px;color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:22px;cursor:pointer;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.dsh-po-settings summary:hover{color:var(--dsw-alias-label-primary,#111)}
.dsh-po-settings summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa));outline-offset:2px}
.dsh-po-settings[open] summary{margin-bottom:10px}
.dsh-po-using{padding:0 16px 8px;color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-po-picker{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 16px 10px}
.dsh-po-field{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 160px}
.dsh-po-field-effort{flex:0 1 136px}
.dsh-po-field-label{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;flex:none;white-space:nowrap}
.dsh-po-select{box-sizing:border-box;min-width:0;flex:1;max-width:100%;height:30px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));color:var(--dsw-alias-label-primary,#111);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-select:hover{border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.2))}
.dsh-po-select:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-select:disabled{opacity:.55;cursor:default}
.dsh-po-body{display:flex;flex-direction:column;flex:1 0 auto;padding:0 16px;color:var(--dsw-alias-label-primary,#111)}
.dsh-po-state{display:flex;align-items:center;justify-content:center;gap:8px;min-height:96px;padding:16px 4px;color:var(--dsw-alias-label-secondary,#5f6368);text-align:center}
.dsh-po-state-error{align-items:flex-start;justify-content:flex-start;min-height:0;text-align:left;padding:6px 0 10px}
.dsh-po-notice{color:var(--dsw-alias-label-secondary,#5f6368)}
.dsh-po-state-ready{flex-direction:column;align-items:flex-start;justify-content:flex-start;text-align:left;min-height:0;padding:8px 0 12px;gap:3px}
.dsh-po-result{display:flex;flex-direction:column;flex:1 0 auto;gap:7px}
.dsh-po-editor{box-sizing:border-box;display:block;width:100%;flex:1 0 144px;min-height:144px;resize:none;overflow-y:auto;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));color:inherit;font-family:inherit;font-size:14px;line-height:1.7;tab-size:4;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:10px;padding:12px 14px;outline:none}
.dsh-po-editor:focus{border-color:var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-editor::selection{background:var(--dsw-alias-state-business-primary,#4c7dfa);color:#fff}
.dsh-po-counts{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px}
.dsh-po-error{display:flex;flex-direction:column;gap:4px;align-items:flex-start;background:var(--dsw-alias-interactive-bg-hover-danger,rgba(214,54,54,.08));color:var(--dsw-alias-state-error-primary,#c03434);border-radius:10px;padding:9px 11px;width:100%;box-sizing:border-box}
.dsh-po-error strong{font-weight:600}
.dsh-po-error span{overflow-wrap:anywhere}
.dsh-po-title-edit{display:flex;flex-direction:column;gap:6px;padding:8px 0 12px}
.dsh-po-title-edit label{display:flex;flex-direction:column;gap:4px}
.dsh-po-title-edit .dsh-po-item-actions{justify-content:flex-end}
.dsh-po-foot,.dsh-po-foot-group{flex-wrap:wrap}
.dsh-po-foot{display:flex;flex:none;align-items:center;justify-content:flex-end;gap:8px;padding:10px 16px 12px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}
.dsh-po-foot-split{justify-content:space-between}
.dsh-po-foot-group{display:flex;align-items:center;gap:8px}
.dsh-po-ghost,.dsh-po-primary{box-sizing:border-box;height:30px;padding:0 13px;border-radius:999px;font-family:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer;border:0;transition:background-color .12s}
.dsh-po-ghost{background:transparent;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));color:var(--dsw-alias-label-secondary,#5f6368)}
.dsh-po-ghost:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-primary{background:var(--dsw-alias-button-info-fill,#4c7dfa);color:#fff}
.dsh-po-primary:hover{background:var(--dsw-alias-button-info-hover,#3b6cf0)}
.dsh-po-ghost:focus-visible,.dsh-po-primary:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-ghost:disabled,.dsh-po-primary:disabled{opacity:.5;cursor:default}
.dsh-po-spinner{box-sizing:border-box;width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;display:inline-block;flex:none;animation:dsh-po-spin .7s linear infinite}
.dsh-po-spinner-lg{width:16px;height:16px;color:var(--dsw-alias-brand-primary,#4c7dfa)}
@keyframes dsh-po-spin{to{transform:rotate(360deg)}}
@media (max-width:720px){.dsh-po-label{display:none}.dsh-po-trigger{padding:0 6px}}
.dsh-po-tabs{display:flex;flex:none;align-items:center;gap:4px;padding:0 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}
.dsh-po-tab{position:relative;box-sizing:border-box;height:34px;padding:0 9px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font-family:inherit;font-size:13px;font-weight:500;line-height:18px;cursor:pointer;border-radius:0}
.dsh-po-tab:hover{color:var(--dsw-alias-label-primary,#111)}
.dsh-po-tab[aria-selected=true]{color:var(--dsw-alias-label-primary,#111)}
.dsh-po-tab[aria-selected=true]::after{content:'';position:absolute;left:6px;right:6px;bottom:-1px;height:2px;border-radius:2px;background:var(--dsw-alias-brand-primary,#4c7dfa)}
.dsh-po-tab:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-tab-count{margin-left:5px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-weight:400}
.dsh-po-library{display:flex;flex-direction:column;gap:6px;padding:8px 0 10px}
.dsh-po-empty{padding:22px 4px;color:var(--dsw-alias-label-secondary,#5f6368);text-align:center}
.dsh-po-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02))}
.dsh-po-item-title{margin:0;font-size:13px;font-weight:600;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-po-item-meta{display:flex;gap:8px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:16px}
.dsh-po-item-preview{margin:0;color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.dsh-po-item-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}
.dsh-po-mini{box-sizing:border-box;height:24px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:background-color .12s}
.dsh-po-mini:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-mini-primary{border-color:transparent;background:var(--dsw-alias-button-info-fill,#4c7dfa);color:#fff}
.dsh-po-mini-primary:hover{background:var(--dsw-alias-button-info-hover,#3b6cf0);color:#fff}
.dsh-po-mini-danger{border-color:transparent;background:var(--dsw-alias-interactive-bg-hover-danger,rgba(214,54,54,.1));color:var(--dsw-alias-state-error-primary,#c03434)}
.dsh-po-mini:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-mini:disabled{opacity:.5;cursor:default}
.dsh-po-confirm{display:flex;flex-direction:column;gap:5px;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.16));border-radius:9px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#fff))}
.dsh-po-confirm-text{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.dsh-po-save-note{padding:0 16px 2px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.dsh-po-options{display:flex;flex-direction:column;gap:9px;padding:0 16px 12px}
.dsh-po-options-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-po-field-narrow{flex:1 1 104px}
.dsh-po-checks{gap:5px 14px}
.dsh-po-check{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-check input{margin:0;accent-color:var(--dsw-alias-brand-primary,#4c7dfa);cursor:pointer}
.dsh-po-check input:disabled{cursor:default}
.dsh-po-context-options{display:grid;gap:2px}
.dsh-po-context-options .dsh-po-select{flex:0 1 auto;height:26px}
.dsh-po-context-help,.dsh-po-context-status{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px}
.dsh-po-context-help{margin-inline-start:18px}
.dsh-po-context-status{margin:3px 0 8px;overflow-wrap:anywhere}
.dsh-po-context-status summary{cursor:pointer}
.dsh-po-context-status ul{margin:4px 0;padding-inline-start:20px}
.dsh-po-reference-warning{color:var(--dsw-alias-label-primary,#222);font-size:12px;line-height:18px}
.dsh-po-cands{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:2px 0 4px}
.dsh-po-cand{box-sizing:border-box;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-cand:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-cand[aria-selected=true]{border-color:var(--dsw-alias-brand-primary,#4c7dfa);background:var(--dsw-alias-interactive-bg-hover,rgba(76,125,250,.08));color:var(--dsw-alias-label-primary,#111);font-weight:600}
.dsh-po-cand:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-cand:disabled{opacity:.55;cursor:default}
.dsh-po-gaps{display:flex;flex-direction:column;gap:4px;padding:0 0 3px}
.dsh-po-gaprow{display:flex;align-items:baseline;gap:6px;font-size:12px;line-height:18px}
.dsh-po-gaptag{flex:none;padding:0 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:17px}
.dsh-po-gapitems{color:var(--dsw-alias-label-secondary,#5f6368);overflow-wrap:anywhere}
.dsh-po-hint{padding:2px 0 4px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px}
.dsh-po-budget{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:2px 0 8px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px}
.dsh-po-clarify{display:flex;flex-direction:column;gap:8px;padding:6px 0 10px}
.dsh-po-clarify-head{margin:0;color:var(--dsw-alias-label-primary,#111);font-size:13px;font-weight:600;line-height:19px}
.dsh-po-clarify-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px}
.dsh-po-question{display:flex;flex-direction:column;gap:4px;padding:6px 0 0}
.dsh-po-question-text{color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.dsh-po-input{box-sizing:border-box;width:100%;height:28px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));color:var(--dsw-alias-label-primary,#111);font-family:inherit;font-size:13px;line-height:20px;outline:none}
.dsh-po-input::placeholder{color:var(--dsw-alias-label-tertiary,#8a8f98)}
.dsh-po-input:focus{border-color:var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
`

    /**
     * Directory base of the current page. A leading-slash URL pins the request
     * to the origin root, which breaks under a reverse-proxy prefix or the
     * desktop shell's application origin; a relative path stays same-origin.
     * @returns {string} the page directory with a trailing slash.
     */
    function pageBase() {
      const placeholder = 'http://dsh.internal/'
      const raw = typeof document === 'undefined' ? '' : document.baseURI
      const url = new URL(raw === '' ? placeholder : raw, placeholder)
      url.search = ''
      url.hash = ''
      if (!url.pathname.endsWith('/')) url.pathname += '/'
      return url.href
    }

    /**
     * Absolute URL for one of this plugin's host routes.
     * @param {string} path - path relative to the page base.
     * @returns {string} absolute same-origin URL.
     */
    function hostUrl(path) {
      return new URL(path.replace(/^\/+/, ''), pageBase()).href
    }

    /**
     * Call one of this plugin's host routes and unwrap the JSON envelope.
     * @param {string} path - path relative to the page base.
     * @param {{ method?: string, body?: unknown, signal?: AbortSignal }} options
     */
    async function hostRequest(path, { method = 'GET', body, signal } = {}) {
      const init = { method, signal }
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(body)
      }
      const response = await fetch(hostUrl(path), init)
      const data = await response.json().catch(() => null)
      if (!response.ok || data?.ok !== true) throw new Error(data?.error || 'HTTP ' + response.status)
      return data
    }

    /**
     * Reduce a thrown value to one line the panel can show.
     * @param {unknown} error - caught value.
     * @param {(key: string, params?: object) => string} t - namespace translator.
     * @returns {string} message text.
     */
    function describeError(error, t) {
      if (error instanceof TypeError) return t('panel.networkError')
      if (error instanceof Error && error.message !== '') return error.message
      return t('panel.unknownError')
    }

    /**
     * Error text for a library call. A 404 means the host is still running a
     * build without these routes, which a restart fixes.
     * @param {unknown} error - caught value.
     * @param {(key: string, params?: object) => string} t - namespace translator.
     * @returns {string} message text.
     */
    function libraryErrorText(error, t) {
      if (error instanceof Error && error.message === 'HTTP 404') return t('library.restart')
      return describeError(error, t)
    }

    /**
     * Collapse a saved prompt into one short preview block.
     * @param {string} text - prompt text.
     * @returns {string} preview text.
     */
    function previewText(text) {
      const flat = text.slice(0, 512).replace(/\s+/gu, ' ').trim()
      return flat.length > 160 ? flat.slice(0, 160) + '…' : flat
    }

    /**
     * Short locale-aware date for a saved prompt.
     * @param {string} iso - creation timestamp.
     * @param {string} lang - active locale id.
     * @returns {string} formatted date, or '' when unusable.
     */
    function formatDay(iso, lang) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      try {
        return date.toLocaleDateString(lang === 'en' ? 'en-US' : 'zh-CN', { month: '2-digit', day: '2-digit' })
      } catch (error) {
        return ''
      }
    }

    // Score exactly the excerpt that may be sent. Ignore boilerplate and
    // punctuation without inventing bigrams across the removed words.
    function grams(text) {
      const set = new Set()
      const normalized = text.toLowerCase()
        .replace(/输出|要求|请你|请用|请将|请帮我|根据|以下|内容|格式|提示词|\b(?:please|output|requirements?|format|prompt|the|and)\b/gu, ' ')
      for (const word of normalized.match(/[\p{L}\p{N}]+/gu) ?? []) {
        for (let i = 1; i < word.length; i++) set.add(word.slice(i - 1, i + 1))
      }
      return set
    }

    function pickReferences(draft, library, limit, taskType) {
      const query = grams(draft.slice(0, EXAMPLE_CHARS))
      if (query.size < 2) return []
      const scored = []
      for (const item of library) {
        if (typeof item?.prompt !== 'string' || item.prompt.trim() === draft) continue
        const prompt = item.prompt.slice(0, EXAMPLE_CHARS).replace(/[\uD800-\uDBFF]$/u, '')
        const terms = grams(prompt)
        let shared = 0
        for (const term of terms) if (query.has(term)) shared++
        const score = shared / (query.size + terms.size - shared)
        if (shared < 2 || score < MIN_SIMILARITY) continue
        scored.push({ same: item.taskType === taskType, score, title: item.title ?? '', prompt })
      }
      scored.sort((a, b) => Number(b.same) - Number(a.same) || b.score - a.score)
      return scored.slice(0, limit).map(({ title, prompt }) => ({ title, prompt }))
    }

    function budgetFor(preset, before, mode) {
      if (mode === 'polish') return undefined
      if (preset === 'tight') return Math.max(240, Math.round(before * 1.2))
      if (preset === 'standard') return Math.max(400, Math.round(before * 2.4))
      return undefined
    }

    /**
     * Insert the plugin stylesheet once.
     * @returns {() => void} disposer that removes only the element it created.
     */
    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null) {
        // A hot-reloaded generation must not keep the previous stylesheet.
        existing.textContent = CSS
        return () => {}
      }
      const element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      document.head.appendChild(element)
      return () => {
        element.remove()
      }
    }

    /**
     * Sparkle glyph used by the trigger and the panel header.
     * @param {number} size - square size in pixels.
     * @returns {React.ReactElement} icon element.
     */
    function iconSparkle(size) {
      return h(
        'svg',
        {
          className: 'dsh-po-icon',
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', {
          d: 'M9.94 15.5A2 2 0 0 0 8.5 14.06L2.36 12.48a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0l1.58 6.13A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z',
        }),
        h('path', { d: 'M19 3v4M17 5h4' }),
      )
    }

    function panelControl(label, path, onClick, disabled = false) {
      return h(
        'button',
        { type: 'button', className: 'dsh-po-control', title: label, 'aria-label': label, onClick, disabled },
        h('svg', {
          width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true,
        }, h('path', { d: path })),
      )
    }

    function clampToScreen(value, available) {
      return Math.max(EDGE, Math.min(Math.round(value), available - EDGE))
    }

    // A fresh panel follows the trigger. Once moved it uses viewport coordinates,
    // independent of the composer, including while the conversation scrolls.
    function usePanelLayout(triggerRef, panelRef, open, reviewing) {
      const [anchor, setAnchor] = useState(null)
      const [point, setPoint] = useState(null)
      const [level, setLevel] = useState(DEFAULT_SIZE)
      const floating = point !== null
      const drag = useRef(null)
      const place = useCallback(() => {
        if (!triggerRef.current) return
        const { right, top } = triggerRef.current.getBoundingClientRect()
        setAnchor({ right, top })
      }, [triggerRef])

      useEffect(() => {
        if (!open) {
          drag.current = null
          return
        }
        const onScroll = (event) => {
          if (event.target instanceof Node && panelRef.current?.contains(event.target)) return
          place()
        }
        window.addEventListener('resize', place)
        if (!floating) window.addEventListener('scroll', onScroll, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [open, floating, place, panelRef])

      // A floating panel can grow when questions or the saved list arrive.
      // Constrain its actual height without reserving empty space on short views.
      const [measuredHeight, setMeasuredHeight] = useState(0)
      useEffect(() => {
        if (!open || !panelRef.current || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(([entry]) => setMeasuredHeight(entry.target.offsetHeight))
        observer.observe(panelRef.current)
        return () => observer.disconnect()
      }, [open, panelRef])

      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      // Collapse identical sizes on small displays so each step does useful work.
      const sizes = PANEL_SIZES.map(([w, h]) => ({
        width: Math.min(w, viewportWidth - 2 * EDGE),
        height: Math.min(h, viewportHeight - 2 * EDGE),
      })).filter((size, i, all) => i === 0 || size.width !== all[i - 1].width || size.height !== all[i - 1].height)
      const currentLevel = Math.min(level, sizes.length - 1)
      const { width, height } = sizes[currentLevel]
      const left = clampToScreen(point?.left ?? (anchor?.right ?? 0) - width, viewportWidth - width)
      const style = { position: 'fixed', zIndex: 1100, width, left, maxHeight: height }
      if (point) {
        const actual = reviewing ? height : Math.min(height, measuredHeight || height)
        style.top = clampToScreen(point.top, viewportHeight - actual)
      } else {
        const above = viewportHeight - (anchor?.top ?? 0) + 10
        style.bottom = clampToScreen(above, viewportHeight - Math.min(height, 360))
        style.maxHeight = Math.min(height, viewportHeight - style.bottom - EDGE)
      }
      if (reviewing) style.height = style.maxHeight

      function reset() {
        drag.current = null
        setPoint(null)
        setLevel(DEFAULT_SIZE)
        place()
      }

      function resize(delta) {
        const next = currentLevel + delta
        const nextWidth = sizes[next].width
        const rect = panelRef.current.getBoundingClientRect()
        // Keep the controls under the pointer for repeated clicks when space permits.
        setPoint({ left: rect.right - nextWidth, top: rect.top })
        setLevel(next)
      }

      function endDrag(event) {
        if (drag.current?.id === event.pointerId) drag.current = null
      }

      const handle = {
        tabIndex: 0,
        onPointerDown(event) {
          if (event.button !== 0 || !event.isPrimary || drag.current) return
          const rect = panelRef.current.getBoundingClientRect()
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top }
        },
        onPointerMove(event) {
          const current = drag.current
          if (!current || current.id !== event.pointerId) return
          setPoint({ left: event.clientX - current.dx, top: event.clientY - current.dy })
        },
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: endDrag,
        onDoubleClick: reset,
        onKeyDown(event) {
          const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
          if (event.key !== 'Home' && !Object.hasOwn(directions, event.key)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Home') return reset()
          const [dx, dy] = directions[event.key]
          const rect = panelRef.current.getBoundingClientRect()
          const step = event.shiftKey ? 48 : 12
          setPoint({ left: rect.left + step * dx, top: rect.top + step * dy })
        },
      }
      return {
        place, handle, resize, style: anchor && style,
        smallest: currentLevel === 0,
        largest: currentLevel === sizes.length - 1,
      }
    }

    /**
     * Read a snapshot store that may be absent without breaking hook order.
     * @param {{ subscribe: Function, getSnapshot: Function } | null} store - model directory store.
     * @returns {object} the current directory state.
     */
    function useModelState(store) {
      const subscribe = useCallback(
        (notify) => (store === null ? () => {} : store.subscribe(notify)),
        [store],
      )
      const getSnapshot = useCallback(
        () => (store === null ? EMPTY_MODEL_STATE : store.getSnapshot()),
        [store],
      )
      return useSyncExternalStore(subscribe, getSnapshot)
    }

    /**
     * Resolve display names for a selection from the loaded catalog.
     * The ids stay the request payload; names are only for the caption.
     * @param {object} state - model directory state.
     * @param {{ provider: string, model: string, reasoningEffort?: string } | null} [requested] - explicit selection; defaults to the session's current one.
     * @returns {{ selection: { provider: string, model: string, reasoningEffort?: string }, modelName: string, effortName?: string } | null} selection and captions.
     */
    function describeSelection(state, requested) {
      const selection = requested === undefined ? state.current : requested
      if (selection === null || typeof selection !== 'object') return null
      let modelName = selection.model
      let matched = null
      const groups = Array.isArray(state.groups) ? state.groups : []
      for (const group of groups) {
        if (group.id !== selection.provider) continue
        const models = Array.isArray(group.models) ? group.models : []
        for (const model of models) {
          if (model.id !== selection.model) continue
          matched = model
          if (typeof model.name === 'string' && model.name !== '') modelName = model.name
          break
        }
        break
      }
      const reasoning =
        matched !== null && matched.reasoning !== null && typeof matched.reasoning === 'object'
          ? matched.reasoning
          : null
      // The model button displays the explicit effort, or the model's default
      // effort when the user never picked one. Send that same effective effort
      // so the rewrite runs at the strength the user sees on the right.
      const effortId =
        selection.reasoningEffort !== undefined
          ? selection.reasoningEffort
          : reasoning !== null && typeof reasoning.defaultEffort === 'string'
            ? reasoning.defaultEffort
            : undefined
      let effortName = effortId
      if (effortId !== undefined && reasoning !== null && Array.isArray(reasoning.efforts)) {
        for (const effort of reasoning.efforts) {
          if (effort.id !== effortId) continue
          if (typeof effort.name === 'string' && effort.name !== '') effortName = effort.name
          break
        }
      }
      const resolved =
        effortId === undefined
          ? selection
          : { provider: selection.provider, model: selection.model, reasoningEffort: effortId }
      return { selection: resolved, modelName, effortName }
    }

    /**
     * Flatten the directory's provider groups into selectable model rows.
     * @param {ReadonlyArray<object>} groups - provider groups from the directory state.
     * @returns {Array<object>} flat model options with ids, names, and efforts.
     */
    function flattenModels(groups) {
      const options = []
      const source = Array.isArray(groups) ? groups : []
      for (const group of source) {
        if (group === null || typeof group !== 'object') continue
        const provider = typeof group.id === 'string' ? group.id : ''
        if (provider === '') continue
        const providerName =
          typeof group.name === 'string' && group.name !== '' ? group.name : provider
        const models = Array.isArray(group.models) ? group.models : []
        for (const model of models) {
          if (model === null || typeof model !== 'object') continue
          if (typeof model.id !== 'string' || model.id === '') continue
          const reasoning =
            model.reasoning !== null && typeof model.reasoning === 'object' ? model.reasoning : null
          const efforts =
            reasoning !== null && Array.isArray(reasoning.efforts)
              ? reasoning.efforts.filter((effort) => effort !== null && typeof effort === 'object' && typeof effort.id === 'string')
              : []
          options.push({
            key: provider + '\u0000' + model.id,
            provider,
            providerName,
            model: model.id,
            modelName:
              typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
            efforts,
            defaultEffort:
              reasoning !== null && typeof reasoning.defaultEffort === 'string'
                ? reasoning.defaultEffort
                : undefined,
          })
        }
      }
      return options
    }

    /**
     * Build the request selection for a catalog row.
     * @param {object} option - row from flattenModels.
     * @returns {{ provider: string, model: string, reasoningEffort?: string }} selection.
     */
    function selectionFromOption(option) {
      if (option.defaultEffort === undefined) {
        return { provider: option.provider, model: option.model }
      }
      return {
        provider: option.provider,
        model: option.model,
        reasoningEffort: option.defaultEffort,
      }
    }

    /**
     * Composer button and optimization panel.
     * @param {object} props - slot standard props plus model resolver, translator, and locale.
     * @returns {React.ReactElement} the trigger and the optional portal.
     */
    function remapAnchors(previous, next, anchors) {
      if (!anchors.length || next === previous) return anchors
      let first = 0
      const length = Math.min(previous.length, next.length)
      while (first < length && previous[first] === next[first]) first++
      let suffix = 0
      while (suffix < length - first && previous.at(-1 - suffix) === next.at(-1 - suffix)) suffix++
      const end = previous.length - suffix
      const delta = next.length - previous.length
      const shifted = []
      for (const anchor of anchors) {
        if (anchor.offset + anchor.clipboardText.length <= first) {
          shifted.push(anchor)
        } else if (anchor.offset >= end) {
          shifted.push({ ...anchor, offset: anchor.offset + delta })
        } else {
          return null
        }
      }
      return shifted
    }

    function candidateOf(result, index, expectedReferences = []) {
      const verified = Array.isArray(result.anchors) ? result.anchors : []
      const hasAllNative = verified.filter((anchor) => anchor.native).length === expectedReferences.length
      return {
        index: result.index ?? index, text: result.prompt, original: result.prompt, gaps: result.gaps ?? {},
        anchors: verified, originalAnchors: verified, replaceable: result.replaceable !== false && hasAllNative,
      }
    }

    function nativeReferences(candidate) {
      return candidate?.anchors?.filter((anchor) => anchor.native)
        .map((anchor) => ({ ...anchor.native, offset: anchor.offset })) ?? []
    }

    function PromptOptimizer(props) {
      const t = props.t
      const locale = props.locale
      const triggerRef = useRef(null)
      const panelRef = useRef(null)
      const focusedRef = useRef(false)
      const abortRef = useRef(null)
      const seqRef = useRef(0)
      const roundRef = useRef(null)
      const resolveRef = useRef(props.resolveModels)
      resolveRef.current = props.resolveModels

      const [modelStore, setModelStore] = useState(null)
      const [resolveError, setResolveError] = useState('')
      const [choice, setChoice] = useState(null)
      const modelState = useModelState(modelStore)
      const input = props.useInput((snapshot) => snapshot)
      const draft = input.draft
      const inputActions = props.inputActions

      const [open, setOpen] = useState(false)
      const [phase, setPhase] = useState('idle')
      const [errorText, setErrorText] = useState('')
      const [meta, setMeta] = useState(null)

      // Saved prompts: `view` selects the tab, `library` is the last list the
      // host returned, and the two pending ids drive the inline confirms.
      const [view, setView] = useState('optimize')
      const [library, setLibrary] = useState([])
      const [libraryPhase, setLibraryPhase] = useState('idle')
      const [libraryError, setLibraryError] = useState('')
      const [saving, setSaving] = useState(false)
      const [saveNote, setSaveNote] = useState('')
      const [pendingInsert, setPendingInsert] = useState('')
      const [pendingDelete, setPendingDelete] = useState('')
      const librarySeqRef = useRef(0)
      const [titleEdit, setTitleEdit] = useState(null)
      const [contextReport, setContextReport] = useState(null)

      // Options stay local to this mounted composer. Results keep their own budget.
      const [taskType, setTaskType] = useState('general')
      const [mode, setMode] = useState('complete')
      const [budgetPreset, setBudgetPreset] = useState('standard')
      const [askFirst, setAskFirst] = useState(false)
      const [multiCandidate, setMultiCandidate] = useState(false)
      const [useExamples, setUseExamples] = useState(false)
      const [understandContext, setUnderstandContext] = useState(false)
      const [contextDepth, setContextDepth] = useState('deep')

      // Candidates are the single source of truth for the result text; the
      // editor edits the active one and writes back on every keystroke.
      const [candidates, setCandidates] = useState([])
      const [activeCandidate, setActiveCandidate] = useState(0)
      const active = candidates[activeCandidate]
      const edited = active?.text ?? ''
      const resultValid = active?.replaceable === true && active.anchors !== null
      const usableCount = candidates.filter((item) => item.replaceable).length
      const partial = meta?.count > 1 && usableCount < meta.count
      const [compressing, setCompressing] = useState(false)

      // Clarification round: questions, per-question answers, and its state.
      const [clarifyState, setClarifyState] = useState('ready')
      const [clarifyQuestions, setClarifyQuestions] = useState([])
      const [clarifyAnswers, setClarifyAnswers] = useState([])

      const modelOptions = flattenModels(modelState.groups)
      const currentInfo = describeSelection(modelState)
      const effectiveSelection =
        choice !== null
          ? choice
          : currentInfo !== null
            ? currentInfo.selection
            : modelOptions.length > 0
              ? selectionFromOption(modelOptions[0])
              : null
      const effectiveInfo =
        effectiveSelection === null ? null : describeSelection(modelState, effectiveSelection)
      const selectedOption =
        effectiveSelection === null
          ? null
          : modelOptions.find(
              (option) =>
                option.provider === effectiveSelection.provider &&
                option.model === effectiveSelection.model,
            ) || null
      const catalogError =
        resolveError !== ''
          ? resolveError
          : typeof modelState.error === 'string' && modelState.error !== ''
            ? modelState.error
            : ''

      // Re-render on locale switches; `t` itself resolves against the live
      // dictionary chain, so the value is only a subscription.
      const subscribeLocale = useCallback((notify) => locale.subscribe(notify), [locale])
      const getLocale = useCallback(() => locale.getLocale(), [locale])
      useSyncExternalStore(subscribeLocale, getLocale)

      const keepOpenOnInput = view === 'optimize' && !titleEdit
      const reviewing = keepOpenOnInput && phase === 'success'
      const { place, handle, style, resize, smallest, largest } = usePanelLayout(triggerRef, panelRef, open, reviewing)

      const cancelRequest = useCallback(() => {
        seqRef.current++
        abortRef.current?.abort()
        abortRef.current = null
      }, [])

      const close = useCallback((restoreFocus) => {
        cancelRequest()
        librarySeqRef.current++
        roundRef.current = null
        setContextReport(null)
        setTitleEdit(null)
        setOpen(false)
        setPhase('idle')
        setErrorText('')
        setMeta(null)
        setChoice(null)
        setView('optimize')
        setPendingInsert('')
        setPendingDelete('')
        setSaving(false)
        setSaveNote('')
        setCandidates([])
        setActiveCandidate(0)
        setCompressing(false)
        setClarifyQuestions([])
        setClarifyAnswers([])
        if (restoreFocus) {
          queueMicrotask(() => {
            const trigger = triggerRef.current
            if (trigger !== null) trigger.focus()
          })
        }
      }, [cancelRequest])

      useEffect(() => () => {
        cancelRequest()
        librarySeqRef.current++
      }, [cancelRequest])

      // Resolve the shared directory lazily. The first render can run before the
      // session scope exists, so an eager lookup (or an injected one that caches
      // its failure) would leave the panel permanently model-less. Every open
      // retries, and the resolver reports the failure instead of hiding it.
      const resolveLive = useCallback(() => {
        let resolved = null
        try {
          resolved = resolveRef.current()
        } catch (error) {
          resolved = { store: null, error: error instanceof Error ? error.message : String(error) }
        }
        if (resolved !== null && resolved !== undefined && resolved.store) {
          setModelStore(resolved.store)
          setResolveError('')
          try {
            resolved.load()
          } catch (error) {
            // Loading errors land on the directory store, which the panel reads.
          }
          return { state: resolved.store.getSnapshot(), error: '' }
        }
        const message =
          resolved !== null && typeof resolved.error === 'string' ? resolved.error : ''
        setResolveError(message)
        return { state: EMPTY_MODEL_STATE, error: message }
      }, [])

      // The library lives on the host, so every open re-reads it instead of
      // trusting a snapshot another window may already have changed.
      const loadLibrary = useCallback(() => {
        const seq = librarySeqRef.current + 1
        librarySeqRef.current = seq
        setLibraryPhase('loading')
        setLibraryError('')
        hostRequest(LIBRARY_PATH)
          .then((data) => {
            if (seq !== librarySeqRef.current) return
            setLibrary(Array.isArray(data.items) ? data.items : [])
            setLibraryPhase('ready')
          })
          .catch((error) => {
            if (seq !== librarySeqRef.current) return
            setLibraryError(libraryErrorText(error, t))
            setLibraryPhase('error')
          })
      }, [t])

      // Share cancellation and stale-response checks across all model calls.
      const requestModel = useCallback(async (path, body, success, failure) => {
        cancelRequest()
        const seq = seqRef.current
        const controller = new AbortController()
        abortRef.current = controller
        try {
          const data = await hostRequest(path, { method: 'POST', body, signal: controller.signal })
          if (seq === seqRef.current) success(data)
        } catch (error) {
          if (seq === seqRef.current) failure(describeError(error, t))
        } finally {
          if (seq === seqRef.current) {
            abortRef.current = null
            setCompressing(false)
          }
        }
      }, [cancelRequest, t])

      const openReady = useCallback(() => {
        setUnderstandContext(false)
        setOpen(true)
        setPhase('ready')
        setErrorText('')
        setMeta(null)
        place()
      }, [place])

      const run = useCallback((round, ask = false, answers = [], noQuestions = false, previous = []) => {
        const { base, details, contextId, rewrite } = round
        round.answers = answers
        const body = { ...base, contextId }
        const receive = (data) => {
          if (data.contextExpired) setContextReport((report) => ({ ...report, expired: true }))
        }
        setErrorText('')
        if (ask) {
          setPhase('clarify')
          setClarifyState('loading')
          setClarifyQuestions([])
          setClarifyAnswers([])
          setMeta(details)
          requestModel(CLARIFY_PATH, body, (data) => {
            receive(data)
            if (!Array.isArray(data.questions)) throw new Error(t('panel.unknownError'))
            if (!data.questions.length) return run(round, false, [], true)
            const questions = data.questions.filter((question) => typeof question === 'string' && question.trim())
            if (!questions.length) throw new Error(t('panel.unknownError'))
            setClarifyQuestions(questions)
            setClarifyAnswers(questions.map(() => ''))
            setClarifyState('ready')
          }, (message) => {
            setErrorText(message)
            setClarifyState('error')
          })
          return
        }
        setPhase('loading')
        setMeta({ ...details, noQuestions })
        const kept = previous.filter((item) => item.replaceable)
        if (kept.length) {
          body.candidateIndices = Array.from({ length: details.count }, (_, index) => index)
            .filter((index) => !kept.some((item) => item.index === index))
        }
        requestModel(OPTIMIZE_PATH, {
          ...body, ...rewrite, clarifications: answers.length ? answers : undefined,
        }, (data) => {
          receive(data)
          const incoming = (data.candidates ?? [])
            .filter((item) => typeof item?.prompt === 'string' && item.prompt.trim())
            .map((item, index) => candidateOf(item, index, base.references))
            .filter((item) => !body.candidateIndices || body.candidateIndices.includes(item.index))
          if (!incoming.length) throw new Error(t('panel.unknownError'))
          const items = [...kept, ...incoming].sort((left, right) => left.index - right.index)
          setCandidates(items)
          const preferred = incoming.find((item) => item.replaceable) ?? kept[0]
          setActiveCandidate(Math.max(0, items.indexOf(preferred)))
          setPhase('success')
        }, (message) => {
          if (previous.length) {
            setSaveNote(message)
            setPhase('success')
            return
          }
          setErrorText(message)
          setPhase('error')
        })
      }, [requestModel, t])

      const begin = useCallback((source, ask = false, occurrences = []) => {
        const prompt = source.trim()
        const { state } = resolveLive()
        const selection = choice ?? state.current ?? effectiveSelection
        const info = describeSelection(state, selection)
        if (!prompt || !info) return openReady()
        if (state.routable === false && choice === null && state.current !== null) {
          setPhase('notice')
          return
        }
        setTitleEdit(null)
        setSaveNote('')
        setErrorText('')
        setCandidates([])
        setActiveCandidate(0)
        setCompressing(false)
        setContextReport(null)
        const references = occurrences.map(({ source, ref, label, offset, length, clipboardText, appearance, invalid }) =>
          ({ source, ref, label, offset, length, clipboardText, appearance, invalid }))
        const base = {
          prompt: source, taskType, provider: info.selection.provider, model: info.selection.model,
          effort: info.selection.reasoningEffort, references: references.length ? references : undefined,
          sessionId: props.sessionId, understandContext: understandContext || undefined,
          contextDepth: understandContext ? contextDepth : undefined,
        }
        const examples = useExamples && libraryPhase === 'ready' ? pickReferences(prompt, library, 2, taskType) : []
        const budget = budgetFor(budgetPreset, prompt.length, mode)
        const count = multiCandidate ? MAX_CANDIDATES : 1
        const details = { modelName: info.modelName, effortName: info.effortName, before: prompt.length, taskType,
          budget, count, references: useExamples ? examples : null }
        const round = { base, details, rewrite: { mode, budget, candidates: count, examples: examples.length ? examples : undefined } }
        roundRef.current = round
        if (!understandContext) return run(round, ask)
        setMeta(details)
        setPhase('reading')
        requestModel(CONTEXT_PATH, base, (data) => {
          round.contextId = data.contextId
          setContextReport(data)
          run(round, ask)
        }, () => {
          setContextReport({ failed: true })
          run(round, ask)
        })
      }, [choice, effectiveSelection, resolveLive, openReady, taskType, useExamples, library, libraryPhase, mode,
        budgetPreset, multiCandidate, requestModel, run, props.sessionId, understandContext, contextDepth])

      const answerClarify = useCallback(
        (index, value) => {
          setClarifyAnswers((previous) => previous.map((answer, position) => (position === index ? value : answer)))
        },
        [],
      )

      const submitClarify = useCallback(
        () => {
          const answers = []
          for (let index = 0; index < clarifyQuestions.length; index += 1) {
            const answer = typeof clarifyAnswers[index] === 'string' ? clarifyAnswers[index].trim() : ''
            if (answer === '') continue
            answers.push({ question: clarifyQuestions[index], answer })
          }
          const round = roundRef.current
          if (round) run(round, false, answers)
        },
        [run, clarifyAnswers, clarifyQuestions],
      )

      const skipClarify = () => {
        if (roundRef.current) run(roundRef.current)
      }
      const retryClarify = () => {
        if (roundRef.current) run(roundRef.current, true)
      }

      const draftText = typeof draft === 'string' ? draft : ''
      const draftIssue = draftText.trim() ? null : 'empty'

      // Opening the panel never spends a model call: it only shows the draft
      // summary and the model picker, and the user starts the rewrite from the
      // panel's own button.
      const prepare = useCallback(() => {
        resolveLive()
        openReady()
        loadLibrary()
      }, [resolveLive, openReady, loadLibrary])

      const handleTrigger = useCallback(() => {
        if (open) {
          close(true)
          return
        }
        prepare()
      }, [open, close, prepare])

      /**
       * Write one saved prompt into the composer and dismiss the panel.
       * @param {{ id?: string, prompt?: string }} item - saved entry.
       */
      const insertSaved = useCallback(
        (item) => {
          inputActions.setDraft(typeof item.prompt === 'string' ? item.prompt : '')
          setPendingInsert('')
          setPendingDelete('')
          close(true)
        },
        [inputActions, close],
      )

      // A saved prompt lands in the composer by replacing the draft, so an
      // existing draft is confirmed first instead of vanishing on a misclick.
      const requestSaved = useCallback(
        (item) => {
          const text = typeof item.prompt === 'string' ? item.prompt : ''
          if (draftText.trim() !== '' && draftText.trim() !== text.trim()) {
            setPendingDelete('')
            setPendingInsert(item.id)
            return
          }
          insertSaved(item)
        },
        [draftText, insertSaved],
      )

      // Refine a saved prompt: the ordinary rewrite path, seeded with the
      // stored text, with the panel switching back to the optimize tab.
      const refineSaved = useCallback(
        (item) => {
          setView('optimize')
          setPendingInsert('')
          setPendingDelete('')
          begin(item.prompt, askFirst)
        },
        [begin, askFirst],
      )

      const updateLibrary = useCallback(async (path, body) => {
        const seq = ++librarySeqRef.current
        setSaving(true)
        setSaveNote('')
        try {
          const data = await hostRequest(path, { method: 'POST', body })
          if (seq !== librarySeqRef.current) return
          if (!Array.isArray(data.items)) throw new Error(t('panel.unknownError'))
          setLibrary(data.items)
          setLibraryPhase('ready')
          setLibraryError('')
          setTitleEdit(null)
          setPendingDelete('')
          if (path === LIBRARY_PATH) setSaveNote(t(data.duplicate ? 'save.duplicate' : 'save.done'))
        } catch (error) {
          if (seq !== librarySeqRef.current) return
          const message = libraryErrorText(error, t)
          if (path === LIBRARY_PATH) {
            setSaveNote(t('save.failed', { error: message }))
            setLibraryPhase((phase) => phase === 'loading' ? 'idle' : phase)
          } else {
            setLibraryError(message)
            setLibraryPhase('error')
          }
        } finally {
          if (seq === librarySeqRef.current) setSaving(false)
        }
      }, [t])

      function editTitle(prompt, item) {
        setSaveNote('')
        setPendingDelete('')
        setPendingInsert('')
        setTitleEdit({
          id: item?.id, title: item?.title ?? '', prompt: prompt.trim(),
          taskType: item ? item.taskType : meta?.taskType ?? taskType,
        })
      }

      const retry = () => {
        const round = roundRef.current
        setSaveNote('')
        if (round) run(round, false, round.answers, meta?.noQuestions, candidates)
      }
      const refine = () => begin(edited, askFirst, nativeReferences(active))

      // Manual override: pick a different catalog row (and effort) for this and
      // later runs. The session's own selection stays untouched.
      const pickModel = useCallback(
        (event) => {
          const option = modelOptions.find((row) => row.key === event.target.value)
          if (option === undefined) return
          setChoice(selectionFromOption(option))
        },
        [modelOptions],
      )

      const pickEffort = useCallback(
        (event) => {
          if (effectiveSelection === null) return
          const value = event.target.value
          setChoice({
            provider: effectiveSelection.provider,
            model: effectiveSelection.model,
            reasoningEffort: value === '' ? undefined : value,
          })
        },
        [effectiveSelection],
      )

      const replace = useCallback(() => {
        if (phase !== 'success' || !resultValid || !edited.trim()) return
        if (input.phase !== undefined && input.phase !== 'plain') return
        if (active.anchors.some(({ offset, clipboardText }) =>
          edited.slice(offset, offset + clipboardText.length) !== clipboardText)) return
        const references = nativeReferences(active)
        // Harness's facade delegates the DraftSnapshot overload to restoreDraft.
        inputActions.setDraft(references.length ? { text: edited, references } : edited)
        inputActions.persistDraft?.()
        close(true)
      }, [phase, resultValid, edited, input.phase, active, inputActions, close])

      const compressCurrent = () => {
        const round = roundRef.current
        const target = meta?.budget
        if (!resultValid || !edited.trim() || compressing || target === undefined || !round) return
        const references = nativeReferences(active)
        const body = {
          ...round.base, mode: 'compress', budget: target, prompt: edited,
          references: references.length ? references : undefined, contextId: round.contextId,
        }
        setCompressing(true)
        setSaveNote('')
        requestModel(OPTIMIZE_PATH, body, (data) => {
          const first = data.candidates?.[0]
          if (typeof first?.prompt !== 'string' || !first.prompt.trim()) throw new Error(t('panel.unknownError'))
          if (data.contextExpired) setContextReport((report) => ({ ...report, expired: true }))
          const compressed = candidateOf({ ...first, index: active.index }, active.index, references)
          if (!compressed.replaceable) {
            setSaveNote(t('context.invalidCompression'))
            return
          }
          setCandidates((previous) => previous.map((item, index) => index === activeCandidate ? compressed : item))
        }, (error) => setSaveNote(t('budget.failed', { error })))
      }

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          // Only explicit dismissal can cancel a live call. Let the page handle the click.
          if (abortRef.current !== null) return
          const target = event.target
          if (panelRef.current !== null && panelRef.current.contains(target)) return
          if (triggerRef.current !== null && triggerRef.current.contains(target)) return
          if (keepOpenOnInput && target.closest?.('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return
          close(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          close(true)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open, keepOpenOnInput, close])

      useEffect(() => {
        if (!open) {
          focusedRef.current = false
          return
        }
        if (panelRef.current === null || focusedRef.current) return
        focusedRef.current = true
        // An empty draft needs editing in the composer, so the
        // panel leaves focus there instead of pulling it into the dialog.
        if (draftIssue !== null) return
        panelRef.current.focus()
      }, [open, draftIssue])

      const busy = open && (phase === 'reading' || phase === 'loading' || (phase === 'clarify' && clarifyState === 'loading') || compressing)
      // Before the first run there is no meta yet, so the caption falls back to
      // the selection the panel would send, making the target model visible
      // while the user decides whether to start.
      const shownModel =
        meta !== null
          ? meta
          : open && effectiveInfo !== null
            ? { modelName: effectiveInfo.modelName, effortName: effectiveInfo.effortName }
            : null
      const modelText =
        shownModel === null
          ? null
          : shownModel.effortName === undefined || shownModel.effortName === ''
            ? shownModel.modelName
            : shownModel.modelName + ' · ' + shownModel.effortName

      const trigger = h(
        'div',
        { className: 'dsh-po-root' },
        h(
          'button',
          {
            ref: triggerRef,
            type: 'button',
            className: 'dsh-po-trigger',
            title: t('button.title'),
            'aria-label': t('button.aria'),
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-busy': busy,
            onClick: handleTrigger,
          },
          busy ? h('span', { className: 'dsh-po-spinner dsh-po-trigger-spinner' }) : iconSparkle(16),
          h('span', { className: 'dsh-po-label' }, busy ? t('button.busy') : t('button.label')),
        ),
      )

      let picker = null
      if (open && view === 'optimize' && (phase === 'ready' || phase === 'success') && modelOptions.length > 0) {
        const effortValue =
          effectiveInfo !== null && effectiveInfo.selection.reasoningEffort !== undefined
            ? effectiveInfo.selection.reasoningEffort
            : ''
        const efforts = selectedOption === null ? [] : selectedOption.efforts
        picker = h(
          'div',
          { className: 'dsh-po-picker' },
          h(
            'label',
            { className: 'dsh-po-field' },
            h('span', { className: 'dsh-po-field-label' }, t('panel.modelLabel')),
            h(
              'select',
              {
                className: 'dsh-po-select',
                value: selectedOption === null ? '' : selectedOption.key,
                onChange: pickModel,
                'aria-label': t('panel.modelLabel'),
              },
              selectedOption === null ? h('option', { value: '' }, '\u2014') : null,
              modelOptions.map((option) =>
                h(
                  'option',
                  { key: option.key, value: option.key },
                  option.providerName + ' · ' + option.modelName,
                ),
              ),
            ),
          ),
          efforts.length > 0
            ? h(
                'label',
                { className: 'dsh-po-field dsh-po-field-effort' },
                h('span', { className: 'dsh-po-field-label' }, t('panel.effortLabel')),
                h(
                  'select',
                  {
                    className: 'dsh-po-select',
                    value: effortValue,
                    onChange: pickEffort,
                    'aria-label': t('panel.effortLabel'),
                  },
                  h('option', { value: '' }, t('panel.defaultEffort')),
                  efforts.map((effort) =>
                    h(
                      'option',
                      { key: effort.id, value: effort.id },
                      typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id,
                    ),
                  ),
                ),
              )
            : null,
        )
      }

      // The result view groups the next run's settings in a disclosure.
      let settingsBlock = null
      if (open && (phase === 'ready' || phase === 'success') && modelOptions.length > 0) {
        settingsBlock = h(
          'div',
          { className: 'dsh-po-options' },
          h(
            'div',
            { className: 'dsh-po-options-row' },
            h(
              'label',
              { className: 'dsh-po-field' },
              h('span', { className: 'dsh-po-field-label' }, t('options.task')),
              h(
                'select',
                {
                  className: 'dsh-po-select',
                  value: taskType,
                  'aria-label': t('options.task'),
                  onChange: (event) => setTaskType(event.target.value),
                },
                TASK_TYPES.map((value) => h('option', { key: value, value }, t('options.task.' + value))),
              ),
            ),
            h(
              'label',
              { className: 'dsh-po-field dsh-po-field-narrow' },
              h('span', { className: 'dsh-po-field-label' }, t('options.mode')),
              h(
                'select',
                {
                  className: 'dsh-po-select',
                  value: mode,
                  'aria-label': t('options.mode'),
                  onChange: (event) => setMode(event.target.value),
                },
                MODES.map((value) => h('option', { key: value, value }, t('options.mode.' + value))),
              ),
            ),
            h(
              'label',
              { className: 'dsh-po-field dsh-po-field-narrow' },
              h('span', { className: 'dsh-po-field-label' }, t('options.budget')),
              h(
                'select',
                {
                  className: 'dsh-po-select',
                  value: mode === 'polish' ? 'free' : budgetPreset,
                  disabled: mode === 'polish',
                  'aria-label': t('options.budget'),
                  onChange: (event) => setBudgetPreset(event.target.value),
                },
                BUDGET_PRESETS.map((value) => h('option', { key: value, value }, t('options.budget.' + value))),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dsh-po-options-row dsh-po-checks' },
            h(
              'label',
              { className: 'dsh-po-check' },
              h('input', { type: 'checkbox', checked: askFirst, onChange: (event) => setAskFirst(event.target.checked) }),
              h('span', null, t('options.ask')),
            ),
            h(
              'label',
              { className: 'dsh-po-check' },
              h('input', { type: 'checkbox', checked: multiCandidate, onChange: (event) => setMultiCandidate(event.target.checked) }),
              h('span', null, t('options.multi')),
            ),
            h(
              'label',
              { className: 'dsh-po-check', title: library.length === 0 ? t('options.examplesDisabled') : undefined },
              h('input', {
                type: 'checkbox',
                checked: useExamples,
                disabled: libraryPhase !== 'ready' || library.length === 0,
                onChange: (event) => setUseExamples(event.target.checked),
              }),
              h('span', null, t('options.examples')),
            ),
          ),
          h('div', { className: 'dsh-po-context-options' },
            h('div', { className: 'dsh-po-options-row' },
              h('label', { className: 'dsh-po-check' },
                h('input', {
                  type: 'checkbox', checked: understandContext, 'aria-description': t('options.contextHint'),
                  onChange: (event) => setUnderstandContext(event.target.checked),
                }),
                h('span', null, t('options.context')),
              ),
              understandContext ? h('select', {
                className: 'dsh-po-select', value: contextDepth, 'aria-label': t('options.contextDepth'),
                onChange: (event) => setContextDepth(event.target.value),
              }, CONTEXT_DEPTHS.map((value) => h('option', { key: value, value }, t('options.context.' + value)))) : null,
            ),
            h('div', { className: 'dsh-po-context-help' }, t(understandContext ? 'options.contextHint.' + contextDepth : 'options.contextHint')),
          ),
        )
      }
      let body = null
      if (phase === 'reading') {
        body = h('div', { className: 'dsh-po-state' },
          h('span', { className: 'dsh-po-spinner dsh-po-spinner-lg' }),
          h('span', { role: 'status' }, t(contextDepth === 'explore' ? 'context.exploring' : 'context.loading')),
        )
      } else if (phase === 'loading') {
        body = h(
          'div',
          { className: 'dsh-po-state' },
          h('span', { className: 'dsh-po-spinner dsh-po-spinner-lg' }),
          h('span', { role: 'status' }, [meta.noQuestions && t('clarify.none'), t('panel.loading')].filter(Boolean).join(' ')),
        )
      } else if (phase === 'success') {
        const gaps = active !== undefined && active.gaps !== null && typeof active.gaps === 'object' ? active.gaps : {}
        const gapRows = []
        for (const pair of [
          ['added', t('gaps.added')],
          ['changed', t('gaps.changed')],
          ['removed', t('gaps.removed')],
        ]) {
          const list = Array.isArray(gaps[pair[0]]) ? gaps[pair[0]] : []
          if (list.length === 0) continue
          gapRows.push(
            h(
              'div',
              { key: pair[0], className: 'dsh-po-gaprow' },
              h('span', { className: 'dsh-po-gaptag' }, pair[1]),
              h('span', { className: 'dsh-po-gapitems' }, list.join('、')),
            ),
          )
        }
        const budget = meta.budget
        const over = budget !== undefined && edited.length > budget
        body = h(
          'div',
          { className: 'dsh-po-result' },
          meta.count > 1
            ? h(
                'div',
                { className: 'dsh-po-cands', role: 'tablist' },
                candidates.map((item, index) =>
                  h(
                    'button',
                    {
                      key: String(index),
                      type: 'button',
                      role: 'tab',
                      className: 'dsh-po-cand',
                      'aria-selected': index === activeCandidate,
                      disabled: compressing,
                      onClick: () => {
                        setActiveCandidate(index)
                        setSaveNote('')
                      },
                    },
                    t('candidate.' + item.index),
                  ),
                ),
              )
            : null,
          partial ? h('div', { className: 'dsh-po-hint' }, t('candidate.partial', { count: usableCount }),
            h('button', { type: 'button', className: 'dsh-po-mini', disabled: compressing || saving, onClick: retry },
              t('candidate.retry'))) : null,
          meta.noQuestions ? h('div', { className: 'dsh-po-hint', role: 'status' }, t('clarify.none')) : null,
          meta.references !== null
            ? h('div', {
                className: 'dsh-po-hint',
                title: meta.references.map((item) => item.title).join(' · '),
              }, meta.references.length ? t('gaps.used', { count: meta.references.length }) : t('gaps.none'))
            : null,
          gapRows.length > 0 ? h('div', { className: 'dsh-po-gaps' }, gapRows) : null,
          !resultValid ? h('div', { className: 'dsh-po-reference-warning', role: 'status' },
            t(active?.replaceable ? 'context.editedReference' : 'context.invalidResult')) : null,
          h('textarea', {
            className: 'dsh-po-editor',
            value: edited,
            readOnly: compressing || active?.replaceable === false,
            spellCheck: false,
            'aria-label': t('panel.editorLabel'),
            onChange: (event) => {
              const value = event.target.value
              setSaveNote('')
              setCandidates((previous) =>
                previous.map((item, position) => {
                  if (position !== activeCandidate) return item
                  const anchors = (item.anchors && remapAnchors(item.text, value, item.anchors)) ??
                    remapAnchors(item.original, value, item.originalAnchors)
                  return { ...item, text: value, anchors }
                }),
              )
            },
          }),
          h(
            'div',
            { className: 'dsh-po-counts' },
            t('panel.counts', { before: meta.before, after: edited.length }) + ' · ' + t('panel.editHint'),
          ),
          over
            ? h(
                'div',
                { className: 'dsh-po-budget' },
                h('span', null, t('budget.over', { count: edited.length - budget })),
                h(
                  'button',
                  { type: 'button', className: 'dsh-po-mini', disabled: compressing || !resultValid, onClick: compressCurrent },
                  compressing ? t('budget.compressing') : t('budget.compress'),
                ),
              )
            : null,
        )
      } else if (phase === 'ready') {
        let readyText
        if (draftIssue === 'empty') {
          readyText = t('panel.empty')
        } else if (draftText.length > 6000 && modelOptions.length > 0) {
          readyText = t('panel.long')
        } else if (modelOptions.length > 0) {
          readyText = t('panel.readyHint')
        } else if (catalogError !== '') {
          readyText = t('panel.modelError', { error: catalogError })
        } else if (modelState.status === 'ready') {
          readyText = t('panel.modelUnavailable')
        } else {
          readyText = t('panel.modelLoading')
        }
        body = h(
          'div',
          { className: 'dsh-po-state dsh-po-state-ready' },
          h('span', { className: 'dsh-po-notice' }, readyText),
          modelOptions.length > 0 && draftIssue === null
            ? h('span', { className: 'dsh-po-counts' }, t('panel.draftCounts', { count: draftText.length }))
            : null,
        )
      } else if (phase === 'clarify') {
        if (clarifyState === 'loading') {
          body = h(
            'div',
            { className: 'dsh-po-state' },
            h('span', { className: 'dsh-po-spinner dsh-po-spinner-lg' }),
            h('span', null, t('clarify.loading')),
          )
        } else if (clarifyState === 'error') {
          body = h(
            'div',
            { className: 'dsh-po-state dsh-po-state-error' },
            h(
              'div',
              { className: 'dsh-po-error' },
              h('strong', null, t('panel.errorTitle')),
              h('span', null, errorText),
            ),
          )
        } else {
          body = h(
            'div',
            { className: 'dsh-po-clarify' },
            h('p', { className: 'dsh-po-clarify-head' }, t('clarify.heading')),
            h('p', { className: 'dsh-po-clarify-hint' }, t('clarify.hint')),
            clarifyQuestions.map((question, index) =>
              h(
                'label',
                { key: String(index), className: 'dsh-po-question' },
                h('span', { className: 'dsh-po-question-text' }, question),
                h('input', {
                  className: 'dsh-po-input',
                  type: 'text',
                  value: typeof clarifyAnswers[index] === 'string' ? clarifyAnswers[index] : '',
                  maxLength: 1000,
                  placeholder: t('clarify.placeholder'),
                  onChange: (event) => answerClarify(index, event.target.value),
                }),
              ),
            ),
          )
        }
      } else if (phase === 'error') {
        body = h(
          'div',
          { className: 'dsh-po-state dsh-po-state-error' },
          h(
            'div',
            { className: 'dsh-po-error' },
            h('strong', null, t('panel.errorTitle')),
            h('span', null, errorText),
          ),
        )
      } else if (phase === 'notice') {
        body = h('div', { className: 'dsh-po-state' }, h('span', { className: 'dsh-po-notice' }, t('panel.modelUnavailable')))
      }

      let foot = null
      if (compressing) {
        foot = h('div', { className: 'dsh-po-foot' },
          h('button', {
            type: 'button', className: 'dsh-po-ghost',
            onClick: () => {
              cancelRequest()
              setCompressing(false)
            },
          }, t('panel.cancel')),
        )
      } else if (phase === 'loading' || phase === 'reading') {
        foot = h(
          'div',
          { className: 'dsh-po-foot' },
          h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => {
            if (!candidates.length) return close(true)
            cancelRequest()
            setPhase('success')
          } }, t('panel.cancel')),
        )
      } else if (phase === 'success') {
        foot = h(
          'div',
          { className: 'dsh-po-foot dsh-po-foot-split' },
          h(
            'div',
            { className: 'dsh-po-foot-group' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-po-ghost',
                disabled: saving || !resultValid || edited.trim() === '',
                onClick: () => editTitle(edited),
              },
              t('save.action'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-po-ghost',
                disabled: !resultValid || edited.trim() === '',
                onClick: refine,
              },
              t('panel.regenerate'),
            ),
            !partial && active?.replaceable === false ? h('button', {
              type: 'button', className: 'dsh-po-ghost', onClick: retry,
            }, t('panel.retry')) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-po-primary',
              disabled: !resultValid || edited.trim() === '' || (input.phase !== undefined && input.phase !== 'plain'),
              onClick: replace,
            },
            t('panel.replace'),
          ),
        )
      } else if (phase === 'ready') {
        foot = h(
          'div',
          { className: 'dsh-po-foot dsh-po-foot-split' },
          h(
            'div',
            { className: 'dsh-po-foot-group' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-po-ghost',
                disabled: saving || draftIssue !== null,
                onClick: () => editTitle(draftText),
              },
              t('save.action'),
            ),
            modelOptions.length === 0 && catalogError !== ''
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-po-ghost',
                    onClick: () => {
                      resolveLive()
                    },
                  },
                  t('panel.modelRetry'),
                )
              : null,
            h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.close')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-po-primary',
              disabled: effectiveSelection === null || draftIssue !== null,
              onClick: () => begin(draftText, askFirst, input.occurrences),
            },
            t('panel.start'),
          ),
        )
      } else if (phase === 'clarify') {
        if (clarifyState === 'loading') {
          foot = h(
            'div',
            { className: 'dsh-po-foot' },
            h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.cancel')),
          )
        } else if (clarifyState === 'error') {
          foot = h(
            'div',
            { className: 'dsh-po-foot' },
            h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.close')),
              h('button', { type: 'button', className: 'dsh-po-ghost', onClick: skipClarify }, t('clarify.skip')),
              h('button', { type: 'button', className: 'dsh-po-primary', onClick: retryClarify }, t('clarify.retry')),
          )
        } else {
          foot = h(
            'div',
            { className: 'dsh-po-foot dsh-po-foot-split' },
            h('button', { type: 'button', className: 'dsh-po-ghost', onClick: skipClarify }, t('clarify.skip')),
            h('button', { type: 'button', className: 'dsh-po-primary', onClick: submitClarify }, t('clarify.submit')),
          )
        }
      } else if (phase === 'error') {
        foot = h(
          'div',
          { className: 'dsh-po-foot' },
          h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.close')),
          h('button', { type: 'button', className: 'dsh-po-primary', onClick: retry }, t('panel.retry')),
        )
      } else if (phase === 'notice') {
        foot = h(
          'div',
          { className: 'dsh-po-foot' },
          h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.close')),
        )
      }

      // --- Saved prompts tab --------------------------------------------------

      /** One saved prompt row with its inline insert/delete confirmation. */
      const libraryRow = (item) => {
        const text = typeof item.prompt === 'string' ? item.prompt : ''
        const day = formatDay(typeof item.createdAt === 'string' ? item.createdAt : '', locale.getLocale())
        return h(
          'div',
          { key: item.id, className: 'dsh-po-item' },
          h(
            'p',
            { className: 'dsh-po-item-title', title: text },
            typeof item.title === 'string' && item.title !== '' ? item.title : previewText(text),
          ),
          h(
            'div',
            { className: 'dsh-po-item-meta' },
            h('span', null, t('library.chars', { count: text.length })),
            day === '' ? null : h('span', null, day),
          ),
          h('p', { className: 'dsh-po-item-preview' }, previewText(text)),
          pendingDelete === item.id
            ? h(
                'div',
                { className: 'dsh-po-confirm' },
                h('span', { className: 'dsh-po-confirm-text' }, t('library.confirmDelete')),
                h(
                  'div',
                  { className: 'dsh-po-item-actions' },
                  h(
                    'button',
                    { type: 'button', className: 'dsh-po-mini dsh-po-mini-danger', disabled: saving, onClick: () => updateLibrary(LIBRARY_DELETE_PATH, { id: item.id }) },
                    t('library.delete'),
                  ),
                  h('button', { type: 'button', className: 'dsh-po-mini', onClick: () => setPendingDelete('') }, t('library.cancel')),
                ),
              )
            : pendingInsert === item.id
              ? h(
                  'div',
                  { className: 'dsh-po-confirm' },
                  h('span', { className: 'dsh-po-confirm-text' }, t('library.replaceBody')),
                  h(
                    'div',
                    { className: 'dsh-po-item-actions' },
                    h(
                      'button',
                      { type: 'button', className: 'dsh-po-mini dsh-po-mini-primary', onClick: () => insertSaved(item) },
                      t('library.replaceConfirm'),
                    ),
                    h('button', { type: 'button', className: 'dsh-po-mini', onClick: () => setPendingInsert('') }, t('library.replaceCancel')),
                  ),
                )
              : h(
                  'div',
                  { className: 'dsh-po-item-actions' },
                  h(
                    'button',
                    { type: 'button', className: 'dsh-po-mini dsh-po-mini-primary', onClick: () => requestSaved(item) },
                    t('library.insert'),
                  ),
                  h('button', { type: 'button', className: 'dsh-po-mini', onClick: () => refineSaved(item) }, t('library.refine')),
                  h('button', { type: 'button', className: 'dsh-po-mini', disabled: saving, onClick: () => editTitle(text, item) }, t('library.rename')),
                  h('button', { type: 'button', className: 'dsh-po-mini', disabled: saving, onClick: () => setPendingDelete(item.id) }, t('library.delete')),
                ),
        )
      }

      const renderLibraryBody = () => {
        if (libraryPhase === 'loading' && library.length === 0) {
          return h(
            'div',
            { className: 'dsh-po-state' },
            h('span', { className: 'dsh-po-spinner dsh-po-spinner-lg' }),
            h('span', null, t('library.loading')),
          )
        }
        if (libraryPhase === 'error' && library.length === 0) {
          return h(
            'div',
            { className: 'dsh-po-state dsh-po-state-error' },
            h(
              'div',
              { className: 'dsh-po-error' },
              h('strong', null, t('panel.errorTitle')),
              h('span', null, libraryError),
            ),
          )
        }
        if (library.length === 0) {
          return h('div', { className: 'dsh-po-empty' }, t('library.empty'))
        }
        return h(
          'div',
          { className: 'dsh-po-library' },
          libraryPhase === 'error' && libraryError !== ''
            ? h('div', { className: 'dsh-po-error' }, h('span', null, libraryError))
            : null,
          library.map((item) => libraryRow(item)),
        )
      }

      const renderLibraryFoot = () =>
        h(
          'div',
          { className: 'dsh-po-foot dsh-po-foot-split' },
          h('span', { className: 'dsh-po-counts' }, t('library.count', { count: library.length })),
          h(
            'div',
            { className: 'dsh-po-foot-group' },
            libraryPhase === 'error'
              ? h('button', { type: 'button', className: 'dsh-po-ghost', onClick: loadLibrary }, t('panel.retry'))
              : null,
            h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.close')),
          ),
        )

      const tabs = h(
        'div',
        { className: 'dsh-po-tabs', role: 'tablist' },
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-po-tab',
            disabled: saving || busy,
            'aria-selected': view === 'optimize',
            onClick: () => {
              setSaveNote('')
              setTitleEdit(null)
              setView('optimize')
              setPendingInsert('')
              setPendingDelete('')
            },
          },
          t('tab.optimize'),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-po-tab',
            disabled: saving || busy,
            'aria-selected': view === 'library',
            onClick: () => {
              setSaveNote('')
              setTitleEdit(null)
              setView('library')
              setPendingInsert('')
              setPendingDelete('')
              if (libraryPhase === 'idle') loadLibrary()
            },
          },
          t('tab.library'),
          library.length > 0 ? h('span', { className: 'dsh-po-tab-count' }, String(library.length)) : null,
        ),
      )

      let panelBody = view === 'library' ? renderLibraryBody() : body
      let panelFoot = view === 'library' ? renderLibraryFoot() : foot
      if (titleEdit) {
        const submitTitle = () => {
          if (!saving) updateLibrary(LIBRARY_PATH, titleEdit)
        }
        panelBody = h('div', { className: 'dsh-po-title-edit' },
          h('p', { className: 'dsh-po-item-preview' }, previewText(titleEdit.prompt)),
          h('label', null, t('save.title'),
            h('input', {
              type: 'text', className: 'dsh-po-input', value: titleEdit.title, autoFocus: true,
              disabled: saving, maxLength: 60, placeholder: t('save.auto'),
              onChange: (event) => setTitleEdit({ ...titleEdit, title: event.target.value }),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.stopPropagation()
                  submitTitle()
                }
              },
            }),
          ),
          h('div', { className: 'dsh-po-item-actions' },
            h('button', {
              type: 'button', className: 'dsh-po-ghost', disabled: saving,
              onClick: () => {
                setTitleEdit(null)
                setSaveNote('')
              },
            }, t('panel.cancel')),
            h('button', { type: 'button', className: 'dsh-po-primary', disabled: saving, onClick: submitTitle },
              t(saving ? 'save.saving' : 'save.action')),
          ),
        )
        panelFoot = null
      }
      function renderContextReport() {
        if (!contextReport) return null
        const { statuses = [], omitted = 0, expired, failed } = contextReport
        const notice = expired ? 'context.expired' : failed ? 'context.failed' : null
        if (!statuses.length && !omitted) return h('div', { role: 'status', className: 'dsh-po-context-status' },
          t(notice ?? 'context.none'))
        const counts = { read: 0, partial: 0, skipped: omitted }
        for (const { state } of statuses) counts[state]++
        return h('div', { className: 'dsh-po-context-status' },
          notice ? h('div', { role: 'status' }, t(notice)) : null,
          h('details', null,
            h('summary', null, h('span', { role: 'status' }, t('context.summary', counts))),
            h('ul', null, statuses.map(({ kind, label, state, reason }, index) => h('li', { key: index },
              (kind ? t('context.source.' + kind) : label) + ' · ' + t('context.' + state) + (reason ? ' · ' + t('context.reason.' + reason) : ''),
            )), omitted ? h('li', null, t('context.reason.budget') + ' · ' + omitted) : null),
          ),
        )
      }
      const noteLine = saveNote ? h('div', { role: 'status', className: 'dsh-po-save-note' }, saveNote) : null
      let options = null
      if (view === 'optimize' && !titleEdit) {
        if (reviewing && picker && !compressing) {
          options = h('details', { className: 'dsh-po-settings' },
            h('summary', null, t('panel.settings') + ' · ' + modelText),
            picker, settingsBlock,
          )
        } else if (phase === 'ready' && picker) {
          options = h(React.Fragment, null, picker, settingsBlock)
        } else if (modelText) {
          options = h('div', { className: 'dsh-po-using' }, t('panel.using', { model: modelText }))
        }
      }
      const panel =
        open && style !== null
          ? ReactDOM.createPortal(
              h(
                'div',
                {
                  ref: panelRef,
                  className: 'dsh-po-panel',
                  role: 'dialog',
                  'aria-modal': 'false',
                  'aria-label': t('panel.title'),
                  'aria-busy': busy || saving || libraryPhase === 'loading',
                  tabIndex: -1,
                  style,
                },
                h(
                  'div',
                  { className: 'dsh-po-head' },
                  h(
                    'div',
                    { ...handle, className: 'dsh-po-head-main', role: 'group', title: t('panel.move'), 'aria-label': t('panel.move') },
                    h('span', { className: 'dsh-po-grip', 'aria-hidden': true }),
                    h('span', { className: 'dsh-po-title' }, t('panel.title')),
                  ),
                  h(
                    'div',
                    { className: 'dsh-po-controls' },
                    panelControl(t('panel.smaller'), 'M4 10h12', () => resize(-1), smallest),
                    panelControl(t('panel.larger'), 'M4 10h12M10 4v12', () => resize(1), largest),
                    panelControl(t('panel.close'), 'M5 5l10 10M15 5L5 15', () => close(true)),
                  ),
                ),
                tabs,
                h('div', { className: 'dsh-po-scroll' },
                  options,
                  h('div', { className: 'dsh-po-body' }, view === 'optimize' && !titleEdit ? renderContextReport() : null, panelBody),
                  noteLine,
                ),
                panelFoot,
              ),
              document.body,
            )
          : null

      return h(React.Fragment, null, trigger, panel)
    }

    return {
      inject: ['slots', 'locale', 'modelDirectories'],
      apply(ctx) {
        ctx.effect(() => installStyles(), 'dsh-prompt-optimizer: styles')

        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en })
          } catch (error) {
            // A reloaded plugin generation may still own the namespace; the
            // existing dictionaries have the same shape.
            return () => {}
          }
        }, 'dsh-prompt-optimizer: locale')

        const t = ctx.locale.bind(NS)

        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'dsh-prompt-optimizer',
              order: 10,
            },
            (props) =>
              h(PromptOptimizer, {
                ...props,
                t,
                locale: ctx.locale,
                // A plain closure over this generation's context: the lookup
                // runs when the panel needs models, not during the first render,
                // and a miss is reported instead of being cached forever.
                resolveModels: () => {
                  try {
                    const directory = ctx.modelDirectories.directoryFor(props.sessionId)
                    return {
                      store: directory.store,
                      load: () => {
                        try {
                          const pending = directory.load()
                          if (pending !== null && pending !== undefined && typeof pending.catch === 'function') {
                            pending.catch(() => {})
                          }
                        } catch (error) {
                          // Load failures land on the directory store.
                        }
                      },
                    }
                  } catch (error) {
                    return {
                      store: null,
                      error: error instanceof Error && error.message !== '' ? error.message : String(error),
                    }
                  }
                },
              }),
          ),
        )
      },
    }
  },
})
