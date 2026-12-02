// 设备配置 blob 编解码（T7 / #27）。
//
// WRITE_CONFIG(0x01) / READ_CONFIG(0x02) 的 payload 就是这份 blob，
// 与固件 firmware/src/config.cpp 的 config_encode/config_decode 字节级一致，
// 布局见 protocol/frame-spec.md "配置负载"：
//
//   magic(4 "BTLC") + version(1) + flags(1) + body_len(2 LE) + body + crc16(2 LE)
//   body = 8 个引脚块：type(1) + group_count(1) + 灯组…
//   灯组 = led_start(1) + led_end(1) + step_count(1) + 步骤…
//   步骤 = duration(2 LE) + transition(1) + loop_mode(1) + layer_count(1) + 图层…
//   图层 = effect_id(1) + param_len(1) + params(param_len)
//
// 配置对象（Storage 真相源 / 页面模型）在 wire 字段之外还带 UI 元数据
// （pin.name / pin.configured / group.name），编码时忽略。
// 例外 1：pin.power（灯带开关，ADR-0028）为 false 时该引脚不下发灯组
// （group_count=0），固件侧即"无灯组"→ 清空该灯带；Storage 里灯组配置完整保留。
// 例外 2：pin.type（引脚类型，ADR-0039）决定该引脚接的是灯带还是外设模块线；
// 模块线引脚下发时 group_count 恒为 0，灯组配置同样保留在 Storage。
//
// 仅依赖 ES2017+ 标准 API 与 protocol_gen / frameParser（均不依赖 wx），
// Jest 与小程序运行时双端可用（同 frameParser.js 约束）。

'use strict'

const { crc16Ccitt } = require('./frameParser')
const { EFF, EFFECT_PARAMS, ERR, LIMITS, FRAME, EFF_SEG, LED_EFF_SEG } = require('./protocol_gen')

const CONFIG_VERSION = 2
const CONFIG_MAGIC_LE = 0x434c5442 // "BTLC" 小端
const CONFIG_BLOB_OVERHEAD = 10 // magic4 + 版本1 + flags1 + body_len2 + crc2
const CONFIG_BODY_MAX = FRAME.lenMax - CONFIG_BLOB_OVERHEAD // 固件 CONFIG_BODY_MAX
const PIN_COUNT = LIMITS.pinCount // 8

// 外设类型（预设跨类型校验用，ADR-0039 §5 / #48）。
// 灯带与模块的效果 ID 分段互不重叠，所以"把灯带预设套到模块通道"能当场判出来，
// 而不是静默跑出另一个效果。
const TARGET_STRIP = 'strip'
const TARGET_MODULE = 'module'

// 某效果 ID 属于哪个外设类型；不在任何段内返回 null。
function effectTargetOf(effectId) {
  const id = Number(effectId)
  if (Number.isInteger(id) && id >= EFF_SEG.min && id <= EFF_SEG.max) return TARGET_STRIP
  if (Number.isInteger(id) && id >= LED_EFF_SEG.min && id <= LED_EFF_SEG.max) return TARGET_MODULE
  return null
}

// 引脚类型（ADR-0039）：灯带渲染灯珠，模块线把配置转发给子 MCU。
// 与固件 config.h 的 CONFIG_PIN_* 同值；wire 上是每引脚块的首字节。
const PIN_TYPE = { STRIP: 0, MODULE: 1 }

// "该阶段不亮" 的 wire 替身：单层常亮纯黑（brightness 0）。固件要求 layer_count ≥ 1，
// 两槽都空时下发这一层，渲染结果与"零图层"一致（ADR-0033）。
const BLACK_LAYER = { effect: EFF.SOLID, params: { color: [0, 0, 0], brightness: 0 } }

// effect id ↔ name 互查（EFF 只有 name→id，这里补反向表）。
const NAME_BY_ID = {}
for (const name of Object.keys(EFF)) NAME_BY_ID[EFF[name]] = name

function effectName(effectId) {
  return NAME_BY_ID[effectId] || null
}

