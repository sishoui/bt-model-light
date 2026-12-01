// Jest 单测：页面级预设套用路径（ADR-0038）。
//
// 语义层（configCodec 的 extract/apply/validate）已由 preset-apply.test.js 覆盖；
// 这里测**页面接线**——最容易错的部分：
//   1. 存：入口抓的载荷等于页面上那份（不是过期的 Storage 快照）。
//   2. 用：套用后页面 VM 与 Storage 都更新，且走 _markDirty（落盘 + 下发）。
//   3. 边界：追加满员转替换、版本过高拒绝、灯珠区间钳制、灯组只换阶段不动区间。
//
// 装载方式同 pin-detail.test.js（pageHarness 经 isolateModules 加载页面副本）。

'use strict'

const { installWxMock } = require('./wx-mock')
const { loadPage, makeApp } = require('./pageHarness')
const {
  saveDevice,
  saveDeviceConfig,
  getDeviceConfig,
  saveDevicePower,
  saveDeviceBrightness,
} = require('../utils/deviceStore')
const presetStore = require('../utils/presetStore')
const { EFF } = require('../utils/protocol_gen')
const { CONFIG_VERSION } = require('../utils/configCodec')

const PIN_DETAIL = '../pages/pin-detail/pin-detail'
const HOME = '../pages/home/home'

let app = null

function setup(deviceId) {
  installWxMock()
  presetStore.resetPresetStore()
  app = makeApp(deviceId || null)
}

// 一份两灯组的引脚配置（Storage 模型）。
function twoGroupConfig() {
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
            steps: [
              { name: '阶段一', duration: 5, transition: 0, loopMode: 1, layers: [{ slot: 0, effect: EFF.SOLID, params: { color: [255, 0, 0], brightness: 200 } }] },
            ],
          },
          {
            name: '灯组 2',
            ledStart: 30,
            ledEnd: 59,
            steps: [
              { name: '阶段一', duration: 8, transition: 1, loopMode: 2, layers: [{ slot: 1, effect: EFF.BREATH, params: { color: [0, 0, 255], brightness: 100 } }] },
            ],
          },
        ],
      },
    ],
  }
}

function seedDevice() {
  const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
  saveDeviceConfig(dev.id, twoGroupConfig())
  app = makeApp(dev.id)
  return dev
}

function loadPinPage(dev) {
  const page = loadPage(PIN_DETAIL, makeApp(dev.id))
  page.onLoad({ pin: '0' })
  return page
}

describe('引脚页预设：存（五级入口抓的载荷）', () => {
  test('引脚级：抓当前引脚（含开关与全部灯组），不含名称/图片', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)

    page.onOpenPinPresetSave()
    expect(page.data.presetOpen).toBe(true)
    expect(page.data.presetMode).toBe('save')
    expect(page.data.presetScope).toBe('pin')
    const draft = page.data.presetDraft
    expect(draft.power).toBe(true)
    expect(draft.groups.length).toBe(2)
    expect(draft.groups[0]).toMatchObject({ name: '灯组 1', ledStart: 0, ledEnd: 29 })
    // 名称/图片/引脚号是本地元数据，不进预设。
    expect(draft.name).toBeUndefined()
    expect(draft.img).toBeUndefined()
    expect(draft.pin).toBeUndefined()
  })

  test('灯组级：只有阶段，**没有灯珠区间**（ADR-0038 §3）', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)

    page.onOpenGroupPresetSave()
    expect(page.data.presetScope).toBe('group')
    const draft = page.data.presetDraft
    expect(draft.steps.length).toBe(1)
    expect(draft.ledStart).toBeUndefined()
    expect(draft.ledEnd).toBeUndefined()
  })

  test('阶段级：时长/过渡/循环/图层，没有阶段名', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)

    page.onOpenStepPresetSave({ currentTarget: { dataset: { si: 0 } } })
    expect(page.data.presetScope).toBe('step')
    const draft = page.data.presetDraft
    expect(draft.duration).toBe(5)
    expect(draft.layers.length).toBe(1)
    expect(draft.name).toBeUndefined()
  })

  test('灯效级：effect + params，没有槽位', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)

    // 模拟打开灯效面板（面板目标记在 page.data.effectPickerTarget）。
    page.setData({ effectPickerTarget: { si: 0, li: 0 } })
    page.onOpenEffectPresetSave()
    expect(page.data.presetScope).toBe('effect')
    const draft = page.data.presetDraft
    expect(draft.effect).toBe(EFF.SOLID)
    expect(draft.params).toMatchObject({ brightness: 200 })
    expect(draft.slot).toBeUndefined()
  })

  test('存为预设：落本机 → 提示；同一载荷可多条（名字区分）', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)

    page.onOpenPinPresetSave()
    page.onPresetSave({ detail: { name: '门厅方案', description: '常用' } })
    expect(page.data.presetOpen).toBe(false)

    const list = presetStore.listPresets('pin')
    expect(list.length).toBe(1)
    expect(list[0].name).toBe('门厅方案')
    expect(list[0].description).toBe('常用')
    expect(list[0].schemaVersion).toBe(CONFIG_VERSION)
    expect(list[0].meta.ledCount).toBe(100)
  })

  test('存为预设：空名称由归一化兜底成占位名（不产生无名条目）', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    page.onOpenPinPresetSave()
    // 面板组件层会拦空名称；页面直收空名时由 presetStore 归一化。
    page.onPresetSave({ detail: { name: '', description: '' } })
    const list = presetStore.listPresets('pin')
    expect(list.length).toBe(1)
    expect(list[0].name).toBe('未命名预设')
  })
})

