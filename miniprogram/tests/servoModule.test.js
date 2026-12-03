// 舵机模块本地模型单测（ADR-0040）。
//
// 这套模型只在小程序本机存在：不编码、不下发。所以这里断言的全是
// "归一/钳制/校验/槽兼容"，没有任何 wire 字节。

'use strict'

const {
  MODULE_KIND,
  SERVO_ANGLE_MAX_LIMIT,
  defaultServoConfig,
  normalizeServoConfig,
  validateServoConfig,
  normalizeModuleSlot,
} = require('../utils/servoModule')

describe('servoModule 归一与钳制', () => {
  test('默认配置：1 路、1 步 3 秒、循环、量程 180、角度取中点', () => {
    const cfg = defaultServoConfig()
    expect(cfg.channelCount).toBe(1)
    expect(cfg.stepCount).toBe(1)
    expect(cfg.angleMax).toBe(180)
    expect(cfg.steps[0].duration).toBe(3)
    expect(cfg.steps[0].loopMode).toBe(1)
    expect(cfg.steps[0].channels[0].angle).toBe(90)
    expect(validateServoConfig(cfg)).toBeNull()
  })

  test('空/非法输入归一为默认值，不抛', () => {
    expect(normalizeServoConfig(null).angleMax).toBe(180)
    expect(normalizeServoConfig([]).steps).toHaveLength(1)
    expect(normalizeServoConfig('nope').channelCount).toBe(1)
  })

  test('角度钳到 [0, angleMax]，量程钳到 1..270', () => {
    const cfg = normalizeServoConfig({
      angleMax: 180,
      steps: [{ duration: 5, loopMode: 1, channels: [{ angle: 999 }] }],
    })
    expect(cfg.steps[0].channels[0].angle).toBe(180)

    const low = normalizeServoConfig({
      angleMax: 180,
      steps: [{ duration: 5, loopMode: 1, channels: [{ angle: -40 }] }],
    })
    expect(low.steps[0].channels[0].angle).toBe(0)

    expect(normalizeServoConfig({ angleMax: 9999 }).angleMax).toBe(SERVO_ANGLE_MAX_LIMIT)
  })

  test('时长/循环模式按模块同一套范围钳制', () => {
    const cfg = normalizeServoConfig({
      steps: [
        { duration: 0, loopMode: 9, channels: [{ angle: 0 }] },
        { duration: 999, loopMode: -1, channels: [{ angle: 0 }] },
      ],
    })
    expect(cfg.steps[0].duration).toBe(1)
    expect(cfg.steps[0].loopMode).toBe(2)
    expect(cfg.steps[1].duration).toBe(60)
    expect(cfg.steps[1].loopMode).toBe(0)
  })

  test('步骤数上限 5，channelCount 恒 1（一路舵机 = 一个模块）', () => {
    const many = normalizeServoConfig({
      steps: Array.from({ length: 9 }, () => ({ duration: 3, loopMode: 1, channels: [{ angle: 0 }] })),
    })
    expect(many.steps).toHaveLength(5)
    expect(many.stepCount).toBe(5)
    expect(many.channelCount).toBe(1)
  })
})

describe('servoModule 校验', () => {
  test('量程两档都合法（180 / 270）', () => {
    for (const angleMax of [180, 270]) {
      const cfg = normalizeServoConfig({ angleMax })
      expect(validateServoConfig(cfg)).toBeNull()
    }
  })

  test('角度超过量程 → 参数非法', () => {
    const cfg = normalizeServoConfig({ angleMax: 180 })
    cfg.steps[0].channels[0].angle = 200
    const err = validateServoConfig(cfg)
    expect(err.code).toBe(4) // ERR.INVALID_PARAMETER
    expect(err.message).toContain('180')
  })

  test('channelCount 不是 1 → 配置超限', () => {
    const cfg = defaultServoConfig()
    cfg.channelCount = 2
    expect(validateServoConfig(cfg).code).toBe(3) // ERR.CONFIG_LIMIT_EXCEEDED
  })

  test('步数与步骤列表不符 → 参数非法', () => {
    const cfg = defaultServoConfig()
    cfg.stepCount = 3
    expect(validateServoConfig(cfg).code).toBe(4)
  })

  test('非对象直接拒绝', () => {
    expect(validateServoConfig(null).code).toBe(4)
    expect(validateServoConfig([]).code).toBe(4)
  })
})

describe('moduleSlot 槽归一（一个引脚一根模块线）', () => {
  test('老数据（顶层就是 LED 配置，无 moduleKind）→ 收进 led，不丢配置', () => {
    const legacy = { channelCount: 2, stepCount: 1, channelNames: ['灯组 1', '灯组 2'], steps: [] }
    const slot = normalizeModuleSlot(legacy)
    expect(slot.moduleKind).toBe(MODULE_KIND.LED)
    expect(slot.led).toBe(legacy)
    expect(slot.servo).toBeNull()
  })

  test('新槽：moduleKind 保留，两种配置各就各位', () => {
    const slot = normalizeModuleSlot({
      moduleKind: 'servo',
      led: { channelCount: 1, steps: [] },
      servo: { angleMax: 270, steps: [] },
    })
    expect(slot.moduleKind).toBe('servo')
    expect(slot.led).toEqual({ channelCount: 1, steps: [] })
    expect(slot.servo).toEqual({ angleMax: 270, steps: [] })
  })

  test('moduleKind 取值未知 → 落回 led（不认识的种类不能静默生效）', () => {
    const slot = normalizeModuleSlot({ moduleKind: 'gimbal', led: null, servo: null })
    expect(slot.moduleKind).toBe('led')
  })

  test('空槽 → led + 两份 null', () => {
    const slot = normalizeModuleSlot(null)
    expect(slot).toEqual({ moduleKind: 'led', led: null, servo: null })
  })

  test('无 moduleKind 但顶层有 steps（老 LED 数据）优先按老数据识别', () => {
    const slot = normalizeModuleSlot({ moduleKind: undefined, steps: [{ duration: 3 }] })
    expect(slot.moduleKind).toBe('led')
    expect(slot.led.steps).toHaveLength(1)
  })
})
