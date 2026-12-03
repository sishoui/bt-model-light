// Jest 单测：miniprogram/pages/pin-detail/pin-detail.js（#27 / T7）。
//
// 用 pageHarness 装载页面（同 home.test.js），fake bleClient 断言保存链路
// 的命令顺序与参数（SPEC seam 3：BLE 命令边界 Jest + wx mock 覆盖调用顺序与参数）。

'use strict'

jest.mock('../utils/moduleConfigClient', () => ({
  writeModuleConfig: jest.fn(() => Promise.resolve(true)),
  MODULE_UNSUPPORTED: 'MODULE_UNSUPPORTED',
  isModuleUnsupported: jest.fn((e) => e && e.code === 'MODULE_UNSUPPORTED'),
}))

jest.mock('../utils/moduleStore', () => ({
  getModuleConfig: jest.fn(() => null),
  saveModuleConfig: jest.fn(),
  removeModuleConfig: jest.fn(),
}))

const { loadPage, makeApp } = require('./pageHarness')
const { createWxMock } = require('./wx-mock')
const { flush } = require('./bleTestUtils')
const { saveDevice, saveDeviceConfig, saveDevicePower, getDeviceConfig, resetDeviceStore } = require('../utils/deviceStore')
const { getRecentColors, resetRecentColors } = require('../utils/recentColors')
const { setCurrentBleClient } = require('../utils/bleClient')
const autoSync = require('../utils/autoSync')
const { decodeConfigBlob } = require('../utils/configCodec')
const { encodeModuleConfig, decodeModuleConfig } = require('../utils/moduleCodec')
const { CMD, EFF } = require('../utils/protocol_gen')
const { effectColor } = require('../utils/chartHelpers')
const moduleConfigClient = require('../utils/moduleConfigClient')
const moduleStore = require('../utils/moduleStore')

const PIN = '../pages/pin-detail/pin-detail'

// fake BLE 客户端：只关心 connected + sendCmd 调用顺序/参数。
function fakeClient(connected) {
  return { connected: !!connected, sendCmd: jest.fn(() => Promise.resolve()) }
}

// 取 activeGroup 当前层的字段（按 name 查）。
function fieldOf(layer, name) {
  return layer.fields.find((f) => f.name === name)
}

// 用刻度轴把某段时长设成指定值（时长 UI 已无 slider/输入框，只有刻度轴）。
// 做法：展开该段时长轴 → 量好轴宽 → 按目标值反算比例拖到该点 → 松手落盘。
function setDuration(page, si, seconds) {
  page.onToggleGauge({ currentTarget: { dataset: { si, kind: 'duration' } } })
  page._gaugeRect = { left: 0, width: 1000 }
  const ratio = (seconds - 1) / (60 - 1)
  page.onGaugeTouchMove({ touches: [{ clientX: ratio * 1000 }] })
  page.onGaugeTouchEnd()
}

// 取 ledCells 中 state==='selected' 的数量。
function litCount(page) {
  return page.data.ledCells.filter((c) => c.state === 'selected').length
}

// 阶段拖拽：长按左轴时长圆点 2s 激活 → 纵向拖到目标行 → 松手重排。
// 行距是页面里的常量（STEP_ROW_PITCH_RPX=150rpx，按 375px 屏 = 75px），
// 所以测试里直接按这个 px 值造位移，与被测代码同一口径。
// 长按计时是 2000ms，调用方需先开 fake timers。
const DRAG_ROW_H = 75
// selectAll('.tl-card') 的桩：只用于钉住被拖卡的起始位置，与行距无关。
function stubDragCards(n) {
  wx.__cellRectsBySel = {
    '.tl-card': Array.from({ length: n }, (_, i) => ({
      left: 100,
      top: i * DRAG_ROW_H * 3,
      width: 300,
      height: DRAG_ROW_H * 3 - 20,
    })),
  }
}

function dragTo(page, from, to) {
  const n = page.data.groups[page.data.activeGroup].steps.length
  stubDragCards(n)
  page.onStepTouchStart({ currentTarget: { dataset: { si: from } }, touches: [{ clientX: 30, clientY: from * DRAG_ROW_H + DRAG_ROW_H / 2 }] })
  jest.advanceTimersByTime(2000) // 长按满 2s → 进入拖动态
  page.onStepTouchMove({ touches: [{ clientX: 30, clientY: to * DRAG_ROW_H + DRAG_ROW_H / 2 }] })
  page.onStepTouchEnd({ type: 'touchend' })
  wx.__cellRectsBySel = null
}

