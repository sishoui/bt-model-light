// Jest 单测：miniprogram/utils/presetStore.js（ADR-0038 本机预设）。
//
// presetStore 只负责本机 Storage 的存取与元数据规范化；payload 的结构校验在
// configCodec.validatePresetPayload（见 preset-apply.test.js）。
//
// 策略：Storage 走 wx-mock 的内存 KV（每个 beforeEach 重建 = 天然隔离），
// 缓存钩子 resetPresetStore 必须跟着失效——否则"先写后读"会看到旧快照。

'use strict'

const { installWxMock } = require('./wx-mock')
const presetStore = require('../utils/presetStore')

function install() {
  installWxMock()
  presetStore.resetPresetStore()
}

// 最小合法阶段载荷（1 图层常亮）。
function stepPayload() {
  return {
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [{ slot: 0, effect: 0x01, params: { color: [255, 0, 0], brightness: 128 } }],
  }
}

describe('presetStore（本机预设，ADR-0038）', () => {
  beforeEach(install)

  test('空 Storage 返回空列表（未命中返回 ""，不是 null）', () => {
    expect(presetStore.listPresets()).toEqual([])
    expect(presetStore.getPreset('nope')).toBeNull()
  })

  test('addPreset 落盘并返回完整记录', () => {
    const entry = presetStore.addPreset({
      scope: 'step',
      name: '我的呼吸段',
      description: '红色呼吸',
      payload: stepPayload(),
      schemaVersion: 1,
    })
    expect(entry).not.toBeNull()
    expect(entry.id).toMatch(/^p/)
    expect(entry.scope).toBe('step')
    expect(entry.name).toBe('我的呼吸段')
    expect(entry.createdAt).toBeGreaterThan(0)
    expect(entry.source).toEqual({ kind: 'local' })

    // 读回（跨调用持久）：Storage 里确实有一条。
    const list = presetStore.listPresets('step')
    expect(list.length).toBe(1)
    expect(list[0].payload).toEqual(stepPayload())
  })

  test('payload 缺失/非对象 → 拒绝（返回 null，不落盘）', () => {
    expect(presetStore.addPreset({ scope: 'step', name: 'x' })).toBeNull()
    expect(presetStore.addPreset({ scope: 'step', name: 'x', payload: 'not-an-object' })).toBeNull()
    expect(presetStore.addPreset({ scope: 'step', name: 'x', payload: [1, 2] })).toBeNull()
    expect(presetStore.listPresets()).toEqual([])
  })

  test('payload 超过 16KB → 拒绝', () => {
    const big = stepPayload()
    // 序列化后约 18KB（"1," × 9000），超过 16KB 上限。
    big.layers[0].params.color = new Array(9000).fill(1)
    expect(presetStore.addPreset({ scope: 'step', name: '大', payload: big })).toBeNull()
    expect(presetStore.listPresets()).toEqual([])
  })

  test('名称截断到 32、描述截断到 100；空名称回落占位', () => {
    const a = presetStore.addPreset({
      scope: 'effect',
      name: 'n'.repeat(50),
      description: 'd'.repeat(200),
      payload: { effect: 0x01, params: { color: [1, 2, 3], brightness: 1 } },
    })
    expect(a.name.length).toBe(presetStore.NAME_MAX)
    expect(a.description.length).toBe(presetStore.DESC_MAX)

    const b = presetStore.addPreset({ scope: 'effect', name: '   ', payload: { effect: 0x01, params: {} } })
    expect(b.name).toBe('   ') // 只 trim 长度，不吞空白语义
    const c = presetStore.addPreset({ scope: 'effect', name: '', payload: { effect: 0x01, params: {} } })
    expect(c.name).toBe('未命名预设')
  })

  test('listPresets 按 scope 过滤、按创建时间倒序', () => {
    presetStore.addPreset({ scope: 'step', name: 'A', payload: stepPayload(), createdAt: 1000 })
    presetStore.addPreset({ scope: 'group', name: 'B', payload: { name: '', steps: [] }, createdAt: 2000 })
    presetStore.addPreset({ scope: 'step', name: 'C', payload: stepPayload(), createdAt: 3000 })

    expect(presetStore.listPresets('step').map((p) => p.name)).toEqual(['C', 'A'])
    expect(presetStore.listPresets('group').map((p) => p.name)).toEqual(['B'])
    expect(presetStore.listPresets().length).toBe(3)
  })

  test('updatePreset 只改名称/描述/元数据，payload 不可编辑', () => {
    const entry = presetStore.addPreset({ scope: 'step', name: '原名', payload: stepPayload() })
    const next = presetStore.updatePreset(entry.id, {
      name: '新名',
      description: '新描述',
      meta: { ledCount: 30 },
      payload: { hacked: true }, // 必须被忽略（ADR-0038 §10）
    })
    expect(next.name).toBe('新名')
    expect(next.description).toBe('新描述')
    expect(next.meta).toEqual({ ledCount: 30 })
    expect(next.payload).toEqual(stepPayload())
    expect(presetStore.getPreset(entry.id).payload).toEqual(stepPayload())
  })

  test('updatePreset 不存在的 id → null；空名字不覆盖原名', () => {
    expect(presetStore.updatePreset('nope', { name: 'x' })).toBeNull()
    const entry = presetStore.addPreset({ scope: 'step', name: '保留', payload: stepPayload() })
    expect(presetStore.updatePreset(entry.id, { name: '' }).name).toBe('保留')
  })

  test('removePreset 删掉一条；重复删返回 false', () => {
    const entry = presetStore.addPreset({ scope: 'step', name: 'x', payload: stepPayload() })
    expect(presetStore.removePreset(entry.id)).toBe(true)
    expect(presetStore.listPresets()).toEqual([])
    expect(presetStore.removePreset(entry.id)).toBe(false)
  })

  test('markPublished 回填广场 id，本机条目仍是真相源', () => {
    const entry = presetStore.addPreset({ scope: 'step', name: 'x', payload: stepPayload() })
    const next = presetStore.markPublished(entry.id, 42)
    expect(next.source).toEqual({ kind: 'gallery', presetId: 42 })
    expect(presetStore.getPreset(entry.id).source.presetId).toBe(42)

    expect(presetStore.markPublished('nope', 1)).toBeNull()
  })

  test('损坏 Storage（非 JSON / 非数组）按空表处理，后续写入覆盖', () => {
    global.wx.setStorageSync(presetStore.STORAGE_KEY_PRESETS, '{{{bad json')
    presetStore.resetPresetStore()
    expect(presetStore.listPresets()).toEqual([])

    global.wx.setStorageSync(presetStore.STORAGE_KEY_PRESETS, JSON.stringify({ not: 'array' }))
    presetStore.resetPresetStore()
    expect(presetStore.listPresets()).toEqual([])

    const entry = presetStore.addPreset({ scope: 'step', name: 'x', payload: stepPayload() })
    expect(entry).not.toBeNull()
    expect(presetStore.listPresets().length).toBe(1)
  })

  test('数组里混入缺 id/scope 的脏条目：读取时过滤掉', () => {
    global.wx.setStorageSync(
      presetStore.STORAGE_KEY_PRESETS,
      JSON.stringify([{ id: 'p1', scope: 'step', name: 'ok', payload: stepPayload(), createdAt: 1 }, { name: 'no-id' }, null])
    )
    presetStore.resetPresetStore()
    expect(presetStore.listPresets().map((p) => p.id)).toEqual(['p1'])
  })
})
