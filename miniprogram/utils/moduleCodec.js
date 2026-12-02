// 模块 CONFIG payload 编解码（ADR-0039 / module-frame-spec.md §4）。
//
// 与 firmware-module/core/src/mc_step.c 字节级一致（唯一真相源，照着写，不自行发明布局）：
//
//   CONFIG payload = version:1(=2) module_type:1(=0x01) channel_count:1 step_count:1 step×step_count
//   一步 = duration_s:2(LE) fade:1 loop_mode:1 module_effect_id:1 module_param_len:1 module_params[]
//          channel×channel_count { effect_id:1 param_len:1 params[] }
//
// 数据模型（Storage / 页面模型，不是 wire）：
//   {
//     channelCount: 1..4,
//     stepCount: 1..5,
//     steps: [
//       {
//         duration: 1..60,          // 秒
//         fade: 0..255,             // 交叉淡入，10 ms 单位
//         loopMode: 0|1|2,          // 0=单次 / 1=循环 / 2=往复（缺省 1）
//         moduleEffect: null | { name: 'CHASE'|'NAV', params: {} },  // null = 无模块级效果
//         channels: [               // 长度 === channelCount
//           { effect: null | 'SOLID'|'BLINK'|..., params: {} },  // null = 该通道本步熄灭，param_len=0
//           ...
//         ]
//       }
//     ]
//   }
//
// 规则（与固件解码器 mc_config_decode / mc_step_decode 同）：
//   - effect_id = 0 表示该通道本步熄灭，param_len 必须 0
//   - module_effect_id = 0 表示无模块级效果，module_param_len 必须 0
//   - 非 0 的 ID 必须落在 LED_EFF_SEG（0x20–0x3F）且作用域匹配（单通道槽位只收 channel 级、模块槽位只收 module 级）
//   - param_len 必须等于 LED_EFFECT_PARAMS[name].paramBytes
//   - duration_s 1–60（LIMITS.stepDurationMin/Max），fade 0–255
//   - loop_mode 0..2
//   - channel_count 1..4（MODULE_CHANNEL_MAX），step_count 1..5（MODULE_STEP_MAX）
//
// 提供：encodeModuleConfig(obj) / decodeModuleConfig(bytes) / validateModuleConfig(obj)。
// 参数按 schema 顺序、类型（u8/u16 LE）编码；只做结构校验，参数值范围钳制到 schema 的 min/max
//（固件不校验语义，模块会钳）。
//
// 仅依赖 ES2017+ 标准 API 与 protocol_gen，Jest 与小程序运行时双端可用。

'use strict'

const { LED_EFF, LED_EFFECT_PARAMS, ERR, LIMITS, MODULE_CONFIG } = require('./protocol_gen')

const MODULE_CONFIG_VERSION = MODULE_CONFIG.version // v2: step carries loop_mode after fade (issue #46)
const MODULE_TYPE_LED = MODULE_CONFIG.typeLed
const MODULE_CHANNEL_MAX = MODULE_CONFIG.channelMax // 与 module_protocol_gen.h MODULE_CHANNEL_MAX 一致
const MODULE_STEP_MAX = MODULE_CONFIG.stepMax // 与 module_protocol_gen.h MODULE_STEP_MAX 一致
const STEP_DURATION_MIN = LIMITS.stepDurationMin // 1
const STEP_DURATION_MAX = LIMITS.stepDurationMax // 60
const LOOP_MODE_MIN = MODULE_CONFIG.loopModes.ONCE
const LOOP_MODE_MAX = MODULE_CONFIG.loopModes.PINGPONG

// effect id → name 反向表（LED_EFF 只有 name→id）。
const NAME_BY_ID = {}
for (const name of Object.keys(LED_EFF)) NAME_BY_ID[LED_EFF[name]] = name

function moduleError(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

// 返回 null 表示合法；否则 { code, message }。只校验结构与枚举/范围，
// 参数值范围由 encode 时钳制（固件不校验语义）。
function validateModuleConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { code: ERR.INVALID_PARAMETER, message: '模块配置非法' }
  }
  const { channelCount, stepCount, steps } = obj
  if (!(Number.isInteger(channelCount) && channelCount >= 1 && channelCount <= MODULE_CHANNEL_MAX)) {
    return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `通道数需在 1~${MODULE_CHANNEL_MAX}` }
  }
  if (!(Number.isInteger(stepCount) && stepCount >= 1 && stepCount <= MODULE_STEP_MAX)) {
    return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `步骤数需在 1~${MODULE_STEP_MAX}` }
  }
  if (!Array.isArray(steps) || steps.length !== stepCount) {
    return { code: ERR.INVALID_PARAMETER, message: '步骤列表与步数不符' }
  }
  for (const s of steps) {
    if (!(s.duration >= STEP_DURATION_MIN && s.duration <= STEP_DURATION_MAX)) {
      return { code: ERR.INVALID_PARAMETER, message: `步骤时长需在 ${STEP_DURATION_MIN}~${STEP_DURATION_MAX} 秒` }
    }
    if (!(s.fade >= 0 && s.fade <= 255)) {
      return { code: ERR.INVALID_PARAMETER, message: '淡入时长需在 0~255' }
    }
    const loopMode = s.loopMode === undefined ? 1 : s.loopMode
    if (!(loopMode >= LOOP_MODE_MIN && loopMode <= LOOP_MODE_MAX)) {
      return { code: ERR.INVALID_PARAMETER, message: '循环模式需在 0~2' }
    }
    const me = s.moduleEffect
    if (me) {
      const merr = _checkEffect(me, 'module')
      if (merr) return merr
    }
    const channels = s.channels
    if (!Array.isArray(channels) || channels.length !== channelCount) {
      return { code: ERR.INVALID_PARAMETER, message: '通道数与步骤内通道列表不符' }
    }
    for (const c of channels) {
      if (c && c.effect) {
        const cerr = _checkEffect({ name: c.effect, params: c.params }, 'channel')
        if (cerr) return cerr
      }
    }
  }
  return null
}