describe('pin-detail 页（#27）', () => {
  let wx
  let app
  let dev

  beforeEach(() => {
    wx = createWxMock()
    global.wx = wx
    resetDeviceStore()
    resetRecentColors()
    setCurrentBleClient(null)
    autoSync.reset()
    dev = saveDevice({ name: 'BTLight_Test', deviceId: 'dev-1' })
    app = makeApp(dev.id)
    moduleConfigClient.writeModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockClear()
    moduleStore.saveModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockReturnValue(null)
  })

  function load(pin) {
    const page = loadPage(PIN, app)
    page.onLoad({ pin: String(pin === undefined ? 0 : pin) })
    return page
  }

  test('加载已有引脚配置：顶部/灯组/范围/步骤/图层/参数回填', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          name: '客厅灯带',
          power: true,
          configured: true,
          groups: [
            {
              name: '流水',
              ledStart: 2,
              ledEnd: 5,
              steps: [
                {
                  duration: 7,
                  transition: 1,
                  loopMode: 2,
                  layers: [{ effect: EFF.SOLID, params: { color: [1, 2, 3], brightness: 200 } }],
                },
              ],
            },
          ],
        },
      ],
    })

    const page = load(0)
    expect(page.data.pinName).toBe('客厅灯带')
    expect(page.data.power).toBe(true)
    // 已存几个灯组就加载几个：这里只有 1 个，不再补齐到上限的 5 个。
    expect(page.data.groups).toHaveLength(1)
    const g = page.data.groups[0]
    expect(g.name).toBe('流水')
    expect(g.ledStart).toBe(2)
    expect(g.ledEnd).toBe(5)
    expect(litCount(page)).toBe(4) // [2,5] 共 4 颗
    const step = g.steps[0]
    expect(step.duration).toBe(7)
    expect(step.transition).toBe(1)
    expect(step.loopMode).toBe(2)
    const layer = step.layers[0]
    expect(layer.effect).toBe(EFF.SOLID)
    expect(fieldOf(layer, 'color').value).toEqual([1, 2, 3])
    expect(fieldOf(layer, 'brightness').value).toBe(200)
    expect(page.data.syncState).toBe('idle')
  })

  test('无配置：默认 1 个灯组 / 1 步骤 / 背景槽常亮 + 动效槽空', () => {
    const page = load(0)
    expect(page.data.pinName).toBe('引脚 1')
    // 灯组默认只建 1 个，其余由配置弹窗里的「＋」按需添加。
    expect(page.data.groups).toHaveLength(1)
    expect(page.data.groupsPerPinMax).toBe(5)
    expect(page.data.groups[0].name).toBe('灯组 1')
    expect(page.data.groups[0].steps).toHaveLength(1)
    // 固定两格：背景槽默认常亮，动效槽留空。
    const layers = page.data.groups[0].steps[0].layers
    expect(layers).toHaveLength(2)
    expect(layers[0].empty).toBe(false)
    expect(layers[0].effect).toBe(EFF.SOLID)
    expect(layers[0].role).toBe('背景')
    expect(layers[1].empty).toBe(true)
    expect(layers[1].role).toBe('动效')
    // 默认空态：255 哨兵（未选灯珠）。
    expect(page.data.groups[0].ledStart).toBe(0xff)
    expect(page.data.groups[0].ledEnd).toBe(0xff)
    expect(page.data.activeGroup).toBe(0)
    expect(litCount(page)).toBe(0) // 默认全空
    // 首次配置的引脚灯带开关默认开（ADR-0028：只有显式关才不下发灯组）。
    expect(page.data.power).toBe(true)
    expect(page.data.syncState).toBe('idle')
  })

  test('老配置无 power 字段：顶部灯带开关默认开（切页不误灭灯，ADR-0028）', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          name: '客厅灯带',
          configured: true,
          groups: [
            { name: '流水', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
          ],
        },
      ],
    })
    const page = load(0)
    expect(page.data.power).toBe(true)
  })

  test('顶部灯带开关：立即下发（不等防抖）WRITE_CONFIG + APPLY（ADR-0029）', async () => {
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    page.onPowerChange({ detail: { value: false } })
    // 不推进任何定时器：微任务走完即已下发（离散动作跳过 500ms 防抖）。
    await flush()
    expect(client.sendCmd.mock.calls.map((c) => c[0])).toEqual([CMD.WRITE_CONFIG, CMD.APPLY])
    // 关灯：blob 里该引脚不下发灯组 → 固件清空灯带。
    expect(decodeConfigBlob(Uint8Array.from(client.sendCmd.mock.calls[0][1])).pins).toEqual([])
  })

  test('设备关机（整机关 off）：顶部灯带开关置灰不可切换，点了不落盘不崩（ADR-0032）', async () => {
    const client = fakeClient(true)
    setCurrentBleClient(client)
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          name: '客厅灯带',
          configured: true,
          groups: [
            { name: '流水', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
          ],
        },
      ],
    })
    saveDevicePower(dev.id, false) // 设备关机

    const page = load(0)
    expect(page.data.masterPower).toBe(false) // WXML 据此 disabled
    page.onPowerChange({ detail: { value: false } }) // 兜底：即使被触发也不改状态
    expect(page.data.power).toBe(true) // 灯带开关状态照旧（pin 未显式关）
    expect(getDeviceConfig(dev.id).pins[0].power).not.toBe(false)
    await flush()
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('灯组卡片：onPickGroup 切换 activeGroup 并重建灯珠网格', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          name: '客厅灯带',
          power: false,
          configured: true,
          groups: [
            { name: '流水', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
            { name: '彩虹', ledStart: 4, ledEnd: 9, steps: [{ duration: 9, transition: 2, loopMode: 2, layers: [{ effect: EFF.BREATH, params: { period: 3000 } }] }] },
          ],
        },
      ],
    })
    const page = load(0)
    page.onPickGroup({ currentTarget: { dataset: { group: 1 } } })
    expect(page.data.activeGroup).toBe(1)
    expect(page.data.groups[1].name).toBe('彩虹')
    // 灯珠网格按新灯组范围重建：[4,9] 共 6 颗。
    expect(litCount(page)).toBe(6)
    // 步骤/图层属于新灯组（呼吸灯效、周期 3000）。
    const layer = page.data.groups[1].steps[0].layers[0]
    expect(layer.effect).toBe(EFF.BREATH)
    expect(fieldOf(layer, 'period').value).toBe(3000)
    // 切换不动 groups VM、不触发同步。
    expect(page.data.syncState).toBe('idle')
    // 越界 index 忽略。
    page.onPickGroup({ currentTarget: { dataset: { group: 9 } } })
    expect(page.data.activeGroup).toBe(1)
  })

  // 灯组平铺：每个灯组一张满宽横条常驻页面，点条直接切组（不再有药丸 + 底部磁贴面板）。
  test('灯组卡片：点卡直接切组，点同一组是空操作，无面板开关态', () => {
    const page = load(0)
    expect(page.data.groupPickerOpen).toBeUndefined() // 面板开关态已随药丸一起移除
    expect(page.data.groups).toHaveLength(1)
    // 加一组后再切：activeGroup 跟上，没有中间面板态。
    page.onAddGroup()
    expect(page.data.groups).toHaveLength(2)
    page.onPickGroup({ currentTarget: { dataset: { group: 0 } } })
    expect(page.data.activeGroup).toBe(0)
    // 再点当前组：不动配置、不触发同步。
    const state = page.data.syncState
    page.onPickGroup({ currentTarget: { dataset: { group: 0 } } })
    expect(page.data.activeGroup).toBe(0)
    expect(page.data.syncState).toBe(state)
  })

  test('新增灯组：追加到末尾并切过去，上限 5 个，名字不撞已有的', () => {
    const page = load(0)
    expect(page.data.groups).toHaveLength(1)
    page.onAddGroup()
    expect(page.data.groups).toHaveLength(2)
    expect(page.data.groups[1].name).toBe('灯组 2')
    // 新组直接成为当前组——加完就能接着配灯珠范围。
    expect(page.data.activeGroup).toBe(1)
    expect(page.data.groups[1].steps).toHaveLength(1)
    // 加满 5 个后再加：拒绝并给提示。
    page.onAddGroup()
    page.onAddGroup()
    page.onAddGroup()
    expect(page.data.groups).toHaveLength(5)
    page.onAddGroup()
    expect(page.data.groups).toHaveLength(5)
    expect(wx.showToast).toHaveBeenCalled()
    // 删掉中间一组再加：名字取回空缺的序号，不同名。
    page.onDeleteGroup({ currentTarget: { dataset: { group: 1 } } })
    expect(page.data.groups).toHaveLength(4)
    page.onAddGroup()
    const names = page.data.groups.map((g) => g.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain('灯组 2')
  })

  test('删除灯组：至少留一个，删当前组后下标不越界', () => {
    const page = load(0)
    // 只剩 1 组：拒绝删除。
    page.onDeleteGroup({ currentTarget: { dataset: { group: 0 } } })
    expect(page.data.groups).toHaveLength(1)
    expect(wx.showToast).toHaveBeenCalled()

    page.onAddGroup() // 2 组，activeGroup = 1
    page.onGroupNameInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: 'A' } })
    page.onGroupNameInput({ currentTarget: { dataset: { index: 1 } }, detail: { value: 'B' } })
    // 删当前组（下标 1）：剩下 1 组，activeGroup 收敛到 0。
    page.onDeleteGroup({ currentTarget: { dataset: { group: 1 } } })
    expect(page.data.groups.map((g) => g.name)).toEqual(['A'])
    expect(page.data.activeGroup).toBe(0)
    // 删的是当前组前面的组：当前组跟着前移，仍指向同一组。
    page.onAddGroup() // [A, 灯组 2]，active = 1
    page.onAddGroup() // [A, 灯组 2, 灯组 3]，active = 2
    page.onGroupNameInput({ currentTarget: { dataset: { index: 2 } }, detail: { value: 'C' } })
    page.onDeleteGroup({ currentTarget: { dataset: { group: 0 } } })
    // 「A」被删后空出序号 1，但 nextGroupName 已经用过 灯组 2 / 灯组 3，
    // 这里只断言"剩下的组与当前组仍指同一组"。
    expect(page.data.groups).toHaveLength(2)
    expect(page.data.groups[page.data.activeGroup].name).toBe('C')
  })

  test('增删灯组后：灯珠网格与落盘跟着重建', () => {
    const page = load(0)
    page.onAddGroup()
    // 新组是空态（255 哨兵）→ 网格全空。
    expect(litCount(page)).toBe(0)
    expect(page.data.ledCells).toHaveLength(page.data.ledCount)
    // 落盘：2 个灯组都写进 Storage。
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups).toHaveLength(2)
    // 删一组后落盘同步减少。
    page.onDeleteGroup({ currentTarget: { dataset: { group: 1 } } })
    const after = getDeviceConfig(dev.id)
    expect(after.pins.find((p) => p.pin === 0).groups).toHaveLength(1)
  })

  test('重命名灯组：输入即改 name 并落盘（修改即推送）', () => {
    const page = load(0)
    page.onGroupNameInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '彩虹带' } })
    expect(page.data.groups[0].name).toBe('彩虹带')
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].name).toBe('彩虹带')
  })

  test('「配置」按钮：打开灯组配置弹窗，关闭后复位', () => {
    const page = load(0)
    expect(page.data.groupConfigOpen).toBe(false)
    page.onAddGroup()
    page.onAddGroup()
    page.onPickGroup({ currentTarget: { dataset: { group: 2 } } })
    page.onOpenGroupConfig()
    expect(page.data.groupConfigOpen).toBe(true)
    expect(page.data.activeGroup).toBe(2)
    // 弹窗内灯珠网格内嵌：打开时已按 activeGroup 构建，拖选态复位。
    expect(page.data.ledCells.length).toBe(page.data.ledCount)
    expect(page.data.dragging).toBe(false)
    // 弹窗内改名复用 activeGroup 链路：输入即落盘。
    page.onGroupNameInput({ currentTarget: { dataset: { index: 2 } }, detail: { value: '氛围组' } })
    expect(page.data.groups[2].name).toBe('氛围组')
    page.onCloseGroupConfig()
    expect(page.data.groupConfigOpen).toBe(false)
  })

  test('灯珠拖选：长按 1s 激活→move→end 写回区间 + 落盘 + 蓝框/浅蓝条渲染', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    // 注入网格几何：rect 600x600，10 列派生 100 格 rects（每格 60x60）。
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    // touchstart 在格 2（clientX=150, clientY=30）：仅记录起点，不激活（防误触）。
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] })
    expect(page.data.dragging).toBe(false)
    // 长按 1s 激活（唯一激活路径）。
    jest.advanceTimersByTime(1000)
    expect(page.data.dragging).toBe(true)
    expect(page.data.dragRange).toEqual([2, 2])
    // move 到格 5：区间 [2,5]。
    page.onLedTouchMove({ touches: [{ clientX: 330, clientY: 30 }] })
    expect(page.data.dragRange).toEqual([2, 5])
    const states = page.data.ledCells.map((c) => c.state)
    expect(states[2]).toBe('drag-start')
    expect(states[5]).toBe('drag-end')
    expect(states[3]).toBe('drag-mid')
    expect(states[4]).toBe('drag-mid')
    // 松手：写回 [2,5] + 落盘 + 拖选态清零。
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.dragging).toBe(false)
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(5)
    expect(litCount(page)).toBe(4) // [2,5] 共 4 颗 selected
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].ledStart).toBe(2)
    jest.useRealTimers()
  })

  test('灯珠拖选：短触（无移动松手）不触发拖选、不改配置', () => {
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] })
    // 立即松手（无 move、无长按）：dragActive 一直 false，配置不变。
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.dragging).toBe(false)
    expect(page.data.groups[0].ledStart).toBe(0xff) // 仍是空态
    expect(page.data.groups[0].ledEnd).toBe(0xff)
    expect(page.data.syncState).toBe('idle') // 未改配置不触发同步
  })

  test('灯珠拖选：长按 1s 激活（即使没移动）', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] })
    expect(page.data.dragging).toBe(false) // 长按前不激活
    jest.advanceTimersByTime(999)
    expect(page.data.dragging).toBe(false) // 999ms 仍未激活
    jest.advanceTimersByTime(1) // 满 1s 激活
    expect(page.data.dragging).toBe(true)
    expect(page.data.groups[0].ledStart).toBe(0xff) // 未写回
    page.onLedTouchEnd({ type: 'touchend' })
    jest.useRealTimers()
  })

  test('灯珠拖选：长按后松手（不移动）→ 选中单颗', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] }) // 格 2
    jest.advanceTimersByTime(1000) // 长按激活
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(2) // 单颗
    expect(litCount(page)).toBe(1)
    jest.useRealTimers()
  })

  test('灯珠拖选：未长按（<1s）拖动不触发拖选，松手不改配置', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] })
    // 500ms 时快速拖到格 5：未达 1s 长按，move 不触发拖选。
    jest.advanceTimersByTime(500)
    page.onLedTouchMove({ touches: [{ clientX: 330, clientY: 30 }] })
    expect(page.data.dragging).toBe(false)
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].ledStart).toBe(0xff) // 配置不变
    expect(page.data.groups[0].ledEnd).toBe(0xff)
    jest.useRealTimers()
  })

  test('灯珠拖选：按每格真实 rect 反查（无列数假设，不偏移）', () => {
    const page = load(0)
    // 非对称 rect：格宽 50、高 80，起点 x=100（格 2 中心 225）。
    const rects = []
    for (let i = 0; i < 100; i++) {
      const c = i % 10
      const r = Math.floor(i / 10)
      rects.push({ left: 100 + c * 50, top: r * 80, width: 50, height: 80 })
    }
    wx.__cellRects = rects
    wx.__gridRect = { left: 100, top: 0, width: 500, height: 800 }
    // touchstart 格 2 中心 (225, 40)：仅记录起点（长按激活路径见上方专门用例）。
    page.onLedTouchStart({ touches: [{ clientX: 225, clientY: 40 }] })
    page._longPressTimer && clearTimeout(page._longPressTimer)
    // 直接调内部激活（确定性验证纯几何反查，不依赖计时器）。
    page._activateDrag(225, 40)
    expect(page.data.dragging).toBe(true)
    expect(page.data.dragRange).toEqual([2, 2]) // 精确锚定格 2
    // 拖到格 7 中心 (475, 40)。
    page.onLedTouchMove({ touches: [{ clientX: 475, clientY: 40 }] })
    expect(page.data.dragRange).toEqual([2, 7]) // 精确命中，不偏移
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(7)
  })

  test('灯珠拖选：反向拖 [5→2] 同样区间 [2,5]', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    wx.getSystemInfoSync = jest.fn(() => ({ windowHeight: 700 }))
    page.onLedTouchStart({ touches: [{ clientX: 330, clientY: 30 }] }) // 格 5
    jest.advanceTimersByTime(1000) // 长按激活
    page.onLedTouchMove({ touches: [{ clientX: 150, clientY: 30 }] }) // 格 2
    page.onLedTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(5)
    jest.useRealTimers()
  })

  test('灯珠拖选：经过其他组占用格（灰）停止扩展', () => {
    // 灯组 0 选 [0,3]，灯组 1 选 [4,9] 占用 4..9。
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            { name: 'g0', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
            { name: 'g1', ledStart: 4, ledEnd: 9, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [2, 2, 2], brightness: 20 } }] }] },
          ],
        },
      ],
    })
    const page = load(0) // activeGroup=0
    expect(page.data.ledCells[4].state).toBe('occupied') // 4 是其他组占用
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    // 从格 2 拖向格 5（4..5 被占用）→ 遇占用停止，区间保留 [2,3]。
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] }) // 格 2
    jest.advanceTimersByTime(1000) // 长按激活
    page.onLedTouchMove({ touches: [{ clientX: 210, clientY: 30 }] }) // 格 3（可扩）
    page.onLedTouchMove({ touches: [{ clientX: 330, clientY: 30 }] }) // 格 5（占用，停止）
    page.onLedTouchEnd({ type: 'touchend' })
    jest.useRealTimers()
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(3) // 没扩到 5
  })

  test('灯珠拖选：拖入红色取消区松手回滚保留上次选择', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            { name: 'g0', ledStart: 2, ledEnd: 5, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
          ],
        },
      ],
    })
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    // 模拟窗口高度 700（覆盖层取消区 = y > 700 - 40 = 660）。
    wx.getSystemInfoSync = jest.fn(() => ({ windowHeight: 700 }))
    const page = load(0) // 上次选中 [2,5]
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    page.onLedTouchStart({ touches: [{ clientX: 150, clientY: 30 }] }) // 格 2 起
    jest.advanceTimersByTime(1000) // 长按激活
    page.onLedTouchMove({ touches: [{ clientX: 330, clientY: 30 }] }) // 格 5
    // 拖到取消区（clientY=680 > 660）。
    page.onLedTouchMove({ touches: [{ clientX: 300, clientY: 680 }] })
    expect(page.data.inCancelZone).toBe(true)
    page.onLedTouchEnd({ type: 'touchend' })
    // 回滚：保留上次 [2,5]，不落盘、不触发同步。
    expect(page.data.groups[0].ledStart).toBe(2)
    expect(page.data.groups[0].ledEnd).toBe(5)
    expect(page.data.syncState).toBe('idle')
    jest.useRealTimers()
  })

  test('灯珠拖选：touchstart 落在占用格不启动拖选', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            { name: 'g0', ledStart: 0, ledEnd: 1, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
            { name: 'g1', ledStart: 4, ledEnd: 9, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [2, 2, 2], brightness: 20 } }] }] },
          ],
        },
      ],
    })
    const page = load(0)
    wx.__gridRect = { left: 0, top: 0, width: 600, height: 600 }
    wx.getSystemInfoSync = jest.fn(() => ({ windowHeight: 700 }))
    // 起点落在格 5（被 g1 占用）→ 长按后不进入 dragging。
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    page.onLedTouchStart({ touches: [{ clientX: 330, clientY: 30 }] })
    jest.advanceTimersByTime(1000)
    expect(page.data.dragging).toBe(false)
    jest.useRealTimers()
  })

  test('清除本组灯珠：onClearLeds 设 255 空哨兵 + 落盘', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            { name: 'g0', ledStart: 2, ledEnd: 5, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] },
          ],
        },
      ],
    })
    const page = load(0)
    expect(litCount(page)).toBe(4)
    page.onClearLeds()
    expect(page.data.groups[0].ledStart).toBe(0xff)
    expect(page.data.groups[0].ledEnd).toBe(0xff)
    expect(litCount(page)).toBe(0)
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].ledStart).toBe(0xff)
  })

  test('步骤：增到上限 5，删到下限 1', () => {
    const page = load(0)
    page.onDeleteStep({ currentTarget: { dataset: { si: 0 } } }) // 仅 1：拒绝
    expect(page.data.groups[0].steps).toHaveLength(1)

    page.onAddStep()
    page.onAddStep()
    page.onAddStep()
    page.onAddStep() // 共 5
    expect(page.data.groups[0].steps).toHaveLength(5)
    page.onAddStep() // 拒绝
    expect(page.data.groups[0].steps).toHaveLength(5)

    page.onDeleteStep({ currentTarget: { dataset: { si: 0 } } })
    expect(page.data.groups[0].steps).toHaveLength(4)
  })

  test('图层：两格固定槽位，空槽可填，填满后拒绝再添加', () => {
    const page = load(0)
    // 默认只有背景槽有图层，动效槽是空占位。
    expect(page.data.groups[0].steps[0].layers).toHaveLength(2)
    expect(page.data.groups[0].steps[0].layers[0].empty).toBe(false)
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(true)

    page.onAddLayer({ currentTarget: { dataset: { si: 0, slot: 1 } } })
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(false)
    page.onAddLayer({ currentTarget: { dataset: { si: 0 } } }) // 无空槽 → 拒绝
    expect(page.data.groups[0].steps[0].layers.filter((l) => !l.empty)).toHaveLength(2)
  })

  test('删除图层：清空该槽，另一格原位不动，两格都空则不亮', () => {
    const page = load(0)
    page.onAddLayer({ currentTarget: { dataset: { si: 0, slot: 1 } } })
    const bgLid = page.data.groups[0].steps[0].layers[0].lid

    // 删背景：动效仍在第二格
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 0 } } })
    expect(page.data.groups[0].steps[0].layers[0].empty).toBe(true)
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(false)
    expect(page.data.groups[0].steps[0].layers[1].role).toBe('动效')
    expect(page.data.stepAxis[0].allEmpty).toBe(false)

    // 再删动效：两格都空 → 提示不亮
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 1 } } })
    expect(page.data.groups[0].steps[0].layers[0].empty).toBe(true)
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(true)
    expect(page.data.stepAxis[0].allEmpty).toBe(true)
    expect(bgLid).toBeDefined()
  })

  test('切换灯效：参数表单按 schema 联动（常亮 → 呼吸）', () => {
    const page = load(0)
    // 常亮字段：color + brightness。
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'period')).toBeUndefined()
    // 切到 BREATH（EFFECT_OPTIONS 按 id 升序，索引 1 = BREATH）。
    page._selectEffect(0, 0, EFF.BREATH)
    const layer = page.data.groups[0].steps[0].layers[0]
    expect(layer.effect).toBe(EFF.BREATH)
    expect(layer.effectName).toBe('呼吸') // WXML 直接显示，不依赖 id 下标运算
    expect(fieldOf(layer, 'period')).toBeDefined()
    expect(fieldOf(layer, 'waveform')).toBeDefined()
    expect(fieldOf(layer, 'speed')).toBeDefined()
  })

  // 百分比口径（本轮改版）：环长 / 环下文字 / 数字轴刻度统一 1-100%。
  test('数值参数一律按百分比展示：1-100%，环下文字与名称同一行', () => {
    const page = load(0)
    const brightness = fieldOf(page.data.groups[0].steps[0].layers[0], 'brightness')
    // 默认亮度 128 → 量程 0~255 → 1 + round(128/255*99) = 51%。
    expect(brightness.percent).toBe(51)
    expect(brightness.ring).toBe(51)
    expect(brightness.valueText).toBe('51%')
    // 下限也显示 1%（不显示 0%，避免与"关闭"混淆）。
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'brightness', kind: 'param' } } })
    page._gaugeRect = { left: 0, width: 100 }
    page.onGaugeTouchMove({ touches: [{ clientX: 0 }] })
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'brightness').valueText).toBe('1%')
  })

  test('数字轴极简一行：只有手柄位置与读数，不排刻度数字', () => {
    const page = load(0)
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'brightness', kind: 'param' } } })
    const g = page.data.gauge
    expect(g.ticks).toBeUndefined()
    expect(g.activeTick).toBeUndefined()
    // 名称在圆环下那行，轴上不重复。
    expect(g.label).toBe('亮度')
    expect(g.readout).toBe('51%')
    // 手柄位置 = 量程比例，拖动时只更新这一个数字。
    page._gaugeRect = { left: 0, width: 100 }
    page.onGaugeTouchMove({ touches: [{ clientX: 100 }] })
    expect(page.data.gauge.ratio).toBe(1)
    expect(page.data.gauge.readout).toBe('100%')
    // 轴渲染在所属图层卡片内：gauge.li 指向它。
    expect(g.li).toBe(0)
  })

  test('收起数字轴：立刻摘掉 gauge 但保留快照播收缩动画，动画结束清空', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    const ds = { si: 0, li: 0, name: 'brightness', kind: 'param' }
    page.onToggleGauge({ currentTarget: { dataset: ds } })
    expect(page.data.gauge).toBeTruthy()
    expect(page.data.gaugeClosing).toBeNull()
    // 再点同一枚环：gauge 立刻清空（各处按"没开轴"判断），快照留给动画。
    page.onToggleGauge({ currentTarget: { dataset: ds } })
    expect(page.data.gauge).toBeNull()
    expect(page.data.gaugeClosing.name).toBe('brightness')
    jest.advanceTimersByTime(200)
    expect(page.data.gaugeClosing).toBeNull()
    jest.useRealTimers()
  })

  test('刻度轴调参数：拖动写回亮度并落盘，圆环进度同步', () => {
    const page = load(0)
    // 点亮度圆环 → 展开该参数的刻度轴。
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'brightness', kind: 'param' } } })
    expect(page.data.gauge).toBeTruthy()
    expect(page.data.gauge.name).toBe('brightness')
    // 拖动到 40% 位置：亮度量程 0~255，拖动值按档量化。
    page._gaugeRect = { left: 0, width: 100 }
    page.onGaugeTouchMove({ touches: [{ clientX: 40 }] })
    const after = page.data.groups[0].steps[0].layers[0]
    const expectVal = Math.round(0.4 * 255)
    expect(fieldOf(after, 'brightness').value).toBe(expectVal)
    // 圆环进度 = 值占量程比例（1-100%），必须跟着变；环下文字同口径。
    expect(fieldOf(after, 'brightness').percent).toBe(Math.round((expectVal / 255) * 99) + 1)
    expect(fieldOf(after, 'brightness').ring).toBe(fieldOf(after, 'brightness').percent)
    expect(fieldOf(after, 'brightness').valueText).toBe(`${fieldOf(after, 'brightness').percent}%`)
    // 拖动中不下发，松手才落盘。
    expect(getDeviceConfig(dev.id)).toBeNull()
    page.onGaugeTouchEnd()
    const saved = getDeviceConfig(dev.id)
    const savedLayer = saved.pins.find((p) => p.pin === 0).groups[0].steps[0].layers[0]
    expect(savedLayer.params.brightness).toBe(expectVal)
  })

  // 竖向时间轴：所有阶段同屏可编辑，不再有"选中阶段"这层视图态。
  test('竖向时间轴：每个阶段各自独立编辑，互不影响', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            {
              name: 'g0',
              ledStart: 0,
              ledEnd: 3,
              steps: [
                { duration: 5, transition: 0, loopMode: 1, layers: [
                  { effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } },
                  { effect: EFF.BREATH, params: { period: 3000 } },
                ] },
                { duration: 6, transition: 1, loopMode: 2, layers: [{ effect: EFF.BLINK, params: {} }] },
              ],
            },
          ],
        },
      ],
    })
    const page = load(0)
    expect(page.data.activeStepSi).toBeUndefined() // 选中态已随阶段条移除
    // 两个阶段同时在时间轴上：改第 2 段名称不影响第 1 段。
    page.onStageNameInput({ currentTarget: { dataset: { si: 1 } }, detail: { value: '收尾' } })
    expect(page.data.groups[0].steps[1].name).toBe('收尾')
    expect(page.data.groups[0].steps[1].duration).toBe(6)
    expect(page.data.groups[0].steps[0].name).toBe('阶段一')
    // 改名即落盘下发（未连接 → local），与其余输入框同口径。
    expect(page.data.syncState).toBe('local')
  })

  test('图层卡片摘要：rgb 参数出色块，亮度/速度拼摘要文案', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          configured: true,
          name: 'A',
          groups: [
            {
              name: 'g0',
              ledStart: 0,
              ledEnd: 3,
              steps: [
                { duration: 5, transition: 0, loopMode: 1, layers: [
                  { effect: EFF.SOLID, params: { color: [255, 136, 0], brightness: 200 } },
                  { effect: EFF.RAINBOW, params: { brightness: 128, speed: 40 } },
                ] },
              ],
            },
          ],
        },
      ],
    })
    const page = load(0)
    const [l0, l1] = page.data.groups[0].steps[0].layers
    // 常亮：有 color → 色块 + 亮度摘要（常亮无 speed/spread，只有一项）。
    expect(l0.swatch).toBe('#ff8800')
    expect(l0.summary).toBe('亮度 79%')
    // 彩虹渐变：无 rgb 参数 → 无色块 + 亮度/速度/扩散三项摘要。
    expect(l1.swatch).toBeNull()
    expect(l1.summary).toBe('亮度 51% · 速度 40% · 扩散 1%')
  })

  test('点圆环展开刻度轴：再点同一圆环收起，点别的圆环直接换过去', () => {
    const page = load(0)
    expect(page.data.gauge).toBeNull()
    const ds = { si: 0, li: 0, name: 'brightness', kind: 'param' }
    page.onToggleGauge({ currentTarget: { dataset: ds } })
    expect(page.data.gauge.name).toBe('brightness')
    expect(page.data.gauge.kind).toBe('param')
    // 同一圆环再点 → 收起。
    page.onToggleGauge({ currentTarget: { dataset: ds } })
    expect(page.data.gauge).toBeNull()
    // 换一个参数 → 直接切过去（不留上一个）。
    page.onToggleGauge({ currentTarget: { dataset: ds } })
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'color', kind: 'param' } } })
    // color 是 rgb，没有量程 → 不开刻度轴（走颜色弹层）。
    expect(page.data.gauge.name).toBe('brightness')
  })

  test('点左轴圆点展开时长刻度轴；拖轴改时长，圆点秒数与起始时刻同步', () => {
    const page = load(0)
    page.onAddStep()
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, kind: 'duration' } } })
    expect(page.data.gauge.kind).toBe('duration')
    expect(page.data.gauge.label).toBe('时长')
    expect(page.data.gauge.value).toBe(5)
    // 拖到量程 60% 附近 → 时长按 1s 量化（量程 1~60）。
    page._gaugeRect = { left: 0, width: 100 }
    page.onGaugeTouchMove({ touches: [{ clientX: 60 }] })
    const dur = page.data.groups[0].steps[0].duration
    expect(dur).toBe(Math.round(1 + 0.6 * 59))
    // 第二段起始时刻随首段时长后移。
    expect(page.data.stepAxis[1].startAt).toBe(dur)
    page.onGaugeTouchEnd()
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].steps[0].duration).toBe(dur)
  })

  test('枚举参数走选项卡：点一下换档，不展开刻度轴（ADR-0018 schema 联动）', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [{
        pin: 0,
        configured: true,
        name: 'A',
        groups: [{
          name: 'g0',
          ledStart: 0,
          ledEnd: 3,
          steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.BREATH, params: {} }] }],
        }],
      }],
    })
    const page = load(0)
    const layer = page.data.groups[0].steps[0].layers[0]
    // 枚举字段不画圆环（ring === null），也不进 ringFields（四列圆环区）。
    expect(fieldOf(layer, 'waveform').ring).toBeNull()
    expect(layer.ringFields.map((f) => f.name)).not.toContain('waveform')
    expect(layer.optionFields.map((f) => f.name)).toContain('waveform')
    // 点枚举环不会开轴。
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'waveform', kind: 'param' } } })
    expect(page.data.gauge).toBeNull()
    // 选项卡点击：方波 = min(0) + 档位 1，并落盘。
    page.onPickOption({ currentTarget: { dataset: { si: 0, li: 0, name: 'waveform', index: 1 } } })
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'waveform').value).toBe(1)
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'waveform').optionIndex).toBe(1)
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].steps[0].layers[0].params.waveform).toBe(1)
  })

  test('点色盘圆点：开颜色弹层，选色后图层色块同步', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onOpenColorPicker({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } } })
    expect(page.data.colorPickerOpen).toBe(true)
    page.onColorSelected({ currentTarget: { dataset: { hex: '#12AB34' } }, detail: { value: '#12AB34' } })
    expect(page.data.groups[0].steps[0].layers[0].swatch).toBe('#12ab34')
  })

  test('点灯效方块：磁贴面板换灯效，参数区跟着换 schema', () => {
    const page = load(0)
    page.onOpenEffectPicker({ currentTarget: { dataset: { si: 0, li: 0 } } })
    expect(page.data.effectPickerOpen).toBe(true)
    expect(page.data.currentEffectId).toBe(EFF.SOLID) // 当前灯效高亮
    // 磁贴数据源：8 种灯效各带 id/名称/图标。
    expect(page.data.effectOptions).toHaveLength(8)
    expect(page.data.effectOptions.every((o) => o.label && o.icon)).toBe(true)
    // 选彩虹渐变（EFF.RAINBOW = 5）。
    page.onPickEffect({ currentTarget: { dataset: { effect: EFF.RAINBOW } } })
    expect(page.data.effectPickerOpen).toBe(false)
    const layer = page.data.groups[0].steps[0].layers[0]
    expect(layer.effectName).toBe('彩虹渐变')
    expect(layer.effectIcon).toBe('rainbow')
    expect(layer.accent).toBe(effectColor(EFF.RAINBOW))
    expect(layer.swatch).toBeNull()
    // 彩虹没有 rgb 参数：数值参数全落在圆环区（百分比非 null），
    // 唯一的枚举参数（方向）落在选项卡区，不进圆环。
    expect(layer.optionFields.map((f) => f.name)).toEqual(['direction'])
    expect(layer.ringFields.map((f) => f.name)).not.toContain('direction')
    expect(layer.ringFields.every((f) => f.ring !== null && /%$/.test(f.valueText))).toBe(true)
    expect(layer.fields.map((f) => f.name)).toContain('brightness')
  })

  test('删除图层：抬起对应槽，另一格不受影响，并收起刻度轴', () => {
    const page = load(0)
    page.onAddLayer({ currentTarget: { dataset: { si: 0, slot: 1 } } })
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 1, name: 'brightness', kind: 'param' } } })
    expect(page.data.gauge).not.toBeNull()
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 1 } } })
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(true)
    expect(page.data.groups[0].steps[0].layers[0].empty).toBe(false)
    expect(page.data.gauge).toBeNull()
  })

  test('切换灯组/拖拽排序/删除阶段时收起刻度轴（避免定位到已不存在的量）', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onToggleGauge({ currentTarget: { dataset: { si: 1, kind: 'duration' } } })
    dragTo(page, 1, 0)
    expect(page.data.gauge).toBeNull()

    page.onToggleGauge({ currentTarget: { dataset: { si: 0, kind: 'duration' } } })
    page.onDeleteStep({ currentTarget: { dataset: { si: 1 } } })
    expect(page.data.gauge).toBeNull()

    page.onAddGroup() // 切组需要第二组存在（新增后当前组就是它）
    page.onPickGroup({ currentTarget: { dataset: { group: 0 } } }) // 回到第一组再开轴
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, kind: 'duration' } } })
    page.onPickGroup({ currentTarget: { dataset: { group: 1 } } })
    expect(page.data.gauge).toBeNull()
    jest.useRealTimers()
  })

  test('新增阶段追加到末尾并标记进入动画；删除按卡头下标删对应段', () => {
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    expect(page.data.groups[0].steps).toHaveLength(3)
    expect(page.data.enterIndex).toBe(2) // 新卡片播一次淡入
    expect(page.data.groups[0].steps[2].name).toBe('阶段三')
    page.onDeleteStep({ currentTarget: { dataset: { si: 0 } } })
    expect(page.data.groups[0].steps).toHaveLength(2)
    expect(page.data.groups[0].steps[0].name).toBe('阶段二') // 列表顺序即播放顺序
  })

  test('长按 2s 拖拽排序：落到目标行后重排，起始时刻与总时长重算', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    page.onStageNameInput({ currentTarget: { dataset: { si: 0 } }, detail: { value: '甲' } })
    page.onStageNameInput({ currentTarget: { dataset: { si: 1 } }, detail: { value: '乙' } })
    page.onStageNameInput({ currentTarget: { dataset: { si: 2 } }, detail: { value: '丙' } })
    setDuration(page, 0, 3)
    setDuration(page, 1, 4)

    // 末段（丙）拖到第一行：插到最前面。
    dragTo(page, 2, 0)
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(['丙', '甲', '乙'])
    // 起始时刻按新顺序累加：丙 0s，甲 5s，乙 5+3=8s。
    expect(page.data.stepAxis.map((a) => a.startAt)).toEqual([0, 5, 8])
    // 3 + 5 + 4 = 12s（总时长与顺序无关）。
    expect(page.data.stepsTotal).toBe(12)
    // 拖完落下拖动态：滚动锁释放、无残留位移。
    expect(page.data.dragStep).toBe(-1)
    expect(page.data.pageScrollLocked).toBe(false)
    jest.useRealTimers()
  })

  test('长按 2s 拖拽排序：落回原位不落盘、不改顺序', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onStageNameInput({ currentTarget: { dataset: { si: 1 } }, detail: { value: '乙' } })
    const before = getDeviceConfig(dev.id)
    // 拖起又原地松手（等价于长按后没移动）。
    dragTo(page, 1, 1)
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(['阶段一', '乙'])
    expect(page.data.dragStep).toBe(-1)
    // 顺序没变 → 不触发同步。
    expect(JSON.stringify(getDeviceConfig(dev.id))).toBe(JSON.stringify(before))
    jest.useRealTimers()
  })

  test('拖动态：其余卡片按落点让位（一行），被拖卡钉在按下位置跟手', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    const H = DRAG_ROW_H
    stubDragCards(3)
    // 按住首段满 2s：进入拖动态，其余卡正文收起、它转 fixed 钉在原地。
    page.onStepTouchStart({ currentTarget: { dataset: { si: 0 } }, touches: [{ clientX: 100, clientY: H / 2 }] })
    jest.advanceTimersByTime(2000)
    expect(page.data.dragStep).toBe(0)
    expect(page.data.pageScrollLocked).toBe(true) // 拖动态锁页面滚动
    // fixed 定位来自己量到的矩形：top/left/width 都是 px，按下那一刻零跳变。
    expect(page.data.dragCardStyle).toBe('top: 0px; left: 100px; width: 300px;')
    // 往下拖过第二行中心：落点变成 1，第二行那卡向上让一行（行距 H）。
    page.onStepTouchMove({ touches: [{ clientX: 100, clientY: H / 2 + H }] })
    expect(page.data.stepHover).toBe(1)
    expect(page.data.stepShift).toEqual([0, -H, 0])
    // 继续拖到列表外：跟手位移原样跟随（不钳，否则卡片会一格一格跳），
    // 但落点被钳在末行，划到再远也只算最后一行。
    page.onStepTouchMove({ touches: [{ clientX: 100, clientY: H * 10 }] })
    expect(page.data.stepDragY).toBe(H * 10 - H / 2)
    expect(page.data.stepHover).toBe(2)
    // 被拖的是第 0 张：它跨过的 1、2 两行都要往上让一行。
    expect(page.data.stepShift).toEqual([0, -H, -H])
    page.onStepTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(['阶段二', '阶段三', '阶段一'])
    // 松手：定位清空、滚动锁释放（卡片回文档流、正文一起展开）。
    expect(page.data.dragCardStyle).toBe('')
    expect(page.data.pageScrollLocked).toBe(false)
    wx.__cellRectsBySel = null
    jest.useRealTimers()
  })

  test('拖动态：收回原位时其余卡让位归零，不残留位移', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    const H = DRAG_ROW_H
    stubDragCards(3)
    page.onStepTouchStart({ currentTarget: { dataset: { si: 2 } }, touches: [{ clientX: 100, clientY: 2 * H + H / 2 }] })
    jest.advanceTimersByTime(2000)
    // 先上移到第 0 行，再拖回原处。
    page.onStepTouchMove({ touches: [{ clientX: 100, clientY: H / 2 }] })
    expect(page.data.stepShift).toEqual([H, H, 0])
    page.onStepTouchMove({ touches: [{ clientX: 100, clientY: 2 * H + H / 2 }] })
    expect(page.data.stepHover).toBe(2)
    expect(page.data.stepShift).toEqual([0, 0, 0])
    page.onStepTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(['阶段一', '阶段二', '阶段三'])
    wx.__cellRectsBySel = null
    jest.useRealTimers()
  })

  test('拖动态：按住不动直接松手不回退也不误重排（收起后行高变矮，落点不能按绝对位置算）', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    const H = DRAG_ROW_H
    stubDragCards(3)
    // 按在第三行（展开态位置很靠下）。收起后整列上移，若按绝对位置比会算出落点 0。
    page.onStepTouchStart({ currentTarget: { dataset: { si: 2 } }, touches: [{ clientX: 100, clientY: 2 * H + H / 2 }] })
    jest.advanceTimersByTime(2000)
    expect(page.data.dragStep).toBe(2)
    expect(page.data.stepHover).toBe(2) // 一开始就在原行
    // 手指一动不动地松手：顺序不变。
    page.onStepTouchEnd({ type: 'touchend' })
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(['阶段一', '阶段二', '阶段三'])
    wx.__cellRectsBySel = null
    jest.useRealTimers()
  })

  test('拖动态：不到 2s 或按下即滑动都不进入拖动态（手势还给页面滚动）', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    const before = page.data.groups[0].steps.map((st) => st.name)
    // 按住 1.9s 就松手：只是长按，不改顺序。
    page.onStepTouchStart({ currentTarget: { dataset: { si: 0 } }, touches: [{ clientX: 100, clientY: 100 }] })
    jest.advanceTimersByTime(1900)
    page.onStepTouchEnd({ type: 'touchend' })
    expect(page.data.dragStep).toBe(-1)
    // 按下后立刻滑动（起手就是滚动）：计时取消，滑到再远也不排序。
    page.onStepTouchStart({ currentTarget: { dataset: { si: 0 } }, touches: [{ clientX: 100, clientY: 100 }] })
    page.onStepTouchMove({ touches: [{ clientX: 100, clientY: 160 }] })
    jest.advanceTimersByTime(2000)
    expect(page.data.dragStep).toBe(-1)
    expect(page.data.groups[0].steps.map((st) => st.name)).toEqual(before)
    jest.useRealTimers()
  })

  test('拖拽手柄是左轴时长圆点，不是卡片：卡内控件不启动长按计时', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    // 卡片上的圆点/磁贴/输入框不起拖拽：手势只绑在 .tl-axis__dot 上。
    // 页面级验证卡内按下不启动计时（模板里卡片没有任何 touch 绑定）。
    expect(page.data.dragStep).toBe(-1)
    page.onStepTouchStart({ currentTarget: { dataset: { si: 0 } }, touches: [{ clientX: 100, clientY: 100 }] })
    jest.advanceTimersByTime(2000)
    // 只要事件来自轴点就会进拖动态；来自卡内控件的那条路径在模板层就不存在，
    // 所以这里同时守住"轴点能进"这一半。
    expect(page.data.dragStep).toBe(0)
    page.onStepTouchEnd({ type: 'touchend' })
    jest.useRealTimers()
  })

  test('跟手时不重算让位数组（只有落点变化才重算）', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const page = load(0)
    page.onAddStep()
    page.onAddStep()
    const H = DRAG_ROW_H
    stubDragCards(3)
    page.onStepTouchStart({ currentTarget: { dataset: { si: 0 } }, touches: [{ clientX: 30, clientY: H / 2 }] })
    jest.advanceTimersByTime(2000)
    const shiftBefore = page.data.stepShift
    // 在同一个落点内小幅移动：让位数组必须原样沿用（引用相等 = 没重算）。
    page.onStepTouchMove({ touches: [{ clientX: 30, clientY: H / 2 + 8 }] })
    expect(page.data.stepHover).toBe(0)
    expect(page.data.stepShift).toBe(shiftBefore)
    expect(page.data.stepDragY).toBe(8) // 跟手位移仍然跟上了
    page.onStepTouchEnd({ type: 'touchend' })
    wx.__cellRectsBySel = null
    jest.useRealTimers()
  })

  test('时间轴左轴：节点色取该段首个灯效主题色，两格都空则灰且标记 allEmpty', () => {
    const page = load(0)
    // 默认常亮 → SOLID 主题色。
    expect(page.data.stepAxis[0].color).toBe(effectColor(EFF.SOLID))
    expect(page.data.stepAxis[0].allEmpty).toBe(false)
    // 两格删空 → 退灰 + allEmpty。
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 0 } } })
    expect(page.data.stepAxis[0].allEmpty).toBe(true)
    expect(page.data.stepAxis[0].color).toBe('') // 空串 → WXML 不下发内联色，走 CSS 灰环
  })

  // 颜色弹层（#33）。
  test('onOpenColorPicker：打开弹层并带入目标 field 与最近色', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onOpenColorPicker({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } } })
    expect(page.data.colorPickerOpen).toBe(true)
    expect(page._colorPickerTarget).toEqual({ si: 0, li: 0, fi: colorFi })
    expect(Array.isArray(page.data.recentColors)).toBe(true)
  })

  test('onColorSelected：hex → rgb 写入 field + 持久化最近色 + 关闭弹层', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onOpenColorPicker({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } } })
    page.onColorSelected({ currentTarget: { dataset: { hex: '#FF8800' } } })
    expect(page.data.colorPickerOpen).toBe(false)
    expect(page._colorPickerTarget).toBeNull()
    const after = page.data.groups[0].steps[0].layers[0]
    expect(fieldOf(after, 'color').value).toEqual([255, 136, 0])
    expect(fieldOf(after, 'color').hex).toBe('#ff8800')
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].steps[0].layers[0].params.color).toEqual([255, 136, 0])
    expect(getRecentColors()[0]).toBe('#FF8800')
  })

  test('onCloseColorPicker：关闭弹层但不写回、不持久化', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onOpenColorPicker({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } } })
    page.onCloseColorPicker()
    expect(page.data.colorPickerOpen).toBe(false)
    expect(page._colorPickerTarget).toBeNull()
    expect(page.data.groups[0].steps[0].layers[0].fields.find((f) => f.name === 'color').value).toEqual([255, 255, 255])
    expect(getRecentColors()).toEqual([])
    expect(page.data.syncState).toBe('idle')
  })

  // 最近使用色（#30）：选色写入 Storage + 重进页面回填。
  test('onColorPicked：hex 选中写入 field.value 并持久化最近色', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onColorSelected({
      currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } },
      detail: { value: '#FF8800' },
    })
    const after = page.data.groups[0].steps[0].layers[0]
    expect(fieldOf(after, 'color').value).toEqual([255, 136, 0])
    // Storage 落盘：配置与最近色均已写入。
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).groups[0].steps[0].layers[0].params.color).toEqual([255, 136, 0])
    expect(getRecentColors()[0]).toBe('#FF8800')
  })

  test('最近色去重倒序：重复选色移除后前插', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#FF0000' } })
    page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#00FF00' } })
    page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#FF0000' } })
    expect(getRecentColors()).toEqual(['#FF0000', '#00FF00'])
  })

  test('最近色跨会话回填：重进页面后 getRecentColors 可读回', () => {
    const colorFi = load(0).data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    load(0).onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#123456' } })
    // 重新装载页面（模拟重进）：最近色仍在。
    resetDeviceStore()
    const page2 = load(0)
    expect(page2).toBeTruthy()
    expect(getRecentColors()).toEqual(['#123456'])
  })

  test('最近色损坏 Storage：安全降级为空数组', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    // 注入损坏数据后选色，应不抛异常且写为单元素数组。
    wx.setStorageSync('bt_recent_colors', 'not-json{')
    page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#ABCDEF' } })
    expect(getRecentColors()).toEqual(['#ABCDEF'])
  })

  test('最近色损坏 Storage：纯读取降级为空数组（不 push）', () => {
    wx.setStorageSync('bt_recent_colors', 'not-json{')
    expect(getRecentColors()).toEqual([])
    wx.setStorageSync('bt_recent_colors', '{"a":1}') // 非数组
    expect(getRecentColors()).toEqual([])
    wx.setStorageSync('bt_recent_colors', '') // 空
    expect(getRecentColors()).toEqual([])
  })

  test('最近色去重大小写不敏感：#ff0000 与 #FF0000 合并', () => {
    // 模拟旧数据/他源写入小写 hex。
    wx.setStorageSync('bt_recent_colors', JSON.stringify(['#ff0000', '#00ff00']))
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    // 选大写 #FF0000：应与旧小写 #ff0000 合并，不并存。
    page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: '#FF0000' } })
    const colors = getRecentColors()
    expect(colors.filter((c) => c.toUpperCase() === '#FF0000')).toHaveLength(1)
    // 归一为大写 + #。
    expect(colors[0]).toBe('#FF0000')
    expect(colors).toEqual(['#FF0000', '#00FF00'])
  })

  test('最近色截断到上限 10：push 11 个不同色后保留最新 10', () => {
    const page = load(0)
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    for (let i = 0; i < 12; i++) {
      const hex = '#' + i.toString(16).padStart(2, '0').toUpperCase().repeat(3)
      page.onColorSelected({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } }, detail: { value: hex } })
    }
    const colors = getRecentColors()
    expect(colors).toHaveLength(10)
    // 第一个是最末 push 的（#0B0B0B），不含最早的 #00..。
    expect(colors[0]).toBe('#0B0B0B')
    expect(colors.find((c) => c === '#000000')).toBeUndefined()
  })

  // ---- 色轮选色（角度=色相、半径=饱和度；亮度归图层的 brightness 参数） -----

  // 色轮 rect：200×200，圆心 (100,100)，半径 100。
  const WHEEL_RECT = { left: 0, top: 0, width: 200, height: 200 }

  function openPicker(page) {
    const colorFi = page.data.groups[0].steps[0].layers[0].fields.findIndex((f) => f.name === 'color')
    page.onOpenColorPicker({ currentTarget: { dataset: { si: 0, li: 0, fi: colorFi } } })
  }

  function touchWheel(page, clientX, clientY) {
    page.onPickerTouchStart({ touches: [{ clientX, clientY }] })
  }

  test('onOpenColorPicker：色相/饱和度初值取目标 field 当前颜色', () => {
    const page = load(0)
    // 默认色为白 [255,255,255] → h0 s0。
    openPicker(page)
    expect(page.data.pickerHueSat).toEqual({ h: 0, s: 0 })
    expect(page.data.pickerHex).toBe('#FFFFFF')
    // s=0 → 色轮圆点落在正中央。
    expect(page.data.pickerUi.dotX).toBe('50%')
    expect(page.data.pickerUi.dotY).toBe('50%')
  })

  test('拖色轮：角度 → 色相、半径 → 饱和度，松手才写回 field', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = WHEEL_RECT
    // 正右方满半径：角度 0 → h0，半径 100% → s100 → 纯红。
    touchWheel(page, 200, 100)
    expect(page.data.pickerHueSat).toEqual({ h: 0, s: 100 })
    expect(page.data.pickerHex).toBe('#FF0000')
    // 拖动中未松手：field 未写回（仍是默认白）。
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'color').value).toEqual([255, 255, 255])
    page.onPickerTouchEnd()
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'color').value).toEqual([255, 0, 0])
    expect(getRecentColors()[0]).toBe('#FF0000')
  })

  test('拖色轮：正上方为 270°（蓝紫），圆点落在圆周', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = WHEEL_RECT
    // 正上方（dy=-100, dx=0）→ atan2(-100,0) = -90 → 归一 270。
    touchWheel(page, 100, 0)
    expect(page.data.pickerHueSat).toEqual({ h: 270, s: 100 })
    expect(page.data.pickerHex).toBe('#8000FF')
    expect(page.data.pickerUi.dotX).toBe('50%')
    expect(page.data.pickerUi.dotY).toBe('0%')
    page.onPickerTouchEnd()
  })

  test('拖色轮：半径一半 → 饱和度 50%，颜色随之变浅', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = WHEEL_RECT
    // 正右方半半径（圆心右侧 50px）→ h0 s50 → #FF8080。
    touchWheel(page, 150, 100)
    expect(page.data.pickerHueSat).toEqual({ h: 0, s: 50 })
    expect(page.data.pickerHex).toBe('#FF8080')
    expect(page.data.pickerUi.dotX).toBe('75%')
    expect(page.data.pickerUi.dotY).toBe('50%')
    page.onPickerTouchEnd()
  })

  test('拖色轮：触圆心 → 饱和度 0 且保持原色相（不突跳到红）', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = WHEEL_RECT
    // 正下方满半径 → h90（黄绿），再拖回圆心。
    touchWheel(page, 100, 200)
    expect(page.data.pickerHueSat.h).toBe(90)
    page.onPickerTouchEnd()
    touchWheel(page, 100, 100)
    expect(page.data.pickerHueSat).toEqual({ h: 90, s: 0 })
    expect(page.data.pickerHex).toBe('#FFFFFF')
    page.onPickerTouchEnd()
  })

  test('拖色轮：越界触摸点饱和度钳制 100%，拖动中不抛异常', () => {
    const page = load(0)
    wx.__gridRect = WHEEL_RECT
    touchWheel(page, 9999, 100)
    expect(page.data.pickerHueSat.s).toBe(100)
    expect(page.data.pickerHueSat.h).toBe(0) // 正右方向仍是 0°
    expect(() => page.onPickerTouchMove({ touches: [{ clientX: 9999, clientY: 9999 }] })).not.toThrow()
  })

  test('h/s 以个位数为最小单位：拖动 → 四舍五入取整', () => {
    const page = load(0)
    wx.__gridRect = WHEEL_RECT
    // 角度 45.5°、半径 74.5% 的落点。
    const rad = (45.5 * Math.PI) / 180
    touchWheel(page, 100 + Math.cos(rad) * 74.5, 100 + Math.sin(rad) * 74.5)
    expect(page.data.pickerHueSat.h).toBe(46)
    expect(page.data.pickerHueSat.s).toBe(75)
    expect(page.data.pickerHueSat.h % 1).toBe(0)
    expect(page.data.pickerHueSat.s % 1).toBe(0)
  })

  test('色轮只产出色相/饱和度：选中色按满亮度写入（不与 brightness 参数重复压暗）', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = WHEEL_RECT
    // 半半径 → s50，写入的 rgb 必须是 v=100 的纯色阶（[255,128,128]），不是暗红。
    touchWheel(page, 150, 100)
    page.onPickerTouchEnd()
    expect(fieldOf(page.data.groups[0].steps[0].layers[0], 'color').value).toEqual([255, 128, 128])
    // 弹层不再有亮度维度。
    expect(page.data.pickerHueSat.v).toBeUndefined()
    expect(page.data.pickerUi.valPos).toBeUndefined()
    expect(page.data.pickerUi.dimOpacity).toBeUndefined()
  })

  test('rect 未就绪时拖动忽略（查询未回不崩）', () => {
    const page = load(0)
    openPicker(page)
    wx.__gridRect = null
    touchWheel(page, 180, 100)
    // 弹层初值未被改写。
    expect(page.data.pickerHueSat).toEqual({ h: 0, s: 0 })
    expect(page.data.pickerHex).toBe('#FFFFFF')
    // move/end 仍安全返回。
    expect(() => page.onPickerTouchMove({ touches: [{ clientX: 0 }] })).not.toThrow()
    expect(() => page.onPickerTouchEnd()).not.toThrow()
  })

  // ---- 修改即推送（autoSync）：防抖合并 / 未连接落盘 / 连接后补发 ------------

  test('自动推送：已连接 → 防抖 500ms 后先 WRITE_CONFIG 后 APPLY，blob 可解码', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    page.onPinNameInput({ detail: { value: '新名' } })
    expect(client.sendCmd).not.toHaveBeenCalled() // 防抖窗口内未下发
    jest.advanceTimersByTime(500)
    await flush()

    expect(client.sendCmd).toHaveBeenCalledTimes(2)
    const [cmd1, blob] = client.sendCmd.mock.calls[0]
    const [cmd2] = client.sendCmd.mock.calls[1]
    expect(cmd1).toBe(CMD.WRITE_CONFIG)
    expect(cmd2).toBe(CMD.APPLY)
    const decoded = decodeConfigBlob(Uint8Array.from(blob))
    // 默认 1 个灯组：blob 里就是 1 组（不再是补齐到上限的 5 组）。
    expect(decoded.pins.find((p) => p.pin === 0).groups).toHaveLength(1)
    expect(page.data.syncState).toBe('synced')
    jest.useRealTimers()
  })

  test('自动推送：防抖合并——连续改动只下发一次最新快照', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    // 连续三次参数改动（亮度 10 → 20 → 30），每次间隔 200ms < 防抖窗口。
    // 刻度轴拖动期间 silent，松手各落一次盘——三次都落在同一个防抖窗口内。
    page.onToggleGauge({ currentTarget: { dataset: { si: 0, li: 0, name: 'brightness', kind: 'param' } } })
    page._gaugeRect = { left: 0, width: 255 }
    for (const v of [10, 20, 30]) {
      page.onGaugeTouchMove({ touches: [{ clientX: v }] })
      page.onGaugeTouchEnd()
      jest.advanceTimersByTime(200)
    }
    jest.advanceTimersByTime(500)
    await flush()

    expect(client.sendCmd).toHaveBeenCalledTimes(2) // 仅一次 WRITE_CONFIG + APPLY
    const [, blob] = client.sendCmd.mock.calls[0]
    const decoded = decodeConfigBlob(Uint8Array.from(blob))
    // blob 为最新快照：亮度 30（最后一次改动生效）。
    const layer = decoded.pins.find((p) => p.pin === 0).groups[0].steps[0].layers[0]
    expect(layer.params.brightness).toBe(30)
    jest.useRealTimers()
  })

  test('自动推送：未连接 → 落盘 + 状态 local，不下发；连接后补发一次', async () => {
    const client = fakeClient(false)
    setCurrentBleClient(client)
    const page = load(0)
    page.onPinNameInput({ detail: { value: '新名' } })
    // Storage 真相源已写入。
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.find((p) => p.pin === 0).name).toBe('新名')
    expect(page.data.syncState).toBe('local')
    expect(client.sendCmd).not.toHaveBeenCalled()

    // 连接建立 → 补发（autoSync.onConnected 经 client 状态翻转触发）。
    // 补发走 500ms 防抖（避开 connect 内 GET_VERSION 交错）。
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    client.connected = true
    autoSync.onConnected()
    jest.advanceTimersByTime(500)
    await flush()
    jest.useRealTimers()
    expect(client.sendCmd).toHaveBeenCalledTimes(2)
    expect(page.data.syncState).toBe('synced')
  })

  // 固定双槽（ADR-0033）：删掉背景后动效仍在第二格，重进页面槽位不丢；
  // 两格都空时下发单层全黑（固件渲染全黑 = 灯珠不亮）。
  test('删除图层：槽位随配置保存，重进页面动效仍在第二格', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    page.onAddLayer({ currentTarget: { dataset: { si: 0, slot: 1 } } })
    // 动效槽换成彩虹，便于区分是哪一层。
    page._selectEffect(0, 1, EFF.RAINBOW)
    // 删掉背景槽。
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 0 } } })
    jest.advanceTimersByTime(500)
    await flush()

    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    const savedLayers = saved.groups[0].steps[0].layers
    expect(savedLayers).toHaveLength(1)
    expect(savedLayers[0].slot).toBe(1)
    expect(savedLayers[0].effect).toBe(EFF.RAINBOW)

    // 重进页面：动效仍在第二格，第一格是空槽。
    const rePage = load(0)
    const layers = rePage.data.groups[0].steps[0].layers
    expect(layers[0].empty).toBe(true)
    expect(layers[1].empty).toBe(false)
    expect(layers[1].effect).toBe(EFF.RAINBOW)
    jest.useRealTimers()
  })

  test('删除图层：两格都空时下发单层全黑', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    page.setData({ 'groups[0].ledStart': 0, 'groups[0].ledEnd': 3 })
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 0 } } })
    jest.advanceTimersByTime(500)
    await flush()

    const [, blob] = client.sendCmd.mock.calls[0]
    const wireLayers = decodeConfigBlob(Uint8Array.from(blob))
      .pins.find((p) => p.pin === 0).groups[0].steps[0].layers
    expect(wireLayers).toHaveLength(1)
    expect(wireLayers[0].params.color).toEqual([0, 0, 0])
    expect(wireLayers[0].params.brightness).toBe(0)
    jest.useRealTimers()
  })

  test('点空槽：就地新建该槽图层', () => {
    const page = load(0)
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(true)
    page.onLayerCardTap({ currentTarget: { dataset: { si: 0, li: 1 } } })
    expect(page.data.groups[0].steps[0].layers[1].empty).toBe(false)
    expect(page.data.groups[0].steps[0].layers[1].role).toBe('动效')
  })

  test('时间轴左轴：两格都删空 → 节点标记 allEmpty 且退灰', () => {
    const page = load(0)
    page.onDeleteLayer({ currentTarget: { dataset: { si: 0, li: 0 } } })
    expect(page.data.groups[0].steps[0].layers.every((l) => l.empty)).toBe(true)
    expect(page.data.stepAxis[0].allEmpty).toBe(true)
    expect(page.data.stepAxis[0].color).toBe('')
  })

  test('自动推送：校验失败（终点 < 起点）静默跳过，不写 Storage、不下发', async () => {
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = load(0)
    page.setData({ 'groups[0].ledStart': 5, 'groups[0].ledEnd': 0 })
    page.onGroupNameInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: 'x' } })
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    jest.advanceTimersByTime(500)
    await flush()
    expect(client.sendCmd).not.toHaveBeenCalled()
    expect(getDeviceConfig(dev.id)).toBeNull() // 未写
    jest.useRealTimers()
  })

  test('自动推送：保留其他引脚配置', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        { pin: 0, configured: true, name: 'A', groups: [{ name: 'g', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 1, 1], brightness: 10 } }] }] }] },
        { pin: 3, configured: true, name: 'B', groups: [{ name: 'h', ledStart: 0, ledEnd: 4, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [2, 2, 2], brightness: 20 } }] }] }] },
      ],
    })
    const page = load(0)
    page.onPinNameInput({ detail: { value: '新名' } })
    const pins = getDeviceConfig(dev.id).pins
    expect(pins.map((p) => p.pin)).toEqual([0, 3]) // pin 3 原样保留
  })

  test('自动推送：下发失败静默重试 2 次后置 failed，点状态条重试立即重发', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const client = fakeClient(true)
    client.sendCmd = jest.fn(() => Promise.reject(new Error('timeout')))
    setCurrentBleClient(client)
    const page = load(0)
    page.onPinNameInput({ detail: { value: '新名' } })
    jest.advanceTimersByTime(500)
    await flush()
    expect(page.data.syncState).toBe('syncing') // 第 1 次失败，等待 1s 重试
    jest.advanceTimersByTime(1000)
    await flush()
    jest.advanceTimersByTime(2000)
    await flush()
    expect(page.data.syncState).toBe('failed') // 重试用尽
    // WRITE_CONFIG 首次即失败：每次尝试只调 1 次 sendCmd，3 次尝试 = 3 次调用。
    expect(client.sendCmd).toHaveBeenCalledTimes(3)

    // 点状态条重试：立即再发一轮。
    client.sendCmd = jest.fn(() => Promise.resolve())
    page.onSyncRetry()
    await flush()
    expect(client.sendCmd).toHaveBeenCalledTimes(2)
    expect(page.data.syncState).toBe('synced')
    jest.useRealTimers()
  })

  test('离开拦截：仅同步在途（syncing）时开启，local 不拦截', () => {
    const page = load(0)
    expect(wx.disableAlertBeforeUnload).toHaveBeenCalled() // onLoad 时 clean
    page.onPinNameInput({ detail: { value: '新名' } }) // 未连接 → local，不拦截
    expect(wx.enableAlertBeforeUnload).not.toHaveBeenCalled()
    expect(page.data.syncState).toBe('local')
  })

  // ---- 引脚固定 8 个：无删除入口 ----------------------------------------------

  test('引脚固定 8 个：详情页无删除引脚入口（onDeletePin 不存在）', () => {
    const page = load(0)
    expect(page.onDeletePin).toBeUndefined()
    expect(page.data.configured).toBeUndefined()
  })

  // ---- 图表（时间轴左轴 / 渐变色带 / 波形） -----------------------------------

  test('时间轴左轴：加载后只有一段，起始 0s、总时长 = 该段时长', () => {
    const page = load(0)
    // 默认 1 阶段 5s。
    expect(page.data.stepAxis).toHaveLength(1)
    expect(page.data.stepAxis[0].startAt).toBe(0)
    expect(page.data.stepsTotal).toBe(5)
  })

  test('时间轴左轴：新增阶段与改时长后起始时刻/总时长重算', () => {
    const page = load(0)
    page.onAddStep() // 阶段一 5s + 阶段二 5s
    expect(page.data.stepAxis.map((a) => a.startAt)).toEqual([0, 5])
    expect(page.data.stepsTotal).toBe(10)
    // 阶段二改成 15s → 起点不动，总时长 20s。
    setDuration(page, 1, 15)
    expect(page.data.stepAxis.map((a) => a.startAt)).toEqual([0, 5])
    expect(page.data.stepsTotal).toBe(20)
    // 首段改成 2s → 第二段起点随之前移。
    setDuration(page, 0, 2)
    expect(page.data.stepAxis.map((a) => a.startAt)).toEqual([0, 2])
    expect(page.data.stepsTotal).toBe(17)
  })

  test('时间轴左轴：切换灯组后按新组的阶段重建', () => {
    const page = load(0)
    page.onAddStep() // 组 0 变 2 阶段
    expect(page.data.stepAxis).toHaveLength(2)
    page.onAddGroup() // 新组只有默认 1 阶段，并已成为当前组
    expect(page.data.stepAxis).toHaveLength(1)
    // 切回组 0：2 阶段的时间轴回来。
    page.onPickGroup({ currentTarget: { dataset: { group: 0 } } })
    expect(page.data.stepAxis).toHaveLength(2)
    // 组 0 总时长 10s（两段各 5s）。
    expect(page.data.stepsTotal).toBe(10)
  })

  test('渐变色带：彩虹有渐变、常亮无', () => {
    const page = load(0)
    const solid = page.data.groups[0].steps[0].layers[0]
    expect(solid.gradientCss).toBeNull()
    page._selectEffect(0, 0, EFF.RAINBOW)
    expect(page.data.groups[0].steps[0].layers[0].gradientCss).toContain('linear-gradient')
  })

})

