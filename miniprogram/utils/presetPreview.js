// 预设预览（ADR-0038 §11）：把预设载荷走成**页面同一套 VM**，再交给模板渲染。
//
// 两种消费方式：
//   1. `presetSummary()` → 列表行的摘要（`3 阶段 · 共 12s`）；
//   2. `presetTree()` → 展开后的多级折叠树（预设面板与广场页都用它）。
// `previewPreset()` 是这两者的共同底座（VM），本身也直接可读。
//
// 预览面板（preset-sheet）用第 2 种：折叠面板里只列缩进文字，见 §11 的 2026-12-01 修订。
// 无论哪种，数据都来自 utils/layerVM（页面用的同一份 makeLayer / groupToPreviewVM /
// buildStepAxis），所以"文字说的"和"页面显示的"是同一份事实。
//
// 输出形状：
//   { kind, groups:[{ name, ledStart, ledEnd, steps:[VM], axis, total }], pins, caption, legend }
// 全部字段名与页面 data 同构，模板几乎可以照抄。
//
// 无 wx 依赖：Jest 直接可用。

'use strict'

const { groupToPreviewVM, buildStepAxis, emptyLayer, LAYER_SLOTS } = require('./layerVM')
const { LIMITS } = require('./protocol_gen')

const SCOPE_LABELS = {
  device: '整机',
  pin: '引脚',
  group: '灯组',
  step: '阶段',
  effect: '灯效',
}

function scopeLabel(scope) {
  return SCOPE_LABELS[scope] || scope || ''
}

// ---- 单级 → 灯组列表（四级的共同形态） --------------------------------------
//
// 页面里"引脚"就是一组灯组卡片 + 时间轴，"灯组"是其中一张卡。预览沿用这个层级：
// 引脚级 = 多个灯组；灯组级 = 一个灯组；阶段级 = 一个只有单段的灯组；
// 灯效级 = 一个只有单段单层的灯组。这样五级画面语言完全统一。

function _groupVM(g) {
  const vm = groupToPreviewVM(g)
  const { axis, total } = buildStepAxis(vm.steps)
  return {
    name: vm.name,
    ledStart: vm.ledStart,
    ledEnd: vm.ledEnd,
    // 与页面的灯组卡同文案（255 哨兵 = 未选灯珠）。
    rangeLabel: vm.ledStart === 0xff || vm.ledEnd === 0xff ? '未选' : `灯珠 ${vm.ledStart}-${vm.ledEnd}`,
    steps: vm.steps,
    axis,
    total,
  }
}

// 阶段载荷 → 单段灯组（预览里也走"灯组卡 + 时间轴"这套语言）。
function _stepOnly(steps, name) {
  const vm = groupToPreviewVM({ name: name || '', ledStart: 0, ledEnd: 0, steps })
  const { axis, total } = buildStepAxis(vm.steps)
  return {
    name: vm.name,
    ledStart: vm.ledStart,
    ledEnd: vm.ledEnd,
    rangeLabel: '',
    steps: vm.steps,
    axis,
    total,
  }
}

// 统一入口：按 scope 把载荷铺成 1..N 个"灯组预览"。
function previewPreset(scope, payload) {
  const p = payload || {}
  switch (scope) {
    case 'device': {
      const pins = (Array.isArray(p.pins) ? p.pins : []).map((entry) => ({
        pin: entry && entry.pin,
        power: entry ? entry.power !== false : true,
        groups: ((entry && entry.groups) || []).map(_groupVM),
      }))
      return {
        kind: 'device',
        pins,
        brightness: p.brightness,
        caption: `${pins.length} 引脚 · ${pins.reduce((n, x) => n + x.groups.length, 0)} 灯组`,
        legend: p.brightness !== undefined ? `亮度 ${p.brightness}` : '',
      }
    }
    case 'pin': {
      const groups = (Array.isArray(p.groups) ? p.groups : []).map(_groupVM)
      return {
        kind: 'pin',
        power: p.power !== false,
        groups,
        caption: `${groups.length} 灯组 · ${groups.reduce((n, g) => n + g.steps.length, 0)} 阶段`,
        legend: p.power === false ? '灯带已关' : '',
      }
    }
    case 'group': {
      const g = _groupVM(p)
      return { kind: 'group', groups: [g], caption: `${g.steps.length} 阶段 · 共 ${g.total}s`, legend: '' }
    }
    case 'step': {
      const g = _stepOnly([p], '')
      return { kind: 'step', groups: [g], caption: `${g.total}s · ${g.steps[0].layers.filter((l) => !l.empty).length} 图层`, legend: '' }
    }
    case 'effect': {
      // 单层单段：直接给它一个常亮阶段装着，页面语言不变（磁贴 + 圆环照常显示）。
      const g = _stepOnly([{ duration: 1, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: p.effect, params: p.params }] }], '')
      return { kind: 'effect', groups: [g], caption: g.steps[0].layers[0].effectName || '', legend: '' }
    }
    default:
      return { kind: 'unknown', groups: [], caption: '', legend: '' }
  }
}