// 带错误码的错误：页面/测试按 code 区分（对齐 ERR_* / ADR-0026）。
function configError(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

// ---- 校验（镜像 firmware config_validate） -----------------------------------

// 返回 null 表示合法；否则 { code, message }。只校验结构与枚举/范围，
// 参数值范围由渲染层钳制（固件 config_validate 同样只校验 param_len/effect_id）。
function validateConfig(config) {
  const pins = config && Array.isArray(config.pins) ? config.pins : []
  const seen = new Set()
  for (const pin of pins) {
    // pin 索引必须落在 [0, PIN_COUNT) 且不重复：encode 只遍历 0..7，
    // 越界/重复条目会被静默丢弃，导致 Storage 与固件不一致，这里提前拒绝。
    const idx = pin && pin.pin
    if (!(Number.isInteger(idx) && idx >= 0 && idx < PIN_COUNT)) {
      return { code: ERR.INVALID_PARAMETER, message: '引脚索引越界' }
    }
    if (seen.has(idx)) return { code: ERR.INVALID_PARAMETER, message: '引脚索引重复' }
    seen.add(idx)
    const type = pinTypeOf(pin)
    if (type === null) return { code: ERR.INVALID_PARAMETER, message: '引脚类型非法' }
    // 模块线引脚在 Storage 里可以保留原灯组（切换类型不丢配置，同 power=false
    // 的保留语义）；encode 对模块线恒发 group_count=0，所以 wire 上不会出现
    // "模块却带灯组"。wire 层真出现该组合由 decode / 固件按 0x04 拒绝。
    const groups = Array.isArray(pin.groups) ? pin.groups : []
    if (groups.length > LIMITS.groupsPerPinMax) {
      return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `灯组数超过上限（≤${LIMITS.groupsPerPinMax}）` }
    }
    for (const g of groups) {
      // 255 哨兵：ledStart == ledEnd == 255 表示空组（未选灯珠），跳过范围校验。
      // 镜像 firmware config.cpp config_validate。
      if (g.ledStart === 0xff && g.ledEnd === 0xff) {
        // 空组：仍需校验 step/layer 结构，下方继续。
      } else {
        if (!(g.ledStart >= 0 && g.ledStart <= LIMITS.ledRangeMax)) {
          return { code: ERR.INVALID_PARAMETER, message: '灯珠起点越界' }
        }
        if (!(g.ledEnd >= 0 && g.ledEnd <= LIMITS.ledRangeMax && g.ledEnd >= g.ledStart)) {
          return { code: ERR.INVALID_PARAMETER, message: '灯珠终点越界或小于起点' }
        }
      }
      const steps = Array.isArray(g.steps) ? g.steps : []
      if (steps.length < 1 || steps.length > LIMITS.stepsPerGroupMax) {
        return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `阶段数需在 1~${LIMITS.stepsPerGroupMax}` }
      }
      for (const s of steps) {
        if (!(s.duration >= LIMITS.stepDurationMin && s.duration <= LIMITS.stepDurationMax)) {
          return { code: ERR.INVALID_PARAMETER, message: `阶段时长需在 ${LIMITS.stepDurationMin}~${LIMITS.stepDurationMax} 秒` }
        }
        if (!(s.transition >= 0 && s.transition <= 2)) {
          return { code: ERR.INVALID_PARAMETER, message: '过渡模式非法' }
        }
        if (!(s.loopMode >= 0 && s.loopMode <= 2)) {
          return { code: ERR.INVALID_PARAMETER, message: '循环模式非法' }
        }
        // 图层 0~2：两个固定槽位（背景/动效）都可以是空的，全空即"该阶段不亮"。
        // 固件侧仍要求 layer_count ≥ 1，wire 形态由 encodeConfigBlob 兜底
        // （全空 → 单层全黑 SOLID），见 ADR-0033。
        const layers = Array.isArray(s.layers) ? s.layers : []
        if (layers.length > LIMITS.layersPerStepMax) {
          return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `图层数最多 ${LIMITS.layersPerStepMax}` }
        }
        for (const l of layers) {
          const name = effectName(l.effect)
          if (!name || !EFFECT_PARAMS[name]) {
            return { code: ERR.INVALID_PARAMETER, message: '未知灯效' }
          }
        }
      }
    }
  }
  return null
}

