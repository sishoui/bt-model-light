// Jest 单测：miniprogram/utils/configCodec.js（T7 / #27）。
//
// configCodec 是 WRITE_CONFIG 负载的 JS 编码器/解码器，必须与固件
// firmware/src/config.cpp 的 config_encode/config_decode 字节级一致
// （blob 布局见 protocol/frame-spec.md "配置负载"）。
//
// 策略（避免自证）：
//   - 结构 golden：头部 + body 用独立手算字面量断言（不含 CRC）。
//   - 往返：encode → decode 深比对（编解码互为独立实现，交叉校验）。
//   - CRC：翻转 body 字节 → decode 抛 CRC 错误，证明 CRC 覆盖范围正确。
//   - CRC 算法本身复用 frameParser.crc16Ccitt（其正确性已由 frameParser.test.js
//     对独立实现 buildFrameBytes 验证）。

'use strict'

const { encodeConfigBlob, decodeConfigBlob, validateConfig, CONFIG_BLOB_OVERHEAD, CONFIG_VERSION, PIN_TYPE } = require('../utils/configCodec')
const { crc16Ccitt } = require('../utils/frameParser')
const { ERR, EFF, EFFECT_PARAMS } = require('../utils/protocol_gen')

// 最小合法配置：1 引脚 / 1 灯组 / 1 步骤 / 1 图层（SOLID）。灯带开关为开
// （power=false 的编码见下方"灯带开关"用例）。
function minimalConfig() {
  return {
    version: CONFIG_VERSION,
    pins: [
      {
        pin: 0,
        name: '灯带',
        power: true,
        configured: true,
        groups: [
          {
            name: 'G1',
            ledStart: 0,
            ledEnd: 9,
            steps: [
              {
                duration: 5,
                transition: 0,
                loopMode: 1,
                layers: [{ effect: EFF.SOLID, params: { color: [0x12, 0x34, 0x56], brightness: 200 } }],
              },
            ],
          },
        ],
      },
    ],
  }
}

// 重算 CRC（独立实现，复用 frameParser.crc16Ccitt），使改坏字节能过 CRC 校验，
// 从而验证 CRC 之后的结构/枚举校验。
function fixCrc(bytes) {
  const crc = crc16Ccitt(bytes.subarray(0, bytes.length - 2))
  bytes[bytes.length - 2] = crc & 0xff
  bytes[bytes.length - 1] = (crc >> 8) & 0xff
  return bytes
}

