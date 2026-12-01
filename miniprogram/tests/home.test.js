// Jest 单测：miniprogram/pages/home/home.js（#25 首页 = 设备 Tab 默认页，ADR-0027）。

'use strict'

const { loadPage, makeApp } = require('./pageHarness')
const { createWxMock } = require('./wx-mock')
const {
  saveDevice,
  saveDeviceConfig,
  getDeviceConfig,
  getDeviceBrightness,
  getDevicePower,
  listDevices,
  getDeviceFirmwareVersion,
  resetDeviceStore,
} = require('../utils/deviceStore')
const { createBleClient, setCurrentBleClient } = require('../utils/bleClient')
const { setupBle, flush } = require('./bleTestUtils')
const { statusFrame, notify } = require('./bleTestUtils')
const { decodeConfigBlob } = require('../utils/configCodec')
const autoSync = require('../utils/autoSync')
const { CMD, NOTIFY, BLE } = require('../utils/protocol_gen')

const HOME = '../pages/home/home'

// fake BLE 客户端（同 pin-detail.test.js）：只看 connected + sendCmd 顺序/参数。
// home 还会订阅 onStatus/onConnectionStateChange 并在未连接时自动重连（connect）。
function fakeClient(connected) {
  return {
    connected: !!connected,
    sendCmd: jest.fn(() => Promise.resolve()),
    connect: jest.fn(() => Promise.resolve()),
    onStatus: jest.fn(() => () => {}),
    onConnectionStateChange: jest.fn(() => () => {}),
  }
}

// 已配置引脚的最小合法灯组（[0,9] 常亮）。
function samplePin(extra) {
  return Object.assign(
    {
      pin: 0,
      configured: true,
      name: 'P',
      groups: [
        {
          ledStart: 0,
          ledEnd: 9,
          steps: [{ duration: 5, transition: 0, loopMode: 1, layers: [{ effect: 1, params: { color: [1, 2, 3], brightness: 200 } }] }],
        },
      ],
    },
    extra || {}
  )
}