// 引脚类型的归一：老配置没有该字段 → 灯带（与 power 缺省同口径，不判非法）。
// 返回 PIN_TYPE 值，字段存在但取值未知时返回 null（调用方按非法处理）。
function pinTypeOf(pin) {
  if (!pin || pin.type === undefined) return PIN_TYPE.STRIP
  return pin.type === PIN_TYPE.STRIP || pin.type === PIN_TYPE.MODULE ? pin.type : null
}

// ---- 参数块编解码（按 EFFECT_PARAMS schema 顺序拼接） ------------------------

function clampInt(v, min, max) {
  const n = Math.round(Number(v))
  if (!isFinite(n)) return min
  return n < min ? min : n > max ? max : n
}

function encodeParams(effectId, params) {
  const name = effectName(effectId)
  const spec = EFFECT_PARAMS[name] || []
  const src = params || {}
  const out = []
  for (const p of spec) {
    const v = src[p.name]
    if (p.type === 'rgb') {
      const arr = Array.isArray(v) ? v : [0, 0, 0]
      out.push(clampInt(arr[0], 0, 255), clampInt(arr[1], 0, 255), clampInt(arr[2], 0, 255))
    } else if (p.type === 'u16') {
      const n = clampInt(v, 0, 0xffff)
      out.push(n & 0xff, (n >> 8) & 0xff)
    } else if (p.type === 'u32') {
      const n = clampInt(v, 0, 0xffffffff)
      out.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff)
    } else {
      out.push(clampInt(v, 0, 255)) // u8
    }
  }
  return out
}

// 某效果的参数块字节数（schema 求和，镜像 firmware config_effect_param_size）。
function paramSize(effectId) {
  const spec = EFFECT_PARAMS[effectName(effectId)] || []
  let n = 0
  for (const p of spec) n += p.type === 'rgb' ? 3 : p.type === 'u16' ? 2 : p.type === 'u32' ? 4 : 1
  return n
}