function _checkEffect(eff, wantScope) {
  const name = eff && eff.name
  const spec = name && LED_EFFECT_PARAMS[name]
  if (!spec) return { code: ERR.INVALID_PARAMETER, message: `未知 LED 效果：${name || ''}` }
  if (spec.scope !== wantScope) {
    return { code: ERR.INVALID_PARAMETER, message: `效果 ${name} 不属于 ${wantScope === 'module' ? '模块级' : '通道级'} 作用域` }
  }
  return null
}

// ---- 参数块编解码（按 LED_EFFECT_PARAMS schema 顺序拼接，u8/u16 LE） ----------

function clampInt(v, min, max) {
  const n = Math.round(Number(v))
  if (!isFinite(n)) return min
  return n < min ? min : n > max ? max : n
}

function encodeEffectParams(name, params) {
  const spec = LED_EFFECT_PARAMS[name]
  const src = params || {}
  const out = []
  for (const p of spec.params) {
    const v = src[p.name]
    if (p.type === 'u16') {
      const n = clampInt(v, p.min, p.max)
      out.push(n & 0xff, (n >> 8) & 0xff)
    } else {
      // u8（LED 效果集里只有 u8 与 u16，无 rgb/u32）
      out.push(clampInt(v, p.min, p.max))
    }
  }
  return out
}

function effectParamBytes(name) {
  const spec = LED_EFFECT_PARAMS[name]
  return spec ? spec.paramBytes : 0
}

function decodeEffectParams(name, bytes) {
  const spec = LED_EFFECT_PARAMS[name]
  const params = {}
  let off = 0
  for (const p of spec.params) {
    if (p.type === 'u16') {
      params[p.name] = bytes[off] | (bytes[off + 1] << 8)
      off += 2
    } else {
      params[p.name] = bytes[off]
      off += 1
    }
  }
  return params
}

// ---- 编码：配置对象 → CONFIG payload（镜像 mc_config_encode / mc_step_encode） ----------

function encodeModuleConfig(obj) {
  const verr = validateModuleConfig(obj)
  if (verr) throw moduleError(verr.code, verr.message)

  const { channelCount, stepCount, steps } = obj
  const out = []
  out.push(MODULE_CONFIG_VERSION, MODULE_TYPE_LED, channelCount & 0xff, stepCount & 0xff)
  for (const s of steps) {
    // duration_s:2(LE)
    const duration = clampInt(s.duration, STEP_DURATION_MIN, STEP_DURATION_MAX)
    out.push(duration & 0xff, (duration >> 8) & 0xff)
    // fade:1
    out.push(clampInt(s.fade, 0, 255) & 0xff)
    // loop_mode:1（0=单次 / 1=循环 / 2=往复），缺省 1
    out.push((s.loopMode === undefined ? 1 : clampInt(s.loopMode, LOOP_MODE_MIN, LOOP_MODE_MAX)) & 0xff)
    // module_effect_id:1 + module_param_len:1 + params
    const me = s.moduleEffect
    if (me) {
      const id = LED_EFF[me.name]
      out.push(id & 0xff)
      const pb = effectParamBytes(me.name)
      out.push(pb & 0xff)
      for (const b of encodeEffectParams(me.name, me.params)) out.push(b)
    } else {
      out.push(0x00, 0x00) // 无模块级效果，module_param_len = 0
    }
    // channel × channel_count { effect_id:1 param_len:1 params[] }
    for (const c of s.channels) {
      if (!c || !c.effect) {
        out.push(0x00, 0x00) // 该通道本步熄灭，param_len = 0
        continue
      }
      const id = LED_EFF[c.effect]
      const pb = effectParamBytes(c.effect)
      out.push(id & 0xff, pb & 0xff)
      for (const b of encodeEffectParams(c.effect, c.params)) out.push(b)
    }
  }
  return Uint8Array.from(out)
}

