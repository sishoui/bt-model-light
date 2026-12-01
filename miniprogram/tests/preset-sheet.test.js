// Jest 单测：预设面板组件（components/preset-sheet，ADR-0038）。
//
// 组件测试不跑框架，直接把 Component({...}) 定义取出来，注入 properties/methods
// 后调用——覆盖的是**交互契约**（不是渲染）：
//   1. 存模式：把页面给的 draft 变成实时预览；没有 draft 时不画。
//   2. 应用模式：列表每条都带缩略色带与摘要（不是只读一行字）。
//   3. 点一条 → 展开完整预览；再点「应用这条」才触发 apply 事件。
//   4. 删除走确认；取消不删。
//
// 为什么不测样式：样式由 tests/preset-styles.test.js 守层级，其余是设计值。

'use strict'

const { installWxMock } = require('./wx-mock')
const presetStore = require('../utils/presetStore')
const { EFF } = require('../utils/protocol_gen')

// 取出组件定义并构造一个可调用实例（无渲染，只跑逻辑）。
function loadComponent() {
  let def = null
  global.Component = (o) => {
    def = o
  }
  jest.isolateModules(() => {
    require('../components/preset-sheet/preset-sheet')
  })
  if (!def) throw new Error('Component() not called')

  const events = []
  const inst = {
    properties: {},
    data: JSON.parse(JSON.stringify(def.data || {})),
    events,
    setData(patch) {
      this.data = Object.assign({}, this.data, patch)
    },
    triggerEvent(name, detail) {
      events.push({ name, detail })
    },
  }
  for (const [k, v] of Object.entries(def.methods || {})) inst[k] = v.bind(inst)
  // observers 里用到的 this.properties 是外部输入，测试里手工设置。
  inst._setProps = (props) => {
    inst.properties = Object.assign({}, inst.properties, props)
  }
  // 模拟 visible/draft observer 的触发（框架在属性变化时调）。
  inst._runObserver = (key, value) => {
    inst.properties[key] = value
    const fn = def.observers && def.observers[key]
    if (typeof fn === 'function') fn.call(inst, value)
  }
  return inst
}

function stepPayload(color) {
  return {
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [{ slot: 0, effect: EFF.SOLID, params: { color: color || [255, 0, 0], brightness: 200 } }],
  }
}

function seedPreset(name, color, createdAt) {
  return presetStore.addPreset({
    scope: 'step',
    name,
    payload: stepPayload(color),
    schemaVersion: 1,
    // 同毫秒创建时 createdAt 相同、排序需稳定，测试里显式给时间。
    createdAt: createdAt,
  })
}

