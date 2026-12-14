// Boot the real DSH slot renderer (dsh-client-ui-renderer) inside jsdom with a
// real Cordis Context, plus a minimal Session scope adapter.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
export const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', { pretendToBeVisual: true, url: 'http://localhost/' })
const w = dom.window
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'Event', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'StorageEvent'])
  if (w[key] !== undefined) Object.defineProperty(globalThis, key, { value: key === 'getComputedStyle' || key.endsWith('AnimationFrame') ? w[key].bind(w) : w[key], configurable: true, writable: true })
globalThis.navigator ??= w.navigator
if (!w.PointerEvent) { w.PointerEvent = class PointerEvent extends w.MouseEvent {}; globalThis.PointerEvent = w.PointerEvent }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
w.matchMedia ??= query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })

export const React = await import('react')
export const { act } = React
const jsxRuntime = await import('react/jsx-runtime')
const reactDom = await import('react-dom')
const reactDomClient = await import('react-dom/client')
export const cordis = await import('@deepseek-ai/cordis')

const zod = await import('zod')
const h = React.createElement

/**
 * Stand-ins for the Web client's primitives, honouring the props the plugin
 * relies on: Menu renders its items (labels, separators, checked state) while
 * open; RiskConfirmation renders the acknowledge checkbox and buttons.
 */
export const primitives = {
  Menu({ open, items, selectedIds = [], onSelect, onClose, anchor }) {
    return h(React.Fragment, null, anchor, open ? h('div', { role: 'menu', 'data-test-menu': '' },
      items.map(item => item.type === 'label' ? h('div', { key: item.id, role: 'presentation', 'data-label': '' }, item.text)
        : item.type === 'separator' ? h('hr', { key: item.id })
          : h('button', { key: item.id, role: 'menuitem', 'data-id': item.id, 'aria-checked': selectedIds.includes(item.id) ? 'true' : 'false', onClick: () => onSelect(item.id) }, item.label)),
      h('button', { 'data-close': '', onClick: onClose }, 'close')) : null)
  },
  RiskConfirmation({ open, title, description, acknowledged, onAcknowledgedChange, onCancel, onConfirm, confirmLabel, cancelLabel }) {
    if (!open) return null
    return h('div', { role: 'dialog', 'data-risk': '' }, h('h2', null, title), h('p', null, description),
      h('input', { type: 'checkbox', checked: acknowledged, onChange: event => onAcknowledgedChange(event.target.checked) }),
      h('button', { 'data-cancel': '', onClick: onCancel }, cancelLabel),
      h('button', { 'data-confirm': '', disabled: !acknowledged, onClick: onConfirm }, confirmLabel))
  },
  IconChevronDownOutlineRegular: () => h('i', { 'data-icon': 'chevron' }),
  PermissionIconReadOnlyRegular: () => h('i', { 'data-icon': 'read-only' }),
  PermissionIconWorkspaceWriteRegular: () => h('i', { 'data-icon': 'workspace-write' }),
  PermissionIconFullAccessRegular: () => h('i', { 'data-icon': 'full' }),
}

const modules = {
  react: React, 'react/jsx-runtime': jsxRuntime, 'react-dom': reactDom, 'react-dom/client': reactDomClient,
  '@deepseek-ai/cordis': cordis, zod,
  '@deepseek-ai/dsh-client-ui-primitives': primitives,
}
const loaded = {}
w.__ModuleLoader__ = { load: ({ id, factory }) => { loaded[id] = factory(name => {
  if (!(name in modules)) throw new Error(`unexpected require ${name} from ${id}`)
  return modules[name]
}) } }
export function loadBrowserModule(path) {
  new w.Function(readFileSync(path, 'utf8'))()
}
loadBrowserModule(require.resolve('@deepseek-ai/dsh-client-ui-slots/client'))
modules['@deepseek-ai/dsh-client-ui-slots/client'] = loaded['@deepseek-ai/dsh-client-ui-slots']
loadBrowserModule(require.resolve('@deepseek-ai/dsh-client-ui-renderer/client'))
export const renderer = loaded['@deepseek-ai/dsh-client-ui-renderer']
export { loaded }
