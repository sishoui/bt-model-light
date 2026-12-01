// 首页 = 设备 Tab 默认页（ADR-0027 / #25）。
// 结构：整幅设备图（不套卡片：图片铺满屏宽，名称/状态压在图顶，亮度竖条与整机开关
// 压在图底两角）+ 引脚卡片列表（固定 8 个，硬件引脚不可增删；未配置引脚
// 显示占位，点击进入配置）。引脚卡片点击进入引脚配置详情页。
//
// 整机开关/亮度（ADR-0031 / ADR-0032）：两者都是设备级状态（存设备记录、由
// autoSync 断连补发），各下发一条 1 字节命令——开关 = SET_POWER（关 = 设备输出
// 全黑，**各引脚状态不变**；关机时引脚卡片置灰不可操作），亮度 = SET_BRIGHTNESS
// （固件输出级统一缩放，滑动中实时下发、松手落盘）。
//
// 亮度控件是竖条（Apple 音量条形态，不是滑块）：默认缩成方块，点一下展开成长条，
// 展开态上下滑动调亮度，点其他位置收回。

const { getCurrentBleClient } = require('../../utils/bleClient')
const {
  listDevices,
  getDeviceConfig,
  saveDevice,
  saveDeviceConfig,
  getDevicePower,
  saveDevicePower,
  getDeviceBrightness,
  saveDeviceBrightness,
  getDeviceFirmwareVersion,
  saveDeviceFirmwareVersion,
  BRIGHTNESS_DEFAULT,
  POWER_DEFAULT,
} = require('../../utils/deviceStore')
const { friendlyMessage, logError } = require('../../utils/errorHandler')
const { validateConfig, extractPreset, applyPreset, validatePresetPayload, describeClamped, CONFIG_VERSION } = require('../../utils/configCodec')
const presetStore = require('../../utils/presetStore')
const autoSync = require('../../utils/autoSync')
const cloudSync = require('../../utils/cloudSync')
const GEN = require('../../utils/protocol_gen')

// 亮度竖条（Apple 音量条的形态）：默认是左下角一个小方块，点一下展开成竖长条，
// 展开态可直接上下滑动调节，点其他任意位置收回。
//
// 展开长度只用于把手指位移换算成亮度（量程跟看到的条长一致，才跟手）；
// 视觉尺寸本身在 home.wxss 里（.hero__bar / .hero__bar--open），改样式不用动 JS。
const BAR_EXPANDED_HEIGHT = 420

// 展开态几何（rpx）：与 home.wxss 的 .hero__bar--open 一致，FLIP 首帧要用它算缩放比。
// 只在这里写一处，样式改动时记得同步（尺寸本身就是设计值，不是可推导量）。
const BAR_OPEN_W = 76
const BAR_OPEN_H = 420
const BAR_CLOSED_SIZE = 96
// 形态切换动画时长（ms）：与 home.wxss 里 .hero__bar--anim 的 transition 对齐。
// 比普通过渡长一点：这是"整条长出来/缩回去"的主视觉动作。
const BAR_ANIM_MS = 340

// 「点击」的位移容差：按下到抬起的总位移在这个范围内才算点击。
// 不用 bindtap——节点同时绑了 catchtouchstart/move/end，catch 会打断事件链，
// 框架不保证再合成 tap（这正是"点方块没反应"的原因），所以自己按位移判定。
const TAP_SLOP_RPX = 12

// 拖动灵敏度：手指相对「填充区高度」的位移直接映射到 0-255，与条本身长度一致，
// 所以手指跟手（不需要额外缩放系数）。
function _toPercent(value) {
  return Math.round((_clamp255(value) / 255) * 100)
}

// 拖动用的饱和钳制：越界取边界值。
// 不用 deviceStore.clampBrightness——它把越界值当"损坏数据"回退到默认 255，
// 放在手势里会让拖到头的那一帧突然弹亮。
function _clamp255(value) {
  const n = Math.round(Number(value))
  if (!isFinite(n)) return BRIGHTNESS_DEFAULT
  return Math.max(0, Math.min(255, n))
}

// 取触点：touches 有值取第一个（按下/拖动中），否则取 changedTouches（抬起）。
function _touchOf(e) {
  const t = (e && e.touches && e.touches[0]) || (e && e.changedTouches && e.changedTouches[0])
  return t || null
}

// 进入展开态时给一次轻触感（部分机型/开发者工具不支持，静默忽略）。
function _vibrate(wxApi) {
  if (!wxApi || typeof wxApi.vibrateShort !== 'function') return
  try {
    wxApi.vibrateShort({ type: 'light', fail: () => {} })
  } catch (e) {
    // 旧基础库不支持 type 参数：忽略，不影响交互。
  }
}

