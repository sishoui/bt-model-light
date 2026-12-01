// 样式守卫：预设面板（ADR-0038）。
//
// 两条契约：
//   1. 层级关系——灯效预设从灯效磁贴面板（`.pick-mask`）里打开，preset-sheet
//      当初写 z-index: 90 比 pick-mask 的 95 还低，面板整块被盖住，用户看到的是
//      "点了没反应"。层级是跨文件的常量契约，用断言钉住。
//   2. 面板里**只有折叠列表 + 文字**：不画卡片、不画色带、不复用编辑页的阶段卡，
//      也不弹第二层预览浮层。这条容易被"再加个预览更直观"的善意改回来。

'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

// 取某个选择器规则块里的属性值（够用即可：单条规则、不含嵌套）。
function ruleBody(css, selector) {
  const m = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)
  if (!m) throw new Error(`样式里找不到 ${selector}`)
  return m[1]
}

function prop(block, name) {
  const m = block.match(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`))
  return m ? m[1].trim() : ''
}

function z(css, selector) {
  const v = prop(ruleBody(css, selector), 'z-index')
  const m = String(v).match(/-?\d+/)
  if (!m) throw new Error(`${selector} 缺少 z-index`)
  return Number(m[0])
}

describe('预设面板层级（preset-sheet，ADR-0038）', () => {
  test('z-index 高于页面里的所有弹层与拖选覆盖层', () => {
    const sheet = read('components/preset-sheet/preset-sheet.wxss')
    const pin = read('pages/pin-detail/pin-detail.wxss')

    const presetZ = z(sheet, '.preset-mask')
    // 页面内所有固定层：灯效磁贴、颜色弹层、灯组配置、拖选取消区。
    const others = [
      ['.pick-mask', z(pin, '.pick-mask')],
      ['.color-picker-mask', z(pin, '.color-picker-mask')],
      ['.group-config-mask', z(pin, '.group-config-mask')],
      ['.led-cancel-zone', z(pin, '.led-cancel-zone')],
    ]
    for (const [name, otherZ] of others) {
      expect(presetZ).toBeGreaterThan(otherZ)
    }
  })

  test('预设面板必须是 fixed 全屏遮罩（不是行内浮层）', () => {
    const sheet = read('components/preset-sheet/preset-sheet.wxss')
    const body = ruleBody(sheet, '.preset-mask')
    expect(prop(body, 'position')).toBe('fixed')
    expect(body).toMatch(/inset\s*:\s*0/)
  })

  test('从灯效面板打开的两处入口都在 pick-mask 之后渲染（DOM 顺序兜底）', () => {
    const wxml = read('pages/pin-detail/pin-detail.wxml')
    const pickAt = wxml.indexOf('class="pick-mask"')
    const sheetAt = wxml.indexOf('<preset-sheet')
    expect(pickAt).toBeGreaterThan(-1)
    expect(sheetAt).toBeGreaterThan(-1)
    // 同级 fixed 元素在 z-index 相同时按 DOM 顺序后者在上；z-index 已保证更高，
    // 这里再要求渲染顺序也在后，双保险。
    expect(sheetAt).toBeGreaterThan(pickAt)
  })
})

describe('预设卡片 + 多级折叠树（ADR-0038 §11）', () => {
  const wxml = read('components/preset-sheet/preset-sheet.wxml')
  const wxss = read('components/preset-sheet/preset-sheet.wxss')
  const json = read('components/preset-sheet/preset-sheet.json')
  const galleryWxml = read('pages/preset-gallery/preset-gallery.wxml')
  const galleryWxss = read('pages/preset-gallery/preset-gallery.wxss')
  // 卡片与树抽到共享表（面板与广场页共用），断言读合并后的两份。
  const shared = read('styles/preset-list.wxss')
  const listCss = `${shared}
${wxss}`

  test('不引用任何预览卡片组件（编辑页那套不进面板）', () => {
    expect(json).not.toContain('preset-view')
    expect(json).not.toContain('preset-steps')
    expect(wxml).not.toContain('<preset-view')
    expect(wxml).not.toContain('<preset-steps')
    expect(wxss).not.toContain('timeline.wxss')
  })

  test('一条预设 = 一张卡片（白底 + 圆角 + 阴影）', () => {
    const card = ruleBody(listCss, '.pcard')
    expect(prop(card, 'background-color')).toBe('var(--bt-color-bg-elevated)')
    expect(prop(card, 'border-radius')).toBe('var(--bt-radius-card)')
    expect(prop(card, 'box-shadow')).toBe('var(--bt-shadow-card)')
    // 面板与广场页都必须用这张卡，而不是自己画行。
    expect(wxml).toContain('class="pcard"')
    expect(galleryWxml).toContain('pcard')
  })

  test('卡内是多级折叠树（每级一个可点行 + 缩进）', () => {
    // 模板同时渲染箭头（可折）与圆点（叶子），说明不止一级。
    for (const src of [wxml, galleryWxml]) {
      expect(src).toContain('ptree__row')
      expect(src).toContain('ptree__caret')
      expect(src).toContain('ptree__dot')
      expect(src).toContain('ptree__row--{{')
    }
    // 缩进按 level 分档（至少 4 档：整机是引脚→灯组→阶段→图层）。
    for (const lv of ['0', '1', '2', '3']) {
      expect(listCss).toContain(`.ptree__row--${lv} {`)
    }
    // 树内箭头自己也会转，两级折叠各有各的箭头。
    expect(prop(ruleBody(listCss, '.ptree__caret'), 'transition')).toMatch(/transform\s+var\(--bt-dur/)
    expect(prop(ruleBody(listCss, '.ptree__caret--open'), 'transform')).toBe('rotate(45deg)')
  })

  test('遮罩不挂 catchtouchmove（否则正文 scroll-view 滑不动）', () => {
    // catch 会截断冒泡：挂在遮罩上时，面板里的 scroll-view 收不到滑动，
    // 表现为"展开多级树后拖不动"。只允许在面板上方的空白区截。
    const maskTag = wxml.match(/<view wx:if="\{\{visible\}\}" class="preset-mask"[^>]*>/)
    expect(maskTag).toBeTruthy()
    expect(maskTag[0]).not.toContain('catchtouchmove')
    expect(wxml).toMatch(/class="preset-mask__blank"\s+catchtouchmove="noop"/)
  })

  test('卡片正文用 grid-template-rows 0fr ↔ 1fr 过渡（不能瞬跳）', () => {
    const base = ruleBody(listCss, '.pcard__body')
    expect(prop(base, 'grid-template-rows')).toBe('0fr')
    expect(prop(base, 'transition')).toMatch(/grid-template-rows\s+var\(--bt-dur/)
    const open = ruleBody(listCss, '.pcard__body--open')
    expect(prop(open, 'grid-template-rows')).toBe('1fr')
    // 内层必须 overflow:hidden，否则收起时内容先"露头"再消失。
    expect(prop(ruleBody(listCss, '.pcard__body-inner'), 'overflow')).toBe('hidden')
  })

  test('不弹第二层预览浮层、不画缩略色带', () => {
    expect(wxml).not.toContain('pv-mask')
    expect(wxml).not.toContain('pv-detail')
    expect(wxss).not.toContain('.pv-mask')
    expect(wxss).not.toContain('.pv-detail')
    expect(wxml).not.toContain('preset-card__thumb')
    expect(galleryWxml).not.toContain('gallery-legend')
  })

  test('面板与广场页共用同一份卡片/树样式（不是各写一套）', () => {
    expect(wxss).toMatch(/@import\s+["'][^"']*styles\/preset-list\.wxss["']/)
    expect(galleryWxss).toMatch(/@import\s+["'][^"']*styles\/preset-list\.wxss["']/)
    // 两边都不许自己再定义 .pcard / .ptree__*（否则共享表形同虚设）。
    for (const css of [wxss, galleryWxss]) {
      expect(css).not.toContain('.pcard__body {')
      expect(css).not.toContain('.ptree__row {')
    }
  })

  test('面板高度封顶 + 正文滚动（展开多级树不顶出视口）', () => {
    const sheet = ruleBody(wxss, '.preset-sheet')
    // 不封顶时一张卡展开四级树就能把面板顶出屏幕，标题与关闭钮被推走 → 关不掉。
    expect(prop(sheet, 'max-height')).toBe('88vh')
    // 撑高的是正文，不是整块面板：头部的关闭钮必须留在原地。
    expect(prop(sheet, 'display')).toBe('flex')
    expect(prop(sheet, 'flex-direction')).toBe('column')
    // scroll-view 在 flex 列里要能收缩，否则它按内容撑开、把容器又顶出去。
    const body = ruleBody(wxss, '.preset-sheet__body')
    expect(prop(body, 'flex')).toBe('1')
    expect(prop(body, 'min-height')).toBe('0')
    // 模板里正文确实是可滚动容器（只留一层滚动，避免嵌套滚动抢手势）。
    expect(wxml).toMatch(/class="preset-sheet__body"\s+scroll-y/)
    expect(wxml).not.toContain('class="preset-list"')
  })

  test('页面背景是灰的、卡片是白的（靠色阶分层，不靠边框）', () => {
    // 页面底色由 app.wxss 的 page{} 给的 token 决定。
    expect(read('app.wxss')).toMatch(/background-color:\s*var\(--bt-color-bg\)/)
    // 面板 sheet 也取页面灰：卡片是白的，sheet 也白就分不出层次。
    expect(prop(ruleBody(wxss, '.preset-sheet'), 'background-color')).toBe('var(--bt-color-bg)')
  })
})
