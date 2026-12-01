// 悬浮 Dock（design.md §7.0）。自定义 tabBar 组件：
// 选中态由各 Tab 页 onShow 时 getTabBar().setData({ selected }) 同步。
//
// hidden：弹层（预设面板等）打开时由页面置真，把 Dock 收起来。
// 为什么需要它：自定义 tabBar 渲染在 **page 之外**，页面内的 fixed 遮罩盖不住它
// （不在同一棵 DOM 树上，z-index 再高也没用）。表现是面板升起来、Dock 仍浮在上面，
// 像"按钮和底部 tab 重合"。唯一的控制入口就是这个组件自己的 data。
Component({
  // 自定义组件默认 isolated，全局工具类进不来（.bt-* 都定义在 app.wxss）。
  options: { addGlobalClass: true },

  data: {
    selected: 0,
    hidden: false,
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