function decodeParams(effectId, bytes) {
  const name = effectName(effectId)
  const spec = EFFECT_PARAMS[name] || []
  const params = {}
  let off = 0
  for (const p of spec) {
    if (p.type === 'rgb') {
      params[p.name] = [bytes[off], bytes[off + 1], bytes[off + 2]]
      off += 3
    } else if (p.type === 'u16') {
      params[p.name] = bytes[off] | (bytes[off + 1] << 8)
      off += 2
    } else if (p.type === 'u32') {
      params[p.name] = (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0
      off += 4
    } else {
      params[p.name] = bytes[off]
      off += 1
    }
  }
  return params
}

// ---- 编码：配置对象 → blob（镜像 config_encode） -----------------------------

function encodeConfigBlob(config) {
  const verr = validateConfig(config)
  if (verr) throw configError(verr.code, verr.message)

  const srcPins = config && Array.isArray(config.pins) ? config.pins : []
  const body = []
  for (let pin = 0; pin < PIN_COUNT; pin++) {
    const entry = srcPins.find((p) => p && p.pin === pin)
    const type = entry ? pinTypeOf(entry) : PIN_TYPE.STRIP
    // 灯带开关关闭的引脚（power === false，ADR-0028）不下发灯组：
    // group_count=0 是固件已有的"该引脚无内容"语义，渲染时整条灯带清空。
    // 只有显式 false 才算关（老配置无该字段 → 保持"配好就亮"）。
    // 模块线引脚同理恒为 0：它的内容走 WRITE_MODULE_CONFIG（ADR-0039）。
    const groups =
      entry && type === PIN_TYPE.STRIP && entry.power !== false && Array.isArray(entry.groups) ? entry.groups : []
    body.push(type, groups.length & 0xff)
    for (const g of groups) {
      body.push(g.ledStart & 0xff, g.ledEnd & 0xff)
      const steps = Array.isArray(g.steps) ? g.steps : []
      body.push(steps.length & 0xff)
      for (const s of steps) {
        body.push(s.duration & 0xff, (s.duration >> 8) & 0xff)
        body.push(s.transition & 0xff, s.loopMode & 0xff)
        const layers = Array.isArray(s.layers) ? s.layers : []
        // 两槽全空 = 该阶段不亮。固件要求 layer_count ≥ 1，且渲染单层时直接取该层，
        // 所以下发一个全黑 SOLID 得到同样的"不亮"效果（ADR-0033）。
        const wireLayers = layers.length ? layers : [BLACK_LAYER]
        body.push(wireLayers.length & 0xff)
        for (const l of wireLayers) {
          const params = encodeParams(l.effect, l.params)
          body.push(l.effect & 0xff, params.length & 0xff)
          for (const b of params) body.push(b)
        }
      }
    }
  }

  const bodyLen = body.length
  if (bodyLen > CONFIG_BODY_MAX) {
    throw configError(ERR.CONFIG_LIMIT_EXCEEDED, '配置超出单帧上限')
  }
  const out = []
  out.push(CONFIG_MAGIC_LE & 0xff, (CONFIG_MAGIC_LE >> 8) & 0xff, (CONFIG_MAGIC_LE >> 16) & 0xff, (CONFIG_MAGIC_LE >> 24) & 0xff)
  out.push(CONFIG_VERSION, 0) // version, flags
  out.push(bodyLen & 0xff, (bodyLen >> 8) & 0xff)
  for (const b of body) out.push(b)

  const crc = crc16Ccitt(Uint8Array.from(out))
  out.push(crc & 0xff, (crc >> 8) & 0xff)
  return Uint8Array.from(out)
}

// ---- 解码：blob → 配置对象（镜像 config_decode） ----------------------------

function decodeConfigBlob(bytes) {
  const inBytes = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || [])
  const inLen = inBytes.length
  if (inLen < CONFIG_BLOB_OVERHEAD) {
    throw configError(ERR.INTERNAL_ERROR, '配置 blob 过短')
  }
  const magic =
    (inBytes[0] | (inBytes[1] << 8) | (inBytes[2] << 16) | (inBytes[3] << 24)) >>> 0
  if (magic !== CONFIG_MAGIC_LE) throw configError(ERR.INTERNAL_ERROR, 'magic 不符')
  if (inBytes[4] !== CONFIG_VERSION) throw configError(ERR.INVALID_PARAMETER, '配置版本不符')

  const bodyLen = inBytes[6] | (inBytes[7] << 8)
  const total = CONFIG_BLOB_OVERHEAD + bodyLen
  if (total > inLen) throw configError(ERR.BUFFER_OVERFLOW, '配置 blob 被截断')

  const wantCrc = inBytes[total - 2] | (inBytes[total - 1] << 8)
  const gotCrc = crc16Ccitt(inBytes.subarray(0, total - 2))
  if (wantCrc !== gotCrc) throw configError(ERR.CRC_ERROR, 'CRC 校验失败')

  const pins = []
  let off = 8
  const bodyEnd = 8 + bodyLen
  for (let pin = 0; pin < PIN_COUNT; pin++) {
    if (off + 2 > bodyEnd) throw configError(ERR.INTERNAL_ERROR, '引脚头越界')
    const type = inBytes[off++]
    if (type !== PIN_TYPE.STRIP && type !== PIN_TYPE.MODULE) {
      throw configError(ERR.INVALID_PARAMETER, '引脚类型非法')
    }
    const groupCount = inBytes[off++]
    if (groupCount > LIMITS.groupsPerPinMax) throw configError(ERR.CONFIG_LIMIT_EXCEEDED, '灯组数超限')
    if (type === PIN_TYPE.MODULE) {
      if (groupCount !== 0) throw configError(ERR.INVALID_PARAMETER, '模块线引脚不能带灯组')
      // 模块线引脚也是设备配置的一部分：类型要回读给小程序，不能因为
      // 没有灯组就从模型里消失（否则用户改完断连重连会看到类型被重置）。
      pins.push({ pin, type, groups: [] })
      continue
    }
    if (groupCount === 0) continue // 未配置引脚不进模型
    const groups = []
    for (let gi = 0; gi < groupCount; gi++) {
      if (off + 3 > bodyEnd) throw configError(ERR.INTERNAL_ERROR, '灯组头越界')
      const ledStart = inBytes[off++]
      const ledEnd = inBytes[off++]
      const stepCount = inBytes[off++]
      if (stepCount < 1 || stepCount > LIMITS.stepsPerGroupMax) {
        throw configError(ERR.CONFIG_LIMIT_EXCEEDED, '阶段数超限')
      }
      const steps = []
      for (let si = 0; si < stepCount; si++) {
        if (off + 5 > bodyEnd) throw configError(ERR.INTERNAL_ERROR, '阶段头越界')
        const duration = inBytes[off] | (inBytes[off + 1] << 8)
        const transition = inBytes[off + 2]
        const loopMode = inBytes[off + 3]
        const layerCount = inBytes[off + 4]
        off += 5
        if (layerCount < 1 || layerCount > LIMITS.layersPerStepMax) {
          throw configError(ERR.CONFIG_LIMIT_EXCEEDED, '图层数超限')
        }
        const layers = []
        for (let li = 0; li < layerCount; li++) {
          if (off + 2 > bodyEnd) throw configError(ERR.INTERNAL_ERROR, '图层头越界')
          const effect = inBytes[off++]
          const paramLen = inBytes[off++]
          const name = effectName(effect)
          if (!name || !EFFECT_PARAMS[name]) throw configError(ERR.INVALID_PARAMETER, '未知灯效')
          if (paramLen !== paramSize(effect)) throw configError(ERR.INVALID_PARAMETER, '参数块长度不符')
          if (off + paramLen > bodyEnd) throw configError(ERR.INTERNAL_ERROR, '参数块越界')
          const params = decodeParams(effect, inBytes.subarray(off, off + paramLen))
          off += paramLen
          layers.push({ effect, params })
        }
        steps.push({ duration, transition, loopMode, layers })
      }
      groups.push({ ledStart, ledEnd, steps })
    }
    pins.push({ pin, type: PIN_TYPE.STRIP, groups })
  }
  if (off !== bodyEnd) throw configError(ERR.INTERNAL_ERROR, 'body 未对齐')

  // 结构级 + 范围校验（镜像 firmware config_decode 末尾的 config_validate）。
  const config = { version: CONFIG_VERSION, pins }
  const verr = validateConfig(config)
  if (verr) throw configError(verr.code, verr.message)
  return config
}