describe('configCodec（T7）', () => {
  test('编码：头部 + body 字节与 frame-spec 手算一致', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    // 头部：magic "BTLC"(42 54 4C 43) + version(2) + flags(0) + body_len(30 LE)
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x42, 0x54, 0x4c, 0x43, 2, 0, 30, 0])
    // body(30B)：pin0 组(16B) + 7 个空引脚(各 2B)
    expect(Array.from(bytes.slice(8, 8 + 30))).toEqual([
      0x00, // pin0 type = 灯带（配置里无 type 字段 → 默认灯带）
      0x01, // pin0 group_count = 1
      0x00, 0x09, 0x01, // led_start=0, led_end=9, step_count=1
      0x05, 0x00, 0x00, 0x01, 0x01, // duration=5 LE, transition=0, loop=1, layer_count=1
      0x01, 0x04, 0x12, 0x34, 0x56, 0xc8, // effect=1, param_len=4, R,G,B, brightness=200
      0x00, 0x00, // pin1..7：type=灯带 + group_count=0
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ])
    // 总长 = 10(overhead) + 30(body)，末尾 2 字节 CRC
    expect(bytes.length).toBe(CONFIG_BLOB_OVERHEAD + 30)
  })

  test('灯带开关关闭（power=false，ADR-0028）：该引脚不下发灯组，固件侧即清空灯带', () => {
    const cfg = minimalConfig()
    cfg.pins[0].power = false
    const bytes = encodeConfigBlob(cfg)
    // body 只剩 8 个引脚的 (type, group_count) 字节，pin0 的 group_count 也是 0。
    expect(Array.from(bytes.slice(8, 8 + 16))).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(bytes.length).toBe(CONFIG_BLOB_OVERHEAD + 16)
    // 无灯组的引脚不进解码模型（固件 config_decode 同语义）→ 该灯带无内容可渲染。
    expect(decodeConfigBlob(bytes).pins).toEqual([])
  })

  test('灯带开关打开：同一份 Storage 配置恢复下发全部灯组', () => {
    const cfg = minimalConfig()
    cfg.pins[0].power = false
    expect(decodeConfigBlob(encodeConfigBlob(cfg)).pins).toEqual([])
    cfg.pins[0].power = true
    const decoded = decodeConfigBlob(encodeConfigBlob(cfg))
    expect(decoded.pins).toHaveLength(1)
    expect(decoded.pins[0].groups[0].ledEnd).toBe(9)
  })

  test('未显式关闭（无 power 字段）视为开：老配置保持配好就亮', () => {
    const cfg = minimalConfig()
    delete cfg.pins[0].power
    expect(decodeConfigBlob(encodeConfigBlob(cfg)).pins).toHaveLength(1)
  })

  test('往返：encode → decode 保留全部字段', () => {
    const cfg = minimalConfig()
    const decoded = decodeConfigBlob(encodeConfigBlob(cfg))
    expect(decoded.version).toBe(CONFIG_VERSION)
    expect(decoded.pins).toHaveLength(1)
    const p = decoded.pins[0]
    expect(p.pin).toBe(0)
    const g = p.groups[0]
    expect(g.ledStart).toBe(0)
    expect(g.ledEnd).toBe(9)
    const s = g.steps[0]
    expect(s.duration).toBe(5)
    expect(s.transition).toBe(0)
    expect(s.loopMode).toBe(1)
    const l = s.layers[0]
    expect(l.effect).toBe(EFF.SOLID)
    expect(l.params.color).toEqual([0x12, 0x34, 0x56])
    expect(l.params.brightness).toBe(200)
  })

  test('8 种灯效参数块按 schema 编码并往返一致（含 pin 索引定位）', () => {
    for (const name of Object.keys(EFF)) {
      const effect = EFF[name]
      const params = {}
      for (const p of EFFECT_PARAMS[name]) {
        if (p.type === 'rgb') params[p.name] = [1, 2, 3]
        else if (p.type === 'u16' || p.type === 'u32') params[p.name] = 300
        else params[p.name] = 7
      }
      const cfg = {
        version: CONFIG_VERSION,
        pins: [
          {
            pin: 3, // 非 0 引脚：验证按 pin 索引定位
            groups: [
              {
                ledStart: 2,
                ledEnd: 5,
                steps: [{ duration: 10, transition: 1, loopMode: 2, layers: [{ effect, params }] }],
              },
            ],
          },
        ],
      }
      const decoded = decodeConfigBlob(encodeConfigBlob(cfg))
      expect(decoded.pins).toHaveLength(1)
      expect(decoded.pins[0].pin).toBe(3)
      const dl = decoded.pins[0].groups[0].steps[0].layers[0]
      expect(dl.effect).toBe(effect)
      expect(dl.params).toEqual(params)
    }
  })

  test('CRC：翻转 body 字节 → 解码报 CRC 错误', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[10] ^= 0xff // body 内
    let err = null
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      err = e
    }
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.CRC_ERROR)
  })

  test('坏 magic → 解码报内部错误', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[0] = 0x00
    let err = null
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      err = e
    }
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INTERNAL_ERROR)
  })

  test('未知灯效（CRC 修正后）→ 解码报参数非法', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[18] = 0x7f // 首图层 effect_id 偏移（type 使 body 整体后移 1 字节）
    fixCrc(bytes)
    let err = null
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      err = e
    }
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
  })

  test('param_len 与 schema 不符（CRC 修正后）→ 解码报参数非法', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[19] = 0x03 // param_len 偏移；SOLID 应为 4
    fixCrc(bytes)
    let err = null
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      err = e
    }
    expect(err).not.toBeNull()
    expect(err.code).toBe(ERR.INVALID_PARAMETER)
  })

  test('校验：led_end < led_start → 参数非法', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].ledStart = 5
    c.pins[0].groups[0].ledEnd = 0
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
    expect(() => encodeConfigBlob(c)).toThrow()
  })

  test('校验：未知灯效 → 参数非法', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].steps[0].layers[0].effect = 0x7f
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
  })

  test('校验：时长越界（0 / 61）→ 参数非法', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].steps[0].duration = 0
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
    c.pins[0].groups[0].steps[0].duration = 61
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
  })

  test('校验：图层数为 0 合法（两槽都空的阶段）', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].steps[0].layers = []
    expect(validateConfig(c)).toBeNull()
  })

  test('编码：0 图层兜底成单层全黑 SOLID（固件要求 layer_count ≥ 1）', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].steps[0].layers = []
    const bytes = encodeConfigBlob(c)
    // 解回来是 1 层常亮纯黑：渲染结果与"无图层"一致（全黑不亮）。
    const layer = decodeConfigBlob(bytes).pins[0].groups[0].steps[0].layers
    expect(layer).toHaveLength(1)
    expect(layer[0].effect).toBe(EFF.SOLID)
    expect(layer[0].params.color).toEqual([0, 0, 0])
    expect(layer[0].params.brightness).toBe(0)
  })

  test('编码：图层数 > 2 → 配置超限', () => {
    const c = minimalConfig()
    c.pins[0].groups[0].steps[0].layers = [
      { effect: EFF.SOLID, params: {} },
      { effect: EFF.BREATH, params: {} },
      { effect: EFF.BLINK, params: {} },
    ]
    expect(validateConfig(c).code).toBe(ERR.CONFIG_LIMIT_EXCEEDED)
  })

  test('校验：灯组数 > 5 → 配置超限', () => {
    const c = minimalConfig()
    const g = c.pins[0].groups[0]
    c.pins[0].groups = []
    for (let i = 0; i < 6; i++) c.pins[0].groups.push(JSON.parse(JSON.stringify(g)))
    expect(validateConfig(c).code).toBe(ERR.CONFIG_LIMIT_EXCEEDED)
  })

  test('校验通过时返回 null', () => {
    expect(validateConfig(minimalConfig())).toBeNull()
  })

  test('校验：pin 索引越界（≥8）→ 参数非法', () => {
    const c = minimalConfig()
    c.pins[0].pin = 8
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
  })

  test('校验：pin 索引重复 → 参数非法', () => {
    const c = minimalConfig()
    const dup = JSON.parse(JSON.stringify(c.pins[0]))
    c.pins.push(dup) // 两个 pin 0
    expect(validateConfig(c).code).toBe(ERR.INVALID_PARAMETER)
  })
})

