// 引脚配置详情页（ADR-0027 / #27 / T7）。
//
// 结构：顶部（图片/名称/开关）+ 灯组平铺卡片（5 张，点卡直接切组；「配置」改名称/灯珠范围）
// + 竖向时间轴（左轴圆点管时长，右侧每段一张卡片）。阶段卡片里图层纵向排列，
// 每个可调数字参数是一个细边圆环控件：环长与环下数值都按量程显示成 1-100%，
// 点一下在该图层卡片内展开一行数字轴，拖动实时改值（环同步走），松手才下发；
// 枚举参数不占圆环，直接给一排选项卡，点一下即换档。
// 列表顺序即播放顺序：长按阶段卡片 2s 后拖动排序（其余卡片缩小让位），松手重排。
// 修改即推送：任何有效改动落盘 Storage 后经 autoSync 防抖下发固件（WRITE_CONFIG + APPLY），无保存按钮。
// 引脚固定 8 个（硬件不可增删），本页无删除引脚入口。
//
// 编辑态用页面 data（ADR-0023），与已保存态分离。离开拦截仅在同步在途
// （防抖窗口 <500ms）时提示；同步状态经 autoSync.subscribe 驱动顶部状态条。
// 灯效参数 schema 直接消费 protocol_gen 的 EFFECT_PARAMS（与固件 ADR-0018 同源），
// 切换灯效即按 schema 重建参数表单。Storage 真相源经 configCodec 编码下发固件。

const { getDeviceConfig, saveDeviceConfig, getDevicePower, getDeviceBrightness, saveDeviceBrightness } = require('../../utils/deviceStore')
const {
  encodeConfigBlob,
  validateConfig,
  effectName,
  clampInt,
  extractPreset,
  applyPreset,
  validatePresetPayload,
  describeClamped,
  CONFIG_VERSION,
  PIN_TYPE,
} = require('../../utils/configCodec')
const {
  validateModuleConfig,
  encodeModuleConfig,
  decodeModuleConfig,
  MODULE_CHANNEL_MAX,
  MODULE_STEP_MAX,
} = require('../../utils/moduleCodec')
const moduleStore = require('../../utils/moduleStore')
const moduleConfigClient = require('../../utils/moduleConfigClient')
const { isModuleUnsupported } = require('../../utils/moduleConfigClient')
const {
  MODULE_KIND,
  SERVO_ANGLE_MIN,
  SERVO_ANGLE_MAX_OPTIONS,
  SERVO_STEP_MAX,
  normalizeServoConfig,
  validateServoConfig,
  normalizeModuleSlot,
} = require('../../utils/servoModule')
const presetStore = require('../../utils/presetStore')
const { getRecentColors, pushRecentColor, rgbToHex, hexToRgb, hsvToRgb, rgbToHsv } = require('../../utils/recentColors')
const { EFF, EFFECT_PARAMS, LIMITS, LED_EFF, LED_EFFECT_PARAMS } = require('../../utils/protocol_gen')
const autoSync = require('../../utils/autoSync')
const charts = require('../../utils/chartHelpers')

// ---- 图层参数与 VM：全部来自 utils/layerVM（页面与预设预览共用同一套） ----
// 为什么抽出去：预设预览必须"和页面显示一样"，唯一可靠的做法是同一份数据、
// 同一套 class。这里只留页面独有的编辑身份（gid/sid/uid）与交互态。

const {
  EFFECT_LABELS,
  EFFECT_ICONS,
  EFFECT_OPTIONS,
  PARAM_OPTIONS,
  LAYER_SLOTS,
  stageDefaultName,
  clamp,
  clampRatio,
  percentOfRatio,
  gaugeRatioOf,
  buildParamFields,
  buildLayerCard,
  applyNumberFieldValue,
  fieldsToParams,
  splitFields,
  layerLid,
  makeLayer,
  emptyLayer,
  emptyLayerSlots,
  defaultLayer,
} = require('../../utils/layerVM')

// 共享层的 defaultStep 不带页面编辑身份（sid）——页面版在下方包装它。
const { defaultStep: defaultStepShared } = require('../../utils/layerVM')

// 刻度轴：拖动位置按"格"量化，避免 u8 参数拖出小数。
function gaugeValueAt(ratio, min, max, steps) {
  const n = Math.max(1, steps || 1)
  if (n === 1) return min
  const idx = Math.round(clampRatio(ratio) * (n - 1))
  const span = max - min
  const stride = span / (n - 1)
  return clamp(Math.round(min + idx * stride), min, max)
}

// 模块参数的读数：*_ms 是毫秒（"1200ms" 比 "45%" 更能判断快慢），其余给百分比。
// buildModuleFields 与刻度轴共用这一处，圆环下的文字与轴里的读数不会漂。
function moduleParamReadout(name, value, min, max) {
  if (/_ms$/.test(String(name))) return `${value}ms`
  return `${percentOfRatio(gaugeRatioOf(value, min, max))}%`
}

// 淡入读数：0 = 硬切（直接写"关"），其余按 10ms 单位换算成毫秒。
function moduleFadeReadout(fade) {
  return fade === 0 ? '关' : `${fade * 10}ms`
}

// 图层 VM 的卡片摘要重算（字段改动后调用）：色板摘要 + 渐变色带 + 分组字段。
// Object.assign 保留 slot/lid/role 等位置元数据（ADR-0033）。
function refreshLayerCard(layer) {
  const fields = layer.fields || []
  const base = Object.assign({}, layer, buildLayerCard(fields), splitFields(fields))
  base.gradientCss = charts.layerGradientCss(base.effect, base.fields || [])
  return base
}

// ---- 默认模型 + VM 转换（页面编辑身份） --------------------------------------
// 图层/阶段的**结构**来自 utils/layerVM；页面只额外持有编辑身份：
//   gid = 灯组身份、sid = 阶段身份（wx:key 与拖拽定位都用它）。
// 预设预览不需要这些，所以它们不属于共享层。

let _uidSeq = 1
function uid() {
  return _uidSeq++
}

// 阶段（页面版）：共享层的 defaultStep 不带 sid，这里补上。
function defaultStep(index) {
  return Object.assign({ sid: uid() }, defaultStepShared(index))
}

function defaultGroup(name) {
  // 默认空态：ledStart == ledEnd == 255 哨兵（未选灯珠）。镜像 firmware config.cpp。
  return { gid: uid(), name: name || '灯组 1', ledStart: 0xff, ledEnd: 0xff, steps: [defaultStep(0)] }
}

// ---- 模块线 VM（ADR-0039 / #47） --------------------------------------------
// 模块链路的配置模型与灯带**不同构**：步骤（时长/淡入/循环）是全通道共享的
// 一条时间轴，每个步骤里才按通道各带一份效果与参数（module-frame-spec §4.1）。
// 所以这里把"灯组"映射到通道：灯组 N = 通道 N；时间轴只有一条，切换灯组只是
// 换"每个步骤当前显示哪一路效果"。不套灯带的图层/圆环 VM——灯带是
// 步骤 → 图层，模块是 步骤 → 通道，硬复用会让两套修改互相牵扯。
//
// 模块级效果（CHASE/NAV）本期不在编辑器出现：一步里整块接管与"每个灯组各自
// 编排"是互斥的两套交互，先只做后者。载入旧配置时把 moduleEffect 清空，
// 编码因此恒发 module_effect_id = 0（codec 与固件仍认识该字段，以后可恢复）。

// 通道作用域的 6 个 LED 效果（effects-led.csv 0x20–0x25）。顺序即选择面板顺序。
const MODULE_EFFECTS = ['SOLID', 'BLINK', 'FADE', 'BREATH', 'STROBE', 'CANDLE']
const MODULE_EFFECT_LABELS = {
  SOLID: '常亮',
  BLINK: '闪烁',
  FADE: '渐变',
  BREATH: '呼吸',
  STROBE: '频闪',
  CANDLE: '烛光',
}
const MODULE_EFFECT_ICONS = {
  SOLID: 'solid',
  BLINK: 'blink',
  FADE: 'fade',
  BREATH: 'breath',
  STROBE: 'strobe',
  CANDLE: 'candle',
}
// 效果主题色（时间轴节点环 / 灯效方块用），与灯带那套效果色互不复用。
const MODULE_EFFECT_COLORS = {
  SOLID: '#0088FF',
  BLINK: '#FF9F0A',
  FADE: '#64D2FF',
  BREATH: '#AF52DE',
  STROBE: '#FF453A',
  CANDLE: '#FFD60A',
}
const MODULE_EFFECT_OFF_COLOR = '#8E8E93'

// 灯效选择面板：第一项是"熄灭"（effect = null，通道本步不亮）。
const MODULE_EFFECT_OPTIONS = [{ value: null, label: '熄灭', icon: 'off' }].concat(
  MODULE_EFFECTS.map((name) => ({
    value: name,
    label: MODULE_EFFECT_LABELS[name],
    icon: MODULE_EFFECT_ICONS[name],
  }))
)

// LED 效果参数的中文名与圆环图标（param 名 → 标签/图标类名）。
const MODULE_PARAM_LABELS = {
  level: '亮度',
  on_ms: '亮时',
  off_ms: '灭时',
  fade_ms: '渐变',
  min_level: '最暗',
  max_level: '最亮',
  period_ms: '周期',
  waveform: '波形',
  count: '次数',
  base_level: '底亮',
  depth: '抖动',
  speed: '速度',
}
const MODULE_PARAM_ICONS = {
  level: 'sun',
  on_ms: 'lamp-on',
  off_ms: 'lamp-off',
  fade_ms: 'wave',
  min_level: 'sun',
  max_level: 'sun',
  period_ms: 'clock',
  waveform: 'wave',
  count: 'dots',
  base_level: 'sun',
  depth: 'decay',
  speed: 'speed',
}
// 枚举参数：整行选项卡（值 = min + 序号）。waveform 见 module-frame-spec §7。
const MODULE_PARAM_OPTIONS = {
  waveform: ['正弦', '三角'],
}
// 新建灯效时的参数默认值：亮类别默认给一个看得见的值，其余取 schema 下限。
const MODULE_PARAM_DEFAULTS = {
  level: 200,
  base_level: 160,
  min_level: 0,
  max_level: 255,
  depth: 60,
  speed: 40,
  count: 3,
}

// 通道数上限 / 步数上限（与 module_protocol_gen.h、codec 同源）。
// 通道数下拉的 range 直接用中文标签（picker 显示的就是它），长度即上限。
const MODULE_CHANNEL_OPTIONS = ['1 路', '2 路', '3 路', '4 路'].slice(0, MODULE_CHANNEL_MAX)

function moduleEffectLabel(name) {
  return MODULE_EFFECT_LABELS[name] || '熄灭'
}

// 新的灯组（通道）名：取"下一个没被占用的序号"，删中间一组再添加不会撞名。
function nextModuleGroupName(names) {
  const used = new Set(names || [])
  for (let i = 1; i <= MODULE_CHANNEL_MAX; i++) {
    const name = `灯组 ${i}`
    if (!used.has(name)) return name
  }
  return `灯组 ${(names || []).length + 1}`
}

// 按 LED 效果 schema 生成一组默认参数。
function defaultModuleEffectParams(name) {
  const spec = LED_EFFECT_PARAMS[name]
  if (!spec) return {}
  const params = {}
  for (const p of spec.params) {
    const d = MODULE_PARAM_DEFAULTS[p.name]
    params[p.name] = clampInt(d === undefined ? p.min : d, p.min, p.max)
  }
  return params
}

// 通道效果参数 → 渲染字段（圆环百分比 / 枚举选项 / 读数字符串）。
// 与灯带的 buildParamFields 同构但不共用：模块参数里 *_ms 是毫秒，直接读
// "1200ms" 比"45%"有用；灯带那套的清一色百分比会让人没法判断闪烁快慢。
function buildModuleFields(effectName, params) {
  const spec = LED_EFFECT_PARAMS[effectName]
  const src = params || {}
  return (spec ? spec.params : []).map((p) => {
    const value = clampInt(src[p.name] === undefined ? p.min : src[p.name], p.min, p.max)
    const options = MODULE_PARAM_OPTIONS[p.name] || null
    const optionIndex = options ? clampInt(value - p.min, 0, options.length - 1) : 0
    const percent = percentOfRatio(gaugeRatioOf(value, p.min, p.max))
    const valueText = options ? options[optionIndex] : moduleParamReadout(p.name, value, p.min, p.max)
    return {
      name: p.name,
      label: MODULE_PARAM_LABELS[p.name] || p.name,
      icon: MODULE_PARAM_ICONS[p.name] || 'dot',
      type: p.type,
      min: p.min,
      max: p.max,
      value,
      options,
      optionIndex,
      ring: percent,
      steps: p.max - p.min + 1,
      valueText,
    }
  })
}

// 一步的渲染 VM（只展开**当前灯组**那一路通道，其余通道留在 moduleConfig 里）。
function moduleStepVM(mc, si, groupIndex) {
  const step = mc.steps[si]
  const ch = (step && step.channels && step.channels[groupIndex]) || { effect: null, params: {} }
  const effect = ch.effect && MODULE_EFFECT_LABELS[ch.effect] ? ch.effect : null
  const fields = effect ? buildModuleFields(effect, ch.params) : []
  const fade = clampInt(step.fade, 0, 255)
  const loopMode = clampInt(step.loopMode === undefined ? 1 : step.loopMode, 0, 2)
  return {
    sid: `mstep-${si}`,
    duration: clampInt(step.duration, LIMITS.stepDurationMin, LIMITS.stepDurationMax),
    fade,
    fadeText: fade === 0 ? '关' : `${fade * 10}ms`,
    fadeRing: percentOfRatio(gaugeRatioOf(fade, 0, 255)),
    loopMode,
    effect,
    effectName: effect ? MODULE_EFFECT_LABELS[effect] : '熄灭',
    effectIcon: effect ? MODULE_EFFECT_ICONS[effect] : 'off',
    accent: effect ? MODULE_EFFECT_COLORS[effect] : MODULE_EFFECT_OFF_COLOR,
    fields,
    ringFields: fields.filter((f) => !f.options),
    optionFields: fields.filter((f) => !!f.options),
    empty: !effect,
  }
}

// 灯组（= 通道）VM：名字存在 moduleConfig.channelNames（codec 不读，忽略未知键）。
function moduleGroupsVM(mc) {
  const count = (mc && mc.channelCount) || 1
  const names = (mc && mc.channelNames) || []
  return Array.from({ length: count }, (_, i) => ({
    gid: `mch-${i}`,
    channel: i + 1,
    name: names[i] || `灯组 ${i + 1}`,
  }))
}

// 共享时间轴的左轴派生：每段起始秒 + 总时长。
function moduleAxisVM(mc) {
  let acc = 0
  const axis = ((mc && mc.steps) || []).map((s) => {
    const item = { startAt: Math.round(acc * 10) / 10 }
    acc += Math.max(0.1, Number(s.duration) || 1)
    return item
  })
  return { axis, total: Math.round(acc * 10) / 10 }
}

// ---- 舵机模块 VM（ADR-0040） -------------------------------------------------
// 与 LED 模块共用"一条共享时间轴 + 每步一个数值"的骨架，但每步里只有一个量：
// 目标角度。没有灯组维度（一路舵机 = 一个通道）、没有淡入、没有效果 ID。
// 所以这里只给每步算一个角度环的渲染字段，不复用 buildModuleFields。

