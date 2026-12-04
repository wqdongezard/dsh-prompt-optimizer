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

    /** Matches the host-side limit so both halves refuse the same drafts. */
    const MAX_PROMPT_CHARS = 8000

    /** Route below the page root, served by the host half. */
    const OPTIMIZE_PATH = 'dsh-prompt-optimizer/api/optimize'

    /** Library routes: the saved prompts live on the host, not in this tab. */
    const LIBRARY_PATH = 'dsh-prompt-optimizer/api/library'
    const LIBRARY_DELETE_PATH = 'dsh-prompt-optimizer/api/library/delete'

    /** Clarification route and the option space the panel exposes. */
    const CLARIFY_PATH = 'dsh-prompt-optimizer/api/clarify'
    const MAX_CANDIDATES = 3
    const TASK_TYPES = ['general', 'writing', 'coding', 'analysis', 'agent']
    const MODES = ['complete', 'polish']
    const BUDGET_PRESETS = ['free', 'standard', 'tight']

    /** Height budget for the popover; it never covers the whole viewport. */
    const PANEL_WIDTH = 460

    /** Locale dictionaries; `ctx.locale` registers these and resolves the active one. */
    const DICT = {
      zh: {
        'button.label': '提示词优化',
        'button.busy': '优化中',
        'button.title': '打开提示词优化面板，用当前模型改写草稿',
        'button.aria': '打开提示词优化面板',
        'panel.title': '提示词优化',
        'panel.using': '使用 {model}',
        'panel.modelLabel': '模型',
        'panel.effortLabel': '强度',
        'panel.start': '开始优化',
        'panel.pickModelHint': '选择本次优化使用的模型，不会改动右侧选择。',
        'panel.readyHint': '确认草稿后点“开始优化”；需要时先选择模型与强度。',
        'panel.draftCounts': '当前草稿 {count} 字',
        'panel.modelError': '无法读取模型列表：{error}',
        'panel.modelRetry': '重新读取',
        'panel.noChoice': '请选择一个模型后开始优化。',
        'panel.defaultEffort': '默认',
        'panel.loading': '正在优化提示词…',
        'panel.empty': '输入框为空。请先填写需要优化的提示词。',
        'panel.tooLong': '提示词超过 {max} 字上限，请精简后再试。',
        'panel.noModel': '尚未选择模型。请先在右侧选择模型后再试。',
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
        'options.examplesDisabled': '提示词库为空，先保存几条再用',
        'clarify.heading': '这几个问题的答案会改变改写结果',
        'clarify.hint': '回答会直接写进提示词；留空表示跳过该问题。',
        'clarify.placeholder': '用一句话回答',
        'clarify.submit': '按回答改写',
        'clarify.skip': '跳过，直接改写',
        'clarify.loading': '正在整理关键问题…',
        'clarify.failed': '提问失败：{error}',
        'clarify.retry': '重新提问',
        'candidate.tab': '候选 {index}',
        'candidate.partial': '只生成出 {count} 个候选，其余已超时。',
        'gaps.added': '补充',
        'gaps.changed': '调整',
        'gaps.removed': '删除',
        'gaps.used': '参考了 {count} 条已保存提示词',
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
        'save.duplicate': '这条提示词已经保存过了。',
      },
      en: {
        'button.label': 'Optimize prompt',
        'button.busy': 'Optimizing',
        'button.title': 'Open the prompt optimization panel to rewrite the draft',
        'button.aria': 'Open the prompt optimization panel',
        'panel.title': 'Prompt optimization',
        'panel.using': 'Using {model}',
        'panel.modelLabel': 'Model',
        'panel.effortLabel': 'Effort',
        'panel.start': 'Optimize',
        'panel.pickModelHint': 'Pick the model for this run. The selection on the right stays unchanged.',
        'panel.readyHint': 'Review the draft, then start. Pick the model and effort first if needed.',
        'panel.draftCounts': '{count} characters in the draft',
        'panel.modelError': 'Cannot read the model list: {error}',
        'panel.modelRetry': 'Reload models',
        'panel.noChoice': 'Pick a model to start.',
        'panel.defaultEffort': 'Default',
        'panel.loading': 'Optimizing the prompt…',
        'panel.empty': 'The composer is empty. Write a draft first.',
        'panel.tooLong': 'The draft exceeds {max} characters. Shorten it and retry.',
        'panel.noModel': 'No model is selected yet. Choose one on the right first.',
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
        'options.examplesDisabled': 'The library is empty; save a prompt first',
        'clarify.heading': 'These answers change the rewrite',
        'clarify.hint': 'Answers are written into the prompt. Leave one blank to skip it.',
        'clarify.placeholder': 'One-line answer',
        'clarify.submit': 'Rewrite with answers',
        'clarify.skip': 'Skip and rewrite',
        'clarify.loading': 'Finding the questions that matter…',
        'clarify.failed': 'Cannot ask: {error}',
        'clarify.retry': 'Ask again',
        'candidate.tab': 'Option {index}',
        'candidate.partial': 'Only {count} candidates came back; the rest timed out.',
        'gaps.added': 'Added',
        'gaps.changed': 'Changed',
        'gaps.removed': 'Removed',
        'gaps.used': 'Used {count} saved prompts as reference',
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
        'save.duplicate': 'This prompt is already saved.',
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
.dsh-po-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:13px 14px 3px 16px}
.dsh-po-head-main{display:flex;align-items:center;gap:7px;min-width:0}
.dsh-po-head-icon{display:grid;place-items:center;color:var(--dsw-alias-brand-primary,#4c7dfa);flex:none}
.dsh-po-title{font-size:14px;font-weight:600;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-po-close{display:grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;flex:none}
.dsh-po-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-close:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-using{padding:1px 16px 8px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-po-picker{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 16px 10px}
.dsh-po-field{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 160px}
.dsh-po-field-effort{flex:0 1 118px}
.dsh-po-field-label{color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px;flex:none;white-space:nowrap}
.dsh-po-select{box-sizing:border-box;min-width:0;max-width:100%;height:28px;padding:0 6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));color:var(--dsw-alias-label-primary,#111);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-select:hover{border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.2))}
.dsh-po-select:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-select:disabled{opacity:.55;cursor:default}
.dsh-po-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:2px 16px 4px;color:var(--dsw-alias-label-primary,#111)}
.dsh-po-state{display:flex;align-items:center;justify-content:center;gap:8px;min-height:96px;padding:16px 4px;color:var(--dsw-alias-label-secondary,#5f6368);text-align:center}
.dsh-po-state-error{align-items:flex-start;justify-content:flex-start;min-height:0;text-align:left;padding:6px 0 10px}
.dsh-po-notice{color:var(--dsw-alias-label-secondary,#5f6368)}
.dsh-po-state-ready{flex-direction:column;align-items:flex-start;justify-content:flex-start;text-align:left;min-height:0;padding:8px 0 12px;gap:3px}
.dsh-po-result{display:flex;flex-direction:column;gap:6px}
.dsh-po-editor{box-sizing:border-box;display:block;width:100%;min-height:132px;max-height:40vh;resize:none;overflow-y:auto;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));color:inherit;font-family:inherit;font-size:13px;line-height:21px;border:1px solid transparent;border-radius:10px;padding:10px 12px;outline:none}
.dsh-po-editor:focus{border-color:var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-editor::selection{background:var(--dsw-alias-state-business-primary,#4c7dfa);color:#fff}
.dsh-po-counts{color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12px;line-height:18px}
.dsh-po-error{display:flex;flex-direction:column;gap:4px;align-items:flex-start;background:var(--dsw-alias-interactive-bg-hover-danger,rgba(214,54,54,.08));color:var(--dsw-alias-state-error-primary,#c03434);border-radius:10px;padding:9px 11px;width:100%;box-sizing:border-box}
.dsh-po-error strong{font-weight:600}
.dsh-po-error span{overflow-wrap:anywhere}
.dsh-po-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 16px 14px}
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
.dsh-po-tabs{display:flex;align-items:center;gap:2px;padding:0 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}
.dsh-po-tab{position:relative;box-sizing:border-box;height:30px;padding:0 9px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);font-family:inherit;font-size:12px;font-weight:500;line-height:18px;cursor:pointer;border-radius:0}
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
.dsh-po-options{display:flex;flex-direction:column;gap:6px;padding:2px 16px 10px}
.dsh-po-options-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-po-field-narrow{flex:0 1 96px}
.dsh-po-checks{gap:12px}
.dsh-po-check{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary,#5f6368);font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-check input{margin:0;accent-color:var(--dsw-alias-brand-primary,#4c7dfa);cursor:pointer}
.dsh-po-check input:disabled{cursor:default}
.dsh-po-cands{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:2px 0 4px}
.dsh-po-cand{box-sizing:border-box;height:24px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-po-cand:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111)}
.dsh-po-cand[aria-selected=true]{border-color:transparent;background:var(--dsw-alias-button-info-fill,#4c7dfa);color:#fff}
.dsh-po-cand:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4c7dfa))}
.dsh-po-cand:disabled{opacity:.55;cursor:default}
.dsh-po-gaps{display:flex;flex-direction:column;gap:3px;padding:2px 0 6px}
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
     * @param {{ method?: string, body?: unknown }} [options] - request options.
     * @returns {Promise<object>} the parsed response body.
     */
    async function hostRequest(path, options) {
      const init = { method: options !== undefined && options.method !== undefined ? options.method : 'GET' }
      if (options !== undefined && options.body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(options.body)
      }
      const response = await fetch(hostUrl(path), init)
      let data = null
      try {
        data = await response.json()
      } catch (error) {
        data = null
      }
      if (!response.ok) {
        const message =
          data !== null && typeof data.error === 'string' && data.error !== ''
            ? data.error
            : 'HTTP ' + response.status
        throw new Error(message)
      }
      return data === null ? {} : data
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
      const flat = text.replace(/\s+/gu, ' ').trim()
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

    /**
     * Character-bigram Jaccard similarity. Cheap, language-agnostic, and good
     * enough to pick two writing references out of a few hundred prompts.
     * @param {string} left - first text.
     * @param {string} right - second text.
     * @returns {number} similarity in [0, 1].
     */
    function similarity(left, right) {
      const grams = (text) => {
        const flat = text.replace(/\s+/gu, '')
        const set = new Set()
        for (let index = 0; index + 1 < flat.length; index += 1) set.add(flat.slice(index, index + 2))
        return set
      }
      const a = grams(left)
      const b = grams(right)
      if (a.size === 0 || b.size === 0) return 0
      let shared = 0
      for (const gram of a) if (b.has(gram)) shared += 1
      return shared / (a.size + b.size - shared)
    }

    /**
     * Pick the saved prompts that read most like the current draft.
     * @param {string} draft - composer draft or edited result.
     * @param {ReadonlyArray<{ title?: string, prompt?: string }>} library - saved entries.
     * @param {number} limit - how many to return.
     * @returns {Array<{ title: string, prompt: string }>} references, most similar first.
     */
    function pickReferences(draft, library, limit) {
      const scored = []
      for (const item of library) {
        const text = typeof item.prompt === 'string' ? item.prompt : ''
        if (text.trim() === '' || text.trim() === draft.trim()) continue
        const score = similarity(draft, text)
        if (score < 0.12) continue
        scored.push({ score, title: typeof item.title === 'string' ? item.title : '', prompt: text })
      }
      scored.sort((a, b) => b.score - a.score)
      return scored.slice(0, limit).map((item) => ({ title: item.title, prompt: item.prompt }))
    }

    /**
     * Turn a length preset into a character budget for the rewrite.
     * @param {string} preset - free | standard | tight.
     * @param {number} draftLength - current draft length.
     * @returns {number | undefined} budget in characters, or undefined for free.
     */
    function budgetFor(preset, draftLength) {
      if (preset === 'tight') return Math.min(MAX_PROMPT_CHARS, Math.max(240, Math.round(draftLength * 1.2)))
      if (preset === 'standard') return Math.min(MAX_PROMPT_CHARS, Math.max(400, Math.round(draftLength * 2.4)))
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

    /**
     * Close glyph for the panel header.
     * @param {number} size - square size in pixels.
     * @returns {React.ReactElement} icon element.
     */
    function iconClose(size) {
      return h(
        'svg',
        {
          className: 'dsh-po-icon',
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M6 6l12 12M18 6L6 18' }),
      )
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
     * Translate one pre-flight notice kind.
     * @param {(key: string, params?: object) => string} t - namespace translator.
     * @param {string} kind - empty | tooLong | modelLoading | modelUnavailable | noModel.
     * @returns {string} user-facing explanation.
     */
    function noticeText(t, kind) {
      switch (kind) {
        case 'empty':
          return t('panel.empty')
        case 'tooLong':
          return t('panel.tooLong', { max: MAX_PROMPT_CHARS })
        case 'modelLoading':
          return t('panel.modelLoading')
        case 'modelUnavailable':
          return t('panel.modelUnavailable')
        default:
          return t('panel.noModel')
      }
    }

    /**
     * Composer button and optimization panel.
     * @param {object} props - slot standard props plus model resolver, translator, and locale.
     * @returns {React.ReactElement} the trigger and the optional portal.
     */
    function PromptOptimizer(props) {
      const t = props.t
      const locale = props.locale
      const triggerRef = useRef(null)
      const panelRef = useRef(null)
      const editorRef = useRef(null)
      const focusedRef = useRef(false)
      const abortRef = useRef(null)
      const seqRef = useRef(0)
      const lastPromptRef = useRef('')
      const resolveRef = useRef(props.resolveModels)
      resolveRef.current = props.resolveModels

      const [modelStore, setModelStore] = useState(null)
      const [resolveError, setResolveError] = useState('')
      const [choice, setChoice] = useState(null)
      const modelState = useModelState(modelStore)
      const draft = props.useInput((snapshot) => snapshot.draft)
      const inputActions = props.inputActions

      const [open, setOpen] = useState(false)
      const [phase, setPhase] = useState('idle')
      const [notice, setNotice] = useState(null)
      const [edited, setEdited] = useState('')
      const [errorText, setErrorText] = useState('')
      const [meta, setMeta] = useState(null)
      const [placement, setPlacement] = useState(null)

      // Saved prompts: `view` selects the tab, `library` is the last list the
      // host returned, and the two pending ids drive the inline confirms.
      const [view, setView] = useState('optimize')
      const [library, setLibrary] = useState([])
      const [libraryPhase, setLibraryPhase] = useState('idle')
      const [libraryError, setLibraryError] = useState('')
      const [saveState, setSaveState] = useState('idle')
      const [saveNote, setSaveNote] = useState('')
      const [pendingInsert, setPendingInsert] = useState('')
      const [pendingDelete, setPendingDelete] = useState('')
      const librarySeqRef = useRef(0)
      const saveTimerRef = useRef(null)

      // Rewrite options. They only affect the next request; nothing here is
      // persisted, so a fresh panel starts from the same defaults.
      const [taskType, setTaskType] = useState('general')
      const [mode, setMode] = useState('complete')
      const [budgetPreset, setBudgetPreset] = useState('standard')
      const [askFirst, setAskFirst] = useState(false)
      const [multiCandidate, setMultiCandidate] = useState(false)
      const [useExamples, setUseExamples] = useState(false)

      // Candidates are the single source of truth for the result text; the
      // editor edits the active one and writes back on every keystroke.
      const [candidates, setCandidates] = useState([])
      const [activeCandidate, setActiveCandidate] = useState(0)
      const activeRef = useRef(0)
      activeRef.current = activeCandidate
      const [partial, setPartial] = useState(false)
      const [compressing, setCompressing] = useState(false)

      // Clarification round: questions, per-question answers, and its state.
      const [clarifyState, setClarifyState] = useState('ready')
      const [clarifyQuestions, setClarifyQuestions] = useState([])
      const [clarifyAnswers, setClarifyAnswers] = useState([])
      const [clarifyError, setClarifyError] = useState('')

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

      const place = useCallback(() => {
        const trigger = triggerRef.current
        if (trigger === null) return
        const rect = trigger.getBoundingClientRect()
        const viewportWidth = window.innerWidth
        const width = Math.min(PANEL_WIDTH, Math.max(280, viewportWidth - 24))
        const left = Math.min(Math.max(12, rect.right - width), Math.max(12, viewportWidth - width - 12))
        const bottom = Math.max(12, window.innerHeight - rect.top + 8)
        const maxHeight = Math.max(220, Math.min(520, rect.top - 24))
        setPlacement({ left, bottom, width, maxHeight })
      }, [])

      const close = useCallback((restoreFocus) => {
        seqRef.current += 1
        if (abortRef.current !== null) {
          abortRef.current.abort()
          abortRef.current = null
        }
        setOpen(false)
        setPhase('idle')
        setNotice(null)
        setEdited('')
        setErrorText('')
        setMeta(null)
        setChoice(null)
        setView('optimize')
        setPendingInsert('')
        setPendingDelete('')
        setSaveState('idle')
        setSaveNote('')
        setCandidates([])
        setActiveCandidate(0)
        setPartial(false)
        setCompressing(false)
        setClarifyQuestions([])
        setClarifyAnswers([])
        setClarifyError('')
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        if (restoreFocus) {
          queueMicrotask(() => {
            const trigger = triggerRef.current
            if (trigger !== null) trigger.focus()
          })
        }
      }, [])

      // Abort any in-flight request when the slot unmounts.
      useEffect(
        () => () => {
          seqRef.current += 1
          if (abortRef.current !== null) abortRef.current.abort()
          if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
        },
        [],
      )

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

      useEffect(() => {
        resolveLive()
      }, [resolveLive])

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

      const runOptimize = useCallback(
        (prompt, selection, modelName, effortName, settings) => {
          const options = settings === undefined ? {} : settings
          const seq = seqRef.current + 1
          seqRef.current = seq
          lastPromptRef.current = prompt
          if (abortRef.current !== null) abortRef.current.abort()
          const controller = new AbortController()
          abortRef.current = controller

          setOpen(true)
          setPhase('loading')
          setNotice(null)
          setEdited('')
          setErrorText('')
          setCandidates([])
          setActiveCandidate(0)
          setPartial(false)
          setMeta({ modelName, effortName, before: prompt.length })
          place()

          const body = {
            prompt,
            provider: selection.provider,
            model: selection.model,
            taskType: options.taskType === undefined ? taskType : options.taskType,
            mode: options.mode === undefined ? mode : options.mode,
            candidates: options.candidates === undefined ? 1 : options.candidates,
          }
          if (selection.reasoningEffort !== undefined) body.effort = selection.reasoningEffort
          if (options.budget !== undefined) body.budget = options.budget
          if (Array.isArray(options.references) && options.references.length > 0) body.examples = options.references
          if (Array.isArray(options.clarifications) && options.clarifications.length > 0) {
            body.clarifications = options.clarifications
          }

          fetch(hostUrl(OPTIMIZE_PATH), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
          })
            .then(async (response) => {
              let data = null
              try {
                data = await response.json()
              } catch (error) {
                data = null
              }
              if (seq !== seqRef.current) return
              if (response.ok && data !== null && data.ok === true) {
                const items = []
                const list = Array.isArray(data.candidates) ? data.candidates : []
                for (const entry of list) {
                  if (entry === null || typeof entry !== 'object') continue
                  const text = typeof entry.prompt === 'string' ? entry.prompt : ''
                  if (text.trim() === '') continue
                  const gaps = entry.gaps !== null && typeof entry.gaps === 'object' ? entry.gaps : {}
                  items.push({ text, gaps })
                }
                if (items.length === 0) throw new Error(t('panel.unknownError'))
                setCandidates(items)
                setActiveCandidate(0)
                setEdited(items[0].text)
                setPartial(data.partial === true)
                setPhase('success')
                return
              }
              const message =
                data !== null && typeof data.error === 'string' && data.error !== ''
                  ? data.error
                  : 'HTTP ' + response.status
              throw new Error(message)
            })
            .catch((error) => {
              if (seq !== seqRef.current) return
              if (controller.signal.aborted) return
              const fallback = t('panel.unknownError')
              const text =
                error instanceof TypeError
                  ? t('panel.networkError')
                  : error instanceof Error && error.message !== ''
                    ? error.message
                    : fallback
              setErrorText(text)
              setPhase('error')
            })
        },
        [place, t, taskType, mode],
      )

      const openNotice = useCallback(
        (kind) => {
          setOpen(true)
          setPhase('notice')
          setNotice(kind)
          setEdited('')
          setErrorText('')
          setMeta(null)
          place()
        },
        [place],
      )

      // No session model available: show the picker instead of a dead end.
      const openReady = useCallback(() => {
        setOpen(true)
        setPhase('ready')
        setNotice(null)
        setEdited('')
        setErrorText('')
        setMeta(null)
        place()
      }, [place])

      // One pre-flight gate for the first click, retry, and "refine again".
      // `allowDefault` is only used by the panel's own start button: without a
      // session model the panel must ask first, but once the user confirms, the
      // first catalog row is a valid default.
      const begin = useCallback(
        (prompt, allowDefault, extra) => {
          if (typeof prompt !== 'string' || prompt.trim() === '') {
            openNotice('empty')
            return
          }
          if (prompt.length > MAX_PROMPT_CHARS) {
            openNotice('tooLong')
            return
          }
          const live = resolveLive()
          const liveOptions = flattenModels(live.state.groups)
          let info = describeSelection(live.state, choice === null ? undefined : choice)
          if (info === null && allowDefault === true && liveOptions.length > 0) {
            info = describeSelection(live.state, selectionFromOption(liveOptions[0]))
          }
          if (info === null) {
            openReady()
            return
          }
          if (live.state.routable === false && choice === null && live.state.current !== null) {
            openNotice('modelUnavailable')
            return
          }
          // References come from the local library copy, so picking them costs
          // nothing and stays available offline.
          const references = useExamples ? pickReferences(prompt, library, 2) : []
          runOptimize(prompt, info.selection, info.modelName, info.effortName, {
            taskType,
            mode,
            budget: budgetFor(budgetPreset, prompt.length),
            candidates: multiCandidate ? MAX_CANDIDATES : 1,
            references,
            clarifications: extra !== undefined && Array.isArray(extra.clarifications) ? extra.clarifications : [],
          })
        },
        [choice, resolveLive, openNotice, openReady, runOptimize, taskType, mode, budgetPreset, multiCandidate, useExamples, library],
      )

      /**
       * Ask the clarifying questions for one draft and hold them in the panel.
       * @param {string} prompt - draft to clarify.
       */
      const startClarify = useCallback(
        (prompt) => {
          if (typeof prompt !== 'string' || prompt.trim() === '') {
            openNotice('empty')
            return
          }
          if (prompt.length > MAX_PROMPT_CHARS) {
            openNotice('tooLong')
            return
          }
          const live = resolveLive()
          const liveOptions = flattenModels(live.state.groups)
          let info = describeSelection(live.state, choice === null ? undefined : choice)
          if (info === null && liveOptions.length > 0) {
            info = describeSelection(live.state, selectionFromOption(liveOptions[0]))
          }
          if (info === null) {
            openReady()
            return
          }
          const seq = seqRef.current + 1
          seqRef.current = seq
          lastPromptRef.current = prompt
          setOpen(true)
          setPhase('clarify')
          setClarifyState('loading')
          setClarifyQuestions([])
          setClarifyAnswers([])
          setClarifyError('')
          setMeta({ modelName: info.modelName, effortName: info.effortName, before: prompt.length })
          place()

          const body = { prompt, provider: info.selection.provider, model: info.selection.model, taskType }
          if (info.selection.reasoningEffort !== undefined) body.effort = info.selection.reasoningEffort
          hostRequest(CLARIFY_PATH, { method: 'POST', body })
            .then((data) => {
              if (seq !== seqRef.current) return
              const questions = Array.isArray(data.questions)
                ? data.questions.filter((question) => typeof question === 'string' && question.trim() !== '')
                : []
              if (questions.length === 0) throw new Error(t('panel.unknownError'))
              setClarifyQuestions(questions)
              setClarifyAnswers(questions.map(() => ''))
              setClarifyState('ready')
            })
            .catch((error) => {
              if (seq !== seqRef.current) return
              setClarifyError(describeError(error, t))
              setClarifyState('error')
            })
        },
        [choice, resolveLive, openNotice, openReady, place, taskType, t],
      )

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
          begin(lastPromptRef.current, false, { clarifications: answers })
        },
        [begin, clarifyAnswers, clarifyQuestions],
      )

      const skipClarify = useCallback(() => {
        begin(lastPromptRef.current, false, { clarifications: [] })
      }, [begin])

      const retryClarify = useCallback(() => {
        startClarify(lastPromptRef.current)
      }, [startClarify])

      const draftText = typeof draft === 'string' ? draft : ''
      const draftIssue =
        draftText.trim() === ''
          ? 'empty'
          : draftText.length > MAX_PROMPT_CHARS
            ? 'tooLong'
            : null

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
          begin(typeof item.prompt === 'string' ? item.prompt : '', false)
        },
        [begin],
      )

      const deleteSaved = useCallback(
        (item) => {
          setPendingDelete('')
          setPendingInsert('')
          hostRequest(LIBRARY_DELETE_PATH, { method: 'POST', body: { id: item.id } })
            .then((data) => {
              if (Array.isArray(data.items)) setLibrary(data.items)
              setLibraryPhase('ready')
              setLibraryError('')
            })
            .catch((error) => {
              setLibraryError(libraryErrorText(error, t))
              setLibraryPhase('error')
            })
        },
        [t],
      )

      // Saving is title-free on purpose: the host derives a title from the
      // first meaningful line, which keeps the action a single click.
      const save = useCallback(
        (text) => {
          const content = typeof text === 'string' ? text.trim() : ''
          if (content === '' || saveState === 'saving') return
          setSaveState('saving')
          setSaveNote('')
          hostRequest(LIBRARY_PATH, { method: 'POST', body: { prompt: content } })
            .then((data) => {
              if (Array.isArray(data.items)) {
                setLibrary(data.items)
                setLibraryPhase('ready')
                setLibraryError('')
              }
              setSaveState('done')
              if (data.duplicate === true) setSaveNote(t('save.duplicate'))
              if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
              saveTimerRef.current = window.setTimeout(() => {
                saveTimerRef.current = null
                setSaveState('idle')
                setSaveNote('')
              }, 1800)
            })
            .catch((error) => {
              setSaveState('idle')
              setSaveNote(t('save.failed', { error: libraryErrorText(error, t) }))
            })
        },
        [saveState, t],
      )

      const retry = useCallback(() => {
        begin(lastPromptRef.current === '' ? draftText : lastPromptRef.current, false)
      }, [begin, draftText])

      // Iterate on what the user is looking at: the edited result becomes the
      // input of the next pass, so hand tweaks are not thrown away.
      const refine = useCallback(() => {
        begin(edited, false)
      }, [begin, edited])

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
        if (phase !== 'success') return
        if (edited.trim() === '') return
        inputActions.setDraft(edited)
        close(true)
      }, [phase, edited, inputActions, close])

      /** Switch the visible candidate; edits already live in the array. */
      const selectCandidate = useCallback(
        (index) => {
          if (index === activeCandidate) return
          const target = candidates[index]
          if (target === undefined) return
          setActiveCandidate(index)
          setEdited(target.text)
        },
        [activeCandidate, candidates],
      )

      // The only post-processing step: shrink an over-budget candidate without
      // adding requirements, so the result stays comparable to the draft.
      const compressCurrent = useCallback(() => {
        const text = edited.trim()
        if (text === '' || compressing) return
        const live = resolveLive()
        const info = describeSelection(live.state, choice === null ? undefined : choice)
        if (info === null) return
        const base = meta === null ? text.length : Math.max(text.length, meta.before)
        const target = budgetFor(budgetPreset, base)
        if (target === undefined) return
        setCompressing(true)
        setSaveNote('')
        const targetIndex = activeCandidate
        const body = {
          prompt: text,
          provider: info.selection.provider,
          model: info.selection.model,
          mode: 'compress',
          budget: target,
          candidates: 1,
        }
        if (info.selection.reasoningEffort !== undefined) body.effort = info.selection.reasoningEffort
        hostRequest(OPTIMIZE_PATH, { method: 'POST', body })
          .then((data) => {
            const list = Array.isArray(data.candidates) ? data.candidates : []
            const first = list.length > 0 && typeof list[0].prompt === 'string' ? list[0].prompt.trim() : ''
            if (first === '') throw new Error(t('panel.unknownError'))
            setCandidates((previous) => previous.map((item, position) => (position === targetIndex ? { ...item, text: first } : item)))
            // Only refresh the editor when the user is still looking at the
            // candidate this compression was started for.
            if (activeRef.current === targetIndex) setEdited(first)
          })
          .catch((error) => {
            setSaveNote(t('save.failed', { error: describeError(error, t) }))
          })
          .finally(() => setCompressing(false))
      }, [edited, compressing, resolveLive, choice, budgetPreset, meta, activeCandidate, t])

      // Anchor, outside-dismiss, Escape handling, and layout tracking while open.
      useEffect(() => {
        if (!open) return undefined
        place()
        const onPointerDown = (event) => {
          const target = event.target
          if (panelRef.current !== null && panelRef.current.contains(target)) return
          if (triggerRef.current !== null && triggerRef.current.contains(target)) return
          close(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          close(true)
        }
        const onLayout = (event) => {
          // Scrolling or resizing inside the panel must not move the panel.
          if (panelRef.current !== null && event.target instanceof Node && panelRef.current.contains(event.target)) return
          place()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('resize', onLayout)
        window.addEventListener('scroll', onLayout, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('resize', onLayout)
          window.removeEventListener('scroll', onLayout, true)
        }
      }, [open, place, close])

      // Grow the editor with its text, capped so the panel keeps room for the
      // actions; the panel body scrolls once the cap is reached.
      useEffect(() => {
        if (phase !== 'success') return
        const editor = editorRef.current
        if (editor === null) return
        editor.style.height = 'auto'
        const cap = Math.round(window.innerHeight * 0.4)
        editor.style.height = Math.min(editor.scrollHeight, cap) + 'px'
      }, [edited, phase])

      useEffect(() => {
        if (!open) {
          focusedRef.current = false
          return
        }
        if (panelRef.current === null || focusedRef.current) return
        focusedRef.current = true
        // An empty or oversized draft needs editing in the composer, so the
        // panel leaves focus there instead of pulling it into the dialog.
        if (draftIssue !== null) return
        panelRef.current.focus()
      }, [open, placement, draftIssue])

      const busy = phase === 'loading' && open
      const saveLabel =
        saveState === 'saving' ? t('save.saving') : saveState === 'done' ? t('save.done') : t('save.action')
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

      // Options apply to the next request only; they stay visible on the result
      // view so a second pass can be tuned without reopening the panel.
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
                  value: budgetPreset,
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
                disabled: library.length === 0,
                onChange: (event) => setUseExamples(event.target.checked),
              }),
              h('span', null, t('options.examples')),
            ),
          ),
        )
      }
      let body = null
      if (phase === 'loading') {
        body = h(
          'div',
          { className: 'dsh-po-state' },
          h('span', { className: 'dsh-po-spinner dsh-po-spinner-lg' }),
          h('span', null, t('panel.loading')),
        )
      } else if (phase === 'success') {
        const active = candidates[activeCandidate]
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
        const budget = budgetFor(budgetPreset, meta === null ? edited.length : meta.before)
        const over = budget !== undefined && edited.length > budget
        body = h(
          'div',
          { className: 'dsh-po-result' },
          candidates.length > 1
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
                      onClick: () => selectCandidate(index),
                    },
                    t('candidate.tab', { index: index + 1 }),
                  ),
                ),
              )
            : null,
          partial ? h('div', { className: 'dsh-po-hint' }, t('candidate.partial', { count: candidates.length })) : null,
          gapRows.length > 0 ? h('div', { className: 'dsh-po-gaps' }, gapRows) : null,
          h('textarea', {
            ref: editorRef,
            className: 'dsh-po-editor',
            value: edited,
            maxLength: MAX_PROMPT_CHARS,
            spellCheck: false,
            'aria-label': t('panel.editorLabel'),
            onChange: (event) => {
              const value = event.target.value
              setEdited(value)
              setCandidates((previous) =>
                previous.map((item, position) => (position === activeCandidate ? { ...item, text: value } : item)),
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
                  { type: 'button', className: 'dsh-po-mini', disabled: compressing, onClick: compressCurrent },
                  compressing ? t('budget.compressing') : t('budget.compress'),
                ),
              )
            : null,
        )
      } else if (phase === 'ready') {
        let readyText
        if (draftIssue === 'empty') {
          readyText = t('panel.empty')
        } else if (draftIssue === 'tooLong') {
          readyText = t('panel.tooLong', { max: MAX_PROMPT_CHARS })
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
              h('span', null, clarifyError),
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
        body = h('div', { className: 'dsh-po-state' }, h('span', { className: 'dsh-po-notice' }, noticeText(t, notice)))
      }

      let foot = null
      if (phase === 'loading') {
        foot = h(
          'div',
          { className: 'dsh-po-foot' },
          h('button', { type: 'button', className: 'dsh-po-ghost', onClick: () => close(true) }, t('panel.cancel')),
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
                disabled: saveState === 'saving' || edited.trim() === '',
                onClick: () => save(edited),
              },
              saveLabel,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-po-ghost',
                disabled: edited.trim() === '',
                onClick: refine,
              },
              t('panel.regenerate'),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-po-primary',
              disabled: edited.trim() === '',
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
                disabled: saveState === 'saving' || draftIssue !== null,
                onClick: () => save(draftText),
              },
              saveLabel,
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
              onClick: () => (askFirst ? startClarify(draftText) : begin(draftText, true, { clarifications: [] })),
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
                    { type: 'button', className: 'dsh-po-mini dsh-po-mini-danger', onClick: () => deleteSaved(item) },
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
                  h('button', { type: 'button', className: 'dsh-po-mini', onClick: () => setPendingDelete(item.id) }, t('library.delete')),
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
            'aria-selected': view === 'optimize',
            onClick: () => {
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
            'aria-selected': view === 'library',
            onClick: () => {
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

      const panelBody = view === 'library' ? renderLibraryBody() : body
      const panelFoot = view === 'library' ? renderLibraryFoot() : foot
      const noteLine = saveNote !== '' ? h('div', { className: 'dsh-po-save-note' }, saveNote) : null
      const panel =
        open && placement !== null
          ? ReactDOM.createPortal(
              h(
                'div',
                {
                  ref: panelRef,
                  className: 'dsh-po-panel',
                  role: 'dialog',
                  'aria-modal': 'false',
                  'aria-label': t('panel.title'),
                  'aria-busy': phase === 'loading' || libraryPhase === 'loading',
                  tabIndex: -1,
                  style: {
                    position: 'fixed',
                    zIndex: 1100,
                    left: placement.left,
                    bottom: placement.bottom,
                    width: placement.width,
                    maxHeight: placement.maxHeight,
                  },
                },
                h(
                  'div',
                  { className: 'dsh-po-head' },
                  h(
                    'div',
                    { className: 'dsh-po-head-main' },
                    h('span', { className: 'dsh-po-head-icon' }, iconSparkle(15)),
                    h('span', { className: 'dsh-po-title' }, t('panel.title')),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-po-close',
                      title: t('panel.close'),
                      'aria-label': t('panel.close'),
                      onClick: () => close(true),
                    },
                    iconClose(14),
                  ),
                ),
                tabs,
                view === 'optimize' && modelText !== null
                  ? h('div', { className: 'dsh-po-using' }, t('panel.using', { model: modelText }))
                  : null,
                view === 'optimize' ? picker : null,
                view === 'optimize' ? settingsBlock : null,
                h('div', { className: 'dsh-po-body' }, panelBody),
                noteLine,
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