Page({
  data: {
    // 协议版本（版本不兼容提示用，ADR-0009 / ADR-0011）
    protocolVersion: GEN.PROTOCOL_VERSION.string,
    // 模拟模式标志（onShow 刷新，用于显示提示）。
    simMode: false,
    // 设备卡片
    deviceName: '', // 左上标题；空串显示"未连接设备"
    connected: false, // BLE 连接状态
    // 设备固件版本（ADR-0034）：连接时固件主动上报，落设备记录；
    // 空串表示未知（老固件/未连接过）。
    firmwareVersion: '',
    // 整体开关 = 设备级总开关（ADR-0032）：落盘在设备记录，下发走 SET_POWER。
    // 关 = 设备输出全黑；各引脚自己的开关状态不受影响，开机后按原状态恢复。
    power: POWER_DEFAULT,
    // 整体亮度 0-255（ADR-0031）：落盘在设备记录，下发走 SET_BRIGHTNESS。
    // 255 = 不缩放，与固件默认一致——没设置过的设备显示的就是真实状态。
    brightness: BRIGHTNESS_DEFAULT,
    // 竖条填充比例（0-100，0 在下、100 在上）。收起/展开两个状态共用，
    // 所以方块缩着时也能看出亮度比例。
    brightnessPercent: 100,
    // 竖条展开态：点方块展开，点其他位置收回（展开时才能滑动调节）。
    brightnessExpanded: false,
    // 竖条形态切换动画：barAnim 期间元素脱离文档流（fixed），几何由 barGeom 内联驱动，
    // 四个属性真实插值（不用 scale，避免圆角/刻度被拉变形）。
    barAnim: false,
    barGeom: '',
    img: '', // 设备图片（空串显示"暂无图片"占位）
    // 引脚卡片列表（固定 8 个硬件引脚，不可增删；未配置引脚为占位卡）。
    pins: [],
    // 长按编辑弹窗：舞台长按改设备名/图，引脚卡长按改该引脚名/图。
    // 两者字段一致，共用一套弹窗与草稿（draftName/draftImg），editTarget 只切标题文案。
    editing: false, // 弹窗是否显示
    editTarget: 'device', // 'device' | 'pin'
    editPin: 0, // editTarget === 'pin' 时的引脚号
    draftName: '', // 弹窗内编辑的名称草稿
    draftImg: '', // 弹窗内编辑的图片路径草稿
    // 预设面板（ADR-0038）：整机级入口在舞台长按菜单里。
    presetOpen: false,
    presetMode: 'apply',
    presetTitle: '',
    presetHint: '',
    // 存模式给面板的实时预览载荷（应用模式为 null）。
    presetDraft: null,
    // 新手引导：首次打开空态时展示一次（Storage 记录关闭）
    showAddGuide: false,
    // 沉浸式导航（navigationStyle: custom）：舞台图铺到屏幕最上，原生导航栏不占位。
    // 顶部标题因此要自己避让右上角胶囊，几何在 onLoad 量一次。
    // headTop / headRight 是内联到 `.hero__title` 的 px 值（0 = 还没量到，仅首帧前存在）。
    headTop: 0,
    headRight: 0,
    // 模拟提示条不能与胶囊按钮同一行（整条胶囊会被压住），它挂在胶囊下沿之下：
    // 这是同一份几何的下沿值，只有提示条用。
    bannerTop: 0,
  },

  onLoad() {
    this._measureNavSafeArea()
  },

  // 量沉浸式下顶部要避让的几何。
  //
  // 三处用途不同，所以量三个值（都用胶囊而不是「状态栏高度」推算：胶囊在状态栏内
  // 偏下，各机型状态栏高度又不一，只有胶囊的实测矩形是可靠的）：
  //   headTop    名称那一行与胶囊齐平 → 取胶囊的 top
  //   headRight  名称右侧让出胶囊宽度 → 屏宽 − 胶囊左沿 + 8px
  //   bannerTop  模拟提示条挂在胶囊之下 → 取胶囊的 bottom + 8px
  // 取不到胶囊信息（老基础库/测试）时退回 状态栏 + 4 / 右 16px / 状态栏 + 44。
  _measureNavSafeArea() {
    let win = {}
    try {
      win = (wx.getWindowInfo && wx.getWindowInfo()) || (wx.getSystemInfoSync && wx.getSystemInfoSync()) || {}
    } catch (e) {
      win = {}
    }
    const statusBar = win.statusBarHeight || 20
    const winWidth = win.windowWidth || win.screenWidth || 375
    let menu = null
    try {
      menu = wx.getMenuButtonBoundingClientRect && wx.getMenuButtonBoundingClientRect()
    } catch (e) {
      menu = null
    }
    const hasMenu = !!(menu && menu.height)
    this.setData({
      headTop: Math.round(hasMenu ? menu.top : statusBar + 4),
      headRight: Math.round(hasMenu ? winWidth - menu.left + 8 : 16),
      bannerTop: Math.round(hasMenu ? menu.bottom + 8 : statusBar + 44),
    })
  },

  onShow() {
    const app = getApp()
    this.setData({ simMode: !!(app && app.globalData && app.globalData.simMode) })
    this._syncTabBar()
    this._refresh()
    this._subscribeBle()
    // 自动重连：若有已保存的当前设备且未连接，尝试重连（静默，不弹 loading）。
    this._autoReconnect()
  },

  // 自定义 tabBar（悬浮 Dock）的选中态由页面同步；测试环境无 getTabBar。
  _syncTabBar() {
    if (typeof this.getTabBar !== 'function') return
    const tabBar = this.getTabBar()
    if (tabBar && typeof tabBar.setData === 'function') tabBar.setData({ selected: 0 })
  },

  // 弹层打开/关闭时收起/放下 Dock。
  // Dock 在 page 之外，页面里的固定遮罩（含预设面板的 .preset-mask）盖不住它，
  // 面板升起来时它仍浮在底部，像"预设按钮和 tab 重合"。只能通过它自己的 data 控制。
  _setDockHidden(hidden) {
    if (typeof this.getTabBar !== 'function') return
    const tabBar = this.getTabBar()
    if (tabBar && typeof tabBar.setData === 'function') tabBar.setData({ hidden: !!hidden })
  },

  // 预设面板的显隐统一走这里：面板开着时 Dock 必须收起来。
  _setPresetOpen(patch) {
    this.setData(patch)
    this._setDockHidden(!!patch.presetOpen)
  },

  onHide() {
    this._unsubscribeBle()
    // 离开页面时立刻收尾（不播形态动画：页面已不可见，动画只会拖住切页）。
    this._clearBarTimers()
    this.setData({ brightnessExpanded: false, barAnim: false, barGeom: '' })
  },

  onUnload() {
    this._unsubscribeBle()
    this._clearBarTimers()
  },

  _subscribeBle() {
    this._unsubscribeBle()
    const client = getCurrentBleClient()
    if (!client) return
    // STATUS_NOTIFY 事件：错误 Toast（文案映射 + 本地日志 errorHandler，ADR-0026）；
    // 版本不兼容 → Modal 提示升级（ADR-0009）。
    this._offStatus = client.onStatus((evt) => {
      if (evt.type === 'error') {
        logError(evt.code, '设备回传错误')
        wx.showToast({ title: friendlyMessage(evt.code), icon: 'none' })
      } else if (evt.type === 'version') {
        // 固件版本落库（ADR-0034）：连接即上报，之后 GET_VERSION 再补一次。
        // 同一值不重复写 Storage。
        const currentId = this._currentDeviceId()
        if (currentId) saveDeviceFirmwareVersion(currentId, evt.firmware)
        if (this.data.firmwareVersion !== evt.firmware) {
          this.setData({ firmwareVersion: evt.firmware })
        }
        if (!evt.compatible) {
          logError({ errMsg: `版本不兼容 固件${evt.protocol}/需要${this.data.protocolVersion}` }, '版本不兼容')
          wx.showModal({
            title: '版本不兼容',
            content: `固件协议 ${evt.protocol}，小程序需要 ${this.data.protocolVersion}。请升级小程序或固件。`,
            showCancel: false,
          })
        }
      }
    })
    // 连接/断开 → 刷新状态。
    this._offState = client.onConnectionStateChange(() => this._refresh())
  },

  _unsubscribeBle() {
    if (this._offStatus) this._offStatus()
    if (this._offState) this._offState()
    this._offStatus = null
    this._offState = null
  },

  // 自动重连：onShow 时若有当前设备且未连接，静默尝试重连。
  // 失败不弹 Toast（避免每次 onShow 骚扰），仅记录日志；下次 onShow 或
  // 用户手动点设备列表仍可重试。sim 模式下跳过（模拟 client 无真机）。
  _autoReconnect() {
    const app = getApp()
    if (app && app.globalData && app.globalData.simMode) return
    const client = getCurrentBleClient()
    if (!client || client.connected) return
    const currentId = (app && app.globalData && app.globalData.currentDeviceId) || null
    if (!currentId) return
    const dev = listDevices().find((d) => d.id === currentId)
    if (!dev || !dev.deviceId) return
    // 防抖：同一设备 5s 内不重复自动重连（onShow 频繁触发时）。
    const now = Date.now()
    if (this._lastAutoReconnect && now - this._lastAutoReconnect < 5000) return
    this._lastAutoReconnect = now
    client.connect(dev.deviceId).catch((err) => {
      logError(err, '自动重连')
    })
  },

  // 从 deviceStore + bleClient 重建页面状态（切设备返回时 onShow 会重跑）。
  _refresh() {
    const app = getApp()
    const currentId = (app && app.globalData && app.globalData.currentDeviceId) || null
    const client = getCurrentBleClient()
    const connected = !!(client && client.connected)

    let deviceName = ''
    let img = ''
    let pins = []
    let power = POWER_DEFAULT
    let brightness = this.data.brightness
    let firmwareVersion = ''
    if (currentId) {
      const dev = listDevices().find((d) => d.id === currentId)
      deviceName = dev ? dev.name : ''
      img = (dev && dev.img) || ''
      // 固件版本：设备记录上的上次已知值（ADR-0034）。
      firmwareVersion = getDeviceFirmwareVersion(currentId)
      // 整机开关/亮度：设备记录上的值（缺省 开 / 255）。
      // 亮度拖动中不覆盖，避免回弹（见 onBrightnessDrag）。
      power = getDevicePower(currentId)
      if (!this._dragOrigin) brightness = getDeviceBrightness(currentId)
      // 固定 8 个引脚：硬件引脚不可增删，未配置的显示占位卡（点击进入配置）。
      // configured 仍只表示"配了灯组"；只改过名称/图片的引脚条目也要读出来，
      // 否则长按改完名就从首页消失了。
      const cfg = getDeviceConfig(currentId)
      const cfgPins = (cfg && Array.isArray(cfg.pins) ? cfg.pins : []).filter((p) => p && p.pin >= 0)
      const pinCount = GEN.LIMITS.pinCount
      for (let i = 0; i < pinCount; i++) {
        const p = cfgPins.find((e) => e.pin === i)
        const configured = !!(p && p.configured)
        const customName = (p && p.name) || ''
        const img = (p && p.img) || ''
        pins.push({
          pin: i,
          configured,
          name: customName || `引脚 ${i + 1}`,
          // 草稿回填用：空串表示还是默认名（编辑框留空显示占位符）。
          customName,
          // 灯带开关：只有显式 power === false 才算关（老配置无该字段 → 开，ADR-0028）。
          power: !(p && p.power === false),
          img,
          // 有名称或图的引脚即使没配灯组也不再是"空白占位"（虚线卡配图很怪）。
          empty: !configured && !customName && !img,
          info: configured ? `${p.groups.length} 个灯组` : '未配置',
        })
      }
    }
    this.setData({
      deviceName,
      img,
      connected,
      pins,
      power,
      brightness,
      brightnessPercent: _toPercent(brightness),
      firmwareVersion,
    })
    // 新手引导：首次打开空态时展示（只看设备数为空的场景，避免打扰已有设备的用户）
    if (!currentId && pins.length === 0) {
      const seen = wx.getStorageSync('bt_add_guide_seen')
      if (!seen) this.setData({ showAddGuide: true })
    } else if (this.data.showAddGuide) {
      this.setData({ showAddGuide: false })
    }
  },

  // 左上设备名称 → 设备列表页（新增/切换）。
  onTapDeviceName() {
    wx.navigateTo({ url: '/pages/device-list/device-list' })
  },

  // 空态「添加设备」按钮：直达设备列表页扫描
  onTapAddDevice() {
    wx.navigateTo({ url: '/pages/device-list/device-list' })
  },

  // 新手引导关闭：本地记录，不再重复展示
  onAddGuideClose() {
    wx.setStorageSync('bt_add_guide_seen', '1')
    this.setData({ showAddGuide: false })
  },

  // 引脚卡片 → 引脚配置详情页（#27 / T7）。未配置引脚同样进入（首次配置）。
  // 设备关机时引脚区整体不可操作（ADR-0032）：卡片置灰且点了没反应。
  onTapPin(e) {
    if (!this.data.power) return
    const pin = e.currentTarget.dataset.pin
    wx.navigateTo({ url: `/pages/pin-detail/pin-detail?pin=${pin}` })
  },

  // 引脚卡片灯带开关（ADR-0028）：写 pin.power 落盘 Storage 后经 autoSync 下发。
  // 关 = 编码时该引脚不下发灯组（group_count=0）→ 固件清空该灯带；开 = 恢复原灯组配置。
  // 与引脚配置详情页顶部开关同一字段，两边状态经 Storage 共享。
  // 设备关机时开关被 disabled（ADR-0032），这里的兜底保证即使被触发也不改状态。
  onPinPowerChange(e) {
    if (!this.data.power) return
    const pin = Number(e.currentTarget.dataset.pin)
    const power = !!(e.detail && e.detail.value)
    const app = getApp()
    const currentId = (app && app.globalData && app.globalData.currentDeviceId) || null
    if (!currentId) return
    const base = getDeviceConfig(currentId)
    const pins = base && Array.isArray(base.pins) ? base.pins.slice() : []
    const idx = pins.findIndex((p) => p && p.pin === pin)
    if (idx < 0) return // 未配置引脚没有开关（WXML 已用 configured 过滤），兜底忽略
    pins[idx] = Object.assign({}, pins[idx], { power })
    const config = { version: (base && base.version) || CONFIG_VERSION, pins }

    // 与 pin-detail._markDirty 同口径：校验不过就不落盘（下发链路同样会编码失败）。
    const verr = validateConfig(config)
    if (verr) {
      wx.showToast({ title: '引脚配置无效，请进入配置页检查', icon: 'none' })
      this._refresh() // 开关回弹到 Storage 的真实状态
      return
    }
    saveDeviceConfig(currentId, config)
    // 开关是离散动作：跳过 autoSync 的 500ms 防抖，立即下发（ADR-0029）。
    autoSync.schedule(currentId, config, { immediate: true })
    this._refresh()
  },

  // ---- 亮度竖条（ADR-0031）：点方块展开 → 上下滑动 → 点别处收回 ----------------
  // 三态而非两态：收起（方块）/ 展开（竖长条）/ 在展开态里拖动。
  //   - 收起时**不能**滑动：方块是入口，滑动属于页面滚动。
  //   - 展开后滑动调亮度：0-255 直接映射填充区高度，手指跟手。
  //   - 点其他任意位置收起（遮罩接管），收起时亮度比例继续显示。
  // 之所以不再用长按：长按靠定时器才可靠（原生 longpress 被抖动取消），
  // 而「点一下展开」本身就是更直白的入口——点比按好发现，也不与页面滚动冲突。

  // 竖条上的按下：收起态记起点（用来判定这是点击还是滑动），展开态直接进入拖动态。
  onBrightnessTouchStart(e) {
    const touch = _touchOf(e)
    if (!touch) return
    // 展开时按下的位移换算成亮度；收起时只需要起点，用来判断"算不算点击"。
    this._dragOrigin = {
      y: touch.clientY,
      startY: touch.clientY,
      value: this.data.brightness,
    }
  },

  onBrightnessDrag(e) {
    const touch = _touchOf(e)
    if (!touch || !this._dragOrigin) return
    // 收起态不调光：方块只是入口，滑动留给页面滚动。
    if (!this.data.brightnessExpanded) return
    // 向上为增：手指上移 → clientY 减小 → 亮度涨。
    // 量程 = 竖条长度，滑过整条 = 走完 0-255。
    const delta = (this._dragOrigin.y - touch.clientY) / BAR_EXPANDED_HEIGHT
    const next = _clamp255(this._dragOrigin.value + delta * 255)
    if (next === this.data.brightness) return
    this.setData({ brightness: next, brightnessPercent: _toPercent(next) })
    this._brightnessDirty = true
    this._sendBrightness(next) // 拖动中实时下发、不落盘
  },

  // 抬手：统一在这里判定「这次是点击还是滑动」。
  // 收起态 + 位移在容差内 = 点了方块 → 展开；展开态 = 收尾落盘。
  onBrightnessTouchEnd(e) {
    const origin = this._dragOrigin
    this._dragOrigin = null
    if (!origin) return
    const touch = _touchOf(e)
    const moved = touch ? Math.abs(touch.clientY - origin.startY) : 0

    if (!this.data.brightnessExpanded) {
      // 轻点（没怎么移动）→ 展开。移动超过容差视为滑屏，不响应。
      if (moved <= TAP_SLOP_RPX) this._expandBrightnessBar()
      return
    }

    if (this._brightnessDirty) {
      this._brightnessDirty = false
      this._sendBrightness(this.data.brightness, { persist: true })
    }
  },

  // 展开成竖条（点击方块时调用；幂等）。
  _expandBrightnessBar() {
    if (this.data.brightnessExpanded) return
    this._animateBar(true)
    _vibrate(wx)
  },

  // 收起成方块（点遮罩时调用）。
  _collapseBrightnessBar() {
    if (!this.data.brightnessExpanded) return
    this._animateBar(false)
  },

  // 形态切换动画：方块（槽位）↔ 屏幕中央竖长条。
  //
  // 为什么不用 width/height 过渡 + position 切换：position 从 relative 变 fixed
  // 不可插值，会先"瞬移"到屏幕中间再变大。也不走 transform scale：
  // 非等比缩放会把圆角和内部刻度拉变形。
  //
  // 做法是把两端的几何都换算成 px，在 **fixed 状态下**让 left/top/width/height
  // 真实插值：
  //   展开：先以 fixed 落在槽位（与当前渲染位置重合，看不出跳）→ 下一帧换成屏幕中央
  //         的目标几何，四个属性一起动。
  //   收起：先以 fixed 钉在屏幕中央的当前几何 → 下一帧换成槽位几何。
  // 动画结束后撤掉内联几何、章节回文档流——终点与流式布局的渲染位置一致，不跳。
  _animateBar(toOpen) {
    this._clearBarTimers()
    const canQuery = typeof wx !== 'undefined' && typeof wx.createSelectorQuery === 'function'
    const win = (typeof wx !== 'undefined' && wx.getSystemInfoSync && wx.getSystemInfoSync()) || {}
    if (!canQuery || !win.windowWidth || !win.windowHeight) {
      // 量不到（测试环境 / 无 layout）：直接切状态，不阻塞交互。
      this.setData({ brightnessExpanded: toOpen, barAnim: false, barGeom: '' })
      return
    }
    wx.createSelectorQuery()
      .select('.hero__bar-slot')
      .boundingClientRect()
      .exec((res) => {
        const rect = res && res[0]
        if (!rect || !rect.width || !rect.height) {
          this.setData({ brightnessExpanded: toOpen, barAnim: false, barGeom: '' })
          return
        }
        // 槽位边长就是收起态的 96rpx，用它反推 rpx→px 的比例。
        const rpxToPx = BAR_CLOSED_SIZE / rect.width
        const openW = BAR_OPEN_W / rpxToPx
        const openH = BAR_OPEN_H / rpxToPx
        // 两端的 fixed 几何（left/top 是元素左上角的视口坐标）。
        const closedGeom =
          `left: ${rect.left}px; top: ${rect.top}px; width: ${rect.width}px; height: ${rect.height}px;`
        const openGeom =
          `left: ${(win.windowWidth - openW) / 2}px; top: ${(win.windowHeight - openH) / 2}px;` +
          ` width: ${openW}px; height: ${openH}px;`
        // 起点几何：展开从槽位起，收起从屏幕中央起（都等于当前渲染位置）。
        const fromGeom = toOpen ? closedGeom : openGeom
        const toGeom = toOpen ? openGeom : closedGeom

        // 第一帧：切到 fixed 并钉在当前几何，状态标志同步翻转（遮罩/抬层立刻响应）。
        this.setData({ brightnessExpanded: toOpen, barAnim: true, barGeom: fromGeom })
        // 下一帧换成目标几何：四个属性 + 圆角/底色一起插值。
        this._barSettleTimer = setTimeout(() => {
          this._barSettleTimer = null
          this.setData({ barGeom: toGeom })
        }, 16)
        // 播完撤掉内联几何，章节回文档流（终点一致，不跳）。
        this._barReleaseTimer = setTimeout(() => {
          this._barReleaseTimer = null
          this.setData({ barAnim: false, barGeom: '' })
        }, 16 + BAR_ANIM_MS)
      })
  },

  _clearBarTimers() {
    if (this._barSettleTimer) {
      clearTimeout(this._barSettleTimer)
      this._barSettleTimer = null
    }
    if (this._barReleaseTimer) {
      clearTimeout(this._barReleaseTimer)
      this._barReleaseTimer = null
    }
  },

  // 触摸被系统取消（来电、手势冲突等）：只收尾落盘，**不**当作点击去展开。
  onBrightnessTouchCancel() {
    this._dragOrigin = null
    if (this._brightnessDirty) {
      this._brightnessDirty = false
      this._sendBrightness(this.data.brightness, { persist: true })
    }
  },

  // 展开态下点遮罩（页面其他任意位置）→ 收起，并把最终值落盘。
  // 注意：收起不重置亮度，只有真的滑动过才下发（_sent 标记）。
  onBrightnessCollapse() {
    if (!this.data.brightnessExpanded) return
    this._dragOrigin = null
    this._collapseBrightnessBar()
    if (this._brightnessDirty) {
      this._brightnessDirty = false
      this._sendBrightness(this.data.brightness, { persist: true })
    }
  },

  // 控制按钮“开关”：设备级总开关（ADR-0032），**不改各引脚自己的状态**。
  // 按钮文案是"要做的动作"：power=true（设备开着）→ 显示“关机” → 点一下关机。
  onTogglePower() {
    this._applyMasterPower(!this.data.power)
  },

  // 设备级总开关：关 = 下发 SET_POWER 0（固件输出全黑），各引脚的灯带开关与灯组
  // 配置原样保留（开机后按原状态恢复）；开 = 下发 SET_POWER 1。
  // 落盘在设备记录上，与整机亮度一样由 autoSync 补发。
  _applyMasterPower(on) {
    const currentId = this._currentDeviceId()
    if (!currentId) return
    const value = saveDevicePower(currentId, on)
    autoSync.schedulePower(currentId, value)
    this._refresh()
  },

  _currentDeviceId() {
    const app = getApp()
    return (app && app.globalData && app.globalData.currentDeviceId) || null
  },

  // 整机亮度下发；opts.persist 时先落盘（只有松手那次写 Storage）。
  // 无当前设备时只更新界面：没有可落盘/可控的对象（不凭空造设备记录）。
  _sendBrightness(value, opts) {
    const currentId = this._currentDeviceId()
    if (!currentId) return
    if (opts && opts.persist) saveDeviceBrightness(currentId, value)
    autoSync.scheduleBrightness(currentId, value)
  },

  // ---- 长按 → 编辑名称 / 图片 / 整机预设 --------------------------------------
  // 舞台长按改设备名与设备图；引脚卡长按改该引脚名与引脚图。
  // 引脚名称/图片是纯本地展示字段（configCodec 编码时忽略），所以只落 Storage，
  // 不排下发——改名不该产生空口流量。
  //
  // 舞台长按仍保留整机预设的入口（老用户顺手），但**不再是唯一入口**：
  // 只挂在长按里等于藏起来，没人会去长按主视觉。见 onOpenDevicePresetMenu。
  onHeroLongPress() {
    const hasDevice = !!(this._currentDeviceId() && this.data.pins.length)
    const actions = hasDevice ? ['编辑名称与图片', '存为整机预设', '应用整机预设'] : ['编辑名称与图片']
    wx.showActionSheet({
      itemList: actions,
      success: (res) => {
        if (res.tapIndex === 0) this._openDeviceEdit()
        else if (res.tapIndex === 1) this.onOpenDevicePresetSave()
        else if (res.tapIndex === 2) this.onOpenDevicePresetApply()
      },
    })
  },

  // 整机预设的**可见**入口（「引脚」标题行右侧的「预设」钮）。
  // 与引脚页 onOpenPinPresetMenu 同构：存为 / 应用放同一个选择器里，
  // 标题行只放一个钮。没有设备或没有配置时只给「存为」——预设没对象时
  // 应用无从谈起，给个空列表不如不给。
  onOpenDevicePresetMenu() {
    if (!this._currentDeviceId()) {
      wx.showToast({ title: '先连接一台设备', icon: 'none' })
      return
    }
    const config = getDeviceConfig(this._currentDeviceId())
    const canSave = !!(config && Array.isArray(config.pins) && config.pins.length)
    const actions = canSave ? ['存为整机预设', '应用整机预设'] : ['应用整机预设']
    wx.showActionSheet({
      itemList: actions,
      success: (res) => {
        const picked = actions[res.tapIndex]
        if (picked === '存为整机预设') this.onOpenDevicePresetSave()
        else this.onOpenDevicePresetApply()
      },
    })
  },

  _openDeviceEdit() {
    this.setData({
      editing: true,
      editTarget: 'device',
      editPin: 0,
      draftName: this.data.deviceName,
      draftImg: this.data.img,
    })
  },

  // 引脚卡长按：设备关机时卡片整体不可操作（ADR-0032），与点击同一道闸。
  onPinLongPress(e) {
    if (!this.data.power) return
    const pin = Number(e.currentTarget.dataset.pin)
    const card = this.data.pins.find((p) => p && p.pin === pin)
    if (!card) return
    this.setData({
      editing: true,
      editTarget: 'pin',
      editPin: pin,
      // 回填用户自定义名（不是"引脚 N"这个兜底文案），否则一长按就把默认名存成自定义名。
      draftName: card.customName,
      draftImg: card.img,
    })
  },

  // ---- 整机预设（ADR-0038） ---------------------------------------------------

  // 存为整机预设：抓当前 8 引脚配置 + 整机亮度。不含设备名/设备图/引脚图。
  onOpenDevicePresetSave() {
    const currentId = this._currentDeviceId()
    if (!currentId) return
    const config = getDeviceConfig(currentId)
    if (!config || !Array.isArray(config.pins) || !config.pins.length) {
      wx.showToast({ title: '还没有可存的灯组配置', icon: 'none' })
      return
    }
    const payload = extractPreset('device', config, { brightness: getDeviceBrightness(currentId) })
    const verr = validatePresetPayload('device', payload)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    this._presetDraft = payload
    this._setPresetOpen({
      presetOpen: true,
      presetMode: 'save',
      presetTitle: '存为整机预设',
      presetHint: `会存下 ${payload.pins.length} 个引脚的灯组配置与整机亮度（不含设备名/图片）。`,
      // 面板顶部画当前配置的实时预览：必须先看对不对，再起名。
      presetDraft: payload,
    })
  },

  // 应用整机预设：先选一条 → 预览确认（覆盖）→ 写回配置与亮度 → 下发。
  onOpenDevicePresetApply() {
    if (!this._currentDeviceId()) {
      wx.showToast({ title: '先连接一台设备', icon: 'none' })
      return
    }
    this._setPresetOpen({
      presetOpen: true,
      presetMode: 'apply',
      presetTitle: '应用整机预设',
      presetHint: '会覆盖当前设备的全部引脚灯组配置与整机亮度。',
    })
  },

  onClosePreset() {
    this._setPresetOpen({ presetOpen: false })
  },

  onPresetSave(e) {
    const { name, description } = e.detail || {}
    const payload = this._presetDraft
    if (!payload) {
      this._setPresetOpen({ presetOpen: false })
      return
    }
    const verr = validatePresetPayload('device', payload)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    const entry = presetStore.addPreset({
      scope: 'device',
      name,
      description,
      payload,
      schemaVersion: CONFIG_VERSION,
      meta: { protocolVersion: GEN.PROTOCOL_VERSION.string, firmwareVersion: this.data.firmwareVersion || '' },
    })
    if (!entry) {
      wx.showToast({ title: '预设过大，保存失败', icon: 'none' })
      return
    }
    this._presetDraft = null
    this._setPresetOpen({ presetOpen: false })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    wx.showToast({ title: '已存为本机预设', icon: 'none' })
  },

  onPresetApply(e) {
    const preset = e.detail && e.detail.preset
    if (!preset) return
    const currentId = this._currentDeviceId()
    if (!currentId) return
    if (preset.schemaVersion > CONFIG_VERSION) {
      wx.showToast({ title: '预设来自更新版本的小程序，请先升级', icon: 'none' })
      return
    }
    const verr = validatePresetPayload('device', preset.payload)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    // 覆盖整机配置：这是破坏性动作，先确认。
    const pinCount = (preset.payload.pins || []).length
    wx.showModal({
      title: '应用整机预设',
      content: `将覆盖当前设备的全部引脚配置${preset.payload.brightness !== undefined ? '与整机亮度' : ''}（${pinCount} 个引脚）。原配置不会自动备份。`,
      confirmText: '覆盖',
      confirmColor: '#FF383C',
      success: (res) => {
        if (res.confirm) this._applyDevicePreset(currentId, preset)
      },
    })
  },

  _applyDevicePreset(currentId, preset) {
    // 整机级套用时没有逐引脚的 GET_PIN_CAPS 回读（固件能力查询未接进页面），
    // 所以按协议上限 100 钳制——超出只会发生在确实有更长灯带的机型上。
    const ledMax = GEN.LIMITS.ledsPerPinMax
    const applied = applyPreset('device', null, preset.payload, { ledCountOf: () => ledMax })
    const next = applied.config
    const verr = validateConfig(next)
    if (verr) {
      wx.showToast({ title: verr.message, icon: 'none' })
      return
    }
    // 钳制提示：只在真的改了区间时汇总一条（逐条 Toast 会刷屏）。
    const clamped = []
    for (const entry of preset.payload.pins || []) {
      const before = (entry.groups || []).filter((g) => g && g.ledStart !== 0xff)
      clamped.push(...describeClamped(before, ledMax))
    }
    try {
      saveDeviceConfig(currentId, next)
    } catch (err) {
      wx.showToast({ title: friendlyMessage(err), icon: 'none' })
      return
    }
    // 亮度与配置分两条命令（ADR-0031/0032）：亮度存设备记录，配置进 WRITE_CONFIG。
    if (applied.brightness !== undefined) {
      saveDeviceBrightness(currentId, applied.brightness)
      autoSync.scheduleBrightness(currentId, applied.brightness)
    }
    autoSync.schedule(currentId, next)
    this._setPresetOpen({ presetOpen: false })
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    wx.showToast({
      title: clamped.length ? `已应用（${clamped.length} 处灯珠区间已收窄）` : '已应用整机预设',
      icon: 'none',
    })
    this._refresh()
    // 亮度竖条要跟着新亮度走。
    if (applied.brightness !== undefined) {
      this.setData({ brightnessPercent: _toPercent(applied.brightness) })
    }
  },

  onDraftNameInput(e) {
    this.setData({ draftName: e.detail.value })
  },

  // 从相册选图：chooseImage → saveFile 持久化到本地（临时路径冷启动会失效）。
  onChooseImg() {
    wx.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const tempPath = res.tempFilePaths && res.tempFilePaths[0]
        if (!tempPath) return
        wx.saveFile({
          tempFilePath: tempPath,
          success: (saveRes) => {
            if (saveRes.savedFilePath) {
              this.setData({ draftImg: saveRes.savedFilePath })
            }
          },
          fail: () => {
            // saveFile 失败时退回临时路径（当前会话内仍可用）。
            this.setData({ draftImg: tempPath })
          },
        })
      },
    })
  },

  onEditCancel() {
    this.setData({ editing: false })
  },

  // 保存：按 editTarget 写回设备或引脚，然后刷新页面展示。
  onEditSave() {
    if (this.data.editTarget === 'pin') this._savePinEdit()
    else this._saveDeviceEdit()
    this.setData({ editing: false })
  },

  _saveDeviceEdit() {
    const currentId = this._currentDeviceId()
    if (currentId) {
      const saved = saveDevice({
        id: currentId,
        name: this.data.draftName,
        img: this.data.draftImg,
      })
      // 改名同步到云端（best-effort；未登录/离线静默跳过）。
      if (saved) cloudSync.pushDevice(saved)
    }
    this.setData({
      deviceName: this.data.draftName,
      img: this.data.draftImg,
    })
  },

  // 引脚名称/图片只存本地配置：configCodec 编码时忽略这两个字段，所以改名的
  // 编码结果与改前逐字节相同，不排下发（改名不该产生空口流量）。
  _savePinEdit() {
    const currentId = this._currentDeviceId()
    if (!currentId) return
    const pin = this.data.editPin
    const base = getDeviceConfig(currentId)
    const pins = base && Array.isArray(base.pins) ? base.pins.map((p) => Object.assign({}, p)) : []
    const idx = pins.findIndex((p) => p && p.pin === pin)
    const name = this.data.draftName
    const img = this.data.draftImg

    if (idx < 0) {
      // 没有灯组配置时无从"配置"，只在真的有名称或图片时才建条目。
      // 不写 configured：它表示"配了灯组"，改个名字不该让固件以为这条引脚有内容。
      if (!name && !img) return
      pins.push({ pin, name, power: true, img })
    } else {
      pins[idx] = Object.assign({}, pins[idx], { name, img })
    }
    pins.sort((a, b) => a.pin - b.pin)
    saveDeviceConfig(currentId, { version: (base && base.version) || CONFIG_VERSION, pins })
    this._refresh()
  },

  // 引脚卡片内 switch 的 catchtap 占位：阻止点击冒泡到卡片（不触发跳转）。
  // 开关本身的状态变化走 onPinPowerChange（bindchange），与此无关。
  noop() {},
})