// ---- 解码：CONFIG payload → 配置对象（镜像 mc_config_decode / mc_step_decode） ----------

function decodeModuleConfig(bytes) {
  const inBytes = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || [])
  const n = inBytes.length
  if (n < 4) throw moduleError(ERR.INVALID_PARAMETER, '模块配置载荷过短')
  if (inBytes[0] !== MODULE_CONFIG_VERSION) throw moduleError(ERR.INVALID_PARAMETER, '模块配置版本不符')
  if (inBytes[1] !== MODULE_TYPE_LED) throw moduleError(ERR.INVALID_PARAMETER, '模块类型不符')

  const channelCount = inBytes[2]
  const stepCount = inBytes[3]
  if (channelCount < 1 || channelCount > MODULE_CHANNEL_MAX) {
    throw moduleError(ERR.INVALID_PARAMETER, `通道数越界（1~${MODULE_CHANNEL_MAX}）`)
  }
  if (stepCount < 1 || stepCount > MODULE_STEP_MAX) {
    throw moduleError(ERR.INVALID_PARAMETER, `步骤数越界（1~${MODULE_STEP_MAX}）`)
  }

  let pos = 4
  const steps = []
  for (let i = 0; i < stepCount; i++) {
    if (pos + 6 > n) throw moduleError(ERR.INVALID_PARAMETER, '步骤头越界')
    const duration = inBytes[pos] | (inBytes[pos + 1] << 8)
    const fade = inBytes[pos + 2]
    const loopMode = inBytes[pos + 3]
    const moduleEffectId = inBytes[pos + 4]
    const moduleParamLen = inBytes[pos + 5]
    if (duration === 0) throw moduleError(ERR.INVALID_PARAMETER, '步骤时长不能为 0')
    if (loopMode < LOOP_MODE_MIN || loopMode > LOOP_MODE_MAX) {
      throw moduleError(ERR.INVALID_PARAMETER, '循环模式需在 0~2')
    }
    pos += 6

    let moduleEffect = null
    if (moduleEffectId === 0x00) {
      if (moduleParamLen !== 0) throw moduleError(ERR.INVALID_PARAMETER, '无模块级效果时参数长度必须为 0')
    } else {
      const mname = NAME_BY_ID[moduleEffectId]
      if (!mname) throw moduleError(ERR.INVALID_PARAMETER, '未知模块级效果 ID')
      const mspec = LED_EFFECT_PARAMS[mname]
      if (mspec.scope !== 'module') throw moduleError(ERR.INVALID_PARAMETER, '通道级效果不能作模块级效果')
      if (moduleParamLen !== mspec.paramBytes) throw moduleError(ERR.INVALID_PARAMETER, '模块级效果参数长度不符')
      if (pos + moduleParamLen > n) throw moduleError(ERR.INVALID_PARAMETER, '模块级效果参数越界')
      moduleEffect = { name: mname, params: decodeEffectParams(mname, inBytes.subarray(pos, pos + moduleParamLen)) }
      pos += moduleParamLen
    }

    const channels = []
    for (let c = 0; c < channelCount; c++) {
      if (pos + 2 > n) throw moduleError(ERR.INVALID_PARAMETER, '通道槽越界')
      const effectId = inBytes[pos]
      const paramLen = inBytes[pos + 1]
      pos += 2
      if (effectId === 0x00) {
        if (paramLen !== 0) throw moduleError(ERR.INVALID_PARAMETER, '熄灭通道不得携带参数')
        channels.push({ effect: null, params: {} })
        continue
      }
      const name = NAME_BY_ID[effectId]
      if (!name) throw moduleError(ERR.INVALID_PARAMETER, '未知通道效果 ID')
      const cspec = LED_EFFECT_PARAMS[name]
      if (cspec.scope !== 'channel') throw moduleError(ERR.INVALID_PARAMETER, '模块级效果不能占用单通道槽位')
      if (paramLen !== cspec.paramBytes) throw moduleError(ERR.INVALID_PARAMETER, '通道效果参数长度不符')
      if (pos + paramLen > n) throw moduleError(ERR.INVALID_PARAMETER, '通道效果参数越界')
      channels.push({ effect: name, params: decodeEffectParams(name, inBytes.subarray(pos, pos + paramLen)) })
      pos += paramLen
    }
    steps.push({ duration, fade, loopMode, moduleEffect, channels })
  }
  if (pos !== n) throw moduleError(ERR.INVALID_PARAMETER, '载荷末尾有残余字节')
  return { channelCount, stepCount, steps }
}

module.exports = {
  MODULE_CONFIG_VERSION,
  MODULE_TYPE_LED,
  MODULE_CHANNEL_MAX,
  MODULE_STEP_MAX,
  LED_EFF,
  NAME_BY_ID,
  validateModuleConfig,
  encodeModuleConfig,
  decodeModuleConfig,
}
