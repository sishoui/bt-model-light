// 预设广场页（ADR-0038）：两个 Tab。
//   广场 = 服务端公开预设（列表 / 五级筛选 / 最新或最热 / 搜索 / 套用 / 举报）
//   我的 = 本机预设（发布到广场 / 删除）——本机才是「存为预设」的落点
//
// 这个页面**只浏览与发布**，真正的"套用"发生在各自编辑页（home / pin-detail）：
// 套用需要目标上下文（哪台设备、哪个引脚、哪一组），拿到广场页里来选目标
// 会把五级上下文做成一个巨大的选择器。所以这里套用的是"复制到本机预设"，
// 再去对应页面应用——两段式与发布同构。
//
// 广场开关默认关闭（ADR-0038 §9）：关闭时「广场」Tab 显示不可用，只留「我的」。

const presetApi = require('../../utils/presetApi')
const presetStore = require('../../utils/presetStore')
const preview = require('../../utils/presetPreview')
const userStore = require('../../utils/userStore')
const { friendlyMessage, logError } = require('../../utils/errorHandler')
const { CONFIG_VERSION } = require('../../utils/configCodec')

const SCOPES = [
  { key: '', label: '全部' },
  { key: 'device', label: '整机' },
  { key: 'pin', label: '引脚' },
  { key: 'group', label: '灯组' },
  { key: 'step', label: '阶段' },
  { key: 'effect', label: '灯效' },
]

// 本机/广场列表的展示字段：摘要（统一走 presetPreview，与预设面板同一套口径）。
// 详情是**展开时的多级折叠树**（presetTree），列表阶段不铺——见下方 onToggleItem。
function decorate(item) {
  return Object.assign({}, item, {
    scopeLabel: preview.scopeLabel(item.scope),
    summary: preview.presetSummary(item.scope, item.payload),
    // 展开后才有；null = 还没算过（懒算 + 缓存，收起时保留供过渡用）。
    tree: null,
    openIds: null,
    rows: null,
  })
}

// 展开键：两个 Tab 的 id 空间不同（服务端 id 与本地 id 可能撞），
// 用前缀区分，保证"同一时刻只展开一条"不会被跨 Tab 误判。
function expandKey(kind, id) {
  return `${kind === 'mine' ? 'm' : 'g'}:${id}`
}

