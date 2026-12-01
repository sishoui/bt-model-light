// 图层参数与 VM 构造（页面与预设预览共用）。
//
// 为什么抽出来：预设预览必须"和页面显示一样"，唯一可靠的做法是**同一份数据、
// 同一套 class**。此前预览自己造了一套简化色带，与页面（灯效磁贴 + 参数圆环 +
// 枚举选项卡 + 渐变色带）根本不是一个东西。这里承载两边的共同底座：
//   - 参数 schema ↔ 表单字段（圆环百分比、枚举选项、色盘 hex）
//   - 阶段/图层 VM（页面编辑态与预览只读态同构）
//   - 时间轴派生（每段起始秒 / 节点环色 / 总时长）
//
// 不依赖 wx：Jest 直接可测（与 configCodec / chartHelpers 同一约束）。

'use strict'

const { EFF, EFFECT_PARAMS, LIMITS } = require('./protocol_gen')
const { effectName, clampInt } = require('./configCodec')
const { rgbToHex } = require('./recentColors')
const charts = require('./chartHelpers')

// ---- 静态表 -----------------------------------------------------------------

// 效果 id → 中文名（ADR-0017 表）。
const EFFECT_LABELS = {
  [EFF.SOLID]: '常亮',
  [EFF.BREATH]: '呼吸',
  [EFF.BLINK]: '闪烁',
  [EFF.MARQUEE]: '跑马灯',
  [EFF.RAINBOW]: '彩虹渐变',
  [EFF.METEOR]: '流星拖尾',
  [EFF.DUAL_GRADIENT]: '双色渐变',
  [EFF.RHYTHM]: '律动跳变',
}

// 效果 id → 磁贴图标类名（纯 CSS 画的方形图标，见 pin-detail.wxss）。
const EFFECT_ICONS = {
  [EFF.SOLID]: 'solid',
  [EFF.BREATH]: 'breath',
  [EFF.BLINK]: 'blink',
  [EFF.MARQUEE]: 'marquee',
  [EFF.RAINBOW]: 'rainbow',
  [EFF.METEOR]: 'meteor',
  [EFF.DUAL_GRADIENT]: 'dual',
  [EFF.RHYTHM]: 'rhythm',
}

// picker 选项：索引即 EFF id 顺序（1..8）。
const EFFECT_OPTIONS = Object.keys(EFF)
  .map((k) => EFF[k])
  .sort((a, b) => a - b)
  .map((id) => ({ id, label: EFFECT_LABELS[id] || `效果 ${id}`, icon: EFFECT_ICONS[id] || 'solid' }))

// 参数名 → 中文标签（圆环下方小字）。
const PARAM_LABELS = {
  color: '颜色',
  color2: '色 2',
  brightness: '亮度',
  speed: '速度',
  direction: '方向',
  period: '周期',
  waveform: '波形',
  on_time: '亮时',
  off_time: '灭时',
  led_count: '灯珠',
  gap: '间隔',
  spread: '扩散',
  tail_length: '尾长',
  decay: '衰减',
  mode: '模式',
  pattern: '节奏',
  step_size: '步长',
}

// 参数名 → 圆环内的图标类名（纯 CSS 伪元素画的极简线条图形，见 pin-detail.wxss）。
// 颜色参数不在此列——它是实心色盘，没有环也放不了图标。
const PARAM_ICONS = {
  brightness: 'sun',
  speed: 'speed',
  direction: 'arrow',
  period: 'clock',
  waveform: 'wave',
  on_time: 'lamp-on',
  off_time: 'lamp-off',
  led_count: 'dots',
  gap: 'gap',
  spread: 'spread',
  tail_length: 'tail',
  decay: 'decay',
  mode: 'toggle',
  pattern: 'rhythm',
  step_size: 'step',
}

// 枚举型参数：不占圆环，渲染成一排选项卡（选项标签 → 值由 min 起算的序号）。
const PARAM_OPTIONS = {
  direction: ['正向', '反向'],
  waveform: ['正弦', '方波'],
  mode: ['渐变', '渐变回卷'],
}

// 摘要参数：这几个是用户最常看的（灯效节奏感与亮度），纵向整行放得下。
const SUMMARY_PARAMS = ['brightness', 'speed', 'spread', 'tail_length']

// 图层槽位：每阶段固定两格，0 = 背景、1 = 动效。槽位是位置语义而不是顺序。
const LAYER_SLOTS = [
  { slot: 0, role: '背景' },
  { slot: 1, role: '动效' },
]

// 阶段默认名：阶段一/二/…（上限 5，超出回退数字）。
const CN_NUMS = ['一', '二', '三', '四', '五']
function stageDefaultName(i) {
  return '阶段' + (CN_NUMS[i] || String(i + 1))
}

function clamp(v, min, max) {
  return clampInt(v, min, max)
}

