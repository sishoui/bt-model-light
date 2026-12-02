// Jest 单测：protocol_gen 常量表（#40 LED 效果表与代码生成多目标）。
//
// 目的：生成物被小程序直接消费，所以在 JS 侧再断言一次三条契约，
// 防止手改产物或 CSV 写错时只有 Python codegen 一侧发现：
//   - 灯带效果与 LED 效果各自落段，且两段 ID 不重叠（ADR-0039 §5）
//   - LED 效果声明的 paramBytes 等于其参数 schema 之和
//   - 作用域只有 channel / module 两种

'use strict'

const { CMD, CMD_DIRECTION, EFF, EFF_SEG, EFFECT_PARAMS, LED_EFF, LED_EFFECT_PARAMS, LED_EFF_SEG } = require('../utils/protocol_gen')

function sumSize(params) {
  return params.reduce((n, p) => n + p.size, 0)
}

describe('protocol_gen 命令表', () => {
  test('模块配置读写命令码与 directions 已生成（protocol 1.3）', () => {
    expect(CMD.WRITE_MODULE_CONFIG).toBe(0x0c)
    expect(CMD.READ_MODULE_CONFIG).toBe(0x0d)
    expect(CMD_DIRECTION.WRITE_MODULE_CONFIG).toBe('app_to_fw')
    expect(CMD_DIRECTION.READ_MODULE_CONFIG).toBe('app_to_fw')
  })
})

describe('protocol_gen 效果表', () => {
  test('两段边界与 ADR-0039 一致且互不重叠', () => {
    expect(EFF_SEG).toEqual({ min: 0x01, max: 0x1f })
    expect(LED_EFF_SEG).toEqual({ min: 0x20, max: 0x3f })
    expect(EFF_SEG.max < LED_EFF_SEG.min).toBe(true)
  })

  test('灯带效果与 LED 效果的 ID 不重叠', () => {
    const stripIds = new Set(Object.values(EFF))
    for (const id of Object.values(LED_EFF)) {
      expect(stripIds.has(id)).toBe(false)
    }
  })

  test('灯带效果全部落在 0x01-0x1F', () => {
    for (const [name, id] of Object.entries(EFF)) {
      expect({ name, id, ok: id >= EFF_SEG.min && id <= EFF_SEG.max }).toEqual({ name, id, ok: true })
    }
  })

  test('LED 效果全部落在 0x20-0x3F 且 ID 唯一', () => {
    const ids = Object.values(LED_EFF)
    expect(new Set(ids).size).toBe(ids.length)
    for (const [name, id] of Object.entries(LED_EFF)) {
      expect({ name, id, ok: id >= LED_EFF_SEG.min && id <= LED_EFF_SEG.max })
        .toEqual({ name, id, ok: true })
    }
  })

  test('每个 LED 效果的 paramBytes 等于参数 schema 之和', () => {
    for (const [name, schema] of Object.entries(LED_EFFECT_PARAMS)) {
      const sum = sumSize(schema.params)
      // 带上 name/declared/actual，失败时能定位是哪一个效果
      expect({ name, declared: schema.paramBytes, actual: sum })
        .toEqual({ name, declared: sum, actual: sum })
    }
  })

  test('LED 效果表覆盖 LED_EFF 全部条目，作用域合法', () => {
    expect(Object.keys(LED_EFFECT_PARAMS).sort()).toEqual(Object.keys(LED_EFF).sort())
    for (const schema of Object.values(LED_EFFECT_PARAMS)) {
      expect(['channel', 'module']).toContain(schema.scope)
    }
  })

  test('灯带效果表覆盖 EFF 全部条目，且无 paramBytes 字段混入', () => {
    expect(Object.keys(EFFECT_PARAMS).sort()).toEqual(Object.keys(EFF).sort())
    for (const params of Object.values(EFFECT_PARAMS)) {
      expect(Array.isArray(params)).toBe(true)
    }
  })

  test('模块级效果只有 CHASE 与 NAV', () => {
    const moduleScoped = Object.entries(LED_EFFECT_PARAMS)
      .filter(([, schema]) => schema.scope === 'module')
      .map(([name]) => name)
      .sort()
    expect(moduleScoped).toEqual(['CHASE', 'NAV'])
  })
})
