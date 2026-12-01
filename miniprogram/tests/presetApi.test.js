// Jest 单测：miniprogram/utils/presetApi.js（ADR-0038 广场客户端）。
//
// 覆盖三块：
//   1. 广场开关的优先级（本地覆写 > 服务端 > 默认关）——决定入口是否展示。
//   2. 请求形状（query 拼装、POST body）与错误透传（401 清 token 由 apiClient 负责）。
//   3. 发布链路：本机校验 → 提交 → 回填广场 id（两段式的关键）。

'use strict'

const { installWxMock } = require('./wx-mock')
const presetApi = require('../utils/presetApi')
const presetStore = require('../utils/presetStore')
const apiClient = require('../utils/apiClient')
const { CONFIG_VERSION } = require('../utils/configCodec')

// 按路径注入响应：{ '/presets': {statusCode, data} }。
function mockRequest(routes) {
  const calls = []
  global.wx.request = jest.fn((opts = {}) => {
    const path = String(opts.url || '').replace(/^https?:\/\/[^/]+\/api/, '')
    calls.push({ path, method: opts.method, data: opts.data })
    const matched = Object.keys(routes).find((k) => path.startsWith(k))
    const r = matched ? routes[matched] : { statusCode: 200, data: {} }
    if (typeof opts.success === 'function') opts.success({ statusCode: r.statusCode || 200, data: r.data })
    if (typeof opts.complete === 'function') opts.complete()
    return Promise.resolve()
  })
  return calls
}

function stepPayload() {
  return {
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [{ slot: 0, effect: 0x01, params: { color: [255, 0, 0], brightness: 128 } }],
  }
}

