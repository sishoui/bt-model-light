// 舵机模块的本地配置模型（ADR-0040）。
//
// 为什么没有编码器：协议里 module_type = 0x02（舵机）只是**预留值**，
// module-frame-spec.md 没有它的 payload 布局；主机侧半结构校验只认
// 0x20–0x3F 的效果 ID，固件侧 mc_step.c 也明确拒绝 module_type != 0x01。
// 所以舵机配置只存在于小程序本机：不编码、不下发，写完就停在这一层。
//
// 数据模型（Storage / 页面模型，不是 wire）：
//   {
//     channelCount: 1,            // 预留：多路舵机以后放开到 2..4，结构不变
//     stepCount: 1..5,
//     angleMax: 180 | 270,        // 量程是模块（硬件）属性，不属于某一步
//     steps: [
//       { duration: 1..60, loopMode: 0|1|2,
//         channels: [{ angle: 0..angleMax }] }   // 长度 === channelCount
//     ]
//   }
//
// duration 就是"转到目标角用多久"（ADR-0040 §2）：复用既有时间轴字段，
// 不新增 move 字段。用 fade 表达不了——它只有 255 × 10ms = 2.55s 上限，
// 慢速摆臂会被截断。
//
// 仅依赖 ES2017+ 标准 API，Jest 与小程序运行时双端可用。

'use strict'

const { ERR, LIMITS, MODULE_CONFIG } = require('./protocol_gen')

// 模块种类：同一条模块线（pin.type = MODULE）下挂的是哪种子 MCU 用途。
// 只存在于本机 Storage，不上 wire（wire 上的 module_type 仍恒发 0x01）。
const MODULE_KIND = { LED: 'led', SERVO: 'servo' }

const SERVO_CHANNEL_MAX = 1 // 预留：一路舵机 = 一个模块
const SERVO_ANGLE_MIN = 0
const SERVO_ANGLE_MAX_LIMIT = 270 // 覆盖 180° 与 270° 两类常见舵机
const SERVO_ANGLE_MAX_DEFAULT = 180 // 界面默认量程
const SERVO_ANGLE_MAX_OPTIONS = [180, 270]
const SERVO_STEP_MAX = MODULE_CONFIG.stepMax // 与 LED 模块同源（1..5）
const STEP_DURATION_MIN = LIMITS.stepDurationMin
const STEP_DURATION_MAX = LIMITS.stepDurationMax
const LOOP_MODE_MIN = MODULE_CONFIG.loopModes.ONCE
const LOOP_MODE_MAX = MODULE_CONFIG.loopModes.PINGPONG

function clampInt(v, min, max) {
  const n = Math.round(Number(v))
  if (!isFinite(n)) return min
  return n < min ? min : n > max ? max : n
}

// 默认舵机配置：1 路、1 步 3 秒、循环、角度取量程中点（上电不猛甩）。
function defaultServoConfig() {
  return {
    channelCount: 1,
    stepCount: 1,
    angleMax: SERVO_ANGLE_MAX_DEFAULT,
    steps: [{ duration: 3, loopMode: 1, channels: [{ angle: SERVO_ANGLE_MAX_DEFAULT / 2 }] }],
  }
}

// 存储/外部模型 → 页面模型：补齐通道槽、钳制量程与角度。
// 只做结构归一，不做下发校验（那是 validateServoConfig 的事）。
function normalizeServoConfig(src) {
  const base = src && typeof src === 'object' ? src : defaultServoConfig()
  const angleMax = clampInt(base.angleMax || SERVO_ANGLE_MAX_DEFAULT, 1, SERVO_ANGLE_MAX_LIMIT)
  const steps = (Array.isArray(base.steps) ? base.steps : []).map((s) => {
    const channels = (Array.isArray(s && s.channels) ? s.channels : []).slice(0, SERVO_CHANNEL_MAX)
    while (channels.length < SERVO_CHANNEL_MAX) channels.push({ angle: 0 })
    return {
      duration: clampInt(s && s.duration, STEP_DURATION_MIN, STEP_DURATION_MAX),
      loopMode: clampInt(s && s.loopMode === undefined ? 1 : s.loopMode, LOOP_MODE_MIN, LOOP_MODE_MAX),
      channels: channels.map((c) => ({
        angle: clampInt(c && c.angle, SERVO_ANGLE_MIN, angleMax),
      })),
    }
  })
  while (steps.length < 1) steps.push({ duration: 3, loopMode: 1, channels: [{ angle: 0 }] })
  const finalSteps = steps.slice(0, SERVO_STEP_MAX)
  return {
    channelCount: SERVO_CHANNEL_MAX,
    // stepCount 由数组长度导出，不信任存储里的旧值（与 moduleCodec 同口径）。
    stepCount: finalSteps.length,
    angleMax,
    steps: finalSteps,
  }
}