Page({
  data: {
    tab: 'gallery', // 'gallery' | 'mine'
    galleryEnabled: false,
    scopes: SCOPES,
    scope: '', // '' = 全部
    sort: 'latest', // 'latest' | 'hot'
    q: '',
    // 广场列表
    items: [],
    loading: false,
    loadingMore: false,
    page: 1,
    total: 0,
    ended: false,
    // 我的本机预设
    mine: [],
    // 是否已登录（发布与举报之外的浏览不需要登录）
    loggedIn: false,
    // 举报/删除的忙碌态（防止连点）
    busyId: '',
    // 当前展开的那一行（'g:<id>' 广场 / 'm:<id>' 本机），同一时刻只开一条
    expandedId: '',
  },

  onLoad() {
    this.setData({
      loggedIn: userStore.isLoggedIn(),
      galleryEnabled: presetApi.isGalleryEnabled(),
    })
  },

  onShow() {
    this.setData({ galleryEnabled: presetApi.isGalleryEnabled(), loggedIn: userStore.isLoggedIn() })
    presetApi.refreshGalleryEnabled().then((on) => {
      this.setData({ galleryEnabled: on })
      // 只有服务端说开了才去拉列表；默认关时一次请求都不发。
      if (on && this.data.tab === 'gallery' && !this.data.items.length) this._reload()
      if (!on && this.data.tab === 'gallery') this.setData({ items: [], total: 0, ended: true })
    })
    this._reloadMine()
  },

  // ---- Tab / 筛选 -------------------------------------------------------------

  onSwitchTab(e) {
    const tab = e.currentTarget.dataset.tab
    if (!tab || tab === this.data.tab) return
    if (tab === 'gallery' && !this.data.galleryEnabled) {
      wx.showToast({ title: '预设广场暂未开放', icon: 'none' })
      return
    }
    this.setData({ tab })
    if (tab === 'gallery' && !this.data.items.length) this._reload()
    if (tab === 'mine') this._reloadMine()
  },

  onPickScope(e) {
    const scope = e.currentTarget.dataset.scope || ''
    if (scope === this.data.scope) return
    this.setData({ scope })
    if (this.data.tab === 'gallery') this._reload()
    else this._reloadMine()
  },

  onPickSort(e) {
    const sort = e.currentTarget.dataset.sort
    if (!sort || sort === this.data.sort) return
    this.setData({ sort })
    if (this.data.tab === 'gallery') this._reload()
  },

  onSearchInput(e) {
    this.setData({ q: String(e.detail.value || '') })
  },

  onSearchConfirm() {
    if (this.data.tab === 'gallery') this._reload()
    else this._reloadMine()
  },

  // ---- 展开详情（多级折叠） ---------------------------------------------------
  //
  // 卡片头是"这条预设"（名称 + 级别 + 摘要）；点卡头才展开内部配置，
  // 内部再按数据模型逐级折叠：引脚 → 灯组 → 阶段 → 图层。
  // 与预设面板同一套形态与同一份 presetTree 口径，样式来自 styles/preset-list.wxss。
  onToggleItem(e) {
    const ds = (e.currentTarget && e.currentTarget.dataset) || {}
    const id = ds.id
    if (!id) return
    const kind = ds.kind === 'mine' ? 'mine' : 'gallery'
    const key = expandKey(kind, id)
    if (this.data.expandedId === key) {
      this.setData({ expandedId: '' })
      return
    }
    const field = kind === 'mine' ? 'mine' : 'items'
    const list = this.data[field] || []
    const idx = list.findIndex((p) => p && String(p.id) === String(id))
    if (idx < 0) return
    // 折叠树懒算 + 缓存在这一条上：列表几十条时不铺，收起后保留供 0fr 过渡用。
    if (list[idx].tree) {
      this.setData({ expandedId: key })
      return
    }
    const tree = preview.presetTree(list[idx].scope, list[idx].payload)
    const openIds = preview.defaultOpenIds(tree)
    const next = list.slice()
    next[idx] = Object.assign({}, next[idx], {
      tree,
      openIds,
      rows: preview.flatRows(tree, openIds),
    })
    this.setData({ [field]: next, expandedId: key })
  },

  // 点树里的某一级：只开合这一级，不动别的行。
  onToggleBranch(e) {
    const ds = (e.currentTarget && e.currentTarget.dataset) || {}
    const nodeId = ds.id
    const presetId = ds.preset
    if (!nodeId || !presetId) return
    // 找当前 Tab 那一侧（两边的 id 空间不同，不能只按 id 找）。
    const fields = ['items', 'mine']
    for (const field of fields) {
      const list = this.data[field] || []
      const idx = list.findIndex((p) => p && String(p.id) === String(presetId))
      if (idx < 0) continue
      const item = list[idx]
      if (!item.tree) return
      const openIds = preview.toggleOpenIds(item.openIds, nodeId)
      const next = list.slice()
      next[idx] = Object.assign({}, item, { openIds, rows: preview.flatRows(item.tree, openIds) })
      this.setData({ [field]: next })
      return
    }
  },

  // ---- 广场列表 ---------------------------------------------------------------

  _reload() {
    if (!this.data.galleryEnabled) return
    // 换筛选/排序/关键词后旧列表整批作废，展开态跟着收起。
    this.setData({ loading: true, page: 1, ended: false, expandedId: '' })
    this._fetch(1)
  },

  _fetch(page) {
    const params = {
      scope: this.data.scope || undefined,
      sort: this.data.sort,
      q: this.data.q || undefined,
      page,
      size: 20,
    }
    presetApi
      .listPresets(params)
      .then((res) => {
        // 每条补摘要与级别名；详情（折叠树）等点开再算。
        const incoming = res.items.map(decorate)
        const items = page === 1 ? incoming : this.data.items.concat(incoming)
        this.setData({
          items,
          total: res.total,
          page,
          ended: items.length >= res.total || res.items.length === 0,
          loading: false,
          loadingMore: false,
        })
      })
      .catch((err) => {
        logError('presetApi.list', err)
        this.setData({ loading: false, loadingMore: false })
        wx.showToast({ title: friendlyMessage(err), icon: 'none' })
      })
  },

  onLoadMore() {
    if (this.data.ended || this.data.loading || this.data.loadingMore) return
    this.setData({ loadingMore: true })
    this._fetch(this.data.page + 1)
  },

  // 广场条目 → 本机预设（"收藏"就是本机保存一份，ADR-0038 §8）。
  // 本机才是套用的真相源：之后去对应页面「应用预设」。
  onCopyToLocal(e) {
    const id = e.currentTarget.dataset.id
    const item = this.data.items.find((p) => p && String(p.id) === String(id))
    if (!item) return
    if (item.schema_version > CONFIG_VERSION) {
      wx.showToast({ title: '该预设来自更新版本的小程序，请先升级', icon: 'none' })
      return
    }
    const entry = presetStore.addPreset({
      scope: item.scope,
      name: item.name,
      description: item.description,
      payload: item.payload,
      schemaVersion: item.schema_version,
      meta: item.meta || {},
      source: 'gallery',
      sourceId: item.id,
    })
    if (!entry) {
      wx.showToast({ title: '预设过大，保存失败', icon: 'none' })
      return
    }
    // 计数 best-effort：失败不影响本地已存下的副本。
    presetApi.reportApply(item.id)
    if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
    wx.showToast({ title: '已存到本机，可去对应页面应用', icon: 'none' })
    this._reloadMine()
  },

  onReport(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.data.busyId) return
    wx.showActionSheet({
      itemList: ['内容不适', '与描述不符', '无法套用', '其它'],
      success: (res) => {
        const reasons = ['内容不适', '与描述不符', '无法套用', '其它']
        this.setData({ busyId: String(id) })
        presetApi
          .reportPreset(id, reasons[res.tapIndex] || '')
          .then(() => wx.showToast({ title: '已提交举报，感谢反馈', icon: 'none' }))
          .catch((err) => {
            logError('presetApi.report', err)
            wx.showToast({ title: friendlyMessage(err), icon: 'none' })
          })
          .then(() => this.setData({ busyId: '' }))
      },
    })
  },

  // ---- 我的预设 ---------------------------------------------------------------

  _reloadMine() {
    const q = String(this.data.q || '').trim()
    const scope = this.data.scope
    let list = presetStore.listPresets(scope || undefined)
    if (q) {
      const lower = q.toLowerCase()
      list = list.filter(
        (p) =>
          String(p.name || '').toLowerCase().indexOf(lower) >= 0 ||
          String(p.description || '').toLowerCase().indexOf(lower) >= 0
      )
    }
    const next = list.map((p) =>
      Object.assign(decorate(p), {
        published: p.source && p.source.kind === 'gallery',
      })
    )
    // 本机列表整批重建（发布/删除/复制后）：展开态跟着收起，否则会出现
    // "箭头是开的、内容却是空的"——新对象上的 lines 还是 null。
    // 只清本机那一侧，广场那侧的展开态不受影响。
    const patch = { mine: next }
    if (String(this.data.expandedId || '').indexOf('m:') === 0) patch.expandedId = ''
    this.setData(patch)
  },

  // 发布到广场：登录 + 广场开放 + 本机载荷合法。
  onPublish(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.data.busyId) return
    if (!this.data.galleryEnabled) {
      wx.showToast({ title: '预设广场暂未开放', icon: 'none' })
      return
    }
    if (!this.data.loggedIn) {
      wx.showModal({
        title: '需要登录',
        content: '发布预设需要在「我的」页用微信登录，登录后别人才能看到你的预设。',
        confirmText: '去登录',
        success: (res) => {
          if (res.confirm) wx.switchTab({ url: '/pages/profile/profile' })
        },
      })
      return
    }
    const preset = presetStore.getPreset(id)
    if (!preset) return
    const confirmPublish = () => {
      this.setData({ busyId: String(id) })
      presetApi
        .publishLocalPreset(id)
        .then(() => {
          wx.showToast({ title: '已发布到广场', icon: 'none' })
          this._reloadMine()
        })
        .catch((err) => {
          logError('presetApi.publish', err)
          wx.showToast({ title: friendlyMessage(err), icon: 'none' })
        })
        .then(() => this.setData({ busyId: '' }))
    }
    // 发布是对外可见的动作：先确认（名称/描述会公开，且需符合社区规范）。
    wx.showModal({
      title: '发布到广场',
      content: `「${preset.name}」将对所有用户可见，名称与描述会经过内容检查。发布后可随时删除。`,
      confirmText: '发布',
      success: (res) => {
        if (res.confirm) confirmPublish()
      },
    })
  },

  onDeleteMine(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.showModal({
      title: '删除预设',
      content: '删除后不可恢复；已发布到广场的那份不受影响。',
      confirmText: '删除',
      confirmColor: '#FF383C',
      success: (res) => {
        if (!res.confirm) return
        presetStore.removePreset(id)
        this._reloadMine()
      },
    })
  },

  // 复制成一条新的本机预设（改名字再存一遍，等于"基于此修改"）。
  // 预设本身不可编辑（ADR-0038 §10），但可以复制后再改。
  onDuplicate(e) {
    const id = e.currentTarget.dataset.id
    const preset = presetStore.getPreset(id)
    if (!preset) return
    const entry = presetStore.addPreset({
      scope: preset.scope,
      name: `${preset.name} 副本`,
      description: preset.description,
      payload: preset.payload,
      schemaVersion: preset.schemaVersion,
      meta: preset.meta,
      source: 'local',
    })
    if (!entry) {
      wx.showToast({ title: '预设过大，保存失败', icon: 'none' })
      return
    }
    this._reloadMine()
    wx.showToast({ title: '已复制，可去对应页面修改后重存', icon: 'none' })
  },
})
