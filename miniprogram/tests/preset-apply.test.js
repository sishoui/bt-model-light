// Jest 单测：预设的五级导出/套用语义（ADR-0038）。
//
// 这部分是预设系统的语义核心，覆盖三件容易错的事：
//   1. **导出裁剪**：哪一级带什么、不带什么（灯组不带灯珠区间、阶段不带名称…）。
//   2. **套用语义**：覆盖 vs 追加、灯组保留目标区间、灯效落指定槽位。
//   3. **跨设备钳制**：灯珠区间收到目标灯珠数（不按比例缩放），并可给出提示文案。
// 另加 payload 校验：五级各自的最小合法形状 + 越界拒绝。

'use strict'

const {
  extractPreset,
  applyPreset,
  validatePresetPayload,
  clampLedRange,
  describeClamped,
  CONFIG_VERSION,
} = require('../utils/configCodec')
const { EFF, LIMITS } = require('../utils/protocol_gen')

// 一个两灯组、两引脚的配置（Storage 模型）。
function fullConfig() {
  return {
    version: CONFIG_VERSION,
    pins: [
      {
        pin: 0,
        configured: true,
        name: '门厅',
        power: true,
        img: '/img/a.png',
        groups: [
          {
            name: '灯组 1',
            ledStart: 0,
            ledEnd: 29,
            steps: [{ name: '阶段一', duration: 5, transition: 0, loopMode: 1, layers: [{ slot: 0, effect: EFF.SOLID, params: { color: [255, 0, 0], brightness: 200 } }] }],
          },
          {
            name: '灯组 2',
            ledStart: 30,
            ledEnd: 59,
            steps: [{ name: '阶段一', duration: 8, transition: 1, loopMode: 2, layers: [{ slot: 1, effect: EFF.BREATH, params: { color: [0, 0, 255], brightness: 100 } }] }],
          },
        ],
      },
      { pin: 3, configured: false, power: false, groups: [] },
      { pin: 5, configured: false, groups: [] }, // 无 group 也无显式 power=false：不携信息
    ],
  }
}

describe('clampLedRange（跨设备钳制，ADR-0038 §6）', () => {
  test('超出目标灯珠数 → 收到 [0, ledCount-1]，保持起点合法', () => {
    expect(clampLedRange({ ledStart: 0, ledEnd: 59 }, 30)).toMatchObject({ ledStart: 0, ledEnd: 29 })
    expect(clampLedRange({ ledStart: 40, ledEnd: 59 }, 30)).toMatchObject({ ledStart: 29, ledEnd: 29 })
    expect(clampLedRange({ ledStart: 10, ledEnd: 20 }, 30)).toMatchObject({ ledStart: 10, ledEnd: 20 })
  })

  test('空组哨兵 255/255 原样保留（不是"越界区间"）', () => {
    expect(clampLedRange({ ledStart: 0xff, ledEnd: 0xff }, 30)).toMatchObject({ ledStart: 0xff, ledEnd: 0xff })
  })

  test('灯珠数非法（0/负数/NaN）→ 退回协议上限，不把区间收到一个点', () => {
    const c = clampLedRange({ ledStart: 5, ledEnd: 50 }, 0)
    expect(c.ledStart).toBeLessThanOrEqual(c.ledEnd)
    expect(c.ledEnd).toBeGreaterThan(5)
  })

  test('describeClamped 只报真的被改动的组', () => {
    const groups = [
      { name: '灯组 1', ledStart: 0, ledEnd: 29 }, // 30 灯下不变
      { name: '灯组 2', ledStart: 30, ledEnd: 59 }, // → 29-29
    ]
    const msgs = describeClamped(groups, 30)
    expect(msgs.length).toBe(1)
    expect(msgs[0]).toContain('灯组 2')
    expect(msgs[0]).toContain('30-59')
    expect(msgs[0]).toContain('29-29')
  })
})

