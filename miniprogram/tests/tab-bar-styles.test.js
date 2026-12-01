// Jest 单测：悬浮 Dock 的材质必须真正可见（纯 CSS 断言）。
//
// 为什么需要它：Dock 曾在真机上"几乎全透明"——不是 alpha 调得太低，而是
// 自定义 tabBar 渲染在 page 元素之外，拿不到 app.wxss 里 page{} 上声明的 CSS 变量
// （变量靠 DOM 继承传递）。于是 background-color 与 border-radius 全部解析失败，
// 整块变成透明、圆角归零。
// JS 行为测试完全看不出这类问题，只能对样式本身断言。

'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const WXSS = path.join(ROOT, 'custom-tab-bar/index.wxss')
const WXML = path.join(ROOT, 'custom-tab-bar/index.wxml')
const JS = path.join(ROOT, 'custom-tab-bar/index.js')
const APP_WXSS = path.join(ROOT, 'app.wxss')
const TOKENS = path.join(ROOT, 'styles/tokens.wxss')

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function ruleBody(css, selector) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const norm = (s) => s.replace(/\s+/g, ' ').trim()
  const target = norm(selector)
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(stripped))) {
    const selectors = m[1]
      .split(',')
      .map(norm)
      .filter(Boolean)
    if (selectors.includes(target)) return m[2]
  }
  return null
}

function prop(block, name) {
  const m = String(block).match(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`))
  return m ? m[1].trim() : ''
}

describe('悬浮 Dock 材质', () => {
  let css
  let wxml

  beforeEach(() => {
    css = read(WXSS)
    wxml = read(WXML)
  })

  test('组件 @import 共享 token，而不是自己复制一份被告（复制会漂移）', () => {
    expect(css).toMatch(/@import\s+["'][^"']*styles\/tokens\.wxss["']/)
    // 组件内不应再出现 token 的"定义"（--bt-xxx: 值），只允许 var(--bt-xxx) 引用
    const defines = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/--bt-[a-z0-9-]+\s*:/g) || []
    expect(defines).toEqual([])
  })

  test('根节点挂 .bt-tokens，让 page 外的组件也能收到变量', () => {
    // 根节点还带一个显隐修饰符（弹层打开时收起 Dock），所以只要求前缀匹配。
    expect(wxml).toMatch(/class="dock-wrap bt-tokens\b/)
    // 共享 token 必须同时挂在 page 与 .bt-tokens 上，否则 Dock 拿不到
    const tokens = read(TOKENS)
    expect(tokens).toMatch(/page,\s*\.bt-tokens\s*\{/)
    // 深色覆盖同样要覆盖 .bt-tokens
    expect(tokens).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)[\s\S]*?\.bt-tokens/)
  })

  test('Dock 的底色/模糊/圆角都走 token，且有不支持 backdrop-filter 时的实底降级', () => {
    const dock = ruleBody(css, '.dock')
    expect(prop(dock, 'background-color')).toBe('var(--bt-glass-dock-bg)')
    expect(prop(dock, 'backdrop-filter')).toContain('var(--bt-glass-blur)')
    expect(prop(dock, 'border-radius')).toContain('var(--bt-radius-pill)')
    expect(css).toMatch(/@supports not \(backdrop-filter[\s\S]*?var\(--bt-glass-dock-fallback\)/)
  })

  test('Dock 玻璃 token 是半透明（够厚才压得住滚过的内容）', () => {
    const tokens = read(TOKENS)
    const bg = prop(ruleBody(tokens, '.bt-tokens'), '--bt-glass-dock-bg')
    const m = String(bg).match(/rgba\(\s*[\d.]+,\s*[\d.]+,\s*[\d.]+,\s*([\d.]+)\s*\)/)
    expect(m).toBeTruthy()
    const alpha = Number(m[1])
    expect(alpha).toBeGreaterThanOrEqual(0.8)
    expect(alpha).toBeLessThan(1)
  })

  test('组件自带 bt-sheet-up 关键帧（外部 @keyframes 不参与组件样式）', () => {
    expect(css).toMatch(/@keyframes\s+bt-sheet-up/)
  })

  test('app.wxss 也 @import 同一份 token，且不再自己定义 token', () => {
    const app = read(APP_WXSS)
    expect(app).toMatch(/@import\s+["'][^"']*styles\/tokens\.wxss["']/)
    const defines = app.replace(/\/\*[\s\S]*?\*\//g, '').match(/--bt-[a-z0-9-]+\s*:/g) || []
    expect(defines).toEqual([])
  })

  test('组件开了 addGlobalClass（全局工具类需要）', () => {
    expect(read(JS)).toMatch(/addGlobalClass:\s*true/)
  })

  test('弹层打开时 Dock 能被收起（页面遮罩盖不住 page 外的节点）', () => {
    // 自定义 tabBar 渲染在 page 之外，页面里的 fixed 遮罩 z-index 再高也盖不住它。
    // 预设面板升起时 Dock 仍浮在底部 → 看起来像"预设按钮和底部 tab 重合"。
    // 唯一办法是让组件自己收起：页面经 getTabBar().setData({ hidden }) 控制。
    expect(read(JS)).toMatch(/hidden:\s*false/)
    expect(wxml).toMatch(/dock-wrap--hidden/)
    const hidden = ruleBody(css, '.dock-wrap--hidden')
    expect(hidden).toBeTruthy()
    expect(prop(hidden, 'opacity')).toBe('0')
    // 藏起来就不能再接收点击（否则底部那块区域会吃掉弹层上的操作）。
    expect(prop(hidden, 'pointer-events')).toBe('none')
    // 收起要过渡，不能硬闪。
    expect(prop(hidden, 'transition')).toMatch(/var\(--bt-dur/)
  })

  test('FAB 已移除，且不留残余选择器/事件', () => {
    // 加号按钮已删除：wxml / wxss / js 里都不应再有它的痕迹
    expect(wxml).not.toMatch(/dock__fab|dock__slot/)
    expect(css).not.toMatch(/dock__fab|dock__slot/)
    expect(read(JS)).not.toMatch(/onAddDevice/)
  })
})