function effectLabel(effectId) {
  return EFFECT_LABELS[effectId] || `效果 ${effectId}`
}

// ---- 量表换算 ---------------------------------------------------------------
// 比例（0~1）必须用 clampRatio 而不是 clamp——clamp 走 clampInt 会把 0.4 取整成 0，
// 环长与刻度轴会全部塌到两端。

function clampRatio(v) {
  const n = Number(v)
  if (!isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

// 比例（0~1）→ 展示用百分比（1~100）。全页数字统一走这一处。
function percentOfRatio(ratio) {
  return Math.max(1, Math.min(100, 1 + Math.round(clampRatio(ratio) * 99)))
}

// 刻度值 → 拖动位置（0~1）。
function gaugeRatioOf(value, min, max) {
  const span = max - min
  if (!(span > 0)) return 0
  return clampRatio((value - min) / span)
}

// 参数默认值（新建图层 / 切换灯效时）。
function defaultParamValue(p) {
  if (p.type === 'rgb') return [255, 255, 255]
  if (p.name === 'brightness') return 128
  if (p.name === 'speed') return 50
  return p.min
}

// ---- 参数 schema ↔ 表单字段 -------------------------------------------------

// 按 effect 的 EFFECT_PARAMS schema 生成控件描述（供 WXML 渲染）。
// 三类控件：rgb → 实心色盘；枚举 → 选项卡；其余数值 → 细边圆环。
// 环长与环下数值都是 1-100% 的百分比；下发固件的仍是原始值。
function buildParamFields(effectId, params) {
  const spec = EFFECT_PARAMS[effectName(effectId)] || []
  const src = params || {}
  return spec.map((p, fi) => {
    let value
    let hex = null
    if (p.type === 'rgb') {
      const v = Array.isArray(src[p.name]) ? src[p.name] : defaultParamValue(p)
      value = [clamp(v[0], 0, 255), clamp(v[1], 0, 255), clamp(v[2], 0, 255)]
      hex = rgbToHex(value)
    } else {
      const v = src[p.name] === undefined ? defaultParamValue(p) : src[p.name]
      value = clamp(v, p.min, p.max)
    }
    const options = p.type === 'rgb' ? null : PARAM_OPTIONS[p.name] || null
    const isEnum = !!options
    const steps = p.type === 'rgb' ? 0 : p.max - p.min + 1
    const percent = p.type === 'rgb' || isEnum ? null : percentOfRatio(gaugeRatioOf(value, p.min, p.max))
    const optionIndex = isEnum ? clamp(value - p.min, 0, options.length - 1) : 0
    const valueText = p.type === 'rgb' ? '' : isEnum ? options[optionIndex] : `${percent}%`
    return {
      name: p.name,
      label: PARAM_LABELS[p.name] || p.name,
      // 在 layer.fields 里的下标：色盘弹层按它定位目标字段。
      index: fi,
      type: p.type,
      min: p.min,
      max: p.max,
      value,
      hex,
      options,
      optionIndex,
      displayValue: isEnum ? optionIndex : value,
      percent,
      ring: percent,
      icon: p.type === 'rgb' ? '' : PARAM_ICONS[p.name] || 'dot',
      steps,
      valueText,
    }
  })
}

// 把一个数值写进字段并重算派生项（百分比 / 环长 / 展示文本）。
function applyNumberFieldValue(f, value) {
  f.value = clamp(value, f.min, f.max)
  if (f.options) {
    f.optionIndex = clamp(f.value - f.min, 0, f.options.length - 1)
    f.displayValue = f.optionIndex
    f.valueText = f.options[f.optionIndex]
    return f
  }
  f.percent = percentOfRatio(gaugeRatioOf(f.value, f.min, f.max))
  f.ring = f.percent
  f.valueText = `${f.percent}%`
  return f
}

// 表单字段 → params 对象（编码用）：发出去的永远是协议原值，不是百分比。
function fieldsToParams(fields) {
  const out = {}
  for (const f of fields) {
    if (f.type === 'rgb') out[f.name] = [clamp(f.value[0], 0, 255), clamp(f.value[1], 0, 255), clamp(f.value[2], 0, 255)]
    else out[f.name] = clamp(f.value, f.min, f.max)
  }
  return out
}

// 字段 → 卡片摘要：首个 rgb 字段作色块，关键参数拼一行文案（数值同口径 = 百分比）。
function buildLayerCard(fields) {
  const color = fields.find((f) => f.type === 'rgb')
  const parts = []
  for (const name of SUMMARY_PARAMS) {
    const f = fields.find((fd) => fd.name === name && fd.type !== 'rgb' && !fd.options)
    if (f) parts.push(`${f.label} ${f.valueText || f.percent}`)
  }
  return { swatch: color ? color.hex : null, summary: parts.join(' · ') }
}

// fields 保持 schema 原序（编码与测试都按它走），渲染另按控件形态分成两组：
// ringFields（圆环/色盘）+ optionFields（枚举选项卡，整行）。
function splitFields(fields) {
  return {
    ringFields: fields.filter((f) => !f.options),
    optionFields: fields.filter((f) => !!f.options),
  }
}

function layerLid(slot) {
  return `layer-${slot}`
}

// ---- 图层 / 阶段 VM（页面编辑态与预览只读态同构） ---------------------------

// 图层 VM：effectName/effectIcon 供模板直接显示；swatch/summary 供卡片只读展示；
// fields 按 schema 原序，渲染用 splitFields 分组。
function makeLayer(effectId, params, lid, slot) {
  const fields = buildParamFields(effectId, params)
  const card = buildLayerCard(fields)
  const at = slot || 0
  return Object.assign(
    {
      lid: lid || layerLid(at),
      slot: at,
      role: LAYER_SLOTS[at].role,
      empty: false,
      effect: effectId,
      effectName: effectLabel(effectId),
      effectIcon: EFFECT_ICONS[effectId] || 'solid',
      accent: charts.effectColor(effectId),
      fields,
      ...splitFields(fields),
      swatch: card.swatch,
      summary: card.summary,
      gradientCss: charts.layerGradientCss(effectId, fields),
    },
  )
}

// 空槽占位：卡片渲染用（保留在数组里让两格位置固定），不参与下发编码。
function emptyLayer(slot) {
  return {
    lid: layerLid(slot),
    slot,
    role: LAYER_SLOTS[slot].role,
    empty: true,
    effect: null,
    effectName: '',
    effectIcon: '',
    accent: '',
    fields: [],
    ringFields: [],
    optionFields: [],
    swatch: null,
    summary: '',
    gradientCss: null,
  }
}

function emptyLayerSlots() {
  return LAYER_SLOTS.map((s) => emptyLayer(s.slot))
}

function defaultLayer(effectId, slot) {
  return makeLayer(effectId || EFF.SOLID, null, null, slot)
}

function defaultStep(index) {
  // 只启用背景槽（默认常亮），动效槽留空——与旧行为一致（每阶段至少一层）。
  return {
    name: stageDefaultName(index || 0),
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [defaultLayer(EFF.SOLID, 0), emptyLayer(1)],
  }
}

// Storage 灯组 → 只读 VM（预设预览用；不含 gid/sid 等编辑身份）。
// 图层按槽位落格：优先读存储里的 slot，旧配置（无 slot）按数组序推断，缺槽补空占位。
function groupToPreviewVM(g) {
  return {
    name: (g && g.name) || '灯组',
    ledStart: g && g.ledStart,
    ledEnd: g && g.ledEnd,
    steps: ((g && g.steps) || []).map((s, i) => {
      const slots = emptyLayerSlots()
      ;((s && s.layers) || []).forEach((l, li) => {
        if (!l || !l.effect) return
        const slot = l.slot === 0 || l.slot === 1 ? l.slot : li
        if (!slots[slot] || !slots[slot].empty) return
        slots[slot] = makeLayer(l.effect, l.params, null, slot)
      })
      return {
        name: (s && s.name) || stageDefaultName(i),
        duration: (s && s.duration) || 1,
        transition: s && s.transition,
        loopMode: s && s.loopMode,
        layers: slots,
      }
    }),
  }
}

// 竖向时间轴左轴的派生数据：每段起始时刻 = 前序 duration 累加（含本段时长），
// 节点环色取该段首个图层灯效的主题色（空阶段给空串，由 CSS 兜底灰环）。
function buildStepAxis(steps) {
  let acc = 0
  const axis = (steps || []).map((step) => {
    const layers = (step && step.layers) || []
    const first = layers.find((l) => l && !l.empty && l.effect)
    const item = {
      startAt: Math.round(acc * 10) / 10,
      color: first ? charts.effectColor(first.effect) : '',
      allEmpty: !first,
    }
    acc += Math.max(0.1, Number(step && step.duration) || 1)
    return item
  })
  return { axis, total: Math.round(acc * 10) / 10 }
}

module.exports = {
  EFFECT_LABELS,
  EFFECT_ICONS,
  EFFECT_OPTIONS,
  PARAM_LABELS,
  PARAM_ICONS,
  PARAM_OPTIONS,
  SUMMARY_PARAMS,
  LAYER_SLOTS,
  LIMITS,
  stageDefaultName,
  clamp,
  clampRatio,
  percentOfRatio,
  gaugeRatioOf,
  defaultParamValue,
  effectLabel,
  buildParamFields,
  applyNumberFieldValue,
  fieldsToParams,
  buildLayerCard,
  splitFields,
  layerLid,
  makeLayer,
  emptyLayer,
  emptyLayerSlots,
  defaultLayer,
  defaultStep,
  groupToPreviewVM,
  buildStepAxis,
}