describe('extractPreset（五级导出裁剪）', () => {
  test('device：收所有有内容的引脚，丢弃空引脚，排序；带亮度', () => {
    const p = extractPreset('device', fullConfig(), { brightness: 128 })
    expect(p.brightness).toBe(128)
    expect(p.pins.map((x) => x.pin)).toEqual([0, 3]) // pin 5 无内容被丢弃
    expect(p.pins[1].power).toBe(false)
    // 不带 UI 元数据：名称/图片是本地展示字段。
    expect(p.pins[0].name).toBeUndefined()
    expect(p.pins[0].img).toBeUndefined()
    expect(p.pins[0].groups.length).toBe(2)
  })

  test('device：亮度缺省不带该字段（应用时才不覆盖目标亮度）', () => {
    expect(extractPreset('device', fullConfig()).brightness).toBeUndefined()
  })

  test('pin：带开关与灯组，不带引脚号/名称/图片', () => {
    const p = extractPreset('pin', fullConfig().pins[0])
    expect(p).toEqual({ power: true, groups: fullConfig().pins[0].groups })
  })

  test('group：带阶段，**不带灯珠区间**（区间属于设备几何）', () => {
    const p = extractPreset('group', fullConfig().pins[0].groups[0])
    expect(p.name).toBe('灯组 1')
    expect(p.steps.length).toBe(1)
    expect(p.ledStart).toBeUndefined()
    expect(p.ledEnd).toBeUndefined()
  })

  test('step：带时长/过渡/循环/图层，不带阶段名', () => {
    const p = extractPreset('step', fullConfig().pins[0].groups[0].steps[0])
    expect(p).toEqual({
      duration: 5,
      transition: 0,
      loopMode: 1,
      layers: [{ slot: 0, effect: EFF.SOLID, params: { color: [255, 0, 0], brightness: 200 } }],
    })
    expect(p.name).toBeUndefined()
  })

  test('effect：只带灯效与参数，不带槽位', () => {
    const p = extractPreset('effect', { slot: 1, effect: EFF.BREATH, params: { color: [1, 2, 3] } })
    expect(p).toEqual({ effect: EFF.BREATH, params: { color: [1, 2, 3] } })
    expect(p.slot).toBeUndefined()
  })

  test('导出的是深拷贝：改预设不会改源配置', () => {
    const src = fullConfig()
    const p = extractPreset('pin', src.pins[0])
    p.groups[0].name = '被改了'
    expect(src.pins[0].groups[0].name).toBe('灯组 1')
  })

  test('未知 scope 抛错（带错误码）', () => {
    expect(() => extractPreset('nope', {})).toThrow()
    try {
      extractPreset('nope', {})
    } catch (e) {
      expect(e.code).toBe(0x04) // ERR.INVALID_PARAMETER
    }
  })
})

describe('applyPreset（套用语义，ADR-0038 §5）', () => {
  test('device：整体覆盖，目标原有引脚让位；亮度一并写回', () => {
    const preset = extractPreset('device', fullConfig(), { brightness: 66 })
    const out = applyPreset('device', null, preset, { ledCountOf: () => LIMITS.ledsPerPinMax })
    expect(out.config.version).toBe(CONFIG_VERSION)
    expect(out.config.pins.map((p) => p.pin)).toEqual([0, 3])
    expect(out.config.pins[0].groups.length).toBe(2)
    expect(out.config.pins[0].name).toBeUndefined() // UI 元数据不被预设带进来
    expect(out.brightness).toBe(66)
  })

  test('device：跨设备钳制按引脚各自的灯珠数', () => {
    const preset = extractPreset('device', fullConfig())
    const out = applyPreset('device', null, preset, { ledCountOf: (pin) => (pin === 0 ? 30 : LIMITS.ledsPerPinMax) })
    // 灯组 1 [0,29] 不变，灯组 2 [30,59] → [29,29]
    expect(out.config.pins[0].groups[0]).toMatchObject({ ledStart: 0, ledEnd: 29 })
    expect(out.config.pins[0].groups[1]).toMatchObject({ ledStart: 29, ledEnd: 29 })
  })

  test('device：预设无亮度 → 不产出 brightness（不动目标亮度）', () => {
    const out = applyPreset('device', null, extractPreset('device', fullConfig()), { ledCountOf: () => 100 })
    expect(out.brightness).toBeUndefined()
  })

  test('pin：覆盖灯组与开关，保留引脚号与本地名称/图片', () => {
    const target = { pin: 4, configured: true, name: '书房', img: '/img/b.png', power: true, groups: [] }
    const preset = extractPreset('pin', fullConfig().pins[0])
    const out = applyPreset('pin', target, preset, { ledCount: 30 })
    expect(out.pin).toBe(4)
    expect(out.name).toBe('书房')
    expect(out.img).toBe('/img/b.png')
    expect(out.power).toBe(true)
    expect(out.groups.length).toBe(2)
    expect(out.groups[1]).toMatchObject({ ledStart: 29, ledEnd: 29 })
  })

  test('pin：目标不存在时按 opts.pin 新建（未配置引脚也能套）', () => {
    const out = applyPreset('pin', null, { power: true, groups: [] }, { pin: 6, ledCount: 30 })
    expect(out.pin).toBe(6)
    expect(out.groups).toEqual([])
    expect(out.configured).toBe(false)
  })

  test('group：只换阶段，**保留目标组的名称与灯珠区间**', () => {
    const target = { name: '走廊', ledStart: 10, ledEnd: 19, steps: [] }
    const preset = extractPreset('group', fullConfig().pins[0].groups[0])
    const out = applyPreset('group', target, preset)
    expect(out.name).toBe('走廊')
    expect(out.ledStart).toBe(10)
    expect(out.ledEnd).toBe(19)
    expect(out.steps.length).toBe(1)
    expect(out.steps[0].duration).toBe(5)
  })

  test('step：返回可直接 splice 进 steps 的阶段（名称由调用方补）', () => {
    const preset = extractPreset('step', fullConfig().pins[0].groups[1].steps[0])
    const out = applyPreset('step', null, preset, { name: '阶段三' })
    expect(out.name).toBe('阶段三')
    expect(out.duration).toBe(8)
    expect(out.layers[0].slot).toBe(1)
  })

  test('effect：落到 opts.slot 指定的槽位（缺省背景 0）', () => {
    const preset = extractPreset('effect', { effect: EFF.BLINK, params: { color: [9, 9, 9] } })
    expect(applyPreset('effect', null, preset, { slot: 1 })).toMatchObject({ slot: 1, effect: EFF.BLINK })
    expect(applyPreset('effect', null, preset).slot).toBe(0)
    expect(applyPreset('effect', null, preset, { slot: 9 }).slot).toBe(0) // 越界槽收敛到 0
  })

  test('套用是深拷贝：两次套用互不影响', () => {
    const preset = extractPreset('group', fullConfig().pins[0].groups[0])
    const a = applyPreset('group', { name: 'A', ledStart: 0, ledEnd: 9 }, preset)
    a.steps[0].name = '改过'
    const b = applyPreset('group', { name: 'B', ledStart: 0, ledEnd: 9 }, preset)
    expect(b.steps[0].name).toBe('阶段一')
  })
})