describe('引脚页预设：用（套用语义）', () => {
  test('引脚级：覆盖灯组与开关，保留引脚名/图片/引脚号', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    // 先把本引脚改成第 2 组为当前组（验证套用后回到第 1 组）。
    page.onPickGroup({ currentTarget: { dataset: { group: 1 } } })
    expect(page.data.activeGroup).toBe(1)

    const preset = presetStore.addPreset({
      scope: 'pin',
      name: '只有一组',
      payload: {
        power: false,
        groups: [
          {
            name: '唯一组',
            ledStart: 5,
            ledEnd: 9,
            steps: [{ name: '阶段一', duration: 3, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.BLINK, params: { color: [1, 2, 3], brightness: 9 } }] }],
          },
        ],
      },
      schemaVersion: 1,
    })

    page.onPresetApply({ detail: { preset } })
    // 页面 VM 更新
    expect(page.data.groups.length).toBe(1)
    expect(page.data.groups[0].name).toBe('唯一组')
    expect(page.data.activeGroup).toBe(0)
    expect(page.data.power).toBe(false)
    // 本地元数据不动
    expect(page.data.pinName).toBe('门厅')
    expect(page.data.img).toBe('/img/a.png')
    // Storage 落盘
    const saved = getDeviceConfig(dev.id)
    const pin0 = saved.pins.find((p) => p.pin === 0)
    expect(pin0.groups.length).toBe(1)
    expect(pin0.name).toBe('门厅')
    expect(pin0.power).toBe(false)
    // 其他引脚不受影响（这份配置只有 pin 0）
    expect(saved.pins.map((p) => p.pin)).toEqual([0])
  })

  test('引脚级：灯珠区间超出目标灯珠数 → 钳制并提示', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    const preset = presetStore.addPreset({
      scope: 'pin',
      name: '长灯带',
      payload: {
        power: true,
        groups: [
          { name: 'G', ledStart: 0, ledEnd: 59, steps: [{ name: '', duration: 1, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.SOLID, params: {} }] }] },
        ],
      },
      schemaVersion: 1,
    })
    // 目标引脚只有 30 颗（页面 ledCount 固定 100，这里直接改页面数据模拟窄灯带）。
    page.setData({ ledCount: 30 })
    page.onPresetApply({ detail: { preset } })
    const toast = global.wx.showToast.mock.calls.pop()
    expect(toast[0].title).toMatch(/收窄/)
    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(saved.groups[0]).toMatchObject({ ledStart: 0, ledEnd: 29 })
  })

  test('灯组级：只换阶段，**保留目标组的名称与灯珠区间**', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    // 切到第 2 组（灯组 2 / 30-59），套一个"3 阶段"的灯组预设。
    page.onPickGroup({ currentTarget: { dataset: { group: 1 } } })
    const preset = presetStore.addPreset({
      scope: 'group',
      name: '三阶段',
      payload: {
        name: '预设里的名字',
        steps: [
          { name: 'A', duration: 1, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.SOLID, params: {} }] },
          { name: 'B', duration: 2, transition: 0, loopMode: 1, layers: [{ slot: 1, effect: EFF.BREATH, params: {} }] },
          { name: 'C', duration: 3, transition: 0, loopMode: 2, layers: [{ slot: 0, effect: EFF.BLINK, params: {} }] },
        ],
      },
      schemaVersion: 1,
    })
    page.onPresetApply({ detail: { preset } })

    expect(page.data.groups[1].steps.length).toBe(3)
    // 名称与区间是目标组的（预设里的名字不生效）。
    expect(page.data.groups[1].name).toBe('灯组 2')
    expect(page.data.groups[1].ledStart).toBe(30)
    expect(page.data.groups[1].ledEnd).toBe(59)
    // 第 1 组原样。
    expect(page.data.groups[0].steps.length).toBe(1)
    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(saved.groups[1].steps.length).toBe(3)
    expect(saved.groups[1].name).toBe('灯组 2')
  })

  test('阶段级：追加到末尾；满员则替换该段', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    // 先把当前组补到 5 段（上限）。
    for (let i = 0; i < 4; i++) page.onAddStep()
    expect(page.data.groups[0].steps.length).toBe(5)

    const preset = presetStore.addPreset({
      scope: 'step',
      name: '单段',
      payload: {
        duration: 9,
        transition: 1,
        loopMode: 2,
        layers: [{ slot: 0, effect: EFF.RAINBOW, params: {} }],
      },
      schemaVersion: 1,
    })
    // 满员：默认替换 pod 的那一段（target.si = 2）。
    page.onOpenStepPresetApply({ currentTarget: { dataset: { si: 2 } } })
    page.onPresetApply({ detail: { preset } })
    expect(page.data.groups[0].steps.length).toBe(5)
    expect(page.data.groups[0].steps[2].duration).toBe(9)

    // 删掉一段后再追加：落在末尾。
    page.onDeleteStep({ currentTarget: { dataset: { si: 4 } } })
    expect(page.data.groups[0].steps.length).toBe(4)
    page.onOpenStepPresetApply({ currentTarget: { dataset: { si: 0 } } })
    page.onPresetApply({ detail: { preset } })
    expect(page.data.groups[0].steps.length).toBe(5)
    expect(page.data.groups[0].steps[4].duration).toBe(9)
  })

  test('灯效级：覆盖当前图层（保留槽位与 lid）', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    page.setData({ effectPickerTarget: { si: 0, li: 0 } })
    page.onOpenEffectPresetApply()

    const preset = presetStore.addPreset({
      scope: 'effect',
      name: '流星',
      payload: { effect: EFF.METEOR, params: { color: [10, 20, 30], brightness: 77 } },
      schemaVersion: 1,
    })
    page.onPresetApply({ detail: { preset } })
    const layer = page.data.groups[0].steps[0].layers[0]
    expect(layer.effect).toBe(EFF.METEOR)
    expect(layer.slot).toBe(0)
    expect(layer.lid).toBe('layer-0')
    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(saved.groups[0].steps[0].layers[0].effect).toBe(EFF.METEOR)
  })

  test('版本过高 → 拒绝且不改任何东西', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    const before = JSON.stringify(getDeviceConfig(dev.id))
    const preset = presetStore.addPreset({
      scope: 'pin',
      name: '未来版',
      payload: { power: true, groups: [] },
      schemaVersion: 99,
    })
    page.onPresetApply({ detail: { preset } })
    const toast = global.wx.showToast.mock.calls.pop()
    expect(toast[0].title).toMatch(/更新版本/)
    expect(JSON.stringify(getDeviceConfig(dev.id))).toBe(before)
    expect(page.data.groups.length).toBe(2)
  })

  test('载荷损坏 → 可读文案且不落盘', () => {
    setup()
    const dev = seedDevice()
    const page = loadPinPage(dev)
    const before = JSON.stringify(getDeviceConfig(dev.id))
    page.onPresetApply({
      detail: {
        preset: { scope: 'step', schemaVersion: 1, payload: { duration: 0 } },
      },
    })
    const toast = global.wx.showToast.mock.calls.pop()
    expect(toast[0].title).toMatch(/时长/)
    expect(JSON.stringify(getDeviceConfig(dev.id))).toBe(before)
  })
})

