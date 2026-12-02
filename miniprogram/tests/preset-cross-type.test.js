// 预设跨外设类型套用校验（#48）。
//
// 要防的是一类最难定位的 bug：预设存的是 effect_id。灯带效果是 0x01–0x1F，
// 模块效果是 0x20–0x3F；若不做段校验，把灯带预设套到模块通道不会报错，而是
// 在真机上跑出**另一个效果**——用户只看到"灯亮得不对"，无从判断是配置问题。
//
// 这里只测外部行为：给一份载荷与目标类型，断言通过/拒绝以及错误可读。
// 不测内部怎么扫的。

'use strict'

const {
  TARGET_STRIP,
  TARGET_MODULE,
  effectTargetOf,
  validatePresetPayload,
} = require('../utils/configCodec')
const { EFF, LED_EFF, ERR } = require('../utils/protocol_gen')

// 一份最小合法的灯带阶段（SOLID 常亮）。
function stripStep(overrides) {
  return Object.assign(
    {
      duration: 3,
      transition: 0,
      loopMode: 1,
      layers: [{ slot: 0, effect: EFF.SOLID, params: { color: [255, 0, 0], brightness: 200 } }],
    },
    overrides || {}
  )
}

describe('effectTargetOf（效果 ID 的段归属）', () => {
  test('灯带效果落在 0x01–0x1F', () => {
    expect(effectTargetOf(EFF.SOLID)).toBe(TARGET_STRIP)
    expect(effectTargetOf(EFF.RHYTHM)).toBe(TARGET_STRIP)
  })

  test('模块效果落在 0x20–0x3F', () => {
    expect(effectTargetOf(LED_EFF.SOLID)).toBe(TARGET_MODULE)
    expect(effectTargetOf(LED_EFF.NAV)).toBe(TARGET_MODULE)
  })

  test('0 与段外 ID 不属于任何目标', () => {
    expect(effectTargetOf(0)).toBeNull()
    expect(effectTargetOf(0xff)).toBeNull()
    expect(effectTargetOf(undefined)).toBeNull()
  })
})

describe('灯带 → 模块：当场报错', () => {
  test('灯效预设套到模块通道被拒，文案指明是灯带效果', () => {
    const payload = { effect: EFF.SOLID, params: { color: [255, 0, 0], brightness: 200 } }
    const err = validatePresetPayload('effect', payload, { target: TARGET_MODULE })
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
    expect(err.message).toContain('灯带')
    expect(err.message).toContain('0x1')
  })

  test('阶段预设（带灯带图层）套到模块被拒', () => {
    const err = validatePresetPayload('step', stripStep(), { target: TARGET_MODULE })
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
  })

  test('灯组/阶段级别本身就没有模块对应物，一律拒绝', () => {
    expect(validatePresetPayload('group', { steps: [stripStep()] }, { target: TARGET_MODULE }).code).toBe(
      ERR.INVALID_PARAMETER
    )
  })
})

describe('模块 → 灯带：当场报错', () => {
  test('模块灯效套到灯带灯组被拒，文案指明是模块效果', () => {
    const payload = { effect: LED_EFF.BREATH, params: { min_level: 0, max_level: 255, period_ms: 2000, waveform: 0 } }
    const err = validatePresetPayload('effect', payload, { target: TARGET_STRIP })
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
    expect(err.message).toContain('外设模块')
    expect(err.message).toContain('0x2')
  })

  test('引脚预设里混进模块效果同样被拒', () => {
    const payload = {
      power: true,
      groups: [
        {
          name: '灯组 1',
          ledStart: 0,
          ledEnd: 9,
          steps: [{ duration: 3, transition: 0, loopMode: 1, layers: [{ slot: 0, effect: LED_EFF.CHASE, params: {} }] }],
        },
      ],
    }
    const err = validatePresetPayload('pin', payload, { target: TARGET_STRIP })
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
  })
})

describe('同类型内套用不受影响', () => {
  test('灯带 → 灯带照常通过', () => {
    expect(validatePresetPayload('step', stripStep(), { target: TARGET_STRIP })).toBeNull()
    expect(validatePresetPayload('effect', { effect: EFF.BREATH, params: {} }, { target: TARGET_STRIP })).toBeNull()
  })

  test('模块 → 模块照常通过', () => {
    expect(validatePresetPayload('effect', { effect: LED_EFF.SOLID, params: { level: 128 } }, { target: TARGET_MODULE })).toBeNull()
    expect(validatePresetPayload('effect', { effect: LED_EFF.NAV, params: {} }, { target: TARGET_MODULE })).toBeNull()
  })

  test('不传 target 时按灯带处理（老调用方无需改动）', () => {
    expect(validatePresetPayload('step', stripStep())).toBeNull()
    const err = validatePresetPayload('effect', { effect: LED_EFF.SOLID, params: {} })
    expect(err).not.toBeNull()
  })
})

describe('整机预设的原子性', () => {
  // 整机预设是整体覆盖：要么全成功，要么一个字节都不动。这里断言"混了模块
  // 效果就整体失败"，而不是只跳过坏的那一部分——半套用会让用户看到一份
  // 谁也没设计过的配置。
  test('整机预设里混进模块效果 → 整体失败', () => {
    const payload = {
      pins: [
        { pin: 0, power: true, groups: [{ name: 'g', ledStart: 0, ledEnd: 4, steps: [stripStep()] }] },
        { pin: 1, power: true, groups: [{ name: 'h', ledStart: 0, ledEnd: 4, steps: [stripStep()] }] },
        // 这一条混进了模块效果
        { pin: 2, power: true, groups: [{ name: 'i', ledStart: 0, ledEnd: 4, steps: [stripStep({
          layers: [{ slot: 0, effect: LED_EFF.SOLID, params: { level: 128 } }],
        })] }] },
      ],
    }
    const err = validatePresetPayload('device', payload, { target: TARGET_STRIP })
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
  })

  test('全灯带的整机预设照常通过', () => {
    const payload = {
      pins: [{ pin: 0, power: true, groups: [{ name: 'g', ledStart: 0, ledEnd: 4, steps: [stripStep()] }] }],
      brightness: 200,
    }
    expect(validatePresetPayload('device', payload, { target: TARGET_STRIP })).toBeNull()
  })

  test('全模块的整机预设通过模块侧校验', () => {
    const payload = {
      pins: [{ pin: 0, power: true, module: { channelCount: 2, steps: [{ duration: 3, loopMode: 1, channels: [{ effect: LED_EFF.SOLID, params: { level: 128 } }] }] } }],
    }
    expect(validatePresetPayload('device', payload, { target: TARGET_MODULE })).toBeNull()
  })
})