// 列表行摘要（比完整预览便宜，列表几十条时不铺全图）。
function presetSummary(scope, payload) {
  const p = payload || {}
  switch (scope) {
    case 'device': {
      const pins = Array.isArray(p.pins) ? p.pins : []
      const groups = pins.reduce((n, e) => n + (Array.isArray(e.groups) ? e.groups.length : 0), 0)
      return `${pins.length} 引脚 · ${groups} 灯组`
    }
    case 'pin': {
      const groups = Array.isArray(p.groups) ? p.groups : []
      const steps = groups.reduce((n, g) => n + (Array.isArray(g.steps) ? g.steps.length : 0), 0)
      return `${groups.length} 灯组 · ${steps} 阶段`
    }
    case 'group': {
      const steps = Array.isArray(p.steps) ? p.steps : []
      const total = steps.reduce((n, s) => n + (Number(s.duration) || 0), 0)
      return `${steps.length} 阶段 · 共 ${Math.round(total * 10) / 10}s`
    }
    case 'step': {
      const layers = (Array.isArray(p.layers) ? p.layers : []).filter((l) => l && l.effect).length
      return `${Number(p.duration) || 0}s · ${layers} 图层`
    }
    case 'effect': {
      const vm = previewPreset('effect', p)
      const layer = vm.groups[0] && vm.groups[0].steps[0].layers[0]
      return (layer && layer.effectName) || '单个灯效'
    }
    default:
      return ''
  }
}

// ---- 多级折叠树（预设面板与广场页共用） ------------------------------------
//
// 展开一条预设后，内部再按数据模型的层级逐级折叠：引脚 → 灯组 → 阶段 → 图层。
// 不是一串缩进文字（那样只有一级折叠，长预设要一次看完 30 行）——每一级都能
// 单独开合，用户能"先看有哪几个灯组，再只展开关心的那个"。
//
// 节点形状（模板直接按它渲染，缩进靠 level）：
//   { id, level, text, muted, open, children }
//   - id   同一棵树内唯一，用于展开态定位（路径式：'p0'/'p0g1'/'p0g1s2'）
//   - open 由展开态集合决定，不是节点自身的状态（展开态存在页面/组件的 data 里）
//   - 叶子（图层）没有 children
//
// 层级随 scope 变化（与数据模型同构）：
//   整机  引脚 0 → 灯组 1 → 阶段 2 → 图层 3
//   引脚  灯组 0 → 阶段 1 → 图层 2
//   灯组  阶段 0 → 图层 1
//   阶段  阶段 0 → 图层 1（阶段预设只有一段）
//   灯效  图层 0（只列已配置的槽位）

function _fieldText(f) {
  if (!f) return ''
  // 颜色给 hex；枚举给选项名；数值给协议原值（文字里"亮度 128"比"亮度 50%"可读）。
  if (f.type === 'rgb') return `${f.label} ${f.hex}`
  if (f.options) return `${f.label} ${f.valueText}`
  return `${f.label} ${f.value}`
}

function _layerText(layer) {
  const params = ((layer && layer.fields) || []).map(_fieldText).filter(Boolean)
  return `${layer.role} ${layer.effectName}` + (params.length ? ` · ${params.join(' · ')}` : '')
}

// 一个节点：有 children 才是可折叠的（图层是叶子）。
function node(id, level, text, children, muted) {
  const kids = children || []
  return { id, level, text, muted: !!muted, open: false, children: kids, foldable: kids.length > 0 }
}