describe('首页预设：整机级（存 / 用）', () => {
  test('存：抓 8 引脚配置 + 整机亮度，不含设备名/图片', () => {
    setup()
    const dev = seedDevice()
    saveDeviceBrightness(dev.id, 128)
    saveDevicePower(dev.id, true)
    const page = loadPage(HOME, app)
    page.onShow()

    page.onOpenDevicePresetSave()
    expect(page.data.presetOpen).toBe(true)
    expect(page.data.presetMode).toBe('save')
    const payload = page._presetDraft
    expect(payload.brightness).toBe(128)
    expect(payload.pins.length).toBe(1)
    expect(payload.pins[0].groups.length).toBe(2)
    expect(payload.pins[0].name).toBeUndefined() // 设备/引脚名不进预设
  })

  test('存：没有配置时提示，不打开面板', () => {
    setup()
    const dev = saveDevice({ name: '空的', deviceId: 'dev-empty' })
    app = makeApp(dev.id)
    const page = loadPage(HOME, app)
    page.onShow()
    page.onOpenDevicePresetSave()
    expect(page.data.presetOpen).toBe(false)
    expect(global.wx.showToast.mock.calls.pop()[0].title).toMatch(/没有可存/)
  })

  test('用：确认后覆盖配置与亮度，并下发（autoSync）', () => {
    setup()
    const dev = seedDevice()
    saveDeviceBrightness(dev.id, 255)
    const page = loadPage(HOME, app)
    page.onShow()
    page.onOpenDevicePresetApply()
    expect(page.data.presetOpen).toBe(true)

    const preset = presetStore.addPreset({
      scope: 'device',
      name: '整机方案',
      payload: {
        pins: [
          {
            pin: 0,
            power: true,
            groups: [
              { name: '全套', ledStart: 0, ledEnd: 9, steps: [{ name: '', duration: 2, transition: 0, loopMode: 0, layers: [{ slot: 0, effect: EFF.SOLID, params: { color: [9, 9, 9], brightness: 5 } }] }] },
            ],
          },
        ],
        brightness: 20,
      },
      schemaVersion: 1,
    })

    // showModal 在 mock 里默认 confirm=true。
    page.onPresetApply({ detail: { preset } })
    expect(page.data.presetOpen).toBe(false)
    // 配置覆盖：只剩这一组。
    const saved = getDeviceConfig(dev.id)
    expect(saved.pins.length).toBe(1)
    expect(saved.pins[0].groups.length).toBe(1)
    expect(saved.pins[0].groups[0].name).toBe('全套')
    // 亮度写回设备记录。
    const { getDeviceBrightness } = require('../utils/deviceStore')
    expect(getDeviceBrightness(dev.id)).toBe(20)
    expect(page.data.brightness).toBe(20)
  })

  test('用：用户取消确认 → 一个字节都不改', () => {
    setup()
    const dev = seedDevice()
    const page = loadPage(HOME, app)
    page.onShow()
    global.wx.showModal = jest.fn((opts) => {
      if (opts.success) opts.success({ confirm: false, cancel: true })
    })
    const before = JSON.stringify(getDeviceConfig(dev.id))
    const preset = presetStore.addPreset({
      scope: 'device',
      name: '不应用',
      payload: { pins: [], brightness: 1 },
      schemaVersion: 1,
    })
    page.onPresetApply({ detail: { preset } })
    expect(JSON.stringify(getDeviceConfig(dev.id))).toBe(before)
  })
})