// ---- 预设：按 scope 导出 / 套用（ADR-0038） ---------------------------------
//
// 预设载荷统一是 **JSON 片段**（不是 wire blob）：整机预设也要能在服务端当不透明
// 文本存、在小程序侧比对版本，低四级本来就没有 wire 格式。
//
// 五级的形状：
//   device: { pins:[{ pin, power, groups }], brightness }   ← 唯一带引脚号与亮度的
//   pin:    { power, groups }                               ← 不带引脚号/名称/图片
//   group:  { name, steps }                                 ← 不带灯珠区间（ADR-0038 §3）
//   step:   { duration, transition, loopMode, layers }       ← 不带阶段名
//   effect: { effect, params }                              ← 不带槽位
//
// 校验复用 validateConfig：把片段拼进一个探针配置再走同一条规则，
// 不另写一套（两份规则必然漂移）。

const PRESET_SCOPES = ['device', 'pin', 'group', 'step', 'effect']

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v))
}

// 灯组区间钳制到目标引脚灯珠数（ADR-0038 §6：钳制而不是拒绝）。
// 255/255 是"空组"哨兵，原样保留；其余把 [start,end] 收到 [0, ledCount-1]。
function clampLedRange(group, ledCount) {
  const out = Object.assign({}, group)
  if (!out || out.ledStart === 0xff || out.ledEnd === 0xff) return out
  const max = Math.max(1, Math.min(LIMITS.ledRangeMax + 1, Math.floor(Number(ledCount)) || LIMITS.ledRangeMax + 1))
  const s = Math.max(0, Math.min(max - 1, Math.floor(Number(out.ledStart)) || 0))
  const e = Math.max(s, Math.min(max - 1, Math.floor(Number(out.ledEnd)) || 0))
  out.ledStart = s
  out.ledEnd = e
  return out
}

