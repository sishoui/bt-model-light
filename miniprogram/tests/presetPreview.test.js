// Jest 单测：miniprogram/utils/presetPreview.js（ADR-0038 §11 预览）。
//
// **核心断言是"与页面同构"**：预览 VM 必须来自 utils/layerVM（页面同一份），
// 也就是每个图层都带 effectName / effectIcon / accent / fields / ringFields /
// optionFields / gradientCss——这些正是页面模板渲染用的字段。此前预览自造了
// 一套简化色带，与页面根本不是一个东西（用户要求的正是修掉这一点）。
//
// 所以这里的测试分两层：
//   1. 形状：五级都落在"灯组卡 + 时间轴"这套页面语言上；
//   2. 同构：拿页面同一个 makeLayer 直接比字段（不是看截图像不像）。

'use strict'

const preview = require('../utils/presetPreview')
const layerVM = require('../utils/layerVM')
const { EFF, LIMITS } = require('../utils/protocol_gen')

function layer(effect, params) {
  return { slot: 0, effect, params: params || { color: [255, 0, 0], brightness: 128 } }
}

function step(extra) {
  return Object.assign({ duration: 5, transition: 0, loopMode: 1, layers: [layer(EFF.SOLID)] }, extra)
}

function group(name, steps) {
  return { name: name || '灯组 1', ledStart: 0, ledEnd: 9, steps: steps || [step()] }
}

