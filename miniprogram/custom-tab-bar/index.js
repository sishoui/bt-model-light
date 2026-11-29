// 悬浮 Dock（design.md §7.0）。自定义 tabBar 组件：
// 选中态由各 Tab 页 onShow 时 getTabBar().setData({ selected }) 同步。
Component({
  // 自定义组件默认 isolated，全局工具类进不来（.bt-* 都定义在 app.wxss）。
  options: { addGlobalClass: true },

  data: {
    selected: 0,
  },

  methods: {
    onSwitchTab(e) {
      const index = Number(e.currentTarget.dataset.index)
      if (index === this.data.selected) return
      wx.switchTab({
        url: index === 0 ? '/pages/home/home' : '/pages/profile/profile',
      })
    },
  },
})