// 钳制是否改了区间（预览提示用）：返回被改动的描述数组。
function describeClamped(groups, ledCount) {
  const out = []
  for (const g of groups || []) {
    if (!g || g.ledStart === 0xff || g.ledEnd === 0xff) continue
    const c = clampLedRange(g, ledCount)
    if (c.ledStart !== g.ledStart || c.ledEnd !== g.ledEnd) {
      out.push(`${g.name || '灯组'} ${g.ledStart}-${g.ledEnd} → ${c.ledStart}-${c.ledEnd}`)
    }
  }
  return out
}

// 从配置的某一级裁出预设载荷。source 是 Storage 模型（不是页面 VM）。
//   scope='device': source = 整份 config，opts.brightness
//   scope='pin':    source = 引脚条目
//   scope='group':  source = 灯组
//   scope='step':   source = 阶段
//   scope='effect': source = 图层（{effect, params}）
function extractPreset(scope, source, opts) {
  const src = source || {}
  switch (scope) {
    case 'device': {
      const pins = []
      for (const p of Array.isArray(src.pins) ? src.pins : []) {
        if (!p) continue
        const groups = Array.isArray(p.groups) ? p.groups : []
        // 无灯组且未被显式关掉的引脚不携带任何信息，不落进预设。
        if (!groups.length && p.power !== false) continue
        pins.push({ pin: p.pin, power: p.power !== false, groups: cloneJson(groups) })
      }
      pins.sort((a, b) => a.pin - b.pin)
      const b = opts && opts.brightness
      return { pins, brightness: b === undefined ? undefined : clampInt(b, 0, 255) }
    }
    case 'pin':
      return { power: src.power !== false, groups: cloneJson(Array.isArray(src.groups) ? src.groups : []) }
    case 'group':
      return { name: src.name || '', steps: cloneJson(Array.isArray(src.steps) ? src.steps : []) }
    case 'step':
      return {
        duration: src.duration,
        transition: src.transition,
        loopMode: src.loopMode,
        layers: cloneJson(Array.isArray(src.layers) ? src.layers : []),
      }
    case 'effect':
      return { effect: src.effect, params: cloneJson(src.params || {}) }
    default:
      throw configError(ERR.INVALID_PARAMETER, '未知预设级别')
  }
}

// 把预设载荷套到目标上。target 的语义按 scope 不同（见各分支注释）；
// 返回套用后的对象，调用方负责写回 Storage 与刷新页面。
//   device: target = 整份 config；opts.ledCountOf(pin) 提供每引脚灯珠数。
//           整机是**整体覆盖**：目标原有引脚全部让位给预设内容。
//   pin:    target = 目标引脚条目或 null；opts.ledCount。
//   group:  target = 目标灯组；保留目标组的名称与灯珠区间。
//   step:   target 未使用；返回可直接 splice 进 steps 的阶段（name 由调用方补）。
//   effect: target 未使用；opts.slot 决定落在哪一格。
function applyPreset(scope, target, payload, opts) {
  const p = payload || {}
  const o = opts || {}
  switch (scope) {
    case 'device': {
      const ledCountOf = typeof o.ledCountOf === 'function' ? o.ledCountOf : () => LIMITS.ledRangeMax + 1
      const pins = []
      for (const entry of Array.isArray(p.pins) ? p.pins : []) {
        if (!entry || !Number.isInteger(entry.pin)) continue
        const groups = (Array.isArray(entry.groups) ? entry.groups : []).map((g) =>
          clampLedRange(g, ledCountOf(entry.pin))
        )
        pins.push({
          pin: entry.pin,
          configured: groups.length > 0,
          power: entry.power !== false,
          groups,
        })
      }
      pins.sort((a, b) => a.pin - b.pin)
      const out = { config: { version: CONFIG_VERSION, pins } }
      if (p.brightness !== undefined) out.brightness = clampInt(p.brightness, 0, 255)
      return out
    }
    case 'pin': {
      const base = target ? cloneJson(target) : { pin: o.pin }
      const groups = (Array.isArray(p.groups) ? p.groups : []).map((g) => clampLedRange(g, o.ledCount))
      return Object.assign(base, {
        configured: groups.length > 0,
        power: p.power !== false,
        groups,
      })
    }
    case 'group': {
      const base = target ? cloneJson(target) : {}
      return {
        // 名称与区间是目标组的（ADR-0038 §5），只换阶段。
        name: base.name || '',
        ledStart: base.ledStart,
        ledEnd: base.ledEnd,
        steps: cloneJson(Array.isArray(p.steps) ? p.steps : []),
      }
    }
    case 'step':
      return {
        name: o.name || '',
        duration: p.duration,
        transition: p.transition,
        loopMode: p.loopMode,
        layers: cloneJson(Array.isArray(p.layers) ? p.layers : []),
      }
    case 'effect':
      return { slot: o.slot === 1 ? 1 : 0, effect: p.effect, params: cloneJson(p.params || {}) }
    default:
      throw configError(ERR.INVALID_PARAMETER, '未知预设级别')
  }
}