describe('presetApi（广场，ADR-0038）', () => {
  beforeEach(() => {
    installWxMock()
    presetStore.resetPresetStore()
    presetApi.resetGalleryCache()
    apiClient.setToken('')
    apiClient.setBaseUrl('')
  })

  test('广场开关：默认关；本地覆写优先于服务端', () => {
    expect(presetApi.isGalleryEnabled()).toBe(false)

    presetApi.setLocalOverride(true)
    expect(presetApi.isGalleryEnabled()).toBe(true)
    presetApi.setLocalOverride(false)
    expect(presetApi.isGalleryEnabled()).toBe(false)
    presetApi.setLocalOverride(null)
    expect(presetApi.isGalleryEnabled()).toBe(false)
  })

  test('refreshGalleryEnabled：本地覆写时一次请求都不发', async () => {
    const calls = mockRequest({})
    presetApi.setLocalOverride(false)
    await presetApi.refreshGalleryEnabled()
    expect(calls.length).toBe(0)

    // 跟随服务端：读到 enabled 后 isGalleryEnabled 改为 true。
    presetApi.setLocalOverride(null)
    mockRequest({ '/presets/status': { statusCode: 200, data: { enabled: true } } })
    await presetApi.refreshGalleryEnabled()
    expect(presetApi.isGalleryEnabled()).toBe(true)
  })

  test('refreshGalleryEnabled：服务端失败时保持原值，不抛错', async () => {
    mockRequest({ '/presets/status': { statusCode: 500, data: { error: { message: '炸了' } } } })
    await presetApi.refreshGalleryEnabled()
    expect(presetApi.isGalleryEnabled()).toBe(false)
  })

  test('listPresets：query 拼装（scope/sort/q/page/size）与响应归一', async () => {
    const calls = mockRequest({
      '/presets': {
        statusCode: 200,
        data: {
          items: [{ id: 1, scope: 'step', name: 'A', payload: stepPayload() }],
          total: 7,
          page: 2,
          size: 20,
        },
      },
    })
    const res = await presetApi.listPresets({ scope: 'step', sort: 'hot', q: '呼吸', page: 2, size: 20 })
    expect(calls.length).toBe(1)
    expect(calls[0].path).toContain('scope=step')
    expect(calls[0].path).toContain('sort=hot')
    expect(calls[0].path).toContain('q=%E5%91%BC%E5%90%B8')
    expect(calls[0].path).toContain('page=2')
    expect(res.total).toBe(7)
    expect(res.page).toBe(2)
    // 列表条目补了可读级别名（模板不运算）。
    expect(res.items[0].scopeLabel).toBe('阶段')
  })

  test('listPresets：无参数时不拼 ?；空响应按空列表处理', async () => {
    const calls = mockRequest({ '/presets': { statusCode: 200, data: {} } })
    const res = await presetApi.listPresets()
    expect(calls[0].path).toBe('/presets')
    expect(res.items).toEqual([])
    expect(res.total).toBe(0)
  })

  test('publishLocalPreset：本机不存在 → 拒绝且不发请求', async () => {
    const calls = mockRequest({})
    await expect(presetApi.publishLocalPreset('nope')).rejects.toThrow('本机预设不存在')
    expect(calls.length).toBe(0)
  })

  test('publishLocalPreset：载荷非法 → 拒绝且不发请求（服务端不校验结构，这是最后一道门）', async () => {
    const entry = presetStore.addPreset({ scope: 'step', name: '坏', payload: { duration: 0 } })
    const calls = mockRequest({})
    await expect(presetApi.publishLocalPreset(entry.id)).rejects.toThrow(/阶段时长/)
    expect(calls.length).toBe(0)
  })

  test('publishLocalPreset：成功后回填广场 id（两段式的关键）', async () => {
    const entry = presetStore.addPreset({
      scope: 'step',
      name: '好',
      description: '描述',
      payload: stepPayload(),
      schemaVersion: CONFIG_VERSION,
      meta: { ledCount: 30 },
    })
    const calls = mockRequest({
      '/presets': { statusCode: 200, data: { preset: { id: 42, name: '好', payload: stepPayload() } } },
    })
    const remote = await presetApi.publishLocalPreset(entry.id)
    expect(remote.id).toBe(42)
    // 请求体：带 scope/name/description/payload/schemaVersion/meta。
    expect(calls[0].method).toBe('POST')
    expect(calls[0].data).toMatchObject({
      scope: 'step',
      name: '好',
      description: '描述',
      schemaVersion: CONFIG_VERSION,
      meta: { ledCount: 30 },
    })
    expect(calls[0].data.payload).toEqual(stepPayload())
    // 本机条目记下"已发布"。
    expect(presetStore.getPreset(entry.id).source).toEqual({ kind: 'gallery', presetId: 42 })
  })

  test('publishLocalPreset：服务端拒收（403 广场关闭）→ 不标记已发布', async () => {
    const entry = presetStore.addPreset({ scope: 'step', name: 'x', payload: stepPayload() })
    mockRequest({ '/presets': { statusCode: 403, data: { error: { message: '预设广场暂未开放' } } } })
    await expect(presetApi.publishLocalPreset(entry.id)).rejects.toThrow('预设广场暂未开放')
    expect(presetStore.getPreset(entry.id).source).toEqual({ kind: 'local' })
  })

  test('reportApply：best-effort，失败不抛错', async () => {
    mockRequest({ '/presets/1/apply': { statusCode: 500, data: { error: { message: '炸了' } } } })
    await expect(presetApi.reportApply(1)).resolves.toBeNull()

    const calls = mockRequest({ '/presets/1/apply': { statusCode: 200, data: { applyCount: 3 } } })
    await presetApi.reportApply(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].path).toBe('/presets/1/apply')
  })

  test('reportPreset：带原因；失败向上抛（举报要让用户知道）', async () => {
    const calls = mockRequest({ '/presets/2/report': { statusCode: 200, data: { reportCount: 1 } } })
    await presetApi.reportPreset(2, '内容不适')
    expect(calls[0].data).toEqual({ reason: '内容不适' })

    mockRequest({ '/presets/2/report': { statusCode: 404, data: { error: { message: '预设不存在或已下架' } } } })
    await expect(presetApi.reportPreset(2, '')).rejects.toThrow('预设不存在或已下架')
  })

  test('removeRemotePreset / listMyPresets 路径与归一', async () => {
    const calls = mockRequest({
      '/me/presets': { statusCode: 200, data: { items: [{ id: 9, scope: 'effect', status: 'removed' }], total: 1 } },
    })
    const mine = await presetApi.listMyPresets()
    expect(calls[0].method).toBe('GET')
    expect(calls[0].path).toBe('/me/presets')
    expect(mine.items[0].status).toBe('removed')

    const del = mockRequest({ '/presets/9': { statusCode: 200, data: { preset: { id: 9 } } } })
    await presetApi.removeRemotePreset(9)
    expect(del[0].method).toBe('DELETE')
  })

  test('401 时 apiClient 清 token（广场请求同样生效）', async () => {
    apiClient.setToken('tok')
    mockRequest({ '/presets': { statusCode: 401, data: { error: { message: '请先登录' } } } })
    await expect(presetApi.listPresets()).rejects.toThrow('请先登录')
    expect(apiClient.getToken()).toBe('')
  })
})