describe('configCodec 引脚类型（配置 v2，ADR-0039）', () => {
  // 灯带/模块线两种类型：默认灯带，显式选模块线时往返不丢。
  test('type 字段往返：灯带 ↔ 模块线，逐引脚独立', () => {
    const cfg = minimalConfig()
    cfg.pins.push({ pin: 5, type: PIN_TYPE.MODULE, power: true, groups: [] })
    const decoded = decodeConfigBlob(encodeConfigBlob(cfg))
    expect(decoded.version).toBe(2)
    const byPin = (p) => decoded.pins.find((x) => x.pin === p)
    expect(byPin(0).type).toBe(PIN_TYPE.STRIP)
    expect(byPin(5).type).toBe(PIN_TYPE.MODULE)
  })

  test('未写 type 的老配置按灯带编码（不因缺字段被判非法）', () => {
    const cfg = minimalConfig()
    delete cfg.pins[0].type
    expect(validateConfig(cfg)).toBeNull()
    expect(decodeConfigBlob(encodeConfigBlob(cfg)).pins[0].type).toBe(PIN_TYPE.STRIP)
  })

  // 切换类型不丢配置（#47 的语义基础，同 power=false）：模块线引脚在 Storage
  // 保留原灯组，编码时恒发 group_count=0；wire 上永远不出现"模块却带灯组"。
  test('模块线引脚在 Storage 保留灯组：wire 上 group_count=0，切回灯带即恢复', () => {
    const cfg = minimalConfig()
    cfg.pins[0].type = PIN_TYPE.MODULE // 原灯组仍在 Storage
    expect(validateConfig(cfg)).toBeNull()
    const bytes = encodeConfigBlob(cfg)
    expect(Array.from(bytes.slice(8, 10))).toEqual([PIN_TYPE.MODULE, 0])
    expect(bytes.length).toBe(CONFIG_BLOB_OVERHEAD + 16)
    // 切回灯带：同一份 Storage 配置重新带上原灯组。
    cfg.pins[0].type = PIN_TYPE.STRIP
    const restored = decodeConfigBlob(encodeConfigBlob(cfg))
    expect(restored.pins[0].type).toBe(PIN_TYPE.STRIP)
    expect(restored.pins[0].groups[0].ledEnd).toBe(9)
  })

  test('未知类型值 → 参数非法', () => {
    const cfg = minimalConfig()
    cfg.pins[0].type = 2
    expect(validateConfig(cfg).code).toBe(ERR.INVALID_PARAMETER)
    expect(() => encodeConfigBlob(cfg)).toThrow()
  })

  test('未知类型值（CRC 修正后）→ 解码报参数非法', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[8] = 2 // pin0 type 字节
    fixCrc(bytes)
    expect(() => decodeConfigBlob(bytes)).toThrow()
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      expect(e.code).toBe(ERR.INVALID_PARAMETER)
    }
  })

  test('模块线引脚带灯组的 blob（CRC 修正后）→ 解码报参数非法', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[8] = PIN_TYPE.MODULE // type 改成模块，group_count 仍为 1
    fixCrc(bytes)
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      expect(e.code).toBe(ERR.INVALID_PARAMETER)
      return
    }
    throw new Error('应当拒绝"模块线却带灯组"的配置')
  })

  // 配置结构版本升到 2 后，v1 blob 的 body 布局与 v2 差一个 type 字节：
  // 按 v2 读会把整份配置错位一格，所以必须按版本拒绝（固件同口径回退默认）。
  test('v1 blob（CRC 有效）→ 解码报版本不符', () => {
    const bytes = encodeConfigBlob(minimalConfig())
    bytes[4] = 1
    fixCrc(bytes)
    try {
      decodeConfigBlob(bytes)
    } catch (e) {
      expect(e.code).toBe(ERR.INVALID_PARAMETER)
      return
    }
    throw new Error('应当拒绝 v1 配置 blob')
  })
})