// 预设载荷校验：返回 null 表示合法，否则 { code, message }。
// 复用 validateConfig（拼探针配置），所以规则与落盘/下发完全一致。
//
// `opts.target`（#48）声明套用的目标外设类型（'strip' / 'module'），缺省按
// 'strip'：老调用方与灯带页面不用改。声明 'module' 时不再走 validateConfig
// （那套规则只认识灯带效果表），改为检查"载荷里出现的每个效果 ID 都属于模块段"。
//
// 为什么必须在套用前查，而不能再依赖 encode 时的"未知灯效"：
//   - 错误码虽然都是 0x04，但"未知灯效"对用户毫无指引；
//   - 更关键的是方向性——灯带预设套到模块通道，旧路径会因为模块效果 ID
//     不在灯带表里而报错；反过来把灯带效果套到模块通道，模块解码器会拒，
//     但小程序侧到那一刻已经把 UI 改成"看起来成功了"。当场判段位才是对的。
function validatePresetPayload(scope, payload, opts) {
  const p = payload || {}
  const target = (opts && opts.target) === TARGET_MODULE ? TARGET_MODULE : TARGET_STRIP

  if (target === TARGET_MODULE) return validateModulePresetPayload(scope, p)

  const probe = (pins) => validateConfig({ version: CONFIG_VERSION, pins })
  const group = (steps) => [{ pin: 0, groups: [{ name: '', ledStart: 0, ledEnd: 0, steps }] }]
  const step = (s) => group([{ name: '', duration: s.duration, transition: s.transition, loopMode: s.loopMode, layers: s.layers }])

  const stripCheck = (err) => {
    if (err) return err
    return null
  }

  // 段位检查先于结构校验：validateConfig 对模块效果 ID 只会说"未知灯效"，
  // 那是**顺着**错误方向的说法（用户会以为是固件不认识这个效果），而真正
  // 的原因是这份预设属于另一种外设。当场说清楚比事后排查划算（#48）。
  const foreign = firstForeignEffect(collectEffectIds(p), TARGET_STRIP)
  if (foreign !== null) {
    return { code: ERR.INVALID_PARAMETER, message: `这份预设是外设模块的效果（0x${foreign.toString(16)}），不能套到灯带` }
  }

  switch (scope) {
    case 'device': {
      if (!Array.isArray(p.pins)) return { code: ERR.INVALID_PARAMETER, message: '整机预设缺少引脚列表' }
      if (p.brightness !== undefined && !(p.brightness >= 0 && p.brightness <= 255)) {
        return { code: ERR.INVALID_PARAMETER, message: '亮度需在 0~255' }
      }
      const pins = p.pins.map((e) => ({
        pin: e && e.pin,
        power: e && e.power !== false,
        groups: (e && Array.isArray(e.groups) ? e.groups : []).map((g) => Object.assign({}, g, { name: g.name || '' })),
      }))
      return stripCheck(probe(pins))
    }
    case 'pin': {
      if (!Array.isArray(p.groups)) return { code: ERR.INVALID_PARAMETER, message: '引脚预设缺少灯组列表' }
      return stripCheck(probe([{ pin: 0, power: p.power !== false, groups: p.groups }]))
    }
    case 'group': {
      if (!Array.isArray(p.steps)) return { code: ERR.INVALID_PARAMETER, message: '灯组预设缺少阶段列表' }
      return stripCheck(probe(group(p.steps)))
    }
    case 'step': {
      if (p.duration === undefined) return { code: ERR.INVALID_PARAMETER, message: '阶段预设缺少时长' }
      return stripCheck(probe(step(p)))
    }
    case 'effect': {
      if (!p.effect) return { code: ERR.INVALID_PARAMETER, message: '灯效预设缺少灯效' }
      return stripCheck(probe(step({ duration: 1, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: p.effect, params: p.params || {} }] })))
    }
    default:
      return { code: ERR.INVALID_PARAMETER, message: '未知预设级别' }
  }
}