function _layerNodes(layers, level, prefix) {
  const out = []
  ;(layers || []).forEach((l, li) => {
    if (!l) return
    if (l.empty) out.push(node(`${prefix}l${li}`, level, `${l.role} 为空`, null, true))
    else out.push(node(`${prefix}l${li}`, level, _layerText(l)))
  })
  return out
}

function _stepNodes(steps, level, prefix) {
  return (steps || []).map((s, si) =>
    node(
      `${prefix}s${si}`,
      level,
      `${s.name} · ${s.duration}s`,
      _layerNodes(s.layers, level + 1, `${prefix}s${si}`)
    )
  )
}

function _groupNodes(groups, level, prefix) {
  return (groups || []).map((g, gi) => {
    const range = g.rangeLabel ? ` · ${g.rangeLabel}` : ''
    return node(
      `${prefix}g${gi}`,
      level,
      `${g.name}${range} · 共 ${g.total}s`,
      _stepNodes(g.steps, level + 1, `${prefix}g${gi}`)
    )
  })
}

// 预设载荷 → 多级折叠树。
function presetTree(scope, payload) {
  const pv = previewPreset(scope, payload)
  if (pv.kind === 'device') {
    return (pv.pins || []).map((pin, pi) => {
      const kids = pin.groups.length
        ? _groupNodes(pin.groups, 1, `p${pi}`)
        : [node(`p${pi}empty`, 1, '未配置灯组', null, true)]
      return node(`p${pi}`, 0, `引脚 ${pin.pin + 1} · ${pin.power ? '开' : '关'}`, kids)
    })
  }
  if (pv.kind === 'pin') {
    if (!pv.groups.length) return [node('empty', 0, '没有灯组', null, true)]
    return _groupNodes(pv.groups, 0, '')
  }
  if (pv.kind === 'group' || pv.kind === 'step') {
    return _stepNodes(pv.groups[0] ? pv.groups[0].steps : [], 0, '')
  }
  if (pv.kind === 'effect') {
    // 灯效预设只有一层：空槽不列（"动效 为空"对一条灯效预设是无意义的噪音）。
    const layers = (pv.groups[0] ? pv.groups[0].steps[0].layers : []).filter((l) => l && !l.empty)
    return _layerNodes(layers, 0, '')
  }
  return []
}

// 把展开态（节点 id 的集合）叠加到树上，得到模板可直接用的 open 标记。
// 每次数据变化都重算一遍而不是就地改节点：树是从 payload 派生的，节点不该有状态。
function applyOpen(tree, openIds) {
  const set = openIds || {}
  const walk = (nodes) =>
    (nodes || []).map((n) => {
      const open = !!set[n.id]
      return Object.assign({}, n, { open, children: n.foldable ? walk(n.children) : [] })
    })
  return walk(tree)
}

// 默认展开哪些节点：只开第一层，其余收起——一进来不该是"全摊开"或"全收起"。
function defaultOpenIds(tree) {
  const ids = {}
  for (const n of tree || []) if (n.foldable) ids[n.id] = true
  return ids
}

// 展平成模板要渲染的可见行：只有祖先都展开的节点才出现。
// 为什么展平而不是让模板递归：WXML 的 template 不能自引用，嵌套 wx:for 到 4 层
// 既难读也写死了层数；展平后模板只有一个 wx:for，层数由数据决定。
// 每行：{ id, level, text, muted, foldable, open }。
function flatRows(tree, openIds) {
  const out = []
  const walk = (nodes) => {
    for (const n of nodes || []) {
      out.push({ id: n.id, level: n.level, text: n.text, muted: n.muted, foldable: n.foldable, open: !!n.open })
      if (n.foldable && n.open) walk(n.children)
    }
  }
  walk(applyOpen(tree, openIds))
  return out
}

// 点一行：可折叠就开合，叶子（图层）不响应。返回下一份展开态（新对象，便于 setData）。
function toggleOpenIds(openIds, nodeId) {
  const next = Object.assign({}, openIds || {})
  if (next[nodeId]) delete next[nodeId]
  else next[nodeId] = true
  return next
}

module.exports = {
  SCOPE_LABELS,
  scopeLabel,
  previewPreset,
  presetSummary,
  presetTree,
  applyOpen,
  defaultOpenIds,
  flatRows,
  toggleOpenIds,
  // 导出给模板前的空槽判断（与页面同一份 LAYER_SLOTS）。
  LAYER_SLOTS,
  LIMITS,
}