// 一步的舵机 VM：角度钳到 [0, angleMax]，环长按量程比例。
function servoStepVM(cfg, si) {
  const step = (cfg.steps || [])[si] || { duration: 3, loopMode: 1, channels: [] }
  const angleMax = cfg.angleMax
  const ch = (step.channels || [])[0] || { angle: 0 }
  const angle = clampInt(ch.angle, SERVO_ANGLE_MIN, angleMax)
  const duration = clampInt(step.duration, LIMITS.stepDurationMin, LIMITS.stepDurationMax)
  const loopMode = clampInt(step.loopMode === undefined ? 1 : step.loopMode, 0, 2)
  return {
    sid: `sstep-${si}`,
    duration,
    loopMode,
    angle,
    angleText: `${angle}°`,
    angleRing: percentOfRatio(gaugeRatioOf(angle, SERVO_ANGLE_MIN, angleMax)),
    // 时间轴节点色沿用灯带的中性强调色：舵机没有"效果主题色"可言。
    accent: 'var(--bt-color-accent)',
  }
}

// 舵机轴读数：角度读"°"，时长与模块同口径（秒）。
function servoGaugeReadout(gauge, value) {
  if (gauge.kind === 's-duration') return `${value}s`
  return `${value}°`
}

// 默认模块配置：1 通道（1 个灯组）、1 步 3 秒、无淡入、循环、该通道熄灭。
function defaultModuleConfig() {
  return {
    channelCount: 1,
    stepCount: 1,
    channelNames: ['灯组 1'],
    steps: [{ duration: 3, fade: 0, loopMode: 1, moduleEffect: null, channels: [{ effect: null, params: {} }] }],
  }
}

// 存储/固件模型 → 页面模型：补齐 channelNames、通道槽、清掉模块级效果。
// 只做结构归一，不动已有效果参数（越界值由 codec 编码时钳制）。
function normalizeModuleConfig(src) {
  const base = src || defaultModuleConfig()
  const channelCount = clampInt(base.channelCount || 1, 1, MODULE_CHANNEL_MAX)
  const names = Array.isArray(base.channelNames) ? base.channelNames.slice(0, channelCount) : []
  while (names.length < channelCount) names.push(`灯组 ${names.length + 1}`)
  const steps = (base.steps || []).map((s) => {
    const channels = (s.channels || []).slice(0, channelCount)
    while (channels.length < channelCount) channels.push({ effect: null, params: {} })
    return Object.assign({}, s, {
      // 本期不支持模块级效果：一律清空（编码恒发 0）。
      moduleEffect: null,
      channels: channels.map((c) => ({
        effect: c && c.effect ? c.effect : null,
        params: (c && c.params) || {},
      })),
    })
  })
  while (steps.length < 1) {
    steps.push({ duration: 3, fade: 0, loopMode: 1, moduleEffect: null, channels: [] })
  }
  const finalSteps = steps.slice(0, MODULE_STEP_MAX)
  return {
    channelCount,
    // stepCount 必须与 steps.length 严格相等（codec 的 validateModuleConfig
    // 就是这么判的），所以它由数组长度导出，不信任存储里的旧值。
    stepCount: finalSteps.length,
    channelNames: names,
    steps: finalSteps,
  }
}

// 引脚条目归一为 PIN_TYPE：缺省/非 MODULE 皆视为灯带。
function pinTypeOfPinEntry(pinEntry) {
  return pinEntry && pinEntry.type === PIN_TYPE.MODULE ? PIN_TYPE.MODULE : PIN_TYPE.STRIP
}

// 下拉三态 → (pinType, moduleKind)。线上 pin.type 只有两值（ADR-0039）：
// "LED 模块"与"舵机模块"都发 MODULE，区别只在本地 slot.moduleKind（ADR-0040）。
// 这是唯一把三态压回两值的地方，别处一律读 pinType + moduleKind。
const PIN_TYPE_OPTIONS = [
  { pinType: PIN_TYPE.STRIP, moduleKind: null, label: '灯带' },
  { pinType: PIN_TYPE.MODULE, moduleKind: MODULE_KIND.LED, label: 'LED 模块' },
  { pinType: PIN_TYPE.MODULE, moduleKind: MODULE_KIND.SERVO, label: '舵机模块' },
]

// (pinType, moduleKind) → 下拉下标。LED 是模块线的缺省种类（老数据无
// moduleKind），所以非 servo 一律落回下标 1。
function pinTypeIndex(pinType, moduleKind) {
  if (pinType !== PIN_TYPE.MODULE) return 0
  return moduleKind === MODULE_KIND.SERVO ? 2 : 1
}

// 新灯组的名字：灯组 N，N 取"下一个没被占用的序号"。
// 用占位检测而不是 groups.length + 1——删掉中间一组再添加时不会撞名（不会出现两个「灯组 2」）。
function nextGroupName(groups) {
  const used = new Set((groups || []).map((g) => g && g.name))
  for (let i = 1; i <= LIMITS.groupsPerPinMax; i++) {
    const name = `灯组 ${i}`
    if (!used.has(name)) return name
  }
  return `灯组 ${(groups || []).length + 1}`
}

// ---- 灯珠拖选几何（#31） ----------------------------------------------------
// 长按激活阈值：ms。短触（点击）不触发拖选，避免误改配置。
const LONG_PRESS_MS = 1000

// ---- 阶段拖拽排序 -----------------------------------------------------------
// 长按 2s 激活：卡片跟随手指走、其余卡片收成标题行让位。为什么必须要求"先静止按住"：
// 纵向拖动与页面滚动共用同一个手势，不先区分意图就会被滚动抢走（ADR-0027 当初
// 因此退回 ↑↓ 按钮）。长按期间的位移超过容差即判定为滚动，不进入拖动态。
const STEP_DRAG_PRESS_MS = 2000
const STEP_DRAG_SLOP = 8
// 收起态一行的高度（rpx）：拖动态把 .tl-row 的高度钉成这个值，落点换算与让位
// 位移都按它算。必须是常量而不是运行时测量——测量要等收起过渡播完，拖动一启动
// 就没有可用值，中间态还会让换算忽大忽小（手感发飘）。
// 与 pin-detail.wxss 的 `.timeline--dragging .tl-row { height }` 一一对应。
const STEP_ROW_PITCH_RPX = 150
// rpx → px 的换算比例在 onLoad 量一次（屏宽 / 750）。
let _rpx2px = 0.5
function rpxToPx(rpx) {
  return rpx * _rpx2px
}

// 刻度轴展开/收起动画时长（ms）：与 pin-detail.wxss 的 .gauge--* 关键帧保持一致。
// 收起时先把 gauge 置空、把快照放进 gaugeClosing 播完动画再摘掉节点，
// 展开则直接挂载（高 0 → auto 用 grid-template-rows 过渡）。
const GAUGE_ANIM_MS = 200

// 坐标 → 灯珠格号：按每格真实渲染 rect 找最近中心。
// 不用"列数均分 rect"假设（实际列数随屏宽变化，是旧版偏移的根因）。
function indexFromRects(clientX, clientY, rects) {
  if (!rects || !rects.length) return 0
  let best = 0
  let bestDist = Infinity
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    if (!r) continue
    const dx = clientX - (r.left + r.width / 2)
    const dy = clientY - (r.top + r.height / 2)
    const d = dx * dx + dy * dy
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  }
  return best
}

// 取消区命中：拖到屏幕下方半透明覆盖层（微信语音取消样式）。
// 覆盖层 fixed 定在屏幕底部约 80rpx（≈40px）；clientY 超过阈值即视为进入取消区。
function inCancelZone(clientY, winH) {
  if (!winH) return false
  return clientY > winH - 40
}

// Storage / wire 模型 → 页面编辑态 VM（补 gid/sid/lid 与 fields）。
// 图层按槽位落格：优先读存储里的 slot 字段，旧配置（无 slot）按数组序 0/1 推断，
// 缺槽补空占位——两格位置始终固定（ADR-0033）。
function groupToVM(g, index) {
  return {
    gid: uid(),
    name: g.name || `灯组 ${index + 1}`,
    ledStart: g.ledStart,
    ledEnd: g.ledEnd,
    steps: (g.steps || []).map((s, i) => {
      const slots = emptyLayerSlots()
      ;(s.layers || []).forEach((l, li) => {
        if (!l || !l.effect) return
        const slot = l.slot === 0 || l.slot === 1 ? l.slot : li
        if (!slots[slot] || !slots[slot].empty) return // 槽位越界/重复：丢弃异常项
        slots[slot] = makeLayer(l.effect, l.params, null, slot)
      })
      return {
        sid: uid(),
        name: s.name || stageDefaultName(i),
        duration: s.duration,
        transition: s.transition,
        loopMode: s.loopMode,
        layers: slots,
      }
    }),
  }
}

// 阶段 VM → Storage 模型（不含 sid/name/fields）。与 vmToGroup 里的步骤部分同口径：
// 空槽不下发，只发有图层的槽位并带上 slot。预设导出走这一份，保证存下来的和
// 真正下发的结构一致。
function vmToStep(step) {
  return {
    duration: step.duration,
    transition: step.transition,
    loopMode: step.loopMode,
    layers: (step.layers || [])
      .filter((l) => l && !l.empty)
      .map((l) => ({ slot: l.slot, effect: l.effect, params: fieldsToParams(l.fields) })),
  }
}

// 阶段 Storage 模型 → 页面 VM（单个阶段）。复用 groupToVM 的图层落格规则：
// 图层按 slot 落格、缺槽补空占位、异常项丢弃。预设套用与正常载入因此同构。
function stepPayloadToVM(step) {
  // groupToVM 吃的是**灯组**（{ name, ledStart, ledEnd, steps }），不是 { groups }。
  const groupVm = groupToVM({ name: '', ledStart: 0, ledEnd: 0, steps: [step] }, 0)
  return groupVm.steps[0]
}

// 页面编辑态 VM → Storage / wire 模型（去掉 gid/sid/lid/fields）。
// 空槽不下发；只发有图层的槽位，并带上 slot 以便重载后回到同一格。
function vmToGroup(g) {
  return {
    name: g.name,
    ledStart: g.ledStart,
    ledEnd: g.ledEnd,
    steps: g.steps.map((s) => Object.assign({ name: s.name }, vmToStep(s))),
  }
}

// ---- 页面 -------------------------------------------------------------------