describe('validatePresetPayload（五级最小合法形状）', () => {
  test('合法载荷全部通过', () => {
    const config = fullConfig()
    expect(validatePresetPayload('device', extractPreset('device', config, { brightness: 9 }))).toBeNull()
    expect(validatePresetPayload('pin', extractPreset('pin', config.pins[0]))).toBeNull()
    expect(validatePresetPayload('group', extractPreset('group', config.pins[0].groups[0]))).toBeNull()
    expect(validatePresetPayload('step', extractPreset('step', config.pins[0].groups[0].steps[0]))).toBeNull()
    expect(validatePresetPayload('effect', extractPreset('effect', { effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 1 } }))).toBeNull()
  })

  test('缺字段 → 可读中文错误', () => {
    expect(validatePresetPayload('device', {})).toMatchObject({ message: '整机预设缺少引脚列表' })
    expect(validatePresetPayload('pin', {})).toMatchObject({ message: '引脚预设缺少灯组列表' })
    expect(validatePresetPayload('group', {})).toMatchObject({ message: '灯组预设缺少阶段列表' })
    expect(validatePresetPayload('step', {})).toMatchObject({ message: '阶段预设缺少时长' })
    expect(validatePresetPayload('effect', {})).toMatchObject({ message: '灯效预设缺少灯效' })
    expect(validatePresetPayload('nope', {})).toMatchObject({ message: '未知预设级别' })
  })

  test('结构越界走 validateConfig 的同一条规则（不是另写一套）', () => {
    // 阶段时长 0 → 术语 stepDurationMin；灯效未知 id → 未知灯效。
    expect(validatePresetPayload('step', {
      duration: 0, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.SOLID, params: {} }],
    }).code).toBe(0x04)
    expect(validatePresetPayload('effect', { effect: 99, params: {} }).message).toBe('未知灯效')
    // 超 5 阶段 → CONFIG_LIMIT_EXCEEDED
    const many = new Array(6).fill({ name: '', duration: 1, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.SOLID, params: {} }] })
    expect(validatePresetPayload('group', { name: '', steps: many }).code).toBe(0x03)
  })

  test('灯效预设带未知灯效被拒；整机预设亮度越界被拒', () => {
    expect(validatePresetPayload('device', { pins: [], brightness: 999 })).toMatchObject({ message: '亮度需在 0~255' })
    expect(validatePresetPayload('effect', { effect: EFF.RAINBOW, params: {} })).toBeNull()
  })
})