// ---- 引脚类型切换 + 模块编辑器（issue #47） ----

describe('pin-detail 模块配置（#47）', () => {
  let wx
  let app
  let dev
  const defaultChaseParams = { level: 200, period_ms: 1000, width: 1, direction: 0 }

  beforeEach(() => {
    wx = createWxMock()
    global.wx = wx
    resetDeviceStore()
    resetRecentColors()
    setCurrentBleClient(null)
    autoSync.reset()
    dev = saveDevice({ name: 'BTLight_Test', deviceId: 'dev-1' })
    app = makeApp(dev.id)
    moduleConfigClient.writeModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockClear()
    moduleStore.saveModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockReturnValue(null)
  })

  function load(pin) {
    const page = loadPage(PIN, app)
    page.onLoad({ pin: String(pin === undefined ? 0 : pin) })
    return page
  }

  test('灯带切模块再切回：原灯组配置保留（pin.type 落盘，group 不丢）', () => {
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [
        {
          pin: 0,
          name: '客厅',
          power: true,
          configured: true,
          type: 0,
          groups: [
            { name: '流水', ledStart: 0, ledEnd: 3, steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: EFF.SOLID, params: { color: [1, 2, 3], brightness: 200 } }] }] },
          ],
        },
      ],
    })
    const page = load(0)
    expect(page.data.pinType).toBe(0) // STRIP
    expect(page.data.groups).toHaveLength(1)
    expect(page.data.groups[0].name).toBe('流水')

    // 切到模块线：灯组 VM 原样保留（只是不渲染），moduleConfig 默认新建
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    expect(page.data.pinType).toBe(1)
    expect(page.data.groups).toHaveLength(1)
    expect(page.data.groups[0].name).toBe('流水')
    expect(page.data.moduleConfig).toBeTruthy()
    expect(page.data.moduleConfig.channelCount).toBe(1)
    expect(moduleStore.saveModuleConfig).not.toHaveBeenCalled() // 切类型本身不写模块配置
    // 切回灯带：灯组配置仍在
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 0 } } })
    expect(page.data.pinType).toBe(0)
    expect(page.data.groups).toHaveLength(1)
    expect(page.data.groups[0].name).toBe('流水')
    expect(page.data.groups[0].steps[0].layers[0].effect).toBe(EFF.SOLID)
  })

  test('未连接时切类型不崩，moduleSyncState 置 local', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    expect(page.data.pinType).toBe(1)
    expect(page.data.moduleConfig).toBeTruthy()
  })

  test('模块编辑器：通道数钳制到 1..4，步数钳制到 1..5', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onModuleChannelCountChange({ detail: { value: 0 } })
    expect(page.data.moduleConfig.channelCount).toBe(1)
    page.onModuleChannelCountChange({ detail: { value: 9 } })
    expect(page.data.moduleConfig.channelCount).toBe(4)
    page.onModuleChannelCountChange({ detail: { value: 2 } })
    expect(page.data.moduleConfig.channelCount).toBe(2)
    // 通道数变更后每步通道列表随之钳制/补齐
    page.data.moduleConfig.steps[0].channels.length
    expect(page.data.moduleConfig.steps[0].channels).toHaveLength(2)

    page.onModuleStepCountChange({ detail: { value: 0 } })
    expect(page.data.moduleConfig.stepCount).toBe(1)
    page.onModuleStepCountChange({ detail: { value: 9 } })
    expect(page.data.moduleConfig.stepCount).toBe(5)
    expect(page.data.moduleConfig.steps).toHaveLength(5)
  })

  test('模块级效果已下线：编码恒发 module_effect_id=0，旧配置载入即清空', () => {
    moduleStore.getModuleConfig.mockReturnValue({
      channelCount: 2,
      stepCount: 1,
      steps: [
        {
          duration: 5,
          fade: 0,
          loopMode: 1,
          moduleEffect: { name: 'CHASE', params: defaultChaseParams },
          channels: [{ effect: 'SOLID', params: { level: 128 } }, { effect: null, params: {} }],
        },
      ],
    })
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    // 老配置里的模块级效果被清掉（编辑器已无入口），通道效果原样保留
    expect(page.data.moduleConfig.steps[0].moduleEffect).toBeNull()
    expect(page.data.moduleConfig.steps[0].channels[0].effect).toBe('SOLID')
    // 编码结果里 module_effect_id / module_param_len 都是 0
    const bytes = encodeModuleConfig(page.data.moduleConfig)
    const decoded = decodeModuleConfig(bytes)
    expect(decoded.steps[0].moduleEffect).toBeNull()
    expect(decoded.steps[0].channels[0].effect).toBe('SOLID')
  })

  test('灯组 = 通道：切灯组只换每步显示的那一路效果，时间轴不变', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onModuleChannelCountChange({ detail: { value: 2 } })
    // 通道 1 的第 1 步选常亮，通道 2 的第 1 步选呼吸
    page.onPickModuleEffect({ currentTarget: { dataset: { si: 0, effect: 'SOLID' } } })
    page.onPickModuleGroup({ currentTarget: { dataset: { group: 1 } } })
    page.onPickModuleEffect({ currentTarget: { dataset: { si: 0, effect: 'BREATH' } } })
    expect(page.data.moduleSteps[0].effect).toBe('BREATH')

    // 切回通道 1：显示回到自己的常亮；共享时间轴（步数）不受影响
    page.onPickModuleGroup({ currentTarget: { dataset: { group: 0 } } })
    expect(page.data.moduleSteps[0].effect).toBe('SOLID')
    expect(page.data.moduleSteps).toHaveLength(1)
    // 两个通道的效果确实各存一份
    const cfg = page.data.moduleConfig
    expect(cfg.steps[0].channels[0].effect).toBe('SOLID')
    expect(cfg.steps[0].channels[1].effect).toBe('BREATH')
  })

  test('共享时间轴：改时长/淡入/循环作用于整条轴，参数圆环按 schema 生成', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onPickModuleEffect({ currentTarget: { dataset: { si: 0, effect: 'BLINK' } } })
    page.onAddModuleStep()
    expect(page.data.moduleSteps).toHaveLength(2)
    // BLINK 三个参数：level(u8) / on_ms(u16) / off_ms(u16)，全是数值 → 三个圆环
    expect(page.data.moduleSteps[0].fields.map((f) => f.name)).toEqual(['level', 'on_ms', 'off_ms'])
    expect(page.data.moduleSteps[0].ringFields).toHaveLength(3)
    // 毫秒读数：on_ms 显示 ms 而不是百分比
    const onMs = page.data.moduleSteps[0].fields.find((f) => f.name === 'on_ms')
    expect(onMs.valueText).toMatch(/ms$/)

    page.onModuleStepField({ currentTarget: { dataset: { si: 1, field: 'duration' } }, detail: { value: 12 } })
    page.onModuleStepField({ currentTarget: { dataset: { si: 1, field: 'fade' } }, detail: { value: 20 } })
    expect(page.data.moduleSteps[1].duration).toBe(12)
    expect(page.data.moduleSteps[1].fade).toBe(20)
    expect(page.data.moduleSteps[1].fadeText).toBe('200ms')
    // 总时长 = 两段之和（左轴与标题行同源）
    expect(page.data.moduleStepsTotal).toBe(page.data.moduleSteps[0].duration + 12)
  })

  test('模块参数刻度轴：拖动改值并写回该步当前通道，松手才下发', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onPickModuleEffect({ currentTarget: { dataset: { si: 0, effect: 'SOLID' } } })
    moduleConfigClient.writeModuleConfig.mockClear()

    page.onToggleModuleGauge({ currentTarget: { dataset: { si: 0, kind: 'm-param', name: 'level' } } })
    expect(page.data.gauge.kind).toBe('m-param')
    expect(page.data.gauge.name).toBe('level')
    expect(page.data.gauge.readout).toMatch(/%$/)

    // 轴拖到 0 → level 取量程下限；拖动期间不下发
    page._gaugeRect = { left: 0, width: 0 }
    page._applyGaugeX(0)
    // width 为 0 时不换算，先给一个真宽度再拖
    page._gaugeRect = { left: 0, width: 255 }
    page._applyGaugeX(0)
    expect(page.data.moduleConfig.steps[0].channels[0].params.level).toBe(0)
    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()
    page.onGaugeTouchEnd()
    expect(moduleConfigClient.writeModuleConfig).toHaveBeenCalled()
  })

  test('模块枚举参数走选项卡：waveform 0/1 直接换档', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onPickModuleEffect({ currentTarget: { dataset: { si: 0, effect: 'BREATH' } } })
    // waveform 是唯一的枚举参数（正弦/三角），不进圆环
    expect(page.data.moduleSteps[0].ringFields.map((f) => f.name)).not.toContain('waveform')
    expect(page.data.moduleSteps[0].optionFields.map((f) => f.name)).toEqual(['waveform'])
    page.onModuleParamOption({ currentTarget: { dataset: { si: 0, name: 'waveform', index: 1 } } })
    expect(page.data.moduleConfig.steps[0].channels[0].params.waveform).toBe(1)
    expect(page.data.moduleSteps[0].optionFields[0].valueText).toBe('三角')
  })

  test('模块配置改动下发：encode → writeModuleConfig → 落盘 moduleStore', async () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    page.onModuleStepField({ currentTarget: { dataset: { si: 0, field: 'duration' } }, detail: { value: 8 } })
    // writeModuleConfig 是同步调用（编码后立即发），无需等微任务
    const pin = page.data.pin
    expect(moduleConfigClient.writeModuleConfig).toHaveBeenCalled()
    expect(moduleConfigClient.writeModuleConfig.mock.calls.some((c) => c[0] === pin)).toBe(true)
    // 落盘在 writeModuleConfig resolve 后（异步），等微任务。
    // 落的是"整槽"（ADR-0040）：moduleKind + led + servo 一起写，
    // 这样一次 LED 编辑不会冲掉同引脚的舵机配置。
    await new Promise((r) => setImmediate(r))
    expect(moduleStore.saveModuleConfig).toHaveBeenCalledWith(
      dev.id,
      pin,
      expect.objectContaining({
        moduleKind: 'led',
        led: expect.objectContaining({ channelCount: 1 }),
        servo: expect.objectContaining({ channelCount: 1 }),
      })
    )
  })

  test('旧固件 MODULE_UNSUPPORTED：写模块配置失败后禁用类型选项 + 可读提示', async () => {
    moduleConfigClient.writeModuleConfig.mockRejectedValueOnce(
      Object.assign(new Error('该设备不支持外设模块'), { code: 'MODULE_UNSUPPORTED', unsupported: true })
    )
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1 } } })
    // 触发一次模块配置写入（即会被 mock reject）
    page.onModuleStepField({ currentTarget: { dataset: { si: 0, field: 'duration' } }, detail: { value: 8 } })
    await new Promise((r) => setImmediate(r))
    expect(page.data.moduleUnsupported).toBe(true)
    expect(wx.showToast).toHaveBeenCalledWith({ title: '该设备不支持外设模块', icon: 'none' })
  })
})

