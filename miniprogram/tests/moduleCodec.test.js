// Jest 单测：miniprogram/utils/moduleCodec.js（issue #47，#46 新 loop_mode 布局）。
//
// 与 firmware-module/core/src/mc_step.c 字节级一致。期望值为"手算的字节序列"，
// 不用 encode 反推 decode（那是同义反复）。
//
// CONFIG payload（MODULE_CONFIG_VERSION=2）：
//   version:1(=2) module_type:1(=0x01) channel_count:1 step_count:1 step×step_count
//   一步 = duration_s:2(LE) fade:1 loop_mode:1 module_effect_id:1 module_param_len:1 module_params[]
//          channel×channel_count { effect_id:1 param_len:1 params[] }

'use strict'

const { LED_EFF, ERR } = require('../utils/protocol_gen')
const {
  validateModuleConfig,
  encodeModuleConfig,
  decodeModuleConfig,
  MODULE_CHANNEL_MAX,
  MODULE_STEP_MAX,
} = require('../utils/moduleCodec')

function bytes(list) {
  return Uint8Array.from(list)
}

function step(duration, fade, loopMode, moduleEffect, channels) {
  return { duration, fade, loopMode: loopMode === undefined ? 1 : loopMode, moduleEffect, channels }
}

function ch(effect, params) {
  return effect === null ? { effect: null, params: {} } : { effect, params: params || {} }
}

// 单步，1 通道，SOLID level=128，duration=5，fade=10，loop_mode=1，无模块级效果。
// wire: [ver,type,cc,sc] [duration LE] [fade] [loop_mode] [module_effect=0] [module_param_len=0]
//       [channel effect=0x20] [param_len=1] [level=0x80]
const solidCfg = {
  channelCount: 1,
  stepCount: 1,
  steps: [step(5, 10, 1, null, [ch('SOLID', { level: 128 })])],
}
const solidWire = bytes([0x02, 0x01, 0x01, 0x01, 0x05, 0x00, 0x0a, 0x01, 0x00, 0x00, 0x20, 0x01, 0x80])

// CHASE(模块级) + SOLID(通道)，2 通道，1 步，loop_mode=1。
// CHASE: level=200, period_ms=1000(0xE8 0x03), width=1, direction=0
// SOLID(通道0): level=100; 通道1 熄灭(effect=0, param_len=0)
const chaseCfg = {
  channelCount: 2,
  stepCount: 1,
  steps: [step(8, 20, 1, { name: 'CHASE', params: { level: 200, period_ms: 1000, width: 1, direction: 0 } }, [ch('SOLID', { level: 100 }), ch(null)])],
}
const chaseWire = bytes([
  0x02, 0x01, 0x02, 0x01, // ver,type,cc=2,sc=1
  0x08, 0x00, // duration=8
  0x14, // fade=20
  0x01, // loop_mode=1(循环)
  0x26, 0x05, // module_effect=CHASE, param_len=5
  0xc8, 0xe8, 0x03, 0x01, 0x00, // level=200, period_ms=1000, width=1, direction=0
  0x20, 0x01, 0x64, // 通道0: SOLID level=100
  0x00, 0x00, // 通道1: 熄灭
])

