// 预设面板（五级共用，ADR-0038）：底部 sheet，一个组件两种模式。
//
//   mode="save"  存为预设：顶部一行「当前配置」折叠头（摘要）+ 名称/描述输入
//   mode="apply" 应用预设：本机同 scope 的预设**折叠列表**，每行一条预设
//
// 两种模式点开都是**多级折叠菜单**（引脚 → 灯组 → 阶段 → 图层，utils/presetPreview
// 的 presetTree）：每一级都能单独开合，长预设不必一次摊开。
// 视觉上是**卡片**：一条预设 = 一张白卡，卡内是树；存模式的「当前配置」也是卡片。
//
// 为什么做成组件而不是五处各写一套：五个入口（整机/引脚/灯组/阶段/灯效）的
// 交互完全同构，差别只有 scope 与文案；页面只负责"给我当前这一级的载荷"和
// "拿这条预设去覆盖/追加"。
//
// 广场在 `pages/preset-gallery`，是独立浏览页——面板里不塞列表页，否则两个
// "列表"会长出两套筛选/分页逻辑。这里只列本机预设。

const presetStore = require('../../utils/presetStore')
const preview = require('../../utils/presetPreview')

Component({
  options: { addGlobalClass: true },

  properties: {
    visible: { type: Boolean, value: false },
    mode: { type: String, value: 'apply' }, // 'save' | 'apply'
    scope: { type: String, value: 'device' },
    // 文案：面板标题与副标题由页面给（"整机预设"/"灯组预设"…）。
    title: { type: String, value: '' },
    hint: { type: String, value: '' },
    // 存为预设时，页面把当前配置的载荷传进来 → 面板顶部折叠头画它的摘要。
    draft: { type: Object, value: null },
  },

  data: {
    presets: [],
    // 存模式：当前配置的卡片头摘要 + 展开后的多级折叠行
    saveSummary: '',
    saveRows: [],
    saveTree: null, // 原始树（展开态叠加在它上面）
    saveOpenIds: {}, // 存模式：哪些节点是展开的
    saveOpen: false,
    saveReady: false, // 展开过才建 DOM（收起后保留，供 0fr 过渡用）
    // 应用模式：当前展开的那条（同一时刻只开一条）
    expandedId: '',
    name: '',
    description: '',
  },

  observers: {
    // 每次打开都重读本机预设：可能在广场页存过/删过，缓存不等于当前值。
    visible(v) {
      if (!v) return
      this._refresh()
    },
    // 页面载荷变化（切组/改灯效）→ 存模式的摘要与折叠树跟着走。
    draft(d) {
      if (!this.properties.visible || this.properties.mode !== 'save') return
      this._setSaveDraft(d)
    },
  },

  methods: {
    _setSaveDraft(draft) {
      const scope = this.properties.scope
      const tree = draft ? preview.presetTree(scope, draft) : null
      const openIds = tree ? preview.defaultOpenIds(tree) : {}
      this.setData({
        saveSummary: draft ? preview.presetSummary(scope, draft) : '',
        saveTree: tree,
        saveOpenIds: openIds,
        saveRows: tree ? preview.flatRows(tree, openIds) : [],
      })
    },

    _refresh() {
      const scope = this.properties.scope
      const isSave = this.properties.mode === 'save'
      const list = presetStore.listPresets(scope).map((p) =>
        Object.assign({}, p, {
          summary: preview.presetSummary(scope, p.payload),
          // 折叠树懒算：首次展开这条时才算并缓存在这一行上。
          tree: null,
          openIds: null,
          rows: null,
        })
      )
      this.setData({ presets: list, expandedId: '', saveOpen: false, saveReady: false, name: '', description: '' })
      this._setSaveDraft(isSave ? this.properties.draft : null)
    },

    onClose() {
      this.triggerEvent('close')
    },

    // 拦截面板内点击冒泡到遮罩（遮罩负责关闭）。
    noop() {},

    onNameInput(e) {
      this.setData({ name: e.detail.value })
    },

    onDescInput(e) {
      this.setData({ description: e.detail.value })
    },

    onSave() {
      const name = String(this.data.name || '').trim()
      if (!name) {
        if (wx.showToast) wx.showToast({ title: '给预设起个名字', icon: 'none' })
        return
      }
      this.triggerEvent('save', { name, description: String(this.data.description || '').trim() })
    },

    // 存模式：展开/收起「当前配置」。起名是主任务，核对是次任务，所以默认收起。
    onToggleSave() {
      const open = !this.data.saveOpen
      this.setData({
        saveOpen: open,
        // 展开过就把内容留着：收起时要靠它播放 0fr 过渡。
        saveReady: this.data.saveReady || open,
      })
    },

    // 点卡片头 = 展开/收起这条预设。同一时刻只开一条。
    onToggleItem(e) {
      const id = e.currentTarget.dataset.id
      if (!id || this.data.expandedId === id) {
        this.setData({ expandedId: '' })
        return
      }
      const idx = this.data.presets.findIndex((p) => p.id === id)
      if (idx < 0) return
      // 折叠树懒算 + 缓存在这一条上（反复开合不重算）。
      // 收起时不清它：清空内容会让 0fr 的收起过渡瞬间塌成零高，动画消失。
      if (this.data.presets[idx].tree) {
        this.setData({ expandedId: id })
        return
      }
      const tree = preview.presetTree(this.data.presets[idx].scope, this.data.presets[idx].payload)
      const openIds = preview.defaultOpenIds(tree)
      const presets = this.data.presets.slice()
      presets[idx] = Object.assign({}, presets[idx], {
        tree,
        openIds,
        rows: preview.flatRows(tree, openIds),
      })
      this.setData({ presets, expandedId: id })
    },

    // 点卡片内的某一级：只开合这一级（多级折叠），不影响别的行。
    onToggleBranch(e) {
      const ds = (e.currentTarget && e.currentTarget.dataset) || {}
      const nodeId = ds.id
      if (!nodeId) return
      if (ds.branch === 'save') {
        const openIds = preview.toggleOpenIds(this.data.saveOpenIds, nodeId)
        this.setData({
          saveOpenIds: openIds,
          saveRows: preview.flatRows(this.data.saveTree, openIds),
        })
        return
      }
      const presetId = ds.preset
      const idx = this.data.presets.findIndex((p) => p.id === presetId)
      if (idx < 0) return
      const item = this.data.presets[idx]
      if (!item.tree) return
      const openIds = preview.toggleOpenIds(item.openIds, nodeId)
      const presets = this.data.presets.slice()
      presets[idx] = Object.assign({}, item, { openIds, rows: preview.flatRows(item.tree, openIds) })
      this.setData({ presets })
    },

    onConfirmApply(e) {
      // 取按钮自己那行的 id：展开区在收起后仍留在 DOM 里（为了播放收起过渡），
      // 不能假定"点到的就是 expandedId"。
      const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || this.data.expandedId
      if (!id) return
      const preset = presetStore.getPreset(id)
      if (!preset) return
      this.triggerEvent('apply', { preset })
    },

    onDeleteItem(e) {
      const id = e.currentTarget.dataset.id
      if (!id) return
      // 删除不可撤销：先确认再删（预设是用户手调出来的配置，误删代价高）。
      if (wx.showModal) {
        wx.showModal({
          title: '删除预设',
          content: '删除后不可恢复，已套用的配置不受影响。',
          confirmText: '删除',
          confirmColor: '#FF383C',
          success: (res) => {
            if (!res.confirm) return
            presetStore.removePreset(id)
            this._refresh()
          },
        })
      }
    },
  },
})