describe('preset-sheet（预设面板，ADR-0038）', () => {
  beforeEach(() => {
    installWxMock()
    presetStore.resetPresetStore()
  })

  test('存模式：把页面 draft 走成卡片头摘要 + 多级折叠树', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c._runObserver('draft', stepPayload([0, 255, 0]))

    expect(c.data.saveSummary).toBe('5s · 1 图层')
    // 树：阶段 → 图层；默认只展开第一层，所以能看到阶段行与它的两个图层行。
    expect(c.data.saveRows[0].text).toBe('阶段一 · 5s')
    expect(c.data.saveRows[0].foldable).toBe(true)
    expect(c.data.saveRows[1].text).toContain('背景 常亮')
    expect(c.data.saveRows[1].text).toContain('颜色 #00ff00')
    expect(c.data.saveRows[1].text).toContain('亮度 200')
    // 存模式不列已有预设（这里不是选列表）。
    expect(c.data.presets.length).toBe(0)
  })

  test('存模式：默认收起，点卡头才展开（不默认铺满页面结构）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c._runObserver('draft', stepPayload([0, 255, 0]))

    expect(c.data.saveOpen).toBe(false)
    expect(c.data.saveReady).toBe(false) // 没展开过就不建树 DOM
    c.onToggleSave()
    expect(c.data.saveOpen).toBe(true)
    expect(c.data.saveReady).toBe(true)
    // 收起后 DOM 保留（否则 0fr 过渡瞬间塌成零高）。
    c.onToggleSave()
    expect(c.data.saveOpen).toBe(false)
    expect(c.data.saveReady).toBe(true)
    expect(c.data.saveRows.length).toBeGreaterThan(0)
  })

  test('存模式：没有 draft 时不画摘要（不出现空壳容器）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c._runObserver('draft', null)
    expect(c.data.saveSummary).toBe('')
    expect(c.data.saveRows).toEqual([])
  })

  test('存模式：载荷变化时摘要与树跟着走（切组/改灯效）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c._runObserver('draft', stepPayload([255, 0, 0]))
    expect(c.data.saveRows[1].text).toContain('颜色 #ff0000')

    c._runObserver('draft', stepPayload([0, 0, 255]))
    expect(c.data.saveRows[1].text).toContain('颜色 #0000ff')
  })

  test('存模式：树里可以继续往下折（多级，不是只有卡片一级）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c._runObserver('draft', stepPayload([0, 255, 0]))

    const stepId = c.data.saveRows[0].id
    // 阶段默认展开（它是第一层）→ 收起来后只剩阶段行
    c.onToggleBranch({ currentTarget: { dataset: { id: stepId, branch: 'save' } } })
    expect(c.data.saveRows.map((r) => r.level)).toEqual([0])
    // 再点开 → 图层行回来
    c.onToggleBranch({ currentTarget: { dataset: { id: stepId, branch: 'save' } } })
    expect(c.data.saveRows.length).toBeGreaterThan(1)
  })

  test('应用模式：每张卡片只有名称与摘要（没有缩略色带）', () => {
    seedPreset('红', [255, 0, 0], 1000)
    seedPreset('蓝', [0, 0, 255], 2000)
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)

    expect(c.data.presets.length).toBe(2)
    for (const p of c.data.presets) {
      expect(p.thumb).toBeUndefined() // 卡片不画色带
      expect(p.summary).toMatch(/图层|阶段|引脚|s/)
    }
    // 最新在前（createdAt 倒序）。
    expect(c.data.presets[0].name).toBe('蓝')
    expect(c.data.saveSummary).toBe('') // 应用模式不画 draft
  })

  test('应用模式：点卡头就地展开多级折叠树（不弹独立浮层）', () => {
    const id = seedPreset('红', [255, 0, 0]).id
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)

    c.onToggleItem({ currentTarget: { dataset: { id } } })
    expect(c.data.expandedId).toBe(id)
    const row = c.data.presets.find((p) => p.id === id)
    expect(row.rows[0].text).toBe('阶段一 · 5s')
    expect(row.rows[0].foldable).toBe(true)
    expect(row.rows[1].text).toContain('颜色 #ff0000')
    // 还没套用：没有 apply 事件。
    expect(c.events.filter((e) => e.name === 'apply').length).toBe(0)
  })

  test('应用模式：树内某级可单独收起（多级折叠）', () => {
    const id = seedPreset('红', [255, 0, 0]).id
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)
    c.onToggleItem({ currentTarget: { dataset: { id } } })

    const stepId = c.data.presets.find((p) => p.id === id).rows[0].id
    c.onToggleBranch({ currentTarget: { dataset: { id: stepId, preset: id } } })
    expect(c.data.presets.find((p) => p.id === id).rows.map((r) => r.level)).toEqual([0])
    // 卡片本身仍展开（只是内部那一级收起）
    expect(c.data.expandedId).toBe(id)
    // 再点开复原
    c.onToggleBranch({ currentTarget: { dataset: { id: stepId, preset: id } } })
    expect(c.data.presets.find((p) => p.id === id).rows.length).toBeGreaterThan(1)
  })

  test('应用模式：再点卡头 = 收起（可反悔），树留着供收起过渡用', () => {
    const id = seedPreset('红', [255, 0, 0]).id
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)

    c.onToggleItem({ currentTarget: { dataset: { id } } })
    expect(c.data.expandedId).toBe(id)
    c.onToggleItem({ currentTarget: { dataset: { id } } })
    expect(c.data.expandedId).toBe('')
    // 内容不清空：清空会让 0fr 收起过渡瞬间塌成零高。
    expect(c.data.presets.find((p) => p.id === id).tree).not.toBeNull()
  })

  test('应用模式：同一时刻只展开一张卡片（开另一张自动收起前一张）', () => {
    const a = seedPreset('红', [255, 0, 0], 1000).id
    const b = seedPreset('蓝', [0, 0, 255], 2000).id
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)

    c.onToggleItem({ currentTarget: { dataset: { id: a } } })
    expect(c.data.expandedId).toBe(a)
    c.onToggleItem({ currentTarget: { dataset: { id: b } } })
    expect(c.data.expandedId).toBe(b)
    const row = c.data.presets.find((p) => p.id === b)
    expect(row.rows[1].text).toContain('颜色 #0000ff')
  })

  test('折叠树只在展开时算（列表不逐条铺全部内容）', () => {
    seedPreset('红', [255, 0, 0], 1000)
    seedPreset('蓝', [0, 0, 255], 2000)
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)
    // 列表每条只带摘要，不带展开的树。
    for (const p of c.data.presets) expect(p.tree).toBeNull()
  })

  test('存：名称必填（空名不触发 save 事件，只提示）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c.onSave()
    expect(c.events.filter((e) => e.name === 'save').length).toBe(0)
    expect(global.wx.showToast.mock.calls.pop()[0].title).toBe('给预设起个名字')
  })

  test('存：填了名与描述 → 触发 save（前端不落库，落库在页面）', () => {
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'save' })
    c._runObserver('visible', true)
    c.onNameInput({ detail: { value: '  我的段  ' } })
    c.onDescInput({ detail: { value: '红' } })
    c.onSave()
    const ev = c.events.find((e) => e.name === 'save')
    expect(ev.detail).toEqual({ name: '我的段', description: '红' })
    expect(presetStore.listPresets().length).toBe(0)
  })

  test('删除：确认后删并刷新列表；取消不删', () => {
    const entry = seedPreset('要删的')
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)

    // 取消
    global.wx.showModal = jest.fn((opts) => opts.success && opts.success({ confirm: false }))
    c.onDeleteItem({ currentTarget: { dataset: { id: entry.id } } })
    expect(presetStore.listPresets().length).toBe(1)

    // 确认
    global.wx.showModal = jest.fn((opts) => opts.success && opts.success({ confirm: true }))
    c.onDeleteItem({ currentTarget: { dataset: { id: entry.id } } })
    expect(presetStore.listPresets().length).toBe(0)
    expect(c.data.presets.length).toBe(0)
  })

  test('不同 scope 各自只看自己那级（不会串味）', () => {
    presetStore.addPreset({ scope: 'step', name: '段', payload: stepPayload(), schemaVersion: 1 })
    presetStore.addPreset({ scope: 'effect', name: '效', payload: { effect: EFF.SOLID, params: {} }, schemaVersion: 1 })

    const c = loadComponent()
    c._setProps({ scope: 'effect', mode: 'apply' })
    c._runObserver('visible', true)
    expect(c.data.presets.map((p) => p.name)).toEqual(['效'])

    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)
    expect(c.data.presets.map((p) => p.name)).toEqual(['段'])
  })

  test('空阶段预设：行仍在，摘要把 0 图层说清楚', () => {
    presetStore.addPreset({
      scope: 'step',
      name: '不亮',
      payload: { duration: 2, transition: 0, loopMode: 0, layers: [] },
      schemaVersion: 1,
    })
    const c = loadComponent()
    c._setProps({ scope: 'step', mode: 'apply' })
    c._runObserver('visible', true)
    expect(c.data.presets.length).toBe(1)
    expect(c.data.presets[0].summary).toBe('2s · 0 图层')
  })
})