describe('moduleCodec', () => {
  // ---- 编码：手算字节（非 encode 反推） ----

  test('encode：SOLID 单通道单步 = 手算字节序列', () => {
    expect(Array.from(encodeModuleConfig(solidCfg))).toEqual(Array.from(solidWire))
  })

  test('encode：CHASE 模块级 + SOLID 通道 = 手算字节序列', () => {
    expect(Array.from(encodeModuleConfig(chaseCfg))).toEqual(Array.from(chaseWire))
  })

  test('encode：loop_mode 缺省为 1(循环)，参数钳制到 schema min/max', () => {
    // 未传 loopMode → 编码时钳成 1；level 负 → 钳到 0
    const cfg = {
      channelCount: 1,
      stepCount: 1,
      steps: [{ duration: 1, fade: 0, moduleEffect: null, channels: [{ effect: 'SOLID', params: { level: -999 } }] }],
    }
    const out = encodeModuleConfig(cfg)
    expect(Array.from(out)).toEqual(Array.from(bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x20, 0x01, 0x00])))
  })

  // ---- 跨端一致：期望值来自 C 参考实现，不是 JS 自己 ----
  //
  // 这一条与上面的"手算字节"不同：它来自 `firmware-module/core/src/mc_step.c`
  // 的 `mc_config_encode()` 实际跑出来的输出（含 loop_mode v2 布局、模块级
  // NAV、PINGPONG、fade=255 边界）。两端各写一份编码器时，最容易出现"各自
  // 自洽但字节不同"的偏差——那在真机上只表现为"模块灯不对"，CI 抓不到。
  // 把 C 的真实输出钉在这里，任何一端改动都会当场红。
  test('encode：与 C 参考实现逐字节一致（2 通道 2 步，NAV + PINGPONG + 边界值）', () => {
    const cfg = {
      channelCount: 2,
      stepCount: 2,
      steps: [
        {
          duration: 5,
          fade: 10,
          loopMode: 1,
          moduleEffect: null,
          channels: [
            { effect: 'SOLID', params: { level: 128 } },
            { effect: 'BLINK', params: { level: 200, on_ms: 250, off_ms: 500 } },
          ],
        },
        {
          duration: 60,
          fade: 255,
          loopMode: 2,
          moduleEffect: { name: 'NAV', params: { period_ms: 2000, duty: 50, fade_ms: 20 } },
          channels: [
            { effect: null, params: {} },
            { effect: null, params: {} },
          ],
        },
      ],
    }
    // 由 mc_config_encode() 产出，逐字节抄录。
    const cReference = [
      0x02, 0x01, 0x02, 0x02, // version, module_type, channel_count, step_count
      0x05, 0x00, 0x0a, 0x01, 0x00, 0x00, // step 0: 5s, fade 10, loop, no module fx
      0x20, 0x01, 0x80, //   SOLID level 128
      0x21, 0x05, 0xc8, 0xfa, 0x00, 0xf4, 0x01, //   BLINK 200 / 250ms / 500ms
      0x3c, 0x00, 0xff, 0x02, 0x27, 0x04, 0xd0, 0x07, 0x32, 0x14, // step 1: 60s, fade 255, pingpong, NAV 2000/50/20
      0x00, 0x00, 0x00, 0x00, // both channels off
    ]
    expect(Array.from(encodeModuleConfig(cfg))).toEqual(cReference)
  })

  test('decode：C 参考字节 → 对象（跨端解码一致）', () => {
    const cReference = Uint8Array.from([
      0x02, 0x01, 0x02, 0x02,
      0x05, 0x00, 0x0a, 0x01, 0x00, 0x00,
      0x20, 0x01, 0x80,
      0x21, 0x05, 0xc8, 0xfa, 0x00, 0xf4, 0x01,
      0x3c, 0x00, 0xff, 0x02, 0x27, 0x04, 0xd0, 0x07, 0x32, 0x14,
      0x00, 0x00, 0x00, 0x00,
    ])
    const obj = decodeModuleConfig(cReference)
    expect(obj.stepCount).toBe(2)
    expect(obj.steps[1].duration).toBe(60)
    expect(obj.steps[1].fade).toBe(255)
    expect(obj.steps[1].loopMode).toBe(2)
    expect(obj.steps[1].moduleEffect).toEqual({ name: 'NAV', params: { period_ms: 2000, duty: 50, fade_ms: 20 } })
    expect(obj.steps[1].channels).toEqual([
      { effect: null, params: {} },
      { effect: null, params: {} },
    ])
  })

  // ---- 解码：手算字节 → 对象 ----

  test('decode：SOLID 手算字节 → 对象', () => {
    const obj = decodeModuleConfig(solidWire)
    expect(obj.channelCount).toBe(1)
    expect(obj.stepCount).toBe(1)
    expect(obj.steps[0].duration).toBe(5)
    expect(obj.steps[0].fade).toBe(10)
    expect(obj.steps[0].loopMode).toBe(1)
    expect(obj.steps[0].moduleEffect).toBeNull()
    expect(obj.steps[0].channels).toEqual([{ effect: 'SOLID', params: { level: 128 } }])
  })

  test('decode：CHASE 手算字节 → 对象（熄灭通道保留 effect=null）', () => {
    const obj = decodeModuleConfig(chaseWire)
    expect(obj.channelCount).toBe(2)
    expect(obj.steps[0].loopMode).toBe(1)
    expect(obj.steps[0].moduleEffect).toEqual({ name: 'CHASE', params: { level: 200, period_ms: 1000, width: 1, direction: 0 } })
    expect(obj.steps[0].channels[0]).toEqual({ effect: 'SOLID', params: { level: 100 } })
    expect(obj.steps[0].channels[1].effect).toBeNull()
  })

  // ---- 编解码往返 ----

  test('roundtrip：4 通道 x 3 步带模块级效果与各通道效果完整往返', () => {
    const cfg = {
      channelCount: 4,
      stepCount: 3,
      steps: [
        step(3, 0, 0, { name: 'NAV', params: { period_ms: 1000, duty: 50, fade_ms: 5 } }, [
          ch('SOLID', { level: 255 }),
          ch('BLINK', { level: 200, on_ms: 300, off_ms: 200 }),
          ch('FADE', { level: 128, fade_ms: 500 }),
          ch(null),
        ]),
        step(60, 255, 2, null, [
          ch('BREATH', { min_level: 0, max_level: 255, period_ms: 2000, waveform: 1 }),
          ch('STROBE', { level: 255, count: 3, period_ms: 1000 }),
          ch('CANDLE', { base_level: 120, depth: 60, speed: 50 }),
          ch(null),
        ]),
        step(1, 0, 1, { name: 'CHASE', params: { level: 150, period_ms: 200, width: 2, direction: 1 } }, [
          ch(null), ch(null), ch(null), ch(null),
        ]),
      ],
    }
    expect(decodeModuleConfig(encodeModuleConfig(cfg))).toEqual(cfg)
  })

  // ---- 校验失败路径 ----

  const expectValidation = (obj, messageFragment) => {
    const verr = validateModuleConfig(obj)
    expect(verr).not.toBeNull()
    if (messageFragment) expect(verr.message).toContain(messageFragment)
  }

  test('validate：channel_count 越界（0 / 5）', () => {
    expectValidation({ channelCount: 0, stepCount: 1, steps: [] }, '通道数')
    expectValidation({ channelCount: 5, stepCount: 1, steps: [] }, '通道数')
    expect(MODULE_CHANNEL_MAX).toBe(4)
  })

  test('validate：step_count 越界（0 / 6）', () => {
    expectValidation({ channelCount: 1, stepCount: 0, steps: [] }, '步骤数')
    expectValidation({ channelCount: 1, stepCount: 6, steps: [] }, '步骤数')
    expect(MODULE_STEP_MAX).toBe(5)
  })

  test('validate：duration 越界（0 / 61）', () => {
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(0, 0, 1, null, [])] },
      '时长'
    )
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(61, 0, 1, null, [])] },
      '时长'
    )
  })

  test('validate：fade / loopMode 越界', () => {
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(1, 256, 1, null, [])] },
      '淡入'
    )
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(1, 0, 3, null, [])] },
      '循环模式'
    )
  })

  test('validate：通道列表长度与 channelCount 不符', () => {
    expectValidation(
      { channelCount: 2, stepCount: 1, steps: [step(1, 0, 1, null, [ch(null)])] },
      '通道列表'
    )
  })

  test('validate：未知通道效果 / 作用域不符（通道级效果当模块级 / 模块级效果占通道槽）', () => {
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(1, 0, 1, null, [ch('NOPE')])] },
      '未知 LED 效果'
    )
    // CHASE 是 module scope，不能放通道槽
    expectValidation(
      { channelCount: 1, stepCount: 1, steps: [step(1, 0, 1, null, [ch('CHASE')])] },
      '通道级'
    )
    // SOLID 是 channel scope，不能当模块级效果
    expectValidation(
      {
        channelCount: 1,
        stepCount: 1,
        steps: [step(1, 0, 1, { name: 'SOLID', params: {} }, [ch(null)])],
      },
      '模块级'
    )
  })

  test('encode/decode：拒绝未知效果 ID 与作用域不符的 wire 字节', () => {
    // 通道槽放 CHASE（module scope）→ 解码拒绝
    const badScope = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x26, 0x01, 0x41])
    expect(() => decodeModuleConfig(badScope)).toThrow()
    // 未知 ID 0x28（段外）
    const badId = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x28, 0x01, 0x41])
    expect(() => decodeModuleConfig(badId)).toThrow()
    // version 不符（现版为 2）
    const badVer = bytes([0x03, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00])
    expect(() => decodeModuleConfig(badVer)).toThrow()
    // module_type 不符
    const badType = bytes([0x02, 0x02, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00])
    expect(() => decodeModuleConfig(badType)).toThrow()
    // trailing bytes
    const trailing = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x20, 0x01, 0x00, 0xaa])
    expect(() => decodeModuleConfig(trailing)).toThrow()
  })

  test('encode/decode：熄灭通道带参数 / 无模块效果带参数 / duration=0 → 拒绝', () => {
    // 通道 effect=0 但 param_len=3
    const chParams = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x03, 0x01, 0x02, 0x03])
    expect(() => decodeModuleConfig(chParams)).toThrow()
    // module_effect=0 但 module_param_len=2
    const meParams = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x02, 0x01, 0x02, 0x00, 0x00])
    expect(() => decodeModuleConfig(meParams)).toThrow()
    // duration=0
    const zeroDur = bytes([0x02, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])
    expect(() => decodeModuleConfig(zeroDur)).toThrow()
    // loop_mode 越界
    const badLoop = bytes([0x02, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00])
    expect(() => decodeModuleConfig(badLoop)).toThrow()
  })

  test('encode：效果 ID 与 ERR 码对齐（protocol_gen 可用）', () => {
    expect(LED_EFF.CHASE).toBe(0x26)
    expect(LED_EFF.NAV).toBe(0x27)
    expect(ERR.INVALID_PARAMETER).toBe(0x04)
    expect(ERR.CONFIG_LIMIT_EXCEEDED).toBe(0x03)
  })
})