// 返回 null 表示合法；否则 { code, message }。规则刻意与 validateModuleConfig
// 同形（通道/步骤/时长/循环模式），差别只在"没有效果 ID，只有角度"。
function validateServoConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { code: ERR.INVALID_PARAMETER, message: '舵机配置非法' }
  }
  if (obj.channelCount !== SERVO_CHANNEL_MAX) {
    return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `舵机模块固定 ${SERVO_CHANNEL_MAX} 路` }
  }
  const angleMax = obj.angleMax
  if (!(Number.isInteger(angleMax) && angleMax >= 1 && angleMax <= SERVO_ANGLE_MAX_LIMIT)) {
    return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `角度量程需在 1~${SERVO_ANGLE_MAX_LIMIT}` }
  }
  const { stepCount, steps } = obj
  if (!(Number.isInteger(stepCount) && stepCount >= 1 && stepCount <= SERVO_STEP_MAX)) {
    return { code: ERR.CONFIG_LIMIT_EXCEEDED, message: `步骤数需在 1~${SERVO_STEP_MAX}` }
  }
  if (!Array.isArray(steps) || steps.length !== stepCount) {
    return { code: ERR.INVALID_PARAMETER, message: '步骤列表与步数不符' }
  }
  for (const s of steps) {
    if (!(s.duration >= STEP_DURATION_MIN && s.duration <= STEP_DURATION_MAX)) {
      return { code: ERR.INVALID_PARAMETER, message: `步骤时长需在 ${STEP_DURATION_MIN}~${STEP_DURATION_MAX} 秒` }
    }
    const loopMode = s.loopMode === undefined ? 1 : s.loopMode
    if (!(loopMode >= LOOP_MODE_MIN && loopMode <= LOOP_MODE_MAX)) {
      return { code: ERR.INVALID_PARAMETER, message: '循环模式需在 0~2' }
    }
    const channels = s.channels
    if (!Array.isArray(channels) || channels.length !== SERVO_CHANNEL_MAX) {
      return { code: ERR.INVALID_PARAMETER, message: '通道数与步骤内通道列表不符' }
    }
    for (const c of channels) {
      const angle = c && c.angle
      if (!(Number.isInteger(angle) && angle >= SERVO_ANGLE_MIN && angle <= angleMax)) {
        return { code: ERR.INVALID_PARAMETER, message: `角度需在 ${SERVO_ANGLE_MIN}~${angleMax}` }
      }
    }
  }
  return null
}

// ---- 引脚槽：一个模块引脚存一份"当前种类 + 两种配置" -------------------------
//
// 一个引脚只有一根模块线，物理上不可能同时是 LED 模块和舵机模块，所以槽里
// 只认一个 moduleKind，但**两种配置都保留**（ADR-0040 §3）：切种类是换视图，
// 不是删除，和"灯带 ⇄ 模块线切换不丢灯组"同一个心智。
//
// 槽形状：{ moduleKind: 'led'|'servo', led: <LED 模块配置>|null, servo: <舵机配置>|null }
//
// 老数据（#47 上线时写的）没有 moduleKind，顶层直接就是 LED 模块配置，
// 按"顶层有 steps 数组"识别并原样收到 led 下，不丢配置。

function normalizeModuleSlot(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const legacy = src.moduleKind === undefined && Array.isArray(src.steps)
  if (legacy) {
    return { moduleKind: MODULE_KIND.LED, led: src, servo: null }
  }
  return {
    moduleKind: src.moduleKind === MODULE_KIND.SERVO ? MODULE_KIND.SERVO : MODULE_KIND.LED,
    led: src.led && typeof src.led === 'object' ? src.led : null,
    servo: src.servo && typeof src.servo === 'object' ? src.servo : null,
  }
}

module.exports = {
  MODULE_KIND,
  SERVO_CHANNEL_MAX,
  SERVO_ANGLE_MIN,
  SERVO_ANGLE_MAX_LIMIT,
  SERVO_ANGLE_MAX_DEFAULT,
  SERVO_ANGLE_MAX_OPTIONS,
  SERVO_STEP_MAX,
  clampInt,
  defaultServoConfig,
  normalizeServoConfig,
  validateServoConfig,
  normalizeModuleSlot,
}