// 收集载荷里出现过的全部效果 ID（任意层级、任意形状）。预设载荷是 JSON 片段，
// 结构随 scope 不同，所以按"键名是 effect / 值是整数"来扫，而不是逐层写死
// 路径——新增字段时不会漏。
function collectEffectIds(node, out) {
  const acc = out || []
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) {
    for (const item of node) collectEffectIds(item, acc)
    return acc
  }
  if (Number.isInteger(node.effect)) acc.push(node.effect)
  for (const key of Object.keys(node)) {
    const v = node[key]
    if (v && typeof v === 'object') collectEffectIds(v, acc)
  }
  return acc
}

// 返回第一个不属于 `target` 段的效果 ID；都在段内返回 null。
function firstForeignEffect(ids, target) {
  for (const id of ids) {
    const owner = effectTargetOf(id)
    if (owner !== null && owner !== target) return id
  }
  return null
}

// 模块预设在最小形状上的校验（#48）。模块通道的配置不在设备配置 blob 里，
// 所以这里只查"是不是模块效果"，参数语义交给 moduleCodec / 固件。
function validateModulePresetPayload(scope, p) {
  const bad = firstForeignEffect(collectEffectIds(p), TARGET_MODULE)
  if (bad !== null) {
    return { code: ERR.INVALID_PARAMETER, message: `这份预设是灯带的效果（0x${bad.toString(16)}），不能套到外设模块` }
  }
  switch (scope) {
    case 'device':
      if (!Array.isArray(p.pins)) return { code: ERR.INVALID_PARAMETER, message: '整机预设缺少引脚列表' }
      return null
    case 'pin':
      if (!Array.isArray(p.groups) && !p.module) {
        return { code: ERR.INVALID_PARAMETER, message: '引脚预设缺少灯组或模块配置' }
      }
      return null
    case 'effect':
      if (!p.effect) return { code: ERR.INVALID_PARAMETER, message: '灯效预设缺少灯效' }
      return effectTargetOf(p.effect) === TARGET_MODULE
        ? null
        : { code: ERR.INVALID_PARAMETER, message: '这不是外设模块的效果' }
    default:
      // group / step 是灯带编排独有的层级，模块没有对应物。
      return { code: ERR.INVALID_PARAMETER, message: '该级别的预设不适用于外设模块' }
  }
}

module.exports = {
  CONFIG_VERSION,
  CONFIG_MAGIC_LE,
  CONFIG_BLOB_OVERHEAD,
  PIN_TYPE,
  TARGET_STRIP,
  TARGET_MODULE,
  PRESET_SCOPES,
  effectName,
  effectTargetOf,
  clampInt,
  validateConfig,
  encodeConfigBlob,
  decodeConfigBlob,
  BLACK_LAYER,
  clampLedRange,
  describeClamped,
  extractPreset,
  applyPreset,
  validatePresetPayload,
}