Page({
  data: {
    deviceId: null,
    pin: 0,
    ledCount: LIMITS.ledsPerPinMax, // 灯珠数（能力），范围点选用
    // 顶部
    img: '',
    pinName: '引脚',
    power: false,
    // 整机开关（ADR-0032）：关 = 设备输出全黑，本页的灯带开关随之置灰不可切换。
    masterPower: true,
    // 沉浸式导航（navigationStyle: custom）：引脚图铺到屏幕最上，原生导航栏不占位。
    // 代价是返回键要自己画、提示条要自己避开胶囊——几何在 onLoad 量一次。
    navTop: 0, // 返回钮与胶囊齐平的 top（px）
    // 顶栏右沿让出胶囊宽度（px）：「预设」钮贴在胶囊左边。
    // 这一行与原生胶囊同高，右沿只给 32rpx 会把钮整个塞到胶囊底下（点了没反应）。
    navRight: 16,
    bannerTop: 0, // 模拟提示条挂在胶囊下沿之下（px）
    // 模拟模式标志（onLoad 设置，用于显示提示）。
    simMode: false,
    // 引脚类型（ADR-0039）：STRIP 灯带 / MODULE 模块线。决定主体渲染哪个编辑器。
    pinType: PIN_TYPE.STRIP,
    PIN_TYPE,
    // 模块线的种类（ADR-0040）：'led' | 'servo'。只存在于本机 Storage，
    // 不上 wire——两种都发 pin.type = MODULE。
    moduleKind: MODULE_KIND.LED,
    MODULE_KIND,
    // 类型下拉的选项与当前下标（picker 要的是下标，不是值）。
    // 三态：灯带 / LED 模块 / 舵机模块；后两者线上同值，靠 moduleKind 区分。
    pinTypeLabels: PIN_TYPE_OPTIONS.map((o) => o.label),
    pinTypeIndex: 0,
    // 该设备是否不支持外设模块（旧固件 / MODULE_UNSUPPORTED）。为 true 时禁用类型选项。
    moduleUnsupported: false,
    // 当前引脚的 LED 模块配置（Storage 真相源 bt_module_config_<deviceId>）。
    moduleConfig: null,
    // 当前引脚的舵机配置（同槽的 servo 分包）。type===MODULE 且 kind===servo 时编辑。
    servoConfig: null,
    // 舵机步骤轴与总时长（与 moduleSteps/moduleStepsTotal 同形，供模板共用左轴）。
    servoSteps: [],
    servoStepAxis: [],
    servoStepsTotal: 0,
    servoAngleMaxOptions: SERVO_ANGLE_MAX_OPTIONS,
    servoStepMax: SERVO_STEP_MAX,
    // 舵机配置的同步状态：永远是 'local'——不下发（ADR-0040 §1）。
    servoStoreState: 'idle',
    // 模块配置写入的同步状态（复用 syncing/synced/failed/local 四态，驱动顶部状态条）。
    moduleSyncState: 'idle',
    // 灯组（默认 1 个，最多 groupsPerPinMax）：引脚页平铺横条卡，增删在配置弹窗里。
    groups: [], // VM 数组
    activeGroup: 0,
    // 灯珠拖选（#31）：dragging 拖拽中，dragRange [min,max] 实时渲染。
    dragging: false,
    dragRange: null,
    inCancelZone: false,
    ledCells: [], // [{ i, state }] 渲染用（state: empty/selected/occupied/drag-*）
    // 灯组配置弹窗（点灯组标题行「配置」打开）：名称 + 灯珠范围拖选内嵌其中。
    groupConfigOpen: false,
    // 预设面板（ADR-0038）：五级共用同一个组件，mode/scope 决定文案与行为。
    // target 记录"打开面板时抓的那一份载荷"（存）或"要套到哪"（应用），
    // 避免面板开着时页面数据又变了导致套错位置。
    presetOpen: false,
    presetMode: 'apply', // 'save' | 'apply'
    presetScope: 'pin', // 'device' | 'pin' | 'group' | 'step' | 'effect'
    presetTitle: '',
    presetHint: '',
    // 存为预设时的载荷快照（打开面板那一刻抓的；输入期间页面刷新不改它）。
    presetDraft: null,
    // 竖向时间轴左轴的派生数据：每段起始时刻(s) / 节点环色 / 是否两格都空。
    stepAxis: [],
    // 当前灯组总时长(s)：阶段标题右侧展示。
    stepsTotal: 0,
    // 新增阶段的进入动画标记（该下标播放一次淡入后清除）。
    enterIndex: -1,
    // 阶段拖拽排序态（长按 2s 激活）：dragStep 为被拖动下标（-1 = 未拖），
    // stepDragY 为被拖卡跟手的纵向位移(px)，stepShift 为其余卡片的让位位移(px)，
    // stepHover 为当前落点下标，dragCardStyle 是它脱离行流后钉在原位的内联定位
    // （top/left/width，px）。拖动期间锁页面滚动（page-style overflow hidden），
    // 松手解锁、所有卡片一起展开回原样。
    dragStep: -1,
    stepDragY: 0,
    stepShift: [],
    stepHover: 0,
    dragCardStyle: '',
    pageScrollLocked: false,
    // 展开中的刻度轴：{ si, li, kind, name, label, min, max, steps,
    //   value, readout, ratio }。kind = 'duration' | 'param'，
    //   kind === 'param' 时轴渲染在 li 这张图层卡片内；duration 渲染在阶段卡片底部。
    //   同一时刻只开一个，切走/删除/换灯组都会收起。
    gauge: null,
    // 正在收起的那条轴的快照：播完收缩动画后置 null（WXML 据此保留节点）。
    gaugeClosing: null,
    // 灯效磁贴面板：effectPickerOpen + 目标定位（si/li）。点卡头图标方块打开，
    // 选一个灯效后按 schema 重建参数区（ADR-0018）。
    effectPickerOpen: false,
    effectPickerTarget: null,
    // 面板里高亮"当前灯效"用：目标图层的 effect id（打开时写入）。
    currentEffectId: 0,
    // 颜色弹层（#33）。
    colorPickerOpen: false,
    colorPickerTarget: null, // 目标 field 定位（si/li/fi），随 setData 同步给 WXML
    recentColors: [],
    // 色轮选色状态：h[0,360)、s[0,100]；不含量度——亮度归图层的 brightness 参数管。
    // pickerHex 为当前预览 hex，pickerUi 为圆点位置。
    pickerHueSat: { h: 0, s: 0 },
    pickerHex: '#FFFFFF',
    pickerUi: { dotX: '50%', dotY: '50%' },
    // 同步状态条（autoSync 驱动）：state 为 syncing/synced/failed/local，idle 不显示。
    syncState: 'idle',
    syncAt: '',
    // 静态选项：灯效磁贴面板的数据源（id/label/icon）
    effectOptions: EFFECT_OPTIONS,
    // 上限透传给 WXML（避免模板里硬编码 5/2 与 JS 校验漂移）。
    groupsPerPinMax: LIMITS.groupsPerPinMax,
    stepsPerGroupMax: LIMITS.stepsPerGroupMax,
    layersPerStepMax: LIMITS.layersPerStepMax,
    // 模块线编辑器（type === MODULE 时渲染）。通道数上限就是灯组数上限：
    // 一个灯组 = 一路通道，两边不另设概念。
    moduleChannelOptions: MODULE_CHANNEL_OPTIONS,
    moduleStepCountOptions: [1, 2, 3, 4, 5].slice(0, MODULE_STEP_MAX),
    // 灯效选择面板（熄灭 + 6 个通道级效果）。
    moduleEffectOptions: MODULE_EFFECT_OPTIONS,
    // 灯组（= 通道）VM、共享时间轴的每步 VM 与左轴派生。
    moduleGroups: [],
    moduleSteps: [],
    moduleActiveGroup: 0,
    moduleStepAxis: [],
    moduleStepsTotal: 0,
    // 灯效面板打开态 + 目标步骤（面板里的高亮按 moduleSteps[si].effect 判）。
    moduleEffectPickerOpen: false,
    moduleEffectPickerStep: 0,
    loopModeLabels: ['单次', '循环', '往复'],
  },

  onLoad(options) {
    const q = options || {}
    const pin = Number(q.pin)
    const app = getApp()
    this._deviceId = (app && app.globalData && app.globalData.currentDeviceId) || null
    _uidSeq = 1
    // 预设面板打开时的上下文快照（存/应用都以它为准，见 _openPreset）。
    this._presetTarget = null
    // rpx → px 比例：拖拽行距在 JS 侧要用 px 算位移（CSS 那边是 rpx）。
    // 750rpx = 屏宽，取不到屏宽时按 iPhone 的 0.5 兜底。
    try {
      const win = (wx.getWindowInfo && wx.getWindowInfo()) || {}
      const w = win.windowWidth || (wx.getSystemInfoSync && wx.getSystemInfoSync().windowWidth) || 375
      _rpx2px = w / 750
    } catch (e) {
      _rpx2px = 0.5
    }
    this._loadFromStore(Number.isFinite(pin) ? pin : 0)
    this.setData({ simMode: !!(app && app.globalData && app.globalData.simMode) })
    this._measureNavSafeArea()
    // 同步状态条订阅（autoSync 全局单例）；页面卸载时退订。
    this._offSync = autoSync.subscribe((snap) => {
      this.setData({ syncState: snap.state, syncAt: snap.at })
      this._syncUnloadGuard()
    })
    this._syncUnloadGuard()
  },

  // 量沉浸式下的避让几何（与 home.js 同一套算法）。
  //   navTop     返回钮与右上角胶囊齐平 → 取胶囊的 top
  //   navRight   顶栏右沿让出胶囊宽度 → 屏宽 − 胶囊左沿 + 8px
  //   bannerTop  模拟提示条挂在胶囊之下 → 取胶囊的 bottom + 8px
  // 取不到胶囊信息（老基础库/测试）时退回 状态栏 + 4 / 右 16px / 状态栏 + 44。
  //
  // navRight 为什么必须量：顶栏这一行与原生胶囊**同一水平带**，右沿只留设计边距
  // （32rpx）时「预设」钮正好落在胶囊下面——胶囊是原生层，永远盖在上面，
  // 表现为"按钮点了没反应"。首页的名称行早就用同一算法让位，引脚页漏了这一处。
  _measureNavSafeArea() {
    let win = {}
    try {
      win = (wx.getWindowInfo && wx.getWindowInfo()) || (wx.getSystemInfoSync && wx.getSystemInfoSync()) || {}
    } catch (e) {
      win = {}
    }
    const statusBar = win.statusBarHeight || 20
    const winWidth = win.windowWidth || win.screenWidth || 375
    let menu = null
    try {
      menu = wx.getMenuButtonBoundingClientRect && wx.getMenuButtonBoundingClientRect()
    } catch (e) {
      menu = null
    }
    const hasMenu = !!(menu && menu.height)
    this.setData({
      navTop: Math.round(hasMenu ? menu.top : statusBar + 4),
      navRight: Math.round(hasMenu ? winWidth - menu.left + 8 : 16),
      bannerTop: Math.round(hasMenu ? menu.bottom + 8 : statusBar + 44),
    })
  },

  // 返回首页：沉浸式下没有原生返回键，改由自绘按钮调用（与顶部舞台同一层）。
  onNavBack() {
    wx.navigateBack()
  },

  // 页面滚动位置：拖拽排序锁滚动时记下来，解锁后滚回原处（部分基础库在
  // overflow 从 hidden 变回 auto 时会把页面滚回顶部）。只在序号变化时记，
  // 不为滚动本身做任何渲染。
  onPageScroll(e) {
    if (typeof e.scrollTop === 'number') this._scrollTop = e.scrollTop
  },

  onUnload() {
    if (this._offSync) this._offSync()
    // 收起动画 / 长按计时 / 拖拽校量的定时器：卸载后不该再回调 setData。
    this._clearGaugeTimer()
    this._clearStepPress()
    this._syncUnloadGuard()
  },

  // 从 Storage 读该引脚配置 → 编辑态；无配置则初始化默认灯组。
  _loadFromStore(pin) {
    const ledCount = LIMITS.ledsPerPinMax
    let pinEntry = null
    if (this._deviceId) {
      const cfg = getDeviceConfig(this._deviceId)
      const pins = (cfg && Array.isArray(cfg.pins) ? cfg.pins : []).filter((p) => p && p.pin === pin)
      pinEntry = pins.length ? pins[0] : null
    }
    // 灯组数量由配置决定：默认 1 个，可在配置弹窗里增删（上限 LIMITS.groupsPerPinMax）。
    // 老配置里的灯组原样保留；完全没有配置时建 1 个默认灯组，页面不会空掉。
    const saved = pinEntry && Array.isArray(pinEntry.groups) ? pinEntry.groups : []
    const groups = saved.length
      ? saved.slice(0, LIMITS.groupsPerPinMax).map((g, i) => groupToVM(g, i))
      : [defaultGroup('灯组 1')]

    // 引脚类型（ADR-0039）：老配置无 type 字段 → 灯带。
    const pinType = pinEntry ? pinTypeOfPinEntry(pinEntry) : PIN_TYPE.STRIP
    // 模块线引脚：加载该引脚槽（= 当前种类 + 两种配置）。切回灯带时槽保留（不清）。
    let moduleConfig = null
    let servoConfig = null
    let moduleKind = MODULE_KIND.LED
    if (pinType === PIN_TYPE.MODULE && this._deviceId) {
      const slot = normalizeModuleSlot(moduleStore.getModuleConfig(this._deviceId, pin))
      moduleKind = slot.moduleKind
      moduleConfig = normalizeModuleConfig(slot.led)
      servoConfig = normalizeServoConfig(slot.servo)
    }

    this.setData({
      deviceId: this._deviceId,
      pin,
      ledCount,
      pinType,
      moduleKind,
      pinTypeIndex: pinTypeIndex(pinType, moduleKind),
      moduleConfig,
      servoConfig,
      img: (pinEntry && pinEntry.img) || '',
      pinName: (pinEntry && pinEntry.name) || `引脚 ${pin + 1}`,
      // 灯带开关：只有显式 power === false 才算关（老配置无该字段 → 开，ADR-0028）；
      // 首次配置保存时写入该默认值，与 home 引脚卡片开关同口径。
      power: !pinEntry || pinEntry.power !== false,
      // 设备关机时本页灯带开关置灰（ADR-0032）——状态照旧显示，只是不可切换。
      masterPower: getDevicePower(this._deviceId),
      groups,
      activeGroup: 0,
      dragging: false,
      dragRange: null,
      inCancelZone: false,
    })
    // 初始灯珠网格按 activeGroup=0 渲染，含其他组占用灰显。
    this.setData({ ledCells: this._buildLedCells(groups[0], ledCount, this._computeOccupied(0), null) })
    this._refreshStepAxis()
    this._refreshModuleVM(0)
    this._refreshServoVM()
  },

  // ---- 阶段排序（长按时长圆点拖拽） ------------------------------------------
  //
  // 左侧时间轴上按住某段的**时长圆点** 2s 不动 → 进入拖动态：其余卡片收成
  // 「只剩标题」的一行，被按住那段的卡片整卡浮起跟手；松手按落点重排，
  // 所有卡片一起展开。
  //
  // 为什么手柄放在轴点而不是卡片上：卡片里全是可拖控件（刻度轴、输入框、圆环），
  // 在卡上起手会和它们抢手势；轴点是"段的把手"，语义也更直白——拖动的是这一
  // 段在时间轴上的位置，不是卡里的内容。
  //
  // 为什么其余卡片收成标题行：拖拽要算落点、要让位，行高越小越齐，手指一滑
  // 就是一行；收起后行高彼此相等，落点只需一排行距，不受卡片内容多少影响。
  //
  // 与页面滚动的分工：长按计时期间只观察（超过容差算滚动，直接放弃），
  // 只有计时满 2s 才锁滚动（page-style overflow hidden）并开始跟手——
  // 这样纵向拖动不再和滚动抢手势，也是当初退回 ↑↓ 按钮的根因。
  // 拖动态里只有右侧卡片参与换位，起止时刻由 _refreshStepAxis 重算。

  // 按下（左轴时长圆点）：只记录起点与计时，不进入拖动态（短触仍是单击开轴）。
  onStepTouchStart(e) {
    if (this.data.dragStep >= 0) return // 已在拖动态：忽略新的按下
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    const si = Number(e.currentTarget.dataset.si)
    if (!this.data.groups[this.data.activeGroup].steps[si]) return
    this._clearStepPress()
    this._stepPress = { si, x: t.clientX || 0, y: t.clientY || 0 }
    this._stepPressTimer = setTimeout(() => {
      this._stepPressTimer = null
      this._activateStepDrag()
    }, STEP_DRAG_PRESS_MS)
  },

  // 移动：未激活时只看是否算滚动（超过容差 → 放弃计时，手势还给页面滚动）；
  // 激活后纵向位移换算落点下标，并算出其余卡的让位。
  onStepTouchMove(e) {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    if (this.data.dragStep < 0) {
      const press = this._stepPress
      if (!press) return
      const dx = (t.clientX || 0) - press.x
      const dy = (t.clientY || 0) - press.y
      if (dx * dx + dy * dy > STEP_DRAG_SLOP * STEP_DRAG_SLOP) this._clearStepPress()
      return
    }
    // 跟手位移原样跟随手指，**不做行对齐**：对齐只作用于落点（换行判定），
    // 若也钳到整行，手指连续移动时卡片会一格一格地跳（比帧率低更难受）。
    const dy = (t.clientY || 0) - this._stepDragStartY
    const from = this.data.dragStep
    const hover = this._stepHoverAt(from, this._stepDragRange(from, dy))
    // 落点没变：只有跟手位移变，其余卡片完全不动（--shift 不变）。
    if (dy === this.data.stepDragY && hover === this.data.stepHover) return
    const moved = hover !== this.data.stepHover
    this.setData({
      stepDragY: dy,
      stepHover: moved ? hover : this.data.stepHover,
      stepShift: moved ? this._stepShiftAt(from, hover) : this.data.stepShift,
    })
    if (moved && wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 松手：未进入拖动态则什么都不做（计时器由 touchend 清掉）。
  onStepTouchEnd() {
    if (this.data.dragStep >= 0) {
      this._commitStepDrag()
      return
    }
    this._clearStepPress()
  },

  // 进入拖动态：只量被按住那段卡片的屏幕矩形（其余卡片收成标题行后位置由
  // CSS 决定，不需要量）。量到就钉住它，量不到也照样进拖动态（跟手更重要）。
  _activateStepDrag() {
    const press = this._stepPress
    if (!press || press.si < 0) return
    const si = press.si
    this._clearStepPress()
    this._stepDragStartY = press.y
    this._measureStepCard(si, (card) => {
      this.setData({
        dragStep: si,
        stepDragY: 0,
        stepShift: this._stepShiftAt(si, si),
        stepHover: si,
        // fixed 定位的 px 值：钉在按下瞬间的位置，跟手只叠加 translateY。
        dragCardStyle: card
          ? `top: ${card.top}px; left: ${card.left}px; width: ${card.width}px;`
          : '',
        pageScrollLocked: true,
        gauge: null,
        gaugeClosing: null,
      })
      if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    })
  },

  // 被拖卡的钳制位移：按"行距 × 可换行数"算上下界，卡片不会被拖出时间轴。
  _stepDragRange(from, dy) {
    const n = this.data.groups[this.data.activeGroup].steps.length
    const pitch = rpxToPx(STEP_ROW_PITCH_RPX)
    return clamp(dy, -from * pitch, (n - 1 - from) * pitch)
  },

  // 落点：位移除以行距 = 换了几行（四舍五入，过半个行距才算换行）。
  // 行距是常量（收起态一行标题的高度，见 STEP_ROW_PITCH_RPX）：折叠后每行等高，
  // 直接算就行，不必等测量——测量结果还受收起过渡中间态影响，反而会抖。
  _stepHoverAt(from, dy) {
    const n = this.data.groups[this.data.activeGroup].steps.length
    const pitch = rpxToPx(STEP_ROW_PITCH_RPX)
    return clamp(from + Math.round(dy / pitch), 0, n - 1)
  },

  // 其余卡的让位位移：被拖卡跨越的行整体挪一行，跨几行挪几行。
  // 只动"被跨越"的那些行，其余为 0——这就是避让效果。
  _stepShiftAt(from, hover) {
    const n = this.data.groups[this.data.activeGroup].steps.length
    const out = []
    for (let i = 0; i < n; i++) out.push(0)
    if (from === hover) return out
    const pitch = rpxToPx(STEP_ROW_PITCH_RPX)
    for (let i = 0; i < n; i++) {
      if (i === from) continue
      let shift = 0
      if (from < hover && i > from && i <= hover) shift = -pitch
      else if (from > hover && i >= hover && i < from) shift = pitch
      out[i] = shift === 0 ? 0 : shift // -0 与 0 在严格比较/序列化里不同
    }
    return out
  },

  // 量单张卡片（被拖那张）的屏幕矩形。selectAll 后按 DOM 顺序取第 si 个：
  // 微信的 selectAll 没有按 data 属性筛选的稳定写法，索引是唯一可靠映射。
  _measureStepCard(si, done) {
    if (typeof wx === 'undefined' || !wx.createSelectorQuery) {
      done(null)
      return
    }
    const query = wx.createSelectorQuery()
    query.in(this)
    query.selectAll('.tl-card').boundingClientRect()
    query.exec((res) => {
      const r = ((res && res[0]) || [])[si]
      done(r ? { top: r.top, left: r.left, width: r.width } : null)
    })
  },

  // 松手：按落点重排并落盘。先清拖动态（卡片归位、正文开始展开），再补滚。
  _commitStepDrag() {
    const from = this.data.dragStep
    const to = this.data.stepHover
    this._stepDragStartY = 0
    if (from < 0) return
    this.setData({
      dragStep: -1,
      stepDragY: 0,
      stepShift: [],
      stepHover: 0,
      dragCardStyle: '',
      pageScrollLocked: false,
    })
    if (to !== from) {
      this._editActiveGroup((group, arr) => {
        const moved = arr.splice(from, 1)[0]
        arr.splice(to, 0, moved)
      })
      this._resetGauge()
      if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    }
    // 解锁滚动后补回原来的位置：page-style 撤掉 overflow 时部分基础库会把页面
    // 滚回顶部。补在重排之后，视觉上是"卡片归位"而不是"页面跳一下"。
    // 拖动态里用户滚不动，记下的位置不会过期。
    const top = this._scrollTop || 0
    if (top && typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: top, duration: 0 })
  },

  _clearStepPress() {
    if (this._stepPressTimer) {
      clearTimeout(this._stepPressTimer)
      this._stepPressTimer = null
    }
    this._stepPress = null
  },

  // ---- 刻度轴（圆环 = 参数，点开后在卡片下方展开轴） --------------------------

  // 点数值圆环：展开/收起该参数的刻度轴。同一枚环再点一次收起；点别的环直接换过去。
  // 阶段时长也走这条路径（kind='duration'），圆环就是左轴上的那个节点——
  // 参数轴渲染在所属图层卡片内（不再往阶段卡片底部另起一块）。
  onToggleGauge(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const kind = ds.kind || 'param'
    const li = Number(ds.li)
    const name = ds.name || ''
    const cur = this.data.gauge
    if (cur && cur.si === si && cur.kind === kind && cur.li === li && cur.name === name) {
      this._closeGauge()
      return
    }
    const step = this.data.groups[this.data.activeGroup].steps[si]
    if (!step) return
    let gauge
    if (kind === 'duration') {
      gauge = this._durationGauge(si, step)
    } else {
      const layer = step.layers[li]
      const field = layer && (layer.fields || []).find((f) => f.name === name)
      if (!field || field.type === 'rgb' || field.options) return // 色盘走弹层，枚举走选项卡
      gauge = this._paramGauge(si, li, field)
    }
    if (!gauge) return
    this._openGauge(gauge)
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  _openGauge(gauge) {
    this._clearGaugeTimer()
    this.setData({ gauge, gaugeClosing: null })
  },

  // 收起刻度轴：gauge 立刻置空（各处都按"没有开着的轴"判断），
  // 快照交给 gaugeClosing 播一次收缩动画，之后摘掉节点。
  _closeGauge() {
    const cur = this.data.gauge
    if (!cur) return
    this._clearGaugeTimer()
    this.setData({ gauge: null, gaugeClosing: cur })
    this._gaugeTimer = setTimeout(() => {
      this._gaugeTimer = null
      this.setData({ gaugeClosing: null })
    }, GAUGE_ANIM_MS)
  },

  // 结构性改动（换组/删段/删图层/换灯效）直接清掉轴，不播动画。
  _resetGauge() {
    this._clearGaugeTimer()
    this.setData({ gauge: null, gaugeClosing: null })
  },

  _clearGaugeTimer() {
    if (this._gaugeTimer) {
      clearTimeout(this._gaugeTimer)
      this._gaugeTimer = null
    }
  },

  // 阶段时长刻度轴。时长没有"图层"，渲染在阶段卡片底部。
  _durationGauge(si, step) {
    const min = LIMITS.stepDurationMin
    const max = LIMITS.stepDurationMax
    const value = clamp(step.duration, min, max)
    return {
      si,
      li: -1,
      kind: 'duration',
      name: 'duration',
      label: '时长',
      min,
      max,
      steps: max - min + 1,
      value,
      // 时长读数是秒：1-60s 换算成百分比反而看不出还剩多久。
      readout: `${value}s`,
      ratio: gaugeRatioOf(value, min, max),
    }
  },

  // 灯效参数刻度轴（都是连续量，刻度不排数字，只留一条线与手柄）。
  _paramGauge(si, li, field) {
    const value = clamp(field.value, field.min, field.max)
    const ratio = gaugeRatioOf(value, field.min, field.max)
    return {
      si,
      li,
      kind: 'param',
      name: field.name,
      label: field.label,
      min: field.min,
      max: field.max,
      steps: field.steps,
      value,
      readout: `${percentOfRatio(ratio)}%`,
      ratio,
    }
  },

  // ---- 模块线的刻度轴（时长 / 淡入 / 通道效果参数） ---------------------------
  // 与灯带共用同一套轴控件与手势（.gauge__track 只有一个），只是 kind 前缀 'm'，
  // 写回目标从"图层字段"换成"该步当前通道的效果参数"。

  onToggleModuleGauge(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const kind = ds.kind || 'm-param'
    const name = ds.name || ''
    const cur = this.data.gauge
    if (cur && cur.si === si && cur.kind === kind && cur.name === name) {
      this._closeGauge()
      return
    }
    const step = this.data.moduleSteps[si]
    if (!step) return
    let gauge = null
    if (kind === 'm-duration') {
      gauge = {
        si,
        li: -1,
        kind,
        name: 'duration',
        label: '时长',
        min: LIMITS.stepDurationMin,
        max: LIMITS.stepDurationMax,
        steps: LIMITS.stepDurationMax - LIMITS.stepDurationMin + 1,
        value: step.duration,
        readout: `${step.duration}s`,
        ratio: gaugeRatioOf(step.duration, LIMITS.stepDurationMin, LIMITS.stepDurationMax),
      }
    } else if (kind === 'm-fade') {
      gauge = {
        si,
        li: -1,
        kind,
        name: 'fade',
        label: '淡入',
        min: 0,
        max: 255,
        steps: 256,
        value: step.fade,
        readout: moduleFadeReadout(step.fade),
        ratio: gaugeRatioOf(step.fade, 0, 255),
      }
    } else {
      const field = (step.fields || []).find((f) => f.name === name)
      if (!field || field.options) return // 枚举走选项卡
      const ratio = gaugeRatioOf(field.value, field.min, field.max)
      gauge = {
        si,
        li: -1,
        kind: 'm-param',
        name: field.name,
        label: field.label,
        min: field.min,
        max: field.max,
        steps: field.steps,
        value: field.value,
        readout: moduleParamReadout(field.name, field.value),
        ratio,
      }
    }
    this._openGauge(gauge)
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 模块轴的读数与灯带同源：时长秒、淡入 ms、参数按名字决定 ms/百分比。
  _moduleGaugeReadout(gauge, value) {
    if (gauge.kind === 'm-duration') return `${value}s`
    if (gauge.kind === 'm-fade') return moduleFadeReadout(value)
    return moduleParamReadout(gauge.name, value)
  },

  // 舵机刻度轴入口：只有两种量——每步的角度（s-angle）与时长（s-duration）。
  // 与模块轴共用同一个 gauge 槽位与同一套拖动手势，只是 kind 前缀是 s-。
  onToggleServoGauge(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const kind = ds.kind === 's-duration' ? 's-duration' : 's-angle'
    const cur = this.data.gauge
    if (cur && cur.si === si && cur.kind === kind) {
      this._closeGauge()
      return
    }
    const step = this.data.servoSteps[si]
    if (!step) return
    const cfg = this.data.servoConfig
    let gauge = null
    if (kind === 's-duration') {
      gauge = {
        si,
        li: -1,
        kind,
        name: 'duration',
        label: '时长',
        min: LIMITS.stepDurationMin,
        max: LIMITS.stepDurationMax,
        steps: LIMITS.stepDurationMax - LIMITS.stepDurationMin + 1,
        value: step.duration,
        readout: `${step.duration}s`,
        ratio: gaugeRatioOf(step.duration, LIMITS.stepDurationMin, LIMITS.stepDurationMax),
      }
    } else {
      gauge = {
        si,
        li: -1,
        kind,
        name: 'angle',
        label: '角度',
        min: SERVO_ANGLE_MIN,
        max: cfg.angleMax,
        steps: cfg.angleMax - SERVO_ANGLE_MIN + 1,
        value: step.angle,
        readout: `${step.angle}°`,
        ratio: gaugeRatioOf(step.angle, SERVO_ANGLE_MIN, cfg.angleMax),
      }
    }
    this._openGauge(gauge)
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },


  // 刻度轴拖动：像素位置 → 量程比例 → 量化后的值，实时写回 VM 并同步圆环。
  // 拖动中 silent（不下发）；松手由 onGaugeTouchEnd 落盘。
  _applyGaugeX(touchX) {
    const gauge = this.data.gauge
    if (!gauge || !this._gaugeRect || !this._gaugeRect.width) return
    const ratio = (touchX - this._gaugeRect.left) / this._gaugeRect.width
    const value = gaugeValueAt(ratio, gauge.min, gauge.max, gauge.steps)
    if (value === gauge.value) return
    const nextRatio = gaugeRatioOf(value, gauge.min, gauge.max)
    const isServo = String(gauge.kind).indexOf('s-') === 0
    const isModule = String(gauge.kind).indexOf('m-') === 0
    this.setData({
      'gauge.value': value,
      'gauge.ratio': nextRatio,
      'gauge.readout': isServo
        ? servoGaugeReadout(gauge, value)
        : isModule
          ? this._moduleGaugeReadout(gauge, value)
          : gauge.kind === 'duration'
            ? `${value}s`
            : `${percentOfRatio(nextRatio)}%`,
    })
    this._writeGauge(value, { silent: true })
  },

  // 把刻度轴的值写回该量的真相源：时长写 step.duration，参数写 field.value。
  // 参数写回后重算该图层的圆环/百分比文字/摘要（refreshLayerCard），环与数字才算同步。
  _writeGauge(value, opts) {
    const gauge = this.data.gauge
    if (!gauge) return
    const si = gauge.si
    // 舵机轴：只有角度与时长两种，写回 servoConfig（只落本机，不下发）。
    if (String(gauge.kind).indexOf('s-') === 0) {
      this._writeServoGauge(gauge, value, opts)
      return
    }
    // 模块线的三种轴（时长 / 淡入 / 通道参数）写回 moduleConfig。
    if (String(gauge.kind).indexOf('m-') === 0) {
      if (gauge.kind === 'm-duration') {
        const mc = this.data.moduleConfig
        if (!mc) return
        const steps = mc.steps.map((s, i) =>
          i === si
            ? Object.assign({}, s, { duration: clamp(value, LIMITS.stepDurationMin, LIMITS.stepDurationMax) })
            : s
        )
        this.setData({ moduleConfig: Object.assign({}, mc, { steps }) })
        this._refreshModuleVM()
        if (!(opts && opts.silent)) this._commitModuleConfig()
        return
      }
      if (gauge.kind === 'm-fade') {
        const mc = this.data.moduleConfig
        if (!mc) return
        const steps = mc.steps.map((s, i) => (i === si ? Object.assign({}, s, { fade: clamp(value, 0, 255) }) : s))
        this.setData({ moduleConfig: Object.assign({}, mc, { steps }) })
        this._refreshModuleVM()
        if (!(opts && opts.silent)) this._commitModuleConfig()
        return
      }
      this._writeModuleParam(si, gauge.name, clamp(value, gauge.min, gauge.max), opts)
      return
    }
    if (gauge.kind === 'duration') {
      this._editActiveGroup((group, steps) => {
        steps[si] = Object.assign({}, steps[si], { duration: clamp(value, LIMITS.stepDurationMin, LIMITS.stepDurationMax) })
      }, opts)
      return
    }
    const li = gauge.li
    const name = gauge.name
    this._editActiveGroup((group, steps) => {
      const layers = steps[si].layers.slice()
      const layer = Object.assign({}, layers[li])
      const fields = layer.fields.slice()
      const f = Object.assign({}, fields.find((fd) => fd.name === name))
      if (!f || f.type === 'rgb') return
      applyNumberFieldValue(f, clamp(value, f.min, f.max))
      const idx = fields.findIndex((fd) => fd.name === name)
      fields[idx] = f
      layer.fields = fields
      layers[li] = refreshLayerCard(layer)
      steps[si] = Object.assign({}, steps[si], { layers })
    }, opts)
  },

  // 刻度轴按下：量定轴宽（后续拖动按它换算比例），并立即吸附到手指位置。
  onGaugeTouchStart(e) {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    const query = wx.createSelectorQuery()
    query.in(this)
    query.select('.gauge__track').boundingClientRect()
    query.exec((res) => {
      this._gaugeRect = (res && res[0]) || null
      if (this._gaugeRect) this._applyGaugeX(t.clientX || 0)
    })
  },

  onGaugeTouchMove(e) {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    this._applyGaugeX(t.clientX || 0)
  },

  // 松手：把当前值正式落盘并下发一次（拖动期间一直 silent）。
  onGaugeTouchEnd() {
    const gauge = this.data.gauge
    if (!gauge) return
    this._writeGauge(gauge.value, undefined)
  },

  // 点空槽：在该槽位新建图层。
  // 换灯效走原生 picker（见 WXML 的 layer-row__effect），不用 showActionSheet：
  // 灯效有 8 种，而 showActionSheet 的 itemList 上限是 6 项。
  onLayerCardTap(e) {
    const si = Number(e.currentTarget.dataset.si)
    const li = Number(e.currentTarget.dataset.li)
    const step = this.data.groups[this.data.activeGroup].steps[si]
    const layer = step && step.layers && step.layers[li]
    if (!layer || !layer.empty) return
    this.onAddLayer(e)
  },


  // 灯珠网格渲染模型：按 state 渲染（空/选中/占用/拖选起终/拖选中间）。
  // occupied: 其他组占用的格号集合；dragRange: [min,max] 拖选临时区间。
  _buildLedCells(group, ledCount, occupied, dragRange) {
    const cells = []
    const empty = !group || group.ledStart === 0xff || group.ledEnd === 0xff
    const s = group ? group.ledStart : 0
    const e = group ? group.ledEnd : -1
    const hasDrag = dragRange && dragRange[1] >= dragRange[0]
    const dStart = hasDrag ? dragRange[0] : -1
    const dEnd = hasDrag ? dragRange[1] : -1
    for (let i = 0; i < ledCount; i++) {
      let state = 'empty'
      if (occupied && occupied.has(i)) state = 'occupied'
      else if (hasDrag) {
        if (i === dStart) state = 'drag-start'
        else if (i === dEnd) state = 'drag-end'
        else if (i > dStart && i < dEnd) state = 'drag-mid'
        else state = 'empty'
      } else if (!empty && i >= s && i <= e) {
        state = 'selected'
      }
      cells.push({ i, state })
    }
    return cells
  },

  // 其他 4 组占用的格号集合（空组 255 不计入）。用于拖选时灰显不可选格。
  _computeOccupied(exceptIndex) {
    const set = new Set()
    const ledMax = LIMITS.ledsPerPinMax
    this.data.groups.forEach((g, idx) => {
      if (idx === exceptIndex) return
      if (!g || g.ledStart === 0xff || g.ledEnd === 0xff) return
      for (let i = g.ledStart; i <= g.ledEnd && i < ledMax; i++) set.add(i)
    })
    return set
  },

  // 标记编辑态：组装配置 → 校验 → 落盘 Storage → 安排下发（autoSync）。
  // opts.immediate：离散动作（灯带开关）跳过防抖立即发；输入框/滑块保持防抖合并。
  // 校验/编码失败时静默跳过（编辑中间态的瞬时非法是常态，避免刷屏 Toast）。
  _markDirty(opts) {
    if (!this._deviceId) return
    const pinConfig = {
      pin: this.data.pin,
      configured: true,
      name: this.data.pinName,
      power: this.data.power,
      img: this.data.img,
      groups: this.data.groups.map(vmToGroup),
    }
    const base = getDeviceConfig(this._deviceId)
    const pins = (base && Array.isArray(base.pins) ? base.pins : []).filter((p) => p && p.pin !== this.data.pin)
    pins.push(pinConfig)
    pins.sort((a, b) => a.pin - b.pin)
    const config = { version: CONFIG_VERSION, pins }

    const verr = validateConfig(config)
    if (verr) return
    let blob
    try {
      blob = encodeConfigBlob(config)
    } catch (err) {
      return
    }
    saveDeviceConfig(this._deviceId, config)
    autoSync.schedule(this._deviceId, config, opts)
  },

  // 离开拦截：仅在同步在途（防抖窗口 <500ms 或下发中）时提示「正在同步」；
  // 其余情况改动已落盘且 autoSync 全局存活，离开不丢数据，无需拦截。
  _syncUnloadGuard() {
    if (typeof wx === 'undefined' || !wx.enableAlertBeforeUnload) return
    if (this.data.syncState === 'syncing') {
      wx.enableAlertBeforeUnload({ message: '正在同步，确定离开？' })
    } else {
      wx.disableAlertBeforeUnload({})
    }
  },

  // 状态条「失败·重试」点击 → 立即重发。
  onSyncRetry() {
    autoSync.retry()
  },

  // 替换 activeGroup 的 VM（不可变更新）：mutator 直接在克隆上改，返回后写回。
  _editActiveGroup(mutator, opts) {
    const groups = this.data.groups.slice()
    const group = Object.assign({}, groups[this.data.activeGroup])
    const steps = (group.steps || []).map((s) => Object.assign({}, s))
    mutator(group, steps)
    group.steps = steps
    groups[this.data.activeGroup] = group
    this.setData({ groups })
    this._refreshStepAxis()
    // 刻度轴开着且改的是正在调的那个量 → 位置/文本已由拖动处就地更新，无需再算。
    if (!(opts && opts.silent)) this._markDirty()
  },

  // 竖向时间轴左轴的派生数据：每段起始时刻 = 前序 duration 累加（含本段时长），
  // 节点环色取该段首个图层灯效的主题色（空阶段给空串，由 CSS 兜底灰环）。
  _refreshStepAxis() {
    const group = this.data.groups[this.data.activeGroup]
    const steps = (group && group.steps) || []
    let acc = 0
    const stepAxis = steps.map((step) => {
      const layers = step.layers || []
      const first = layers.find((l) => l && !l.empty && l.effect)
      const axis = {
        startAt: Math.round(acc * 10) / 10,
        color: first ? charts.effectColor(first.effect) : '',
        allEmpty: !first,
      }
      acc += Math.max(0.1, Number(step.duration) || 1)
      return axis
    })
    this.setData({ stepAxis, stepsTotal: Math.round(acc * 10) / 10 })
  },

  // ---- 顶部 -------------------------------------------------------------------

  onPinNameInput(e) {
    this.setData({ pinName: e.detail.value })
    this._markDirty()
  },

  onPowerChange(e) {
    if (!this.data.masterPower) return // 设备关机时不可切换（ADR-0032，WXML 已 disabled）
    this.setData({ power: e.detail.value })
    // 灯带开关是离散动作：跳过防抖立即下发（ADR-0029）。
    this._markDirty({ immediate: true })
  },

  // ---- 引脚类型切换（灯带 / 模块线，ADR-0039） ----

  // 类型下拉（picker）：值即下标 0=灯带 / 1=LED 模块 / 2=舵机模块。
  // 后两者线上同值（pin.type = MODULE），差别只在本地 moduleKind（ADR-0040）。
  onPinTypeChange(e) {
    const index = Number(e.detail.value)
    const option = PIN_TYPE_OPTIONS[index] || PIN_TYPE_OPTIONS[0]
    this.onPinTypeToggle({
      currentTarget: { dataset: { value: option.pinType, kind: option.moduleKind } },
    })
  },

  // 切换引脚类型 / 模块种类：立即落盘 pin.type → autoSync 下发整机配置（模块线
  // group_count=0 已由 configCodec 处理）；灯组配置与两种模块配置都保留，切回来
  // 原编辑器恢复且数据不丢（ADR-0040 §3）。
  onPinTypeToggle(e) {
    if (!this._deviceId) return
    const ds = e.currentTarget.dataset
    const nextType = Number(ds.value)
    if (nextType !== PIN_TYPE.STRIP && nextType !== PIN_TYPE.MODULE) return
    if (nextType === PIN_TYPE.MODULE && this.data.moduleUnsupported) {
      wx.showToast({ title: '该设备不支持外设模块', icon: 'none' })
      return
    }
    const nextKind =
      nextType === PIN_TYPE.MODULE ? (ds.kind === MODULE_KIND.SERVO ? MODULE_KIND.SERVO : MODULE_KIND.LED) : null
    const pin = this.data.pin
    const base = getDeviceConfig(this._deviceId)
    const allPins = (base && Array.isArray(base.pins) ? base.pins : [])
    const existing = allPins.find((p) => p && p.pin === pin)
    const pinEntry = existing ? Object.assign({}, existing) : { pin }
    pinEntry.type = nextType
    const pins = allPins.filter((p) => p && p.pin !== pin)
    pins.push(pinEntry)
    pins.sort((a, b) => a.pin - b.pin)
    const config = { version: CONFIG_VERSION, pins }
    const verr = validateConfig(config)
    if (verr) return
    saveDeviceConfig(this._deviceId, config)
    autoSync.schedule(this._deviceId, config)
    this.setData({
      pinType: nextType,
      moduleKind: nextKind || MODULE_KIND.LED,
      pinTypeIndex: pinTypeIndex(nextType, nextKind),
    })
    // 两种编辑器共用 gauge 这一个槽位：换类型时先收起，否则切过去会看到
    // 指向另一套数据的轴。灯效面板同理（它的目标是灯带/模块的图层与效果）。
    this._resetGauge()
    this.setData({ moduleEffectPickerOpen: false, effectPickerOpen: false, effectPickerTarget: null })
    if (nextType === PIN_TYPE.MODULE) {
      const slot = normalizeModuleSlot(moduleStore.getModuleConfig(this._deviceId, pin))
      this.setData({
        moduleConfig: normalizeModuleConfig(slot.led),
        servoConfig: normalizeServoConfig(slot.servo),
      })
      this._refreshModuleVM(0)
      this._refreshServoVM()
      // 舵机不下发，同步状态恒为"仅本机"（ADR-0040 §1）。
      this.setData({ servoStoreState: 'local' })
    }
  },

  // 模块种类切换（LED ⇄ 舵机）：同一根模块线换种类。两种配置都留在槽里，
  // 只改 moduleKind 并落盘槽（写本机 Storage，不触网）。
  // 从 LED 切到舵机时确认一次：舵机配置不下发、设备不会有反应，必须先讲清。
  onModuleKindChange(e) {
    if (!this._deviceId) return
    const kind = e.currentTarget.dataset.kind === MODULE_KIND.SERVO ? MODULE_KIND.SERVO : MODULE_KIND.LED
    if (kind === this.data.moduleKind) return
    const apply = () => {
      this._resetGauge()
      this.setData({ moduleEffectPickerOpen: false })
      this._saveModuleSlot(kind)
      this.setData({
        moduleKind: kind,
        pinTypeIndex: pinTypeIndex(this.data.pinType, kind),
        servoStoreState: kind === MODULE_KIND.SERVO ? 'local' : 'idle',
      })
      this._refreshServoVM()
    }
    if (kind === MODULE_KIND.SERVO) {
      wx.showModal({
        title: '切换到舵机模块',
        content: '舵机固件尚未支持：配置只保存在本机，不会下发到设备、设备也不会有动作。确定切换？',
        success: (res) => {
          if (res.confirm) apply()
        },
      })
      return
    }
    apply()
  },

  // 把当前引脚的槽写回 moduleStore：moduleKind + 两种配置原样打包。
  // LED 配置在每次下发成功时也会单独写回（_writeModuleConfig），这里负责
  // 种类标记与舵机分包——两者都不走 BLE。
  // opts.led：下发路径传"刚编码成功的那份"，避免连点时把页面上更新的值覆盖掉。
  _saveModuleSlot(kind, opts) {
    if (!this._deviceId) return
    const o = opts || {}
    const slot = {
      moduleKind: kind === undefined ? this.data.moduleKind : kind,
      led: o.led !== undefined ? o.led : this.data.moduleConfig || null,
      servo: this.data.servoConfig || null,
    }
    moduleStore.saveModuleConfig(this._deviceId, this.data.pin, slot)
  },

  // 舵机页 VM 重算：步骤列表（角度环）+ 共享时间轴左轴 + 总时长。
  _refreshServoVM() {
    const cfg = this.data.servoConfig
    if (!cfg) {
      this.setData({ servoSteps: [], servoStepAxis: [], servoStepsTotal: 0 })
      return
    }
    const steps = (cfg.steps || []).map((_, si) => servoStepVM(cfg, si))
    const axis = moduleAxisVM(cfg)
    this.setData({ servoSteps: steps, servoStepAxis: axis.axis, servoStepsTotal: axis.total })
  },

  // 模块页 VM 重算：灯组（= 通道）列表、每步的当前通道效果、共享时间轴左轴。
  // 所有模块编辑都收敛到这里，避免"改了 moduleConfig 却只刷新了半边界面"。
  _refreshModuleVM(groupIndex) {
    const mc = this.data.moduleConfig
    if (!mc) {
      this.setData({ moduleGroups: [], moduleSteps: [], moduleStepAxis: [], moduleStepsTotal: 0 })
      return
    }
    const active = clampInt(groupIndex === undefined ? this.data.moduleActiveGroup : groupIndex, 0, mc.channelCount - 1)
    const steps = mc.steps.map((_, si) => moduleStepVM(mc, si, active))
    const axis = moduleAxisVM(mc)
    this.setData({
      moduleGroups: moduleGroupsVM(mc),
      moduleSteps: steps,
      moduleActiveGroup: active,
      moduleStepAxis: axis.axis,
      moduleStepsTotal: axis.total,
    })
  },

  // 切灯组（= 换通道）：时间轴不重建，只换每步显示的那一路效果。
  onPickModuleGroup(e) {
    const index = Number(e.currentTarget.dataset.group)
    if (!this.data.moduleConfig) return
    if (index === this.data.moduleActiveGroup) return
    this._resetGauge()
    this.setData({ moduleEffectPickerOpen: false })
    this._refreshModuleVM(index)
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 通道数（= 灯组数）：增删通道时同步裁剪/补齐名字与每步通道列表。
  onModuleChannelCountChange(e) {
    const mc = this.data.moduleConfig
    if (!mc) return
    const v = clampInt(e.detail.value, 1, MODULE_CHANNEL_MAX)
    const names = (mc.channelNames || []).slice(0, v)
    while (names.length < v) names.push(nextModuleGroupName(names))
    const steps = mc.steps.map((s) => {
      const channels = (s.channels || []).slice(0, v)
      while (channels.length < v) channels.push({ effect: null, params: {} })
      return Object.assign({}, s, { channels, moduleEffect: null })
    })
    // 当前灯组可能被裁掉：收到新的末位。
    const active = Math.min(this.data.moduleActiveGroup, v - 1)
    this._resetGauge()
    this.setData({ moduleConfig: Object.assign({}, mc, { channelCount: v, channelNames: names, steps }) })
    this._refreshModuleVM(active)
    this._commitModuleConfig()
  },

  onModuleStepCountChange(e) {
    const mc = this.data.moduleConfig
    if (!mc) return
    const v = clampInt(e.detail.value, 1, MODULE_STEP_MAX)
    this._resizeModuleSteps(mc, v)
  },

  // 添加一步（追加到末尾）：时长/淡入/循环取默认，各通道熄灭。
  onAddModuleStep() {
    const mc = this.data.moduleConfig
    if (!mc) return
    if (mc.steps.length >= MODULE_STEP_MAX) {
      wx.showToast({ title: `每模块最多 ${MODULE_STEP_MAX} 个步骤`, icon: 'none' })
      return
    }
    this._resizeModuleSteps(mc, mc.steps.length + 1)
  },

  // 删除一步：至少留一步（一步都没有的配置模块侧无从播放）。
  onDeleteModuleStep(e) {
    const mc = this.data.moduleConfig
    if (!mc) return
    const si = Number(e.currentTarget.dataset.si)
    if (mc.steps.length <= 1) {
      wx.showToast({ title: '至少保留一个步骤', icon: 'none' })
      return
    }
    this._resetGauge()
    const steps = mc.steps.filter((_, i) => i !== si)
    this.setData({ moduleConfig: Object.assign({}, mc, { stepCount: steps.length, steps }) })
    this._refreshModuleVM()
    this._commitModuleConfig()
  },

  // 步数伸缩的共用实现：裁剪多余步骤 / 按当前通道数补齐新步骤。
  _resizeModuleSteps(mc, v) {
    const steps = (mc.steps || []).slice(0, v)
    while (steps.length < v) {
      steps.push({
        duration: 3,
        fade: 0,
        loopMode: 1,
        moduleEffect: null,
        channels: Array.from({ length: mc.channelCount }, () => ({ effect: null, params: {} })),
      })
    }
    this.setData({ moduleConfig: Object.assign({}, mc, { stepCount: steps.length, steps }) })
    this._refreshModuleVM()
    this._commitModuleConfig()
  },

  // 每步的共享字段：时长 / 淡入 / 循环模式（全通道共用一条时间轴）。
  onModuleStepField(e) {
    const mc = this.data.moduleConfig
    if (!mc) return
    const si = Number(e.currentTarget.dataset.si)
    const field = e.currentTarget.dataset.field
    const raw = e.detail.value
    let value = Number(raw)
    if (field === 'duration') value = clampInt(value, LIMITS.stepDurationMin, LIMITS.stepDurationMax)
    else if (field === 'fade') value = clampInt(value, 0, 255)
    else if (field === 'loopMode') value = clampInt(value, 0, 2)
    const steps = mc.steps.map((s, i) => (i === si ? Object.assign({}, s, { [field]: value }) : s))
    this.setData({ moduleConfig: Object.assign({}, mc, { steps }) })
    this._refreshModuleVM()
    this._commitModuleConfig()
  },

  // 灯效面板：点某一步的灯效方块打开（编辑的是**当前灯组**在这一步的效果）。
  onOpenModuleEffectPicker(e) {
    const si = Number(e.currentTarget.dataset.si)
    if (!this.data.moduleSteps[si]) return
    this._resetGauge()
    this.setData({ moduleEffectPickerOpen: true, moduleEffectPickerStep: si })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  onCloseModuleEffectPicker() {
    this.setData({ moduleEffectPickerOpen: false })
  },

  // 选一个灯效：按 schema 重建该步的参数（换效果即重置参数，与灯带同口径）。
  onPickModuleEffect(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const raw = ds.effect
    const value = raw === undefined || raw === null || raw === '' ? null : String(raw)
    const mc = this.data.moduleConfig
    if (!mc) return
    const active = this.data.moduleActiveGroup
    const steps = mc.steps.map((s, i) => {
      if (i !== si) return s
      const channels = (s.channels || []).slice()
      channels[active] = value
        ? { effect: value, params: defaultModuleEffectParams(value) }
        : { effect: null, params: {} }
      return Object.assign({}, s, { channels, moduleEffect: null })
    })
    this.setData({ moduleConfig: Object.assign({}, mc, { steps }), moduleEffectPickerOpen: false })
    this._refreshModuleVM()
    this._commitModuleConfig()
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 灯效参数：数值参数走刻度轴写回，枚举参数走选项卡。
  onModuleParamOption(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const name = ds.name
    const index = Number(ds.index)
    const field = this._moduleField(si, name)
    if (!field || !field.options) return
    this._writeModuleParam(si, name, field.min + index)
  },

  _moduleField(si, name) {
    const step = this.data.moduleSteps[si]
    return (step && step.fields.find((f) => f.name === name)) || null
  },

  // 把参数值写回 moduleConfig.steps[si].channels[active]，并重算界面。
  // opts.silent：刻度轴拖动中（只更界面，不落盘下发）；松手再发一次。
  _writeModuleParam(si, name, value, opts) {
    const mc = this.data.moduleConfig
    if (!mc) return
    const active = this.data.moduleActiveGroup
    const steps = mc.steps.map((s, i) => {
      if (i !== si) return s
      const channels = (s.channels || []).slice()
      const ch = Object.assign({}, channels[active])
      if (!ch.effect) return s
      ch.params = Object.assign({}, ch.params, { [name]: value })
      channels[active] = ch
      return Object.assign({}, s, { channels })
    })
    this.setData({ moduleConfig: Object.assign({}, mc, { steps }) })
    this._refreshModuleVM()
    if (!(opts && opts.silent)) this._commitModuleConfig()
  },

  // 校验 → 编码 → 下发 → 落盘；顺带刷新模块配置的同步状态。
  _commitModuleConfig() {
    const mc = this.data.moduleConfig
    if (!mc) return
    const next = Object.assign({}, mc, { stepCount: mc.steps.length })
    const verr = validateModuleConfig(next)
    if (verr) return // 编辑中间态的瞬时非法不下发，避免刷屏
    this._writeModuleConfig(this.data.pin, next)
  },

  // ---- 舵机模块编辑（ADR-0040） ------------------------------------------------
  //
  // 与 LED 模块同骨架、不同出口：所有改动只写本机 Storage（moduleStore 的
  // servo 分包），**从不调用 encodeModuleConfig / writeModuleConfig**。
  // 这是 ADR-0040 §1 的实现落点——协议里 module_type = 0x02 只有预留值，
  // 没有 payload 布局，硬发会被主机半结构校验与模块 mc_step.c 双双拒收。

  // 落盘舵机配置：校验通过的完整配置写进槽；失败的中间态只留在页面上。
  // opts.silent：刻度轴拖动中（只更界面，不写 Storage）；松手再存一次。
  _commitServoConfig(next, opts) {
    const cfg = Object.assign({}, next, { stepCount: next.steps.length })
    this.setData({ servoConfig: cfg })
    this._refreshServoVM()
    if (opts && opts.silent) return
    if (validateServoConfig(cfg)) return
    this._saveModuleSlot(MODULE_KIND.SERVO)
    this.setData({ servoStoreState: 'local' })
  },

  // 步数伸缩：裁剪多余步骤 / 按默认值补齐（角度取量程中点，上电不猛甩）。
  _resizeServoSteps(v) {
    const cfg = this.data.servoConfig
    if (!cfg) return
    const steps = (cfg.steps || []).slice(0, v)
    while (steps.length < v) {
      steps.push({
        duration: 3,
        loopMode: 1,
        channels: [{ angle: Math.round(cfg.angleMax / 2) }],
      })
    }
    this._commitServoConfig(Object.assign({}, cfg, { steps }))
  },

  onServoStepCountChange(e) {
    this._resizeServoSteps(clampInt(e.detail.value, 1, SERVO_STEP_MAX))
  },

  onAddServoStep() {
    const cfg = this.data.servoConfig
    if (!cfg) return
    if (cfg.steps.length >= SERVO_STEP_MAX) {
      wx.showToast({ title: `每模块最多 ${SERVO_STEP_MAX} 个步骤`, icon: 'none' })
      return
    }
    this._resizeServoSteps(cfg.steps.length + 1)
  },

  onDeleteServoStep(e) {
    const cfg = this.data.servoConfig
    if (!cfg) return
    if (cfg.steps.length <= 1) {
      wx.showToast({ title: '至少保留一个步骤', icon: 'none' })
      return
    }
    const si = Number(e.currentTarget.dataset.si)
    this._resetGauge()
    this._commitServoConfig(Object.assign({}, cfg, { steps: cfg.steps.filter((_, i) => i !== si) }))
  },

  // 每步的共享字段：时长（= 转动用时）/ 循环模式。
  onServoStepField(e) {
    const cfg = this.data.servoConfig
    if (!cfg) return
    const si = Number(e.currentTarget.dataset.si)
    const field = e.currentTarget.dataset.field
    let value = Number(e.detail.value)
    if (field === 'duration') value = clampInt(value, LIMITS.stepDurationMin, LIMITS.stepDurationMax)
    else if (field === 'loopMode') value = clampInt(value, 0, 2)
    else return
    const steps = cfg.steps.map((s, i) => (i === si ? Object.assign({}, s, { [field]: value }) : s))
    this._commitServoConfig(Object.assign({}, cfg, { steps }))
  },

  // 量程切换（180° / 270°）：量程是模块属性，改小后已有角度一起钳到新上限。
  onServoAngleMaxChange(e) {
    const cfg = this.data.servoConfig
    if (!cfg) return
    const raw = e && e.detail ? e.detail.value : e
    const angleMax = clampInt(raw, 1, SERVO_ANGLE_MAX_OPTIONS[SERVO_ANGLE_MAX_OPTIONS.length - 1])
    if (angleMax === cfg.angleMax) return
    this._resetGauge()
    const steps = cfg.steps.map((s) => ({
      duration: s.duration,
      loopMode: s.loopMode,
      channels: (s.channels || []).map((c) => ({ angle: clampInt(c.angle, SERVO_ANGLE_MIN, angleMax) })),
    }))
    this._commitServoConfig(Object.assign({}, cfg, { angleMax, steps }))
  },

  // 刻度轴写回：只认两种舵机轴（角度 / 时长）。角度写进该步的通道 0。
  _writeServoGauge(gauge, value, opts) {
    const cfg = this.data.servoConfig
    if (!cfg) return
    if (gauge.kind === 's-duration') {
      const steps = cfg.steps.map((s, i) =>
        i === gauge.si ? Object.assign({}, s, { duration: clamp(value, LIMITS.stepDurationMin, LIMITS.stepDurationMax) }) : s
      )
      this._commitServoConfig(Object.assign({}, cfg, { steps }), opts)
      return
    }
    const angle = clampInt(value, SERVO_ANGLE_MIN, cfg.angleMax)
    const steps = cfg.steps.map((s, i) => {
      if (i !== gauge.si) return s
      const channels = (s.channels || []).slice()
      channels[0] = { angle }
      return Object.assign({}, s, { channels })
    })
    this._commitServoConfig(Object.assign({}, cfg, { steps }), opts)
  },

  // 写入某引脚的模块 CONFIG：编码 → moduleConfigClient.writeModuleConfig → 落盘 moduleStore。
  // MODULE_UNSUPPORTED 时禁用类型选项并给可读提示；未连接时置 local。
  _writeModuleConfig(pin, configObj) {
    if (!this._deviceId) {
      this.setData({ moduleSyncState: 'local' })
      return
    }
    let bytes
    try {
      bytes = encodeModuleConfig(configObj)
    } catch (e) {
      this.setData({ moduleSyncState: 'failed' })
      return
    }
    this.setData({ moduleSyncState: 'syncing' })
    moduleConfigClient.writeModuleConfig(pin, bytes).then(() => {
      // 落盘整槽（moduleKind + led + servo）：下发只动 LED 分包，舵机分包与
      // 种类标记必须原样带上，否则一次 LED 编辑就会把舵机配置冲掉（ADR-0040 §3）。
      this._saveModuleSlot(undefined, { led: configObj })
      this.setData({ moduleSyncState: 'synced' })
    }).catch((err) => {
      if (isModuleUnsupported(err)) {
        this.setData({ moduleUnsupported: true, moduleSyncState: 'failed' })
        wx.showToast({ title: '该设备不支持外设模块', icon: 'none' })
      } else {
        this.setData({ moduleSyncState: 'failed' })
      }
    })
  },



  // ---- 灯组（默认 1 个，增删都在配置弹窗里；卡片上显示灯珠区间） ----------------

  // 切到指定灯组：重置阶段选中/图层弹窗/拖选态，重建灯珠网格与气泡箭头。
  _activateGroup(index) {
    if (!this.data.groups[index]) return
    if (index === this.data.activeGroup) return
    this._clearGaugeTimer()
    this.setData({ activeGroup: index, gauge: null, gaugeClosing: null, dragging: false, dragRange: null, inCancelZone: false })
    this.setData({ ledCells: this._buildLedCells(this.data.groups[index], this.data.ledCount, this._computeOccupied(index), null) })
    this._refreshStepAxis()
  },

  // 点灯组卡片：直接切组（重建灯珠网格与时间轴）。灯组都平铺着，
  // 没有面板要收，所以点当前组就是无害的空操作。
  onPickGroup(e) {
    const index = Number(e.currentTarget.dataset.group)
    this._activateGroup(index)
  },

  // 打开当前组配置弹窗（灯组方块 + 名称 + 灯珠范围拖选内嵌，修改即推送）。
  onOpenGroupConfig() {
    this.setData({ groupConfigOpen: true, dragging: false, dragRange: null, inCancelZone: false })
    this.setData({ ledCells: this._buildLedCells(this.data.groups[this.data.activeGroup], this.data.ledCount, this._computeOccupied(this.data.activeGroup), null) })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 关闭灯组配置弹窗。
  onCloseGroupConfig() {
    this.setData({ groupConfigOpen: false })
  },

  // 弹窗里加一个灯组：编号取"下一个没被占用的序号"，名字按它生成。
  // 新组追加在末尾并直接切过去——加完就能接着配灯珠范围，不用再点一次。
  onAddGroup() {
    if (this.data.groups.length >= LIMITS.groupsPerPinMax) {
      wx.showToast({ title: `最多 ${LIMITS.groupsPerPinMax} 个灯组`, icon: 'none' })
      return
    }
    const groups = this.data.groups.concat(defaultGroup(nextGroupName(this.data.groups)))
    // 当前组换成新组：旧组上开着的刻度轴必须收起，否则它会指向别的组的量。
    this._clearGaugeTimer()
    this.setData({ groups, activeGroup: groups.length - 1, gauge: null, gaugeClosing: null, dragging: false, dragRange: null, inCancelZone: false })
    this.setData({ ledCells: this._buildLedCells(groups[groups.length - 1], this.data.ledCount, this._computeOccupied(groups.length - 1), null) })
    this._refreshStepAxis()
    this._markDirty()
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  // 弹窗里删一个灯组：至少留一个（引脚至少要有一组灯效）。
  // 删的非当前组时当前组下移一格；删的正是当前组则原地补位（末组收敛到最后一格）。
  onDeleteGroup(e) {
    const index = Number(e.currentTarget.dataset.group)
    const groups = this.data.groups
    if (!groups[index]) return
    if (groups.length <= 1) {
      wx.showToast({ title: '至少保留一个灯组', icon: 'none' })
      return
    }
    const next = groups.filter((_, i) => i !== index)
    // 删掉当前组时下标原地不动（末组则前移一格）；删的是前面的组，当前组跟着前移。
    const activeGroup = clamp(index < this.data.activeGroup ? this.data.activeGroup - 1 : this.data.activeGroup, 0, next.length - 1)
    this._clearGaugeTimer()
    this.setData({
      groups: next,
      activeGroup,
      gauge: null,
      gaugeClosing: null,
      dragging: false,
      dragRange: null,
      inCancelZone: false,
    })
    this.setData({ ledCells: this._buildLedCells(next[activeGroup], this.data.ledCount, this._computeOccupied(activeGroup), null) })
    this._refreshStepAxis()
    this._markDirty()
  },

  onGroupNameInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const groups = this.data.groups.slice()
    if (!groups[index]) return
    groups[index] = Object.assign({}, groups[index], { name: e.detail.value })
    this.setData({ groups })
    this._markDirty()
  },

  // ---- 灯珠范围拖选（#31） ---------------------------------------------------
  // 长按 300ms 或拖动超 8px 激活（纯点击不触发，避免误改）；
  // 激活后 touchmove 按每格真实 rect 反查格号，实时渲染蓝框/浅蓝条；
  // 松手拖出网格底部（红色取消区）→ 回滚保留上次，否则写回区间。

  onLedTouchStart(e) {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    this._pressStart = { x: t.clientX, y: t.clientY }
    this._dragActive = false
    this._inCancel = false
    this._rectsReady = false
    // 查询网格 + 每格真实 rect（偏移问题的根治：不假设列数）。
    const query = wx.createSelectorQuery()
    query.in(this)
    query.select('.led-grid').boundingClientRect()
    query.selectAll('.led-cell').boundingClientRect()
    query.exec((res) => {
      this._gridRect = res && res[0]
      this._cellRects = (res && res[1]) || []
      this._rectsReady = true
    })
    // 窗口高度（取消区几何用）。
    try {
      const si = wx.getSystemInfoSync()
      this._winH = (si && si.windowHeight) || 667
    } catch (e) {
      this._winH = 667
    }
    // 长按计时：1s 未松手则激活（唯一激活路径）。
    this._clearLongPress()
    this._longPressTimer = setTimeout(() => {
      if (this._dragActive) return
      this._activateDrag(this._pressStart.x, this._pressStart.y)
    }, LONG_PRESS_MS)
  },

  // 激活拖选：占用检查 → 快照 → 进入 dragging。起点即占用格则不激活。
  _activateDrag(clientX, clientY) {
    if (this._dragActive || !this._rectsReady) return
    const occupied = this._computeOccupied(this.data.activeGroup)
    const anchor = indexFromRects(clientX, clientY, this._cellRects)
    if (occupied.has(anchor)) return
    const g = this.data.groups[this.data.activeGroup]
    this._dragBefore = { ledStart: g.ledStart, ledEnd: g.ledEnd }
    this._dragAnchor = anchor
    this._occupied = occupied
    this._dragRange = [anchor, anchor]
    this._lastRangeKey = anchor + '-' + anchor
    this._dragActive = true
    this._clearLongPress()
    this.setData({ dragging: true, inCancelZone: false, dragRange: [anchor, anchor] })
    this.setData({ ledCells: this._buildLedCells(g, this.data.ledCount, occupied, [anchor, anchor]) })
  },

  onLedTouchMove(e) {
    if (!this._dragActive) return // 未激活（未长按 1s）：移动不触发，杜绝误拖
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    // 取消区：拖到屏幕下方半透明覆盖层。
    const inCancel = inCancelZone(t.clientY, this._winH)
    if (inCancel !== this._inCancel) {
      this._inCancel = inCancel
      this.setData({ inCancelZone: inCancel })
    }
    if (inCancel) return
    const i = indexFromRects(t.clientX, t.clientY, this._cellRects)
    const a = this._dragAnchor
    // 路径检查：anchor→i 的连续区间内遇到占用格就截断（停在占用格前一格），
    // 不跳过灰色格继续扩展（手指快速划过灰色格时也能正确停在边界）。
    let lo = Math.min(a, i)
    let hi = Math.max(a, i)
    let blocked = false
    for (let j = lo; j <= hi; j++) {
      if (this._occupied.has(j)) {
        blocked = true
        if (a < i) hi = j - 1 // 向下拖：停在占用格前一格
        else lo = j + 1 // 向上拖：停在占用格后一格
        break
      }
    }
    if (blocked && lo > hi) return // 整个路径都是占用格，不扩展
    const range = [lo, hi]
    const key = range[0] + '-' + range[1]
    if (key === this._lastRangeKey) return // 区间未变，跳过重渲染
    this._dragRange = range
    this._lastRangeKey = key
    this.setData({ dragRange: range })
    this.setData({ ledCells: this._buildLedCells(this.data.groups[this.data.activeGroup], this.data.ledCount, this._occupied, range) })
  },

  onLedTouchEnd(e) {
    this._clearLongPress()
    if (!this._dragActive) return // 纯点击/短触：不触发拖选，配置不变
    const cancelled = this._inCancel || (e && e.type === 'touchcancel')
    const range = this._dragRange
    const groups = this.data.groups.slice()
    const group = Object.assign({}, groups[this.data.activeGroup])
    if (cancelled) {
      // 回滚到拖拽前快照，保留上次选中。
      group.ledStart = this._dragBefore.ledStart
      group.ledEnd = this._dragBefore.ledEnd
    } else if (range) {
      group.ledStart = range[0]
      group.ledEnd = range[1]
    }
    groups[this.data.activeGroup] = group
    this.setData({ groups, dragging: false, dragRange: null, inCancelZone: false })
    this.setData({ ledCells: this._buildLedCells(group, this.data.ledCount, this._computeOccupied(this.data.activeGroup), null) })
    if (!cancelled) this._markDirty()
    this._resetDragState()
  },

  _clearLongPress() {
    if (this._longPressTimer) {
      clearTimeout(this._longPressTimer)
      this._longPressTimer = null
    }
  },

  _resetDragState() {
    this._dragActive = false
    this._dragBefore = null
    this._dragRange = null
    this._occupied = null
    this._inCancel = false
    this._lastRangeKey = null
  },

  // 一键清除当前组灯珠选择（设 255 空哨兵）。
  onClearLeds() {
    const groups = this.data.groups.slice()
    const group = Object.assign({}, groups[this.data.activeGroup], { ledStart: 0xff, ledEnd: 0xff })
    groups[this.data.activeGroup] = group
    this.setData({ groups })
    this.setData({ ledCells: this._buildLedCells(group, this.data.ledCount, this._computeOccupied(this.data.activeGroup), null) })
    this._markDirty()
  },

  noop() {},

  // ---- 预设（ADR-0038）：存为 / 应用，五级共用 ----
  //
  // 入口分布：
  //   引脚级 → 顶部舞台「预设」钮
  //   灯组级 → 灯组标题行「预设」
  //   阶段级 → 阶段卡头（长按阶段卡才出，避免每张卡都塞一排小按钮）
  //   灯效级 → 灯效磁贴面板里选中的那个灯效（存）/ 面板底部「应用灯效预设」
  //
  // _presetTarget 是面板打开时的上下文快照（{ si, li, slot }），
  // 因为面板开着时页面 data 仍可能变（例如 autoSync 回调），套错位置代价高。

  _openPreset(mode, scope, opts) {
    const o = opts || {}
    // 上下文快照只在这里定：调用方通过 opts.target 传，不先写 this._presetTarget
    // 再调本函数（那样会被这里覆盖成 null）。
    this._presetTarget = o.target || null
    const labels = { device: '整机', pin: '引脚', group: '灯组', step: '阶段', effect: '灯效' }
    const lv = labels[scope] || ''
    this.setData({
      presetOpen: true,
      presetMode: mode,
      presetScope: scope,
      presetTitle: `${mode === 'save' ? '存为' : '应用'}${lv}预设`,
      presetHint: o.hint || '',
      // 存的时候先把当前载荷抓成快照，面板输入期间即使页面刷新也用这一份。
      presetDraft: mode === 'save' ? o.payload || null : null,
    })
  },

  // 顶部「预设」钮：存为 / 应用两个动作放同一个选择器里，
  // 舞台顶栏只放一个钮（那里空间被返回钮和胶囊夹着，塞两个会挤）。
  onOpenPinPresetMenu() {
    const actions = this._deviceId
      ? ['存为引脚预设', '应用引脚预设']
      : ['存为引脚预设']
    wx.showActionSheet({
      itemList: actions,
      success: (res) => {
        if (res.tapIndex === 0) this.onOpenPinPresetSave()
        else if (res.tapIndex === 1) this.onOpenPinPresetApply()
      },
    })
  },

  onOpenPinPresetSave() {
    const pinConfig = this._currentPinConfig()
    if (!pinConfig) return
    this._openPreset('save', 'pin', {
      payload: extractPreset('pin', pinConfig),
      hint: `会把「${this.data.pinName}」的 ${this.data.groups.length} 个灯组与灯带开关存下来（不含名称/图片）。`,
    })
  },

  onOpenPinPresetApply() {
    this._openPreset('apply', 'pin', {
      hint: `应用到「${this.data.pinName}」，覆盖该引脚当前的灯组与开关。`,
    })
  },

  onOpenGroupPresetMenu() {
    const actions = ['存为灯组预设', '应用灯组预设']
    wx.showActionSheet({
      itemList: actions,
      success: (res) => {
        if (res.tapIndex === 0) this.onOpenGroupPresetSave()
        else if (res.tapIndex === 1) this.onOpenGroupPresetApply()
      },
    })
  },

  onOpenGroupPresetSave() {
    const group = this._currentGroupStorage()
    if (!group) return
    this._openPreset('save', 'group', {
      payload: extractPreset('group', group),
      hint: '只存阶段序列；灯珠区间与名称留在本机，套用时保留目标组的。',
    })
  },

  onOpenGroupPresetApply() {
    this._openPreset('apply', 'group', {
      hint: `覆盖「${this._currentGroupStorage().name}」的阶段列表，灯珠区间与名称不变。`,
    })
  },

  // 阶段卡头的「⋯」：存/应用这一段。卡头已经挤了序号、名称输入、删除，
  // 所以两个动作收进选择器（与顶部引脚级入口同一套交互）。
  onOpenStepPresetMenu(e) {
    const si = Number(e.currentTarget.dataset.si)
    wx.showActionSheet({
      itemList: ['存为阶段预设', '应用阶段预设'],
      success: (res) => {
        const fake = { currentTarget: { dataset: { si } } }
        if (res.tapIndex === 0) this.onOpenStepPresetSave(fake)
        else if (res.tapIndex === 1) this.onOpenStepPresetApply(fake)
      },
    })
  },

  // 阶段级：卡头按钮。存的是"这一段的时长+两层图层"。
  onOpenStepPresetSave(e) {
    const si = Number(e.currentTarget.dataset.si)
    const steps = this.data.groups[this.data.activeGroup].steps
    const step = steps[si]
    if (!step) return
    this._openPreset('save', 'step', {
      target: { si },
      payload: extractPreset('step', vmToStep(step)),
      hint: '只存这一段的时长与两层图层；阶段名不随预设走。',
    })
  },

  // 阶段级应用：默认追加到当前组末尾，满员则只能替换（ADR-0038 §5）。
  onOpenStepPresetApply(e) {
    const si = Number(e.currentTarget.dataset.si)
    const steps = this.data.groups[this.data.activeGroup].steps
    const full = steps.length >= LIMITS.stepsPerGroupMax
    this._openPreset('apply', 'step', {
      target: { si },
      hint: full
        ? `当前已有 ${LIMITS.stepsPerGroupMax} 个阶段（上限），应用后替换第 ${si + 1} 段。`
        : '应用后追加到本组末尾。',
    })
  },

  // 灯效级：从灯效磁贴面板进入（currentEffectId 是被编辑的那个）。
  onOpenEffectPresetSave() {
    const target = this.data.lightPickerTarget || this.data.effectPickerTarget
    if (!target) return
    const step = this.data.groups[this.data.activeGroup].steps[target.si]
    const layer = step && step.layers && step.layers[target.li]
    if (!layer || layer.empty) return
    this._openPreset('save', 'effect', {
      target: { si: target.si, li: target.li, slot: layer.slot },
      payload: extractPreset('effect', { effect: layer.effect, params: fieldsToParams(layer.fields) }),
      hint: '只存这一个图层的灯效与全部参数；槽位不变。',
    })
  },

  onOpenEffectPresetApply() {
    const target = this.data.effectPickerTarget
    if (!target) return
    this._openPreset('apply', 'effect', {
      target: { si: target.si, li: target.li },
      hint: '覆盖当前图层的灯效与参数。',
    })
  },

  onClosePreset() {
    this.setData({ presetOpen: false })
  },

  // 面板回传「存」：校验 → 落本机 → 提示。
  onPresetSave(e) {
    const { name, description } = e.detail || {}
    const payload = this.data.presetDraft
    const scope = this.data.presetScope
    if (!payload) {
      this.setData({ presetOpen: false })
      return
    }
    const verr = validatePresetPayload(scope, payload)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    const entry = presetStore.addPreset({
      scope,
      name,
      description,
      payload,
      schemaVersion: CONFIG_VERSION,
      meta: { ledCount: this.data.ledCount, protocolVersion: '1.2', firmwareVersion: '' },
    })
    if (!entry) {
      wx.showToast({ title: '预设过大，保存失败', icon: 'none' })
      return
    }
    this.setData({ presetOpen: false })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    wx.showToast({ title: '已存为本机预设', icon: 'none' })
  },

  // 面板回传「应用」：版本/结构校验 → 套到目标 → 落盘下发。
  onPresetApply(e) {
    const preset = e.detail && e.detail.preset
    if (!preset) return
    this._applyPresetToPage(preset)
  },

  // 套用本体：按 scope 分派。所有分支最后都收敛到 _markDirty（落盘 + 下发），
  // 与普通编辑同一条链路——预设不是另一套写入口。
  _applyPresetToPage(preset) {
    const scope = preset.scope
    if (preset.schemaVersion > CONFIG_VERSION) {
      wx.showToast({ title: '预设来自更新版本的小程序，请先升级', icon: 'none' })
      return
    }
    const verr = validatePresetPayload(scope, preset.payload)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    const target = this._presetTarget || {}

    if (scope === 'pin') {
      const ledCount = this.data.ledCount
      const clamped = describeClamped(preset.payload.groups || [], ledCount)
      const next = applyPreset('pin', this._currentPinConfig(), preset.payload, { pin: this.data.pin, ledCount })
      if (!next) return
      this.setData({ presetOpen: false })
      this._loadFromStorageModel(next)
      wx.showToast({
        title: clamped.length ? `已应用（灯珠区间已收窄：${clamped[0]}）` : '已应用引脚预设',
        icon: 'none',
      })
      return
    }

    if (scope === 'group') {
      const group = this._currentGroupStorage()
      if (!group) return
      const next = applyPreset('group', group, preset.payload)
      // 只换当前组的阶段：其他组的灯珠区间/阶段原样保留（整条引脚不动）。
      const groups = this.data.groups.slice()
      groups[this.data.activeGroup] = groupToVM(next, this.data.activeGroup)
      this._clearGaugeTimer()
      this.setData({ presetOpen: false, groups, gauge: null, gaugeClosing: null })
      this.setData({
        ledCells: this._buildLedCells(
          groups[this.data.activeGroup],
          this.data.ledCount,
          this._computeOccupied(this.data.activeGroup),
          null
        ),
      })
      this._refreshStepAxis()
      this._markDirty()
      wx.showToast({ title: '已应用灯组预设', icon: 'none' })
      return
    }

    if (scope === 'effect') {
      const p = preset.payload
      this._editActiveGroup((group, steps) => {
        const si = target.si
        const step = steps[si]
        if (!step) return
        const layers = step.layers.slice()
        // 落目标槽位：优先用面板打开时记的 li；该槽若空则用它的 slot。
        const li = Number.isInteger(target.li) ? target.li : 0
        const slot = layers[li] && !layers[li].empty ? layers[li].slot : li
        layers[slot] = makeLayer(p.effect, p.params, layerLid(slot), slot)
        steps[si] = Object.assign({}, step, { layers })
      })
      this.setData({ presetOpen: false, effectPickerOpen: false, effectPickerTarget: null })
      wx.showToast({ title: '已应用灯效预设', icon: 'none' })
      return
    }

    if (scope === 'step') {
      const p = preset.payload
      const stepsCount = this.data.groups[this.data.activeGroup].steps.length
      const full = stepsCount >= LIMITS.stepsPerGroupMax
      const si = full ? (Number.isInteger(target.si) ? target.si : stepsCount - 1) : stepsCount
      // 阶段载荷的图层次是 {slot, effect, params}（Storage 形状），
      // 页面 VM 要的是 makeLayer 产出的 { fields, ringFields, … }——必须过
      // groupToVM 同一套转换，不能把 storage 图层直接塞进 VM。
      const built = stepPayloadToVM(applyPreset('step', null, p, { name: stageDefaultName(si) }))
      this._editActiveGroup((group, steps) => {
        if (full) steps[si] = Object.assign(built, { sid: steps[si].sid })
        else steps.push(built)
      })
      this.setData({ presetOpen: false })
      this._resetGauge()
      wx.showToast({ title: full ? '已替换该阶段' : '已追加阶段', icon: 'none' })
      return
    }

    wx.showToast({ title: '该级别需在对应页面应用', icon: 'none' })
  },

  // 当前引脚的 Storage 模型（不含页面 VM 字段）：存预设与套用都以它为准。
  _currentPinConfig() {
    if (!this._deviceId) return null
    return {
      pin: this.data.pin,
      configured: true,
      name: this.data.pinName,
      power: this.data.power,
      img: this.data.img,
      groups: this.data.groups.map(vmToGroup),
    }
  },

  _currentGroupStorage() {
    const g = this.data.groups[this.data.activeGroup]
    return g ? vmToGroup(g) : null
  },

  // 把一份完整的引脚 Storage 模型灌回页面（预设套用后的统一入口）。
  _loadFromStorageModel(pinModel) {
    const groups = (pinModel.groups || []).slice(0, LIMITS.groupsPerPinMax).map((g, i) => groupToVM(g, i))
    this._clearGaugeTimer()
    this.setData({
      pinName: pinModel.name || `引脚 ${this.data.pin + 1}`,
      img: pinModel.img || '',
      power: pinModel.power !== false,
      groups: groups.length ? groups : [defaultGroup('灯组 1')],
      activeGroup: 0,
      gauge: null,
      gaugeClosing: null,
      dragging: false,
      dragRange: null,
      inCancelZone: false,
    })
    this.setData({ ledCells: this._buildLedCells(this.data.groups[0], this.data.ledCount, this._computeOccupied(0), null) })
    this._refreshStepAxis()
    this._markDirty()
  },

  // ---- 步骤/图层编辑 ----------------------------------------------------------

  onAddStep() {
    if (this.data.groups[this.data.activeGroup].steps.length >= LIMITS.stepsPerGroupMax) {
      wx.showToast({ title: `每灯组最多 ${LIMITS.stepsPerGroupMax} 个阶段`, icon: 'none' })
      return
    }
    const newSi = this.data.groups[this.data.activeGroup].steps.length
    this._editActiveGroup((group, steps) => {
      steps.push(defaultStep(newSi))
    })
    // 新卡片播放一次淡入；新阶段在最底部，滚动落点交给系统即可。
    this._resetGauge()
    this.setData({ enterIndex: newSi })
    setTimeout(() => {
      if (this.data.enterIndex === newSi) this.setData({ enterIndex: -1 })
    }, 300)
  },

  onDeleteStep(e) {
    const si = Number(e.currentTarget.dataset.si)
    const steps = this.data.groups[this.data.activeGroup].steps
    if (steps.length <= 1) {
      wx.showToast({ title: '至少保留一个阶段', icon: 'none' })
      return
    }
    this._editActiveGroup((group, arr) => {
      arr.splice(si, 1)
    })
    this._resetGauge()
  },

  onStageNameInput(e) {
    const si = Number(e.currentTarget.dataset.si)
    const v = e.detail.value
    this._editActiveGroup((group, steps) => {
      steps[si] = Object.assign({}, steps[si], { name: v })
    })
  },

  // 在指定槽位加图层：点空槽卡片（或「添加图层」占位）把该格填成默认常亮。
  onAddLayer(e) {
    const si = Number(e.currentTarget.dataset.si)
    const step = this.data.groups[this.data.activeGroup].steps[si]
    if (!step) return
    const slot = Number(e.currentTarget.dataset.slot)
    const target = Number.isInteger(slot) && slot >= 0 && slot < LAYER_SLOTS.length
      ? slot
      : this._firstEmptySlot(step)
    if (target === -1) {
      wx.showToast({ title: `每阶段最多 ${LIMITS.layersPerStepMax} 个图层`, icon: 'none' })
      return
    }
    this._editActiveGroup((group, steps) => {
      const layers = (steps[si].layers || []).slice()
      layers[target] = defaultLayer(EFF.SOLID, target)
      steps[si] = Object.assign({}, steps[si], { layers })
    })
  },

  // 第一个空槽下标；两格都占满返回 -1。
  _firstEmptySlot(step) {
    const layers = (step && step.layers) || []
    for (let i = 0; i < LAYER_SLOTS.length; i++) {
      if (!layers[i] || layers[i].empty) return i
    }
    return -1
  },

  // 删除图层：清空该槽位但保留占位，另一层原位不动；两格都空则该阶段不亮。
  onDeleteLayer(e) {
    const si = Number(e.currentTarget.dataset.si)
    const li = Number(e.currentTarget.dataset.li)
    const step = this.data.groups[this.data.activeGroup].steps[si]
    if (!step || !step.layers || !step.layers[li]) return
    this._editActiveGroup((group, steps) => {
      const layers = steps[si].layers.slice()
      const slot = layers[li].slot === undefined ? li : layers[li].slot
      layers[slot] = emptyLayer(slot)
      steps[si] = Object.assign({}, steps[si], { layers })
    })
    this._resetGauge()
  },

  // 点卡头灯效方块：打开磁贴面板（8 种灯效一屏铺开，比原生 picker 好认）。
  onOpenEffectPicker(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const li = Number(ds.li)
    const step = this.data.groups[this.data.activeGroup].steps[si]
    const layer = step && step.layers && step.layers[li]
    if (!layer || layer.empty) return
    this._clearGaugeTimer()
    this.setData({
      effectPickerOpen: true,
      effectPickerTarget: { si, li },
      currentEffectId: layer.effect,
      gauge: null,
      gaugeClosing: null,
    })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

  onCloseEffectPicker() {
    this.setData({ effectPickerOpen: false, effectPickerTarget: null })
  },

  // 磁贴面板里选一个灯效：面板收起，参数区按新 schema 重建。
  onPickEffect(e) {
    const id = Number(e.currentTarget.dataset.effect)
    const target = this.data.effectPickerTarget || {}
    if (!Number.isFinite(target.si) || !Number.isFinite(target.li)) return
    this.setData({ effectPickerOpen: false, effectPickerTarget: null })
    this._selectEffect(target.si, target.li, id)
  },

  // 换灯效的唯一写入口：只换 effect/params，槽位与 lid 保持不变（位置语义，ADR-0033）。
  _selectEffect(si, li, effectId) {
    if (!effectId) return
    this._editActiveGroup((group, steps) => {
      const layers = steps[si].layers.slice()
      const old = layers[li]
      if (!old || old.empty) return
      layers[li] = makeLayer(effectId, null, old.lid, old.slot)
      steps[si] = Object.assign({}, steps[si], { layers })
    })
    this._resetGauge()
  },

  // 枚举参数选项卡：点一下直接换档（不再拖刻度轴），并收起已开着的轴。
  onPickOption(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const li = Number(ds.li)
    const name = ds.name || ''
    const optIndex = Number(ds.index)
    const step = this.data.groups[this.data.activeGroup].steps[si]
    const layer = step && step.layers && step.layers[li]
    const field = layer && (layer.fields || []).find((f) => f.name === name)
    if (!field || !field.options || !Number.isFinite(optIndex)) return
    this._editActiveGroup((group, steps) => {
      const layers = steps[si].layers.slice()
      const next = Object.assign({}, layers[li])
      const fields = next.fields.slice()
      const f = Object.assign({}, fields.find((fd) => fd.name === name))
      applyNumberFieldValue(f, f.min + optIndex)
      const idx = fields.findIndex((fd) => fd.name === name)
      fields[idx] = f
      next.fields = fields
      layers[li] = refreshLayerCard(next)
      steps[si] = Object.assign({}, steps[si], { layers })
    })
    this._resetGauge()
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
  },

    // ---- 颜色弹层（#33） ---------------------------------------------------------
  // rgb 色块点击：打开弹层，定位到目标 field，把最近色带入弹层。
  // 色轮只管色相/饱和度；亮度由图层自己的 brightness 参数控制（固件 scale_rgb 缩放），
  // 所以这里选中色一律按满亮度（v=100）写入，避免两处重复压暗。
  onOpenColorPicker(e) {
    const ds = e.currentTarget.dataset
    const si = Number(ds.si)
    const li = Number(ds.li)
    const fi = Number(ds.fi)
    this._colorPickerTarget = { si, li, fi }
    const field = this._locateField(si, li, fi)
    const hsv = (field && field.value && rgbToHsv(field.value)) || null
    this._setPickerHueSat(hsv ? hsv.h : 0, hsv ? hsv.s : 0)
    this.setData({ colorPickerOpen: true, colorPickerTarget: { si, li, fi }, recentColors: getRecentColors() })
    // 色轮画在 canvas 上，节点在 wx:if 内，必须等下一帧再画。
    if (wx.nextTick) wx.nextTick(() => this._drawColorWheel())
  },

  // 色相/饱和度 → 弹层 UI 派生：当前 hex 预览 + 色轮圆点位置。
  // 单一计算点，打开初始化与拖动更新共用，避免两处漂移。
  _setPickerHueSat(hue, sat) {
    // 色相取整到 [0,359]：360 与 0 同色，封顶 359 使圆点稳定停在最后一段不回卷。
    const h = Math.round(Math.max(0, Math.min(359, Number(hue) || 0)))
    const s = Math.round(Math.max(0, Math.min(100, Number(sat) || 0)))
    const hex = rgbToHex(hsvToRgb(h, s, 100)).toUpperCase()
    // 色轮圆点：色相为绕圆角度（0° 指向右，顺时针），饱和度为圆心到边缘的比例。
    const rad = (h * Math.PI) / 180
    // 两位小数取整：cos/sin 的浮点误差会把 50% 算成 49.99999999999999%，样式里没必要。
    const pct = (v) => Math.round(v * 100) / 100 + '%'
    this._pickerHueSat = { h, s }
    this._pickerHex = hex
    this.setData({
      pickerHueSat: { h, s },
      pickerHex: hex,
      pickerUi: { dotX: pct(50 + Math.cos(rad) * (s / 2)), dotY: pct(50 + Math.sin(rad) * (s / 2)) },
    })
  },

  // 色轮作画：绕圆 180 段（每段 2°），每段用"圆心白 → 边缘纯色相"的径向渐变填充，
  // 叠出标准 HSV 色轮。色轮只与几何相关，打开弹层画一次即可。
  _drawColorWheel() {
    if (typeof wx === 'undefined' || !wx.createSelectorQuery) return
    const query = wx.createSelectorQuery().in(this)
    query.select('.color-wheel').fields({ node: true, size: true })
    query.exec((res) => {
      const info = res && res[0]
      if (!info || !info.node) return
      const canvas = info.node
      const ctx = canvas.getContext('2d')
      const dpr = (wx.getSystemInfoSync && wx.getSystemInfoSync().pixelRatio) || 2
      const w = info.width || 240
      const hgt = info.height || w
      canvas.width = w * dpr
      canvas.height = hgt * dpr
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, w, hgt)
      const cx = w / 2
      const cy = hgt / 2
      const r = Math.min(w, hgt) / 2
      const segs = 180
      const stepRad = (Math.PI * 2) / segs
      for (let i = 0; i < segs; i++) {
        const a0 = i * stepRad
        const hue = (i * 360) / segs
        const c = rgbToHex(hsvToRgb(hue, 100, 100)).toUpperCase()
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r)
        grad.addColorStop(0, '#FFFFFF')
        grad.addColorStop(1, c)
        ctx.beginPath()
        // 每段多铺 0.5 个步长，避免相邻扇形之间露白缝。
        ctx.moveTo(cx, cy)
        ctx.arc(cx, cy, r, a0 - stepRad / 2, a0 + stepRad * 1.5)
        ctx.closePath()
        ctx.fillStyle = grad
        ctx.fill()
      }
    })
  },

  // 色轮拖动：start 记录轮盘 rect（后续 move 复用），move 按坐标反解 h/s。
  onPickerTouchStart(e) {
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    const query = wx.createSelectorQuery()
    query.in(this)
    query.select('.picker-wheel').boundingClientRect()
    query.exec((res) => {
      this._wheelRect = (res && res[0]) || null
      this._pickerDragging = true
      this._applyPickerTouch(t)
    })
  },

  onPickerTouchMove(e) {
    if (!this._pickerDragging) return
    const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {}
    this._applyPickerTouch(t)
  },

  // 松手：写回 field（应用颜色 + 持久化最近色），弹层保持打开可继续微调。
  onPickerTouchEnd() {
    if (!this._pickerDragging) return
    this._pickerDragging = false
    const target = this._colorPickerTarget || {}
    if (!Number.isFinite(target.si) || !Number.isFinite(target.li) || !Number.isFinite(target.fi)) return
    this._applyColorHex(target.si, target.li, target.fi, this._pickerHex)
  },

  // 触摸点 → 色轮上的 h/s 更新。rect 未就绪（查询未回）时忽略。
  _applyPickerTouch(t) {
    const rect = this._wheelRect
    if (!rect || !rect.width) return
    const cur = this._pickerHueSat || { h: 0, s: 0 }
    // 坐标相对圆心反解——角度为色相，半径为饱和度。
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const dx = (t.clientX || 0) - cx
    const dy = (t.clientY || 0) - cy
    const radius = rect.width / 2
    const sRatio = Math.max(0, Math.min(1, Math.sqrt(dx * dx + dy * dy) / radius))
    // 圆心（无方向）保持当前色相：atan2(0,0) 恒为 0，会让色相突跳到红。
    const h = sRatio > 0 ? ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360 : cur.h
    this._setPickerHueSat(Math.min(359, h), sRatio * 100)
  },

  // 弹层选色：hex → rgb 写入 target field → 持久化最近色 → 关闭弹层。
  onColorSelected(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
    const target = this._colorPickerTarget || {}
    const si = Number(ds.si !== undefined ? ds.si : target.si)
    const li = Number(ds.li !== undefined ? ds.li : target.li)
    const fi = Number(ds.fi !== undefined ? ds.fi : target.fi)
    const hex = (e && e.detail && e.detail.value) || ds.hex || ''
    if (!Number.isFinite(si) || !Number.isFinite(li) || !Number.isFinite(fi)) return
    this._applyColorHex(si, li, fi, hex)
    this._colorPickerTarget = null
    this.setData({ colorPickerOpen: false, colorPickerTarget: null })
  },

  // 关闭弹层：不写回、不持久化（仅取消）。
  onCloseColorPicker() {
    this._colorPickerTarget = null
    this.setData({ colorPickerOpen: false, colorPickerTarget: null })
  },

  // 单一选色应用点：hex 校验 → rgb 写入 field.value（及派生 fld.hex） → 持久化最近色。
  _applyColorHex(si, li, fi, hex) {
    const rgb = hexToRgb(String(hex || ''))
    if (!rgb) return
    this._editActiveGroup((group, steps) => {
      const layers = steps[si].layers.slice()
      const layer = Object.assign({}, layers[li])
      const fields = layer.fields.slice()
      const f = Object.assign({}, fields[fi])
      f.value = rgb
      f.hex = rgbToHex(rgb)
      fields[fi] = f
      layer.fields = fields
      layers[li] = refreshLayerCard(layer)
      steps[si] = Object.assign({}, steps[si], { layers })
    })
    const hexStr = rgbToHex(rgb)
    if (hexStr) pushRecentColor(hexStr)
  },

  _locateField(si, li, fi) {
    const step = this.data.groups[this.data.activeGroup] && this.data.groups[this.data.activeGroup].steps[si]
    if (!step) return null
    const layer = step.layers[li]
    if (!layer) return null
    return layer.fields[fi] || null
  },

})