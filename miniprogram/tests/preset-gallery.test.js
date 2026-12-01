// Jest 单测：预设广场页的折叠详情（ADR-0038 §11，多级折叠 + 卡片）。
//
// 页面级测试装法同 preset-page.test.js（pageHarness 经 isolateModules 加载副本）。
// 覆盖的是"列表 → 详情的可见性契约"：
//   1. 列表只带摘要，不带树（几十条时不预铺）。
//   2. 点卡头才展开，且只有一张卡片处于展开态（两个 Tab 的 id 空间用前缀隔离）。
//   3. 展开后还能继续往下折（引脚 → 灯组 → 阶段 → 图层），只动点中的那一级。
//   4. 收起后树保留（0fr 过渡需要内容），再点仍能看见。
//   5. 本机列表整批重建（发布/删除）后展开态不会停在"箭头开着、内容是空"。

'use strict'

const { installWxMock } = require('./wx-mock')
const { loadPage } = require('./pageHarness')
const presetStore = require('../utils/presetStore')
const { EFF } = require('../utils/protocol_gen')

const GALLERY = '../pages/preset-gallery/preset-gallery'

function stepPayload(color) {
  return {
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [{ slot: 0, effect: EFF.SOLID, params: { color: color || [255, 0, 0], brightness: 200 } }],
  }
}

// 页面实例 + 注入一条服务端广场条目（不真发请求：直接写 data.items）。
function loadWithGalleryItem() {
  const page = loadPage(GALLERY, { globalData: {} })
  page.setData({
    galleryEnabled: true,
    tab: 'gallery',
    items: [
      {
        id: 101,
        scope: 'step',
        name: '广场的一条',
        description: '来自广场',
        payload: stepPayload([0, 255, 0]),
        scopeLabel: '阶段',
        summary: '5s · 1 图层',
        authorName: '某人',
        applyCount: 3,
        tree: null,
        openIds: null,
        rows: null,
      },
    ],
    total: 1,
    ended: true,
  })
  return page
}

describe('预设广场页：折叠详情（ADR-0038 §11）', () => {
  beforeEach(() => {
    installWxMock()
    presetStore.resetPresetStore()
  })

  test('列表阶段不带折叠树（懒算）', () => {
    const page = loadWithGalleryItem()
    expect(page.data.items[0].tree).toBeNull()
    expect(page.data.expandedId).toBe('')
  })

  test('点卡头展开：就地算出折叠树，不跳详情页', () => {
    const page = loadWithGalleryItem()
    page.onToggleItem({ currentTarget: { dataset: { id: 101, kind: 'gallery' } } })

    expect(page.data.expandedId).toBe('g:101')
    const item = page.data.items[0]
    expect(item.rows[0].text).toBe('阶段一 · 5s')
    expect(item.rows[0].foldable).toBe(true)
    expect(item.rows[1].text).toContain('背景 常亮')
    expect(item.rows[1].text).toContain('颜色 #00ff00')
  })

  test('展开后还能继续往下折（多级，不是只有卡片一级）', () => {
    const page = loadWithGalleryItem()
    page.onToggleItem({ currentTarget: { dataset: { id: 101, kind: 'gallery' } } })
    const stepId = page.data.items[0].rows[0].id

    // 收起阶段这一级 → 只剩阶段行（卡片仍是展开的）
    page.onToggleBranch({ currentTarget: { dataset: { id: stepId, preset: 101 } } })
    expect(page.data.items[0].rows.map((r) => r.level)).toEqual([0])
    expect(page.data.expandedId).toBe('g:101')
    // 再点开 → 图层行回来
    page.onToggleBranch({ currentTarget: { dataset: { id: stepId, preset: 101 } } })
    expect(page.data.items[0].rows.length).toBeGreaterThan(1)
  })

  test('再点同一张卡收起，树保留（收起过渡需要内容）', () => {
    const page = loadWithGalleryItem()
    page.onToggleItem({ currentTarget: { dataset: { id: 101, kind: 'gallery' } } })
    page.onToggleItem({ currentTarget: { dataset: { id: 101, kind: 'gallery' } } })

    expect(page.data.expandedId).toBe('')
    expect(page.data.items[0].tree).not.toBeNull()
  })

  test('同一时刻只展开一条（再点另一条自动切换）', () => {
    const page = loadWithGalleryItem()
    page.setData({
      items: page.data.items.concat([
        {
          id: 102,
          scope: 'step',
          name: '第二条',
          payload: stepPayload([0, 0, 255]),
          scopeLabel: '阶段',
          summary: '5s · 1 图层',
          tree: null,
          openIds: null,
          rows: null,
        },
      ]),
    })
    page.onToggleItem({ currentTarget: { dataset: { id: 101, kind: 'gallery' } } })
    expect(page.data.expandedId).toBe('g:101')
    page.onToggleItem({ currentTarget: { dataset: { id: 102, kind: 'gallery' } } })
    expect(page.data.expandedId).toBe('g:102')
    expect(page.data.items[1].rows[1].text).toContain('颜色 #0000ff')
  })

  test('两个 Tab 的展开键互不干扰（同 id 不串）', () => {
    installWxMock()
    const entry = presetStore.addPreset({
      scope: 'step',
      name: '本机的一条',
      payload: stepPayload([255, 0, 0]),
      schemaVersion: 1,
    })
    const page = loadWithGalleryItem()
    // 服务端条目 id 与本机 id 不同，但用同一条 id 验证前缀隔离。
    page.setData({
      mine: [{ id: entry.id, scope: 'step', name: '本机的一条', payload: stepPayload([255, 0, 0]), scopeLabel: '阶段', summary: '5s · 1 图层', tree: null, openIds: null, rows: null }],
    })
    page.onToggleItem({ currentTarget: { dataset: { id: entry.id, kind: 'mine' } } })
    expect(page.data.expandedId).toBe(`m:${entry.id}`)
    expect(page.data.expandedId.indexOf('m:')).toBe(0)
  })

  test('本机列表整批重建后展开态收起（不会"箭头开着、内容空着"）', () => {
    const entry = presetStore.addPreset({
      scope: 'step',
      name: '要发布的',
      payload: stepPayload([1, 2, 3]),
      schemaVersion: 1,
    })
    const page = loadWithGalleryItem()
    page.setData({ tab: 'mine' })
    page._reloadMine()
    page.onToggleItem({ currentTarget: { dataset: { id: entry.id, kind: 'mine' } } })
    expect(page.data.expandedId).toBe(`m:${entry.id}`)

    // 再触发一次列表重建（发布/删除后走的同一条路）。
    page._reloadMine()
    expect(page.data.expandedId).toBe('')
  })
})