describe('presetPreview（ADR-0038 预览，与页面同构）', () => {
  test('灯效：产出单段单层，图层带页面的全部渲染字段', () => {
    const p = preview.previewPreset('effect', { effect: EFF.MARQUEE, params: { color: [255, 120, 0], brightness: 200 } })
    expect(p.kind).toBe('effect')
    expect(p.caption).toBe('跑马灯')

    const l = p.groups[0].steps[0].layers[0]
    // 页面模板渲染这些字段，缺一个就会画成空白/错位。
    expect(l.effectName).toBe('跑马灯')
    expect(l.effectIcon).toBe('marquee')
    expect(l.accent).toBe('#64D2FF') // chartHelpers.EFFECT_COLORS
    expect(l.slot).toBe(0)
    expect(l.role).toBe('背景')
    expect(l.empty).toBe(false)
    expect(Array.isArray(l.fields)).toBe(true)
    expect(l.fields.some((f) => f.name === 'color' && f.hex.toUpperCase() === '#FF7800')).toBe(true)
    expect(l.fields.some((f) => f.name === 'speed' && f.ring >= 1)).toBe(true)
    // 与页面同一个 makeLayer 产出的字段集完全一致（不比截图，比数据）。
    const pageLayer = layerVM.makeLayer(EFF.MARQUEE, { color: [255, 120, 0], brightness: 200 }, null, 0)
    expect(Object.keys(l).sort()).toEqual(Object.keys(pageLayer).sort())
    expect(l.fields).toEqual(pageLayer.fields)
    expect(l.gradientCss).toBe(pageLayer.gradientCss)
  })

  test('阶段：两层都在，槽位各就其位（空槽也保留占位）', () => {
    const p = preview.previewPreset('step', {
      duration: 8,
      transition: 0,
      loopMode: 0,
      layers: [
        { slot: 0, effect: EFF.SOLID, params: { color: [1, 2, 3], brightness: 10 } },
        { slot: 1, effect: EFF.BREATH, params: { color: [4, 5, 6], brightness: 20 } },
      ],
    })
    const layers = p.groups[0].steps[0].layers
    expect(layers.length).toBe(2) // 两层都填满
    expect(layers[0].effectName).toBe('常亮')
    expect(layers[1].effectName).toBe('呼吸')
    expect(layers[0].empty).toBe(false)
    expect(p.caption).toBe('8s · 2 图层')
  })

  test('空阶段：两格都是占位（页面里也是空槽卡片），不能被画成有内容', () => {
    const p = preview.previewPreset('step', { duration: 3, layers: [] })
    const layers = p.groups[0].steps[0].layers
    expect(layers.length).toBe(2) // 页面固定两格
    expect(layers.every((l) => l.empty)).toBe(true)
    expect(layers[0].role).toBe('背景')
    expect(layers[1].role).toBe('动效')
    expect(p.caption).toBe('3s · 0 图层')
  })

  test('灯组：阶段数量/时长/时间轴与页面 buildStepAxis 一致', () => {
    const steps = [step({ duration: 2 }), step({ duration: 3 }), step({ duration: 5 })]
    const p = preview.previewPreset('group', { name: 'G', steps })
    const g = p.groups[0]
    expect(g.steps.length).toBe(3)
    expect(g.total).toBe(10)
    // 左轴起始秒（与页面同一处派生）。
    expect(g.axis.map((a) => a.startAt)).toEqual([0, 2, 5])
    expect(g.axis[0].color).toBe('#0088FF') // 首层 SOLID 主题色
    expect(p.caption).toBe('3 阶段 · 共 10s')

    // 与页面函数逐字段相等。
    const pageAxis = layerVM.buildStepAxis(
      steps.map((s) => layerVM.groupToPreviewVM({ name: 'G', ledStart: 0, ledEnd: 9, steps: [s] }).steps[0])
    )
    expect(g.axis).toEqual(pageAxis.axis)
  })

  test('引脚：每个灯组一张卡，区间文案与页面同口径（255=未选）', () => {
    const p = preview.previewPreset('pin', {
      power: true,
      groups: [group('灯组 1', [step()]), { name: '灯组 2', ledStart: 0xff, ledEnd: 0xff, steps: [] }],
    })
    expect(p.kind).toBe('pin')
    expect(p.groups[0].rangeLabel).toBe('灯珠 0-9')
    expect(p.groups[1].rangeLabel).toBe('未选')
    expect(p.caption).toBe('2 灯组 · 1 阶段')
  })

  test('引脚：灯带关闭时 legend 说明', () => {
    expect(preview.previewPreset('pin', { power: false, groups: [group()] }).legend).toBe('灯带已关')
    expect(preview.previewPreset('pin', { power: true, groups: [group()] }).legend).toBe('')
  })

  test('整机：每个引脚一段，带开关态与各自时间轴', () => {
    const p = preview.previewPreset('device', {
      brightness: 180,
      pins: [
        { pin: 0, power: true, groups: [group('G1', [step()])] },
        { pin: 3, power: false, groups: [group('G1', [step()]), group('G2', [step()])] },
      ],
    })
    expect(p.kind).toBe('device')
    expect(p.pins.map((x) => x.pin)).toEqual([0, 3])
    expect(p.pins[0].power).toBe(true)
    expect(p.pins[1].power).toBe(false)
    expect(p.pins[1].groups.length).toBe(2)
    expect(p.pins[1].groups[0].axis.length).toBe(1)
    expect(p.caption).toBe('2 引脚 · 3 灯组')
    expect(p.legend).toBe('亮度 180')
  })

  test('整机：无亮度时不产出 legend（不动目标亮度）', () => {
    expect(preview.previewPreset('device', { pins: [{ pin: 0, groups: [group()] }] }).legend).toBe('')
  })

  test('摘要不超过一行：五个 scope 各自有可读文本', () => {
    expect(preview.presetSummary('device', { pins: [{}], brightness: 1 })).toBe('1 引脚 · 0 灯组')
    expect(preview.presetSummary('pin', { groups: [{ steps: [{}] }] })).toBe('1 灯组 · 1 阶段')
    expect(preview.presetSummary('group', { steps: [{ duration: 2 }] })).toBe('1 阶段 · 共 2s')
    expect(preview.presetSummary('step', { duration: 7, layers: [{ effect: EFF.SOLID, params: {} }] })).toBe('7s · 1 图层')
    expect(preview.presetSummary('step', { duration: 7, layers: [{}] })).toBe('7s · 0 图层')
    expect(preview.presetSummary('effect', { effect: EFF.BLINK })).toBe('闪烁')
    expect(preview.presetSummary('nope', {})).toBe('')
  })

  test('五级级别名集中一处', () => {
    expect(preview.scopeLabel('group')).toBe('灯组')
    expect(preview.scopeLabel('nope')).toBe('nope')
  })

  test('未知 scope → unknown（不崩、不画错图）', () => {
    const p = preview.previewPreset('nope', { anything: 1 })
    expect(p.kind).toBe('unknown')
    expect(p.groups).toEqual([])
    expect(p.caption).toBe('')
  })

  test('越界参数：页面同一条钳制规则，不产出非法 hex', () => {
    const l = preview.previewPreset('effect', { effect: EFF.SOLID, params: { color: [999, -5, 'x'] } })
      .groups[0].steps[0].layers[0]
    const colorField = l.fields.find((f) => f.name === 'color')
    expect(colorField.hex).toMatch(/^#[0-9a-fA-F]{6}$/)
  })
})

describe('presetTree：多级折叠菜单（ADR-0038 §11）', () => {
  const layer = (effect, params) => ({ slot: 0, effect, params })

  test('阶段：阶段节点 → 图层子节点（颜色给 hex、数值给协议原值）', () => {
    const tree = preview.presetTree('step', {
      duration: 5,
      transition: 0,
      loopMode: 0,
      layers: [layer(EFF.SOLID, { color: [255, 0, 0], brightness: 200 })],
    })
    expect(tree.length).toBe(1)
    expect(tree[0].level).toBe(0)
    expect(tree[0].text).toBe('阶段一 · 5s')
    expect(tree[0].foldable).toBe(true)
    expect(tree[0].children[0].level).toBe(1)
    expect(tree[0].children[0].text).toBe('背景 常亮 · 颜色 #ff0000 · 亮度 200')
    // 图层是叶子：不可再折
    expect(tree[0].children[0].foldable).toBe(false)
  })

  test('空槽写成「XX 为空」并弱化', () => {
    const tree = preview.presetTree('step', {
      duration: 3,
      layers: [layer(EFF.BLINK, { color: [0, 0, 255], brightness: 10 })],
    })
    const empty = tree[0].children.find((n) => n.text === '动效 为空')
    expect(empty.muted).toBe(true)
    expect(empty.foldable).toBe(false)
  })

  test('灯组：多个阶段各自成节点，层级都是 0', () => {
    const tree = preview.presetTree('group', {
      name: 'G',
      steps: [
        { name: 'A', duration: 1, layers: [layer(EFF.SOLID, {})] },
        { name: 'B', duration: 2, layers: [layer(EFF.RAINBOW, {})] },
      ],
    })
    expect(tree.map((n) => n.level)).toEqual([0, 0])
    expect(tree[0].text).toBe('A · 1s')
    expect(tree[1].text).toBe('B · 2s')
  })

  test('引脚：灯组 → 阶段 → 图层，三级嵌套', () => {
    const tree = preview.presetTree('pin', {
      groups: [{ name: '灯组 1', ledStart: 0, ledEnd: 9, steps: [{ name: 'A', duration: 4, layers: [layer(EFF.SOLID, {})] }] }],
    })
    const group = tree[0]
    expect(group.level).toBe(0)
    expect(group.text).toBe('灯组 1 · 灯珠 0-9 · 共 4s')
    const step = group.children[0]
    expect(step.level).toBe(1)
    expect(step.children[0].level).toBe(2)
  })

  test('整机：引脚 → 灯组 → 阶段 → 图层，四级嵌套 + 未配置引脚', () => {
    const tree = preview.presetTree('device', {
      pins: [
        { pin: 0, power: true, groups: [{ name: 'G', ledStart: 0, ledEnd: 4, steps: [{ name: 'A', duration: 2, layers: [layer(EFF.SOLID, {})] }] }] },
        { pin: 1, power: false, groups: [] },
      ],
    })
    expect(tree[0].text).toBe('引脚 1 · 开')
    expect(tree[0].children[0].level).toBe(1)
    expect(tree[0].children[0].children[0].level).toBe(2)
    expect(tree[0].children[0].children[0].children[0].level).toBe(3)
    expect(tree[1].text).toBe('引脚 2 · 关')
    expect(tree[1].children[0].text).toBe('未配置灯组')
    expect(tree[1].children[0].muted).toBe(true)
  })

  test('灯效：只列已配置的槽位（空槽是噪音）', () => {
    const tree = preview.presetTree('effect', { effect: EFF.METEOR, params: { color: [1, 2, 3], brightness: 7 } })
    expect(tree.length).toBe(1)
    expect(tree[0].text).toContain('流星拖尾')
    expect(tree[0].text).toContain('颜色 #010203')
  })

  test('未知 scope → 空树（不崩）', () => {
    expect(preview.presetTree('nope', {})).toEqual([])
  })

  test('默认只展开第一层（不是全摊开，也不是全收起）', () => {
    const tree = preview.presetTree('pin', {
      groups: [
        { name: 'G1', ledStart: 0, ledEnd: 9, steps: [{ name: 'A', duration: 1, layers: [layer(EFF.SOLID, {})] }] },
        { name: 'G2', ledStart: 10, ledEnd: 19, steps: [{ name: 'B', duration: 2, layers: [layer(EFF.BREATH, {})] }] },
      ],
    })
    const open = preview.defaultOpenIds(tree)
    expect(open.G1 === undefined || open[tree[0].id]).toBeTruthy()
    // 第一层的节点都开，第二层（阶段）默认关
    expect(Object.keys(open).length).toBe(tree.length)
    const rows = preview.flatRows(tree, open)
    // 展开第一层后应能看到每个灯组下的阶段行
    expect(rows.filter((r) => r.level === 1).length).toBe(2)
  })

  test('flatRows 只输出祖先都展开的节点（收起即隐藏子树）', () => {
    const tree = preview.presetTree('pin', {
      groups: [{ name: 'G', ledStart: 0, ledEnd: 9, steps: [{ name: 'A', duration: 1, layers: [layer(EFF.SOLID, {})] }] }],
    })
    const groupId = tree[0].id
    // 全收起 → 只剩顶层
    expect(preview.flatRows(tree, {}).map((r) => r.level)).toEqual([0])
    // 展开灯组 → 看到阶段；阶段未展开，看不到图层
    const one = preview.flatRows(tree, { [groupId]: true })
    expect(one.map((r) => r.level)).toEqual([0, 1])
    // 再展开阶段 → 看到图层
    const stepId = tree[0].children[0].id
    // 每段固定两个槽位（背景 + 空动效），所以再展开阶段看到两行 level 2。
    const two = preview.flatRows(tree, { [groupId]: true, [stepId]: true })
    expect(two.map((r) => r.level)).toEqual([0, 1, 2, 2])
  })

  test('toggleOpenIds：开→关，不动其他节点', () => {
    const open = preview.toggleOpenIds({}, 'a')
    expect(open.a).toBe(true)
    const closed = preview.toggleOpenIds(open, 'a')
    expect(closed.a).toBeUndefined()
    // 不修改入参（setData 需要新对象）
    expect(open.a).toBe(true)
  })

  test('节点 id 在一棵树内唯一（多级定位依赖它）', () => {
    const tree = preview.presetTree('device', {
      pins: [
        { pin: 0, power: true, groups: [
          { name: 'G1', ledStart: 0, ledEnd: 4, steps: [{ name: 'A', duration: 1, layers: [layer(EFF.SOLID, {})] }] },
          { name: 'G2', ledStart: 5, ledEnd: 9, steps: [{ name: 'B', duration: 2, layers: [layer(EFF.BREATH, {})] }] },
        ] },
        { pin: 1, power: false, groups: [
          { name: 'G1', ledStart: 0, ledEnd: 4, steps: [{ name: 'A', duration: 1, layers: [layer(EFF.SOLID, {})] }] },
        ] },
      ],
    })
    const ids = []
    const walk = (nodes) => nodes.forEach((n) => { ids.push(n.id); walk(n.children) })
    walk(tree)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