describe('home 页（#25）', () => {
  let wx
  let app

  beforeEach(() => {
    wx = createWxMock()
    global.wx = wx
    resetDeviceStore()
    autoSync.reset()
    app = makeApp(null)
    setCurrentBleClient(null)
  })

  test('未选中设备：标题空、无引脚卡片', () => {
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.deviceName).toBe('')
    expect(page.data.connected).toBe(false)
    expect(page.data.pins).toEqual([])
  })

  test('已保存设备：固定展示 8 个引脚卡片（含未配置占位）', () => {
    const dev = saveDevice({ name: 'BTLight_A1B2', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, {
      pins: [
        { pin: 0, configured: true, groups: [{}, {}] },
        { pin: 3, configured: false, groups: [] }, // 未配置：占位卡
        { pin: 5, configured: true, groups: [{}] },
      ],
    })
    app.globalData.currentDeviceId = dev.id

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.deviceName).toBe('BTLight_A1B2')
    // 8 个引脚一个不少，按 0..7 排列。
    expect(page.data.pins).toHaveLength(8)
    expect(page.data.pins.map((p) => p.pin)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    // 已配置：名称/灯组数；未配置：占位文案。
    expect(page.data.pins[0].configured).toBe(true)
    expect(page.data.pins[0].info).toBe('2 个灯组')
    expect(page.data.pins[0].name).toBe('引脚 1') // 默认名：pin + 1
    expect(page.data.pins[1].configured).toBe(false)
    expect(page.data.pins[1].info).toBe('未配置')
    expect(page.data.pins[5].configured).toBe(true)
    expect(page.data.pins[7].configured).toBe(false)
  })

  test('无设备配置：8 个引脚全部为未配置占位', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins).toHaveLength(8)
    expect(page.data.pins.every((p) => !p.configured)).toBe(true)
  })

  test('引脚卡片数据带上自定义名称', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, {
      pins: [{ pin: 0, configured: true, name: '客厅灯带', groups: [{}] }],
    })
    app.globalData.currentDeviceId = dev.id

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins[0].name).toBe('客厅灯带')
  })

  test('左上设备名称点击 → navigateTo 设备列表页', () => {
    const page = loadPage(HOME, app)
    page.onTapDeviceName()
    expect(wx.navigateTo).toHaveBeenCalledWith({ url: '/pages/device-list/device-list' })
  })

  test('BLE 连接成功 → 页面 connected=true 且标题显示设备名', async () => {
    setupBle(wx)
    const dev = saveDevice({ name: 'BTLight_A1B2', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { pins: [{ pin: 0, configured: true, groups: [{}] }] })
    app.globalData.currentDeviceId = dev.id

    const client = createBleClient()
    setCurrentBleClient(client)
    await client.connect('dev-1')

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.connected).toBe(true)
    expect(page.data.deviceName).toBe('BTLight_A1B2')
  })

  test('连接状态事件 → 页面 connected 翻转', async () => {
    setupBle(wx)
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id

    const client = createBleClient()
    setCurrentBleClient(client)
    await client.connect('dev-1')

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.connected).toBe(true)

    wx.__trigger('onBLEConnectionStateChange', { deviceId: 'dev-1', connected: false })
    expect(page.data.connected).toBe(false)
  })

  test('STATUS_NOTIFY error → 友好文案 Toast + 写本地日志（T8 / ADR-0026）', async () => {
    setupBle(wx)

    const client = createBleClient()
    setCurrentBleClient(client)
    await client.connect('dev-1')

    const page = loadPage(HOME, app)
    page.onShow()

    // 0x01 = CRC_ERROR → 文案表（errorHandler），不泄露裸码。
    notify(wx, statusFrame(NOTIFY.ERROR, 0x01, 1))
    const arg = wx.showToast.mock.calls[wx.showToast.mock.calls.length - 1][0]
    expect(arg.icon).toBe('none')
    expect(arg.title).toMatch(/校验|数据/)
    expect(arg.title).not.toContain('0x') // 不泄露协议码
    // 本地日志 error_log 记录一条。
    const log = JSON.parse(wx.getStorageSync('error_log'))
    expect(log).toHaveLength(1)
    expect(log[0].code).toBe(0x01)
  })

  test('STATUS_NOTIFY version 不兼容 → Modal 提示升级 + 写本地日志（ADR-0009 / 0026）', async () => {
    setupBle(wx)

    const client = createBleClient()
    setCurrentBleClient(client)
    await client.connect('dev-1')

    const page = loadPage(HOME, app)
    page.onShow()

    notify(wx, statusFrame(NOTIFY.VERSION, 0, 0, [2, 0, 0, 1]))
    expect(wx.showModal).toHaveBeenCalled()
    const arg = wx.showModal.mock.calls[wx.showModal.mock.calls.length - 1][0]
    expect(arg.title).toBe('版本不兼容')
    // 版本不兼容属关键错误，写本地日志便于排障（ADR-0026）。
    const log = JSON.parse(wx.getStorageSync('error_log'))
    expect(log).toHaveLength(1)
    expect(log[0].context).toBe('版本不兼容')
  })

  // ---- 整机开关：设备级总开关（ADR-0032） -------------------------------------

  test('整机关机 → 只发 SET_POWER 0；各引脚开关状态原样保留（不改写、不下发配置）', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    // pin 0 开着（无 power 字段），pin 3 之前被单独关掉（power=false）。
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [samplePin({ pin: 0 }), samplePin({ pin: 3, power: false })],
    })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.power).toBe(true) // 设备默认开着 → 按钮显示“关机”

    page.onTogglePower()
    expect(page.data.power).toBe(false)

    // 引擎状态不变：pin 0 仍开、pin 3 仍关；设备级开关落在设备记录上。
    const saved = getDeviceConfig(dev.id).pins
    expect(saved.find((p) => p.pin === 0).power).not.toBe(false)
    expect(saved.find((p) => p.pin === 3).power).toBe(false)
    resetDeviceStore() // 页面副本写的是同一份 Storage，清缓存才能读回（同 brightness）
    expect(getDevicePower(dev.id)).toBe(false)

    await flush()
    expect(client.sendCmd.mock.calls).toEqual([[CMD.SET_POWER, [0]]]) // 没有 WRITE_CONFIG/APPLY
  })

  test('整机开机 → 只发 SET_POWER 1；之前手动关掉的引脚仍是关', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, {
      version: 1,
      pins: [samplePin({ pin: 0 }), samplePin({ pin: 3, power: false })],
    })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.onTogglePower() // 关
    await flush()
    client.sendCmd.mockClear()

    page.onTogglePower() // 开
    expect(page.data.power).toBe(true)
    await flush()
    expect(client.sendCmd.mock.calls).toEqual([[CMD.SET_POWER, [1]]])
    // 引脚状态全程未被改写：pin 3 仍是关（开机不等于全开）。
    const saved = getDeviceConfig(dev.id).pins
    expect(saved.find((p) => p.pin === 3).power).toBe(false)
  })

  test('设备关机：引脚卡片不可点、开关不可切换，点了也不落盘', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ pin: 0 })] })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.onTogglePower() // 关机
    await flush()
    client.sendCmd.mockClear()

    page.onTapPin({ currentTarget: { dataset: { pin: 0 } } })
    expect(wx.navigateTo).not.toHaveBeenCalled() // 灰卡不可进配置页
    page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: false } })
    expect(page.data.pins[0].power).toBe(true) // 开关状态不动
    expect(getDeviceConfig(dev.id).pins[0].power).not.toBe(false)
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('整机开关落盘在设备记录：切页/重建页面后仍是关机；默认开着', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.power).toBe(true) // 缺省 = 开（与固件默认一致）

    page.onTogglePower()
    resetDeviceStore()
    expect(getDevicePower(dev.id)).toBe(false)
    const page2 = loadPage(HOME, app) // 模拟重进页面
    page2.onShow()
    expect(page2.data.power).toBe(false)
  })

  // ---- 整体亮度（ADR-0031）：点方块展开 → 上下滑动 → 点别处收回 ----------------

  // 手势事件桩。两个形态，对应真实事件：
  //   touch(y)     按下/拖动中 → touches 有值
  //   touchEnd(y)  抬起 → touches 为空（手指已离开），落点只在 changedTouches
  const touch = (clientY) => ({ touches: [{ clientY }], changedTouches: [{ clientY }] })
  const touchEnd = (clientY) => ({ touches: [], changedTouches: [{ clientY }] })

  // 点一下方块（按下 + 原地抬起）→ 展开。点击是由 touchend 按位移判定的，
  // 不走 tap（节点绑了 catch touch 事件，框架不再合成 tap）。
  function tapSquare(page) {
    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessTouchEnd(touchEnd(400))
  }

  // 展开后按下并上移 dy（正值=变亮）。返回时仍处于按住状态。
  function openAndDrag(page, fromValue, dy) {
    page.setData({ brightness: fromValue, brightnessPercent: Math.round((fromValue / 255) * 100) })
    tapSquare(page) // 点方块 → 展开
    page.onBrightnessTouchStart(touch(400))
    if (dy) page.onBrightnessDrag(touch(400 - dy))
  }

  // 完整手势：展开 → 滑动 → 松手 → 点别处收起。
  function dragBar(page, fromValue, dy) {
    openAndDrag(page, fromValue, dy)
    page.onBrightnessTouchEnd(touchEnd(400 - (dy || 0)))
    page.onBrightnessCollapse()
  }

  test('点方块展开、点别处收回', () => {
    setCurrentBleClient(fakeClient(true))
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.brightnessExpanded).toBe(false)

    tapSquare(page)
    expect(page.data.brightnessExpanded).toBe(true)
    expect(wx.vibrateShort).toHaveBeenCalled()

    page.onBrightnessCollapse()
    expect(page.data.brightnessExpanded).toBe(false)
  })

  test('方块上滑屏（位移超容差）不算点击，不展开', () => {
    setCurrentBleClient(fakeClient(true))
    const page = loadPage(HOME, app)
    page.onShow()

    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessDrag(touch(320)) // 上滑 80px
    page.onBrightnessTouchEnd(touchEnd(320)) // 抬手时已移开
    expect(page.data.brightnessExpanded).toBe(false)
  })

  test('触摸被取消不算点击（来电/手势冲突不会误展开）', () => {
    setCurrentBleClient(fakeClient(true))
    const page = loadPage(HOME, app)
    page.onShow()

    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessTouchCancel()
    expect(page.data.brightnessExpanded).toBe(false)
  })

  test('收起状态下滑动不改亮度（方块只是入口，滑动属于页面滚动）', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessDrag(touch(200))
    expect(page.data.brightness).toBe(255) // 纹丝不动

    await flush()
    resetDeviceStore()
    expect(getDeviceBrightness(dev.id)).toBe(255)
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('展开后上下滑动改亮度：上移变亮、下移变暗', () => {
    setCurrentBleClient(fakeClient(true))
    const page = loadPage(HOME, app)
    page.onShow()

    // 起点 128（≈50%），上移 42px（= 420rpx 条长的 1/10）→ +25.5 ≈ +26 → 154。
    page.setData({ brightness: 128 })
    tapSquare(page)
    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessDrag(touch(358))
    expect(page.data.brightness).toBe(154)
    expect(page.data.brightnessPercent).toBe(60)

    // 下移超过满量程 → 钳到 0，不回弹到默认 255。
    page.onBrightnessDrag(touch(2000))
    expect(page.data.brightness).toBe(0)
    expect(page.data.brightnessPercent).toBe(0)
  })

  test('拖动中实时下发但不落盘；松手才写 Storage', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.setData({ brightness: 100 }) // 起点留出上移空间（默认 255 已到顶）
    tapSquare(page)
    page.onBrightnessTouchStart(touch(400))
    page.onBrightnessDrag(touch(316)) // 上移 84px ≈ +51 → 151
    expect(page.data.brightness).toBe(151)
    resetDeviceStore()
    expect(getDeviceBrightness(dev.id)).toBe(255) // 拖动中不落盘

    await flush()
    page.onBrightnessTouchEnd(touchEnd(316))
    resetDeviceStore()
    expect(getDeviceBrightness(dev.id)).toBe(151) // 松手落盘
  })

  test('只展开不滑动：收起时不下发、不写 Storage', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    tapSquare(page)
    page.onBrightnessCollapse()

    await flush()
    resetDeviceStore()
    expect(getDeviceBrightness(dev.id)).toBe(255)
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('收起后亮度比例保留（方块仍按比例填充）', () => {
    setCurrentBleClient(fakeClient(true))
    const page = loadPage(HOME, app)
    page.onShow()

    dragBar(page, 128, 84) // 128 + 84/420*255 ≈ 179
    expect(page.data.brightnessExpanded).toBe(false)
    expect(page.data.brightness).toBe(179)
    // 缩回方块后比例还在，不是回到满格。
    expect(page.data.brightnessPercent).toBe(Math.round((179 / 255) * 100))
  })

  test('亮度松手：落盘设备记录 + 下发 SET_BRIGHTNESS 最终值', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    dragBar(page, 40, 42) // 40 → 66
    expect(page.data.brightness).toBe(66)
    resetDeviceStore() // 页面副本写的是同一份 Storage，清缓存才能读回（同 pin-detail.test.js）
    expect(getDeviceBrightness(dev.id)).toBe(66) // Storage 落盘（页面重建不丢）

    await flush()
    // 拖动中已下发过 66；松手落盘时 autoSync 对同值去重，所以空口只有一次。
    expect(client.sendCmd.mock.calls).toEqual([[CMD.SET_BRIGHTNESS, [66]]])
  })

  test('没设置过亮度的设备：方块满格 255 / 100%（与固件默认一致），无空口流量', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.brightness).toBe(255)
    expect(page.data.brightnessPercent).toBe(100)
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('无当前设备：手势只动界面，不落盘、不产生垃圾设备记录', () => {
    const client = fakeClient(true)
    setCurrentBleClient(client)
    const page = loadPage(HOME, app) // app.globalData.currentDeviceId 为空
    page.onShow()

    expect(() => {
      openAndDrag(page, 255, 0)
      page.onBrightnessDrag(touch(600)) // 下移 → 变暗
      page.onBrightnessTouchEnd(touchEnd(600))
      page.onBrightnessCollapse()
      page.onTogglePower()
    }).not.toThrow()
    expect(page.data.brightness).toBeLessThan(255) // 界面确实跟着动了
    expect(client.sendCmd).not.toHaveBeenCalled()
    expect(listDevices()).toEqual([]) // 不得凭空造设备条目
  })

  test('未连接：亮度只落盘 + 状态 local，不写空口；连接后补发', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(false)
    setCurrentBleClient(client)

    const snaps = []
    const off = autoSync.subscribe((s) => snaps.push(s.state))

    const page = loadPage(HOME, app)
    page.onShow()
    dragBar(page, 30, 42) // 30 → 56，未连接 → 仅落盘 + pending
    resetDeviceStore()
    expect(getDeviceBrightness(dev.id)).toBe(56)
    expect(client.sendCmd).not.toHaveBeenCalled()
    expect(snaps[snaps.length - 1]).toBe('local')

    // 连接建立 → 防抖窗口后补发一次（避开 connect 内 GET_VERSION 的分片交错）。
    client.connected = true
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    autoSync.onConnected()
    jest.advanceTimersByTime(500)
    await flush()
    jest.useRealTimers()

    expect(client.sendCmd.mock.calls).toEqual([[CMD.SET_BRIGHTNESS, [56]]])
    off()
  })

  test('重连补发顺序：整机开关先于整机亮度（1 字节命令优先，配置最后）', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ pin: 0 })] })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(false)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    dragBar(page, 30, 42) // 30 → 56，未连接 → 仅落盘 + pending
    page.onTogglePower() // 未连接 → 仅落盘 + pending

    client.connected = true
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    autoSync.onConnected()
    jest.advanceTimersByTime(500)
    await flush()
    jest.useRealTimers()

    expect(client.sendCmd.mock.calls).toEqual([
      [CMD.SET_POWER, [0]],
      [CMD.SET_BRIGHTNESS, [56]],
    ])
  })

  test('引脚卡片点击 → navigateTo 引脚配置详情页（带 pin）', () => {
    const page = loadPage(HOME, app)
    page.onTapPin({ currentTarget: { dataset: { pin: 2 } } })
    expect(wx.navigateTo).toHaveBeenCalledWith({ url: '/pages/pin-detail/pin-detail?pin=2' })
  })

  test('未配置引脚卡片点击同样进入配置详情页（固定 8 引脚，无新增入口）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    // 未配置引脚（如 pin 7）点击 → 直接进配置页。
    page.onTapPin({ currentTarget: { dataset: { pin: 7 } } })
    expect(wx.navigateTo).toHaveBeenCalledWith({ url: '/pages/pin-detail/pin-detail?pin=7' })
    // 不再有"新增引脚"选择器入口。
    expect(page.onAddPin).toBeUndefined()
  })

  test('引脚卡片带出 power/img（#27 接入）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, {
      pins: [{ pin: 0, configured: true, name: 'P', power: true, img: 'x.png', groups: [{}] }],
    })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins[0].power).toBe(true)
    expect(page.data.pins[0].img).toBe('x.png')
  })

  // ---- 长按引脚卡改名/换图 ------------------------------------------------------

  test('长按引脚卡：弹窗回填该引脚的自定义名与图（不是兜底的"引脚 N"）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, {
      pins: [
        { pin: 0, configured: true, name: '客厅灯带', img: 'a.png', groups: [{}] },
        { pin: 1, configured: true, groups: [{}] }, // 没自定义名：应回填空串
      ],
    })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    page.onPinLongPress({ currentTarget: { dataset: { pin: 0 } } })
    expect(page.data.editing).toBe(true)
    expect(page.data.editTarget).toBe('pin')
    expect(page.data.editPin).toBe(0)
    expect(page.data.draftName).toBe('客厅灯带')
    expect(page.data.draftImg).toBe('a.png')

    // 默认名不进草稿：否则一保存就把"引脚 2"固化成自定义名。
    page.onEditCancel()
    page.onPinLongPress({ currentTarget: { dataset: { pin: 1 } } })
    expect(page.data.draftName).toBe('')
  })

  test('引脚改名/换图 → 落盘到该引脚配置，且不产生空口下发', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ img: '' })] })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.onPinLongPress({ currentTarget: { dataset: { pin: 0 } } })
    page.onDraftNameInput({ detail: { value: '书桌灯' } })
    page.setData({ draftImg: 'new.png' })
    page.onEditSave()

    expect(page.data.editing).toBe(false)
    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(saved.name).toBe('书桌灯')
    expect(saved.img).toBe('new.png')
    // 灯组原样保留（改名不该动灯效）。
    expect(saved.groups).toHaveLength(1)
    // 首页卡片立即反映。
    expect(page.data.pins[0].name).toBe('书桌灯')
    expect(page.data.pins[0].img).toBe('new.png')
    // 名称/图片不参与协议编码 → 不发配置帧。
    await flush()
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('未配置引脚长按改名 → 建条目但不算"已配置"（不改固件语义）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins[3].configured).toBe(false)

    page.onPinLongPress({ currentTarget: { dataset: { pin: 3 } } })
    page.onDraftNameInput({ detail: { value: '窗边' } })
    page.onEditSave()

    const saved = getDeviceConfig(dev.id).pins.find((p) => p.pin === 3)
    expect(saved.name).toBe('窗边')
    expect(saved.configured).toBeFalsy()
    // 首页仍然显示它（不再是虚线空卡，但仍标"未配置"）。
    expect(page.data.pins[3].name).toBe('窗边')
    expect(page.data.pins[3].configured).toBe(false)
    expect(page.data.pins[3].empty).toBe(false)
  })

  test('未配置引脚长按后什么都不填 → 不落盘（不凭空造条目）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    page.onPinLongPress({ currentTarget: { dataset: { pin: 5 } } })
    page.onEditSave()
    expect(getDeviceConfig(dev.id)).toBe(null)
  })

  test('设备关机时长按引脚卡不弹窗（与点击同一道闸，ADR-0032）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin()] })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    page.setData({ power: false })

    page.onPinLongPress({ currentTarget: { dataset: { pin: 0 } } })
    expect(page.data.editing).toBe(false)
  })

  test('长按舞台仍改设备名/图（引脚编辑不影响原路径）', () => {
    const dev = saveDevice({ name: 'BTLight_A1B2', deviceId: 'dev-1' })
    // 设备图只在更新分支写（saveDevice 新建时只接 name/deviceId），这里补一次。
    saveDevice({ id: dev.id, name: 'BTLight_A1B2', img: 'dev.png' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    // 舞台长按先出选择器（ADR-0038 新增预设入口），选第 0 项才是编辑名称/图片。
    let items = null
    global.wx.showActionSheet = jest.fn((opts) => {
      items = opts.itemList
      if (opts.success) opts.success({ tapIndex: 0 })
    })
    page.onHeroLongPress()
    expect(items).toEqual(['编辑名称与图片', '存为整机预设', '应用整机预设'])
    expect(page.data.editTarget).toBe('device')
    expect(page.data.draftName).toBe('BTLight_A1B2')
    expect(page.data.draftImg).toBe('dev.png')

    page.onDraftNameInput({ detail: { value: '客厅主灯' } })
    page.onEditSave()
    expect(listDevices()[0].name).toBe('客厅主灯')
    // 设备改名不该动引脚配置。
    expect(getDeviceConfig(dev.id)).toBe(null)
  })

  // ---- 整机预设的可见入口（ADR-0038） ----------------------------------------
  //
  // 整机预设原先只挂在舞台长按里，等于藏起来——用户找不到。现在「引脚」标题行
  // 右侧有一个常驻「预设」钮（与引脚页顶部那个同位），长按仍保留作老路径。

  test('「预设」钮：有设备与配置时给出存为 / 应用两项', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ power: true })] })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    let items = null
    global.wx.showActionSheet = jest.fn((opts) => {
      items = opts.itemList
      if (opts.success) opts.success({ tapIndex: 1 })
    })
    page.onOpenDevicePresetMenu()
    expect(items).toEqual(['存为整机预设', '应用整机预设'])
    // 选「应用」应打开面板的应用模式。
    expect(page.data.presetOpen).toBe(true)
    expect(page.data.presetMode).toBe('apply')
  })

  test('「预设」钮：没有可存配置时只给「应用」（不给空入口）', () => {
    const dev = saveDevice({ name: '空设备', deviceId: 'dev-2' })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    let items = null
    global.wx.showActionSheet = jest.fn((opts) => {
      items = opts.itemList
    })
    page.onOpenDevicePresetMenu()
    expect(items).toEqual(['应用整机预设'])
    expect(page.data.presetOpen).toBe(false)
  })

  test('打开预设面板时收起底部 Dock（遮罩盖不住 page 外的节点）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ power: true })] })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()

    // 自定义 tabBar 在 page 之外，页面遮罩盖不住它 → 必须由它自己收起。
    const patches = []
    page.getTabBar = () => ({
      setData: (p) => patches.push(p),
    })

    global.wx.showActionSheet = jest.fn((opts) => {
      if (opts.success) opts.success({ tapIndex: 1 })
    })
    page.onOpenDevicePresetMenu()
    expect(page.data.presetOpen).toBe(true)
    expect(patches.pop()).toEqual({ hidden: true })

    page.onClosePreset()
    expect(page.data.presetOpen).toBe(false)
    expect(patches.pop()).toEqual({ hidden: false })
  })

  test('「预设」钮：没有当前设备时提示且不弹选择器', () => {
    app.globalData.currentDeviceId = null
    const page = loadPage(HOME, app)
    page.onShow()

    const sheet = jest.fn()
    global.wx.showActionSheet = sheet
    page.onOpenDevicePresetMenu()
    expect(sheet).not.toHaveBeenCalled()
    expect(global.wx.showToast.mock.calls.pop()[0].title).toMatch(/先连接/)
  })

  // ---- 引脚卡片灯带开关（ADR-0028） ------------------------------------------

  test('开关关闭 → 落盘 + 立即下发（不等防抖）blob 该引脚无灯组（真灭），打开恢复', async () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ power: true })] })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(true)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins[0].power).toBe(true)

    page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: false } })
    // 卡片开关即时反映；Storage 落盘 false，且灯组配置完整保留（真相源不丢配置）。
    expect(page.data.pins[0].power).toBe(false)
    const savedOff = getDeviceConfig(dev.id).pins.find((p) => p.pin === 0)
    expect(savedOff.power).toBe(false)
    expect(savedOff.groups).toHaveLength(1)

    // 离散动作跳过 500ms 防抖（ADR-0029）：不推进任何定时器，微任务走完就已下发。
    await flush()
    expect(client.sendCmd.mock.calls.map((c) => c[0])).toEqual([CMD.WRITE_CONFIG, CMD.APPLY])
    expect(decodeConfigBlob(Uint8Array.from(client.sendCmd.mock.calls[0][1])).pins).toEqual([])

    // 打开：同一份 Storage 配置立即恢复下发，灯组回来。
    client.sendCmd.mockClear()
    page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: true } })
    expect(page.data.pins[0].power).toBe(true)
    expect(getDeviceConfig(dev.id).pins.find((p) => p.pin === 0).power).toBe(true)
    await flush()
    const onPin = decodeConfigBlob(Uint8Array.from(client.sendCmd.mock.calls[0][1])).pins.find((p) => p.pin === 0)
    expect(onPin.groups[0].ledEnd).toBe(9)
  })

  test('未连接：开关落盘 + 状态 local（不写空口），不崩', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin({ power: true })] })
    app.globalData.currentDeviceId = dev.id
    const client = fakeClient(false)
    setCurrentBleClient(client)

    const page = loadPage(HOME, app)
    page.onShow()
    page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: false } })
    expect(getDeviceConfig(dev.id).pins.find((p) => p.pin === 0).power).toBe(false)
    expect(client.sendCmd).not.toHaveBeenCalled()
  })

  test('老配置无 power 字段 → 卡片开关默认开（配好就亮）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin()] })
    app.globalData.currentDeviceId = dev.id
    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.pins[0].power).toBe(true)
  })

  test('无当前设备 / 未配置引脚：开关回调安全返回（不落盘、不抛错）', () => {
    const page = loadPage(HOME, app)
    page.onShow() // 无当前设备
    expect(() =>
      page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: false } })
    ).not.toThrow()

    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    saveDeviceConfig(dev.id, { version: 1, pins: [samplePin()] })
    app.globalData.currentDeviceId = dev.id
    const page2 = loadPage(HOME, app)
    page2.onShow()
    // pin 3 无配置条目（WXML 不渲染其开关）：忽略，不动已配置的 pin 0。
    page2.onPinPowerChange({ currentTarget: { dataset: { pin: 3 } }, detail: { value: false } })
    expect(getDeviceConfig(dev.id).pins.map((p) => p.pin)).toEqual([0])
  })

  test('存量配置非法：开关不落盘、Toast 提示并回弹（不写成半截配置）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    const bad = samplePin({ power: true })
    bad.groups[0].steps[0].duration = 0 // 越界：validateConfig 拒绝
    saveDeviceConfig(dev.id, { version: 1, pins: [bad] })
    app.globalData.currentDeviceId = dev.id

    const page = loadPage(HOME, app)
    page.onShow()
    page.onPinPowerChange({ currentTarget: { dataset: { pin: 0 } }, detail: { value: false } })
    expect(getDeviceConfig(dev.id).pins[0].power).toBe(true) // 未落盘
    expect(page.data.pins[0].power).toBe(true) // 开关回弹到真实状态
    const arg = wx.showToast.mock.calls[wx.showToast.mock.calls.length - 1][0]
    expect(arg.icon).toBe('none')
    expect(arg.title).toMatch(/无效/)
  })

  // ---- 亮度不再写历史（竖条替代 sparkline） -------------------------------------

  test('亮度手势不写 brightness_hist Storage 键（sparkline 已下线）', () => {
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    setCurrentBleClient(fakeClient(true))

    const page = loadPage(HOME, app)
    page.onShow()
    dragBar(page, 200, 100)
    expect(wx.getStorageSync(`brightness_hist_${dev.id}`)).toBe('')
  })

  // ---- 固件版本（ADR-0034） ----------------------------------------------------

  test('STATUS_NOTIFY version → 固件版本落库 + 页面展示（连接即上报）', async () => {
    setupBle(wx)
    const dev = saveDevice({ name: 'A', deviceId: 'dev-1' })
    app.globalData.currentDeviceId = dev.id
    // 真实 client：页面的 onStatus 订阅必须能收到 notify（fakeClient 是空桩）。
    const client = createBleClient()
    setCurrentBleClient(client)
    await client.connect('dev-1')

    const page = loadPage(HOME, app)
    page.onShow()
    expect(page.data.firmwareVersion).toBe('')

    // [协议主, 协议次, 固件主, 固件次] —— 与 codegen 的 1.2 匹配。
    notify(wx, statusFrame(NOTIFY.VERSION, 0, 0, [1, 2, 0, 4]))
    expect(page.data.firmwareVersion).toBe('0.4')
    // 落设备记录：App 重开/未连接时仍能显示上次已知值。
    resetDeviceStore()
    expect(getDeviceFirmwareVersion(dev.id)).toBe('0.4')

    // 重进页面（未连接）→ 从 Storage 读回并展示。
    await client.disconnect()
    const page2 = loadPage(HOME, app)
    page2.onShow()
    expect(page2.data.firmwareVersion).toBe('0.4')
  })

  test('无当前设备：亮度手势不写 Storage（不凭空造键）', () => {
    setCurrentBleClient(fakeClient(true))
    app.globalData.currentDeviceId = null
    const page = loadPage(HOME, app)
    page.onShow()
    dragBar(page, 88, 50)
    expect(wx.getStorageSync('brightness_hist_')).toBe('')
  })
})