// ---- 舵机模块（ADR-0040） ----
//
// 这套配置的核心约束只有一条：**不下发**。协议里 module_type = 0x02 只是
// 预留值（module-frame-spec §4），没有 payload 布局；主机半结构校验只认
// 0x20–0x3F 效果 ID，模块固件 mc_step.c 也拒绝 module_type != 0x01。
// 所以下面的测试大量断言 writeModuleConfig "没有被调用"。

describe('pin-detail 舵机模块（ADR-0040）', () => {
  let wx
  let app
  let dev

  beforeEach(() => {
    wx = createWxMock()
    global.wx = wx
    resetDeviceStore()
    resetRecentColors()
    setCurrentBleClient(null)
    autoSync.reset()
    dev = saveDevice({ name: 'BTLight_Test', deviceId: 'dev-1' })
    app = makeApp(dev.id)
    moduleConfigClient.writeModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockClear()
    moduleStore.saveModuleConfig.mockClear()
    moduleStore.getModuleConfig.mockReturnValue(null)
  })

  function load(pin) {
    const page = loadPage(PIN, app)
    page.onLoad({ pin: String(pin === undefined ? 0 : pin) })
    return page
  }

  // 切到舵机模块（下拉下标 2 → 走 onPinTypeChange，与真实交互同路）。
  function toServo(page) {
    page.onPinTypeChange({ detail: { value: 2 } })
    return page
  }

  test('下拉三项：灯带 / LED 模块 / 舵机模块，后两者线上同值', () => {
    const page = load(0)
    expect(page.data.pinTypeLabels).toEqual(['灯带', 'LED 模块', '舵机模块'])
    expect(page.data.pinTypeIndex).toBe(0)

    // 选下标 1 → LED 模块：pin.type = MODULE，kind = led
    page.onPinTypeChange({ detail: { value: 1 } })
    expect(page.data.pinType).toBe(1)
    expect(page.data.moduleKind).toBe('led')
    expect(page.data.pinTypeIndex).toBe(1)

    // 选下标 2 → 舵机模块：pin.type 仍是 MODULE（线上只有两值）
    toServo(page)
    expect(page.data.pinType).toBe(1)
    expect(page.data.moduleKind).toBe('servo')
    expect(page.data.pinTypeIndex).toBe(2)

    // 落盘的引脚条目 type 只有 MODULE，没有"第三种类型"
    const entry = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(entry.type).toBe(1)
  })

  test('舵机编辑：角度/时长/步数只写本机 Storage，不发 BLE', () => {
    const page = toServo(load(0))
    expect(page.data.servoConfig).toBeTruthy()
    expect(page.data.servoSteps).toHaveLength(1)
    // 默认中点角（上电不猛甩）
    expect(page.data.servoConfig.steps[0].channels[0].angle).toBe(90)

    moduleConfigClient.writeModuleConfig.mockClear()
    moduleStore.saveModuleConfig.mockClear()

    page.onServoStepField({ currentTarget: { dataset: { si: 0, field: 'duration' } }, detail: { value: 12 } })
    expect(page.data.servoSteps[0].duration).toBe(12)
    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()
    expect(moduleStore.saveModuleConfig).toHaveBeenCalled()

    page.onAddServoStep()
    expect(page.data.servoConfig.steps).toHaveLength(2)
    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()

    page.onDeleteServoStep({ currentTarget: { dataset: { si: 1 } } })
    expect(page.data.servoConfig.steps).toHaveLength(1)

    // 全程一次都没有下发
    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()
  })

  test('舵机刻度轴：改角度写回该步通道 0，仍不下发', () => {
    const page = toServo(load(0))
    moduleConfigClient.writeModuleConfig.mockClear()

    page.onToggleServoGauge({ currentTarget: { dataset: { si: 0, kind: 's-angle' } } })
    expect(page.data.gauge.kind).toBe('s-angle')
    expect(page.data.gauge.max).toBe(180)
    expect(page.data.gauge.readout).toMatch(/°$/)

    page._gaugeRect = { left: 0, width: 180 }
    page._applyGaugeX(180) // 拖到最右 → 量程上限
    expect(page.data.servoConfig.steps[0].channels[0].angle).toBe(180)
    expect(page.data.gauge.readout).toBe('180°')
    page.onGaugeTouchEnd()

    // 时长轴同理
    page.onToggleServoGauge({ currentTarget: { dataset: { si: 0, kind: 's-duration' } } })
    expect(page.data.gauge.kind).toBe('s-duration')
    page._gaugeRect = { left: 0, width: 59 }
    page._applyGaugeX(59)
    expect(page.data.servoConfig.steps[0].duration).toBe(60)

    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()
  })

  test('量程切到 270：已有角度保留；切回 180 时角度被钳到 180', () => {
    const page = toServo(load(0))
    page.onServoAngleMaxChange({ detail: { value: 270 } })
    expect(page.data.servoConfig.angleMax).toBe(270)

    // 在 270 量程下把角度推到 250
    page.onToggleServoGauge({ currentTarget: { dataset: { si: 0, kind: 's-angle' } } })
    page._gaugeRect = { left: 0, width: 270 }
    page._applyGaugeX(250)
    page.onGaugeTouchEnd()
    expect(page.data.servoConfig.steps[0].channels[0].angle).toBe(250)

    // 切回 180：超出部分一起钳掉（量程是模块属性，改小必须自洽）
    page.onServoAngleMaxChange({ detail: { value: 180 } })
    expect(page.data.servoConfig.angleMax).toBe(180)
    expect(page.data.servoConfig.steps[0].channels[0].angle).toBe(180)
    expect(moduleConfigClient.writeModuleConfig).not.toHaveBeenCalled()
  })

  test('LED ⇄ 舵机切换：两份配置都保留，一次 LED 编辑不冲掉舵机配置', async () => {
    const page = toServo(load(0))
    // 舵机侧先改一个可辨认的值
    page.onServoStepField({ currentTarget: { dataset: { si: 0, field: 'duration' } }, detail: { value: 15 } })

    // 切回 LED（showModal 默认 confirm=true 只用于切到舵机，切回不弹）
    page.onModuleKindChange({ currentTarget: { dataset: { kind: 'led' } } })
    expect(page.data.moduleKind).toBe('led')
    // 舵机配置仍在内存里
    expect(page.data.servoConfig.steps[0].duration).toBe(15)

    // 在 LED 侧做一次改动并等下发落盘
    page.onModuleStepField({ currentTarget: { dataset: { si: 0, field: 'duration' } }, detail: { value: 8 } })
    await new Promise((r) => setImmediate(r))

    // 落盘的是整槽，舵机分包原样带出
    const slot = moduleStore.saveModuleConfig.mock.calls.pop()[2]
    expect(slot.moduleKind).toBe('led')
    expect(slot.led.steps[0].duration).toBe(8)
    expect(slot.servo.steps[0].duration).toBe(15)

    // 切回舵机：刚才的 15 秒还在（切种类是换视图，不是删除）
    page.onModuleKindChange({ currentTarget: { dataset: { kind: 'servo' } } })
    expect(page.data.moduleKind).toBe('servo')
    expect(page.data.servoConfig.steps[0].duration).toBe(15)
  })

  test('切到舵机前弹确认：取消则不切', () => {
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1, kind: 'led' } } })
    expect(page.data.moduleKind).toBe('led')

    wx.showModal.mockImplementationOnce((opts) => opts.success && opts.success({ confirm: false, cancel: true }))
    page.onModuleKindChange({ currentTarget: { dataset: { kind: 'servo' } } })
    expect(page.data.moduleKind).toBe('led')

    wx.showModal.mockImplementationOnce((opts) => opts.success && opts.success({ confirm: true }))
    page.onModuleKindChange({ currentTarget: { dataset: { kind: 'servo' } } })
    expect(page.data.moduleKind).toBe('servo')
    expect(page.data.servoStoreState).toBe('local')
  })

  test('老数据（无 moduleKind 的 LED 配置）载入后仍按 LED 模块渲染', () => {
    moduleStore.getModuleConfig.mockReturnValue({
      channelCount: 1,
      stepCount: 1,
      channelNames: ['灯组 1'],
      steps: [{ duration: 7, fade: 0, loopMode: 1, moduleEffect: null, channels: [{ effect: 'SOLID', params: { level: 200 } }] }],
    })
    const page = load(0)
    page.onPinTypeToggle({ currentTarget: { dataset: { value: 1, kind: 'led' } } })
    expect(page.data.moduleKind).toBe('led')
    expect(page.data.pinTypeIndex).toBe(1)
    // 老配置的步骤原样读到
    expect(page.data.moduleConfig.steps[0].duration).toBe(7)
    expect(page.data.moduleConfig.steps[0].channels[0].effect).toBe('SOLID')
  })

  test('旧固件（moduleUnsupported）下连舵机也不放行：宁可边界清晰', () => {
    const page = load(0)
    page.setData({ moduleUnsupported: true })
    toServo(page)
    // 类型没变、也没进舵机分支
    expect(page.data.pinType).toBe(0)
    expect(wx.showToast).toHaveBeenCalledWith({ title: '该设备不支持外设模块', icon: 'none' })
  })
})
