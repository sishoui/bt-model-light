// Jest 单测：home 页的层叠/命中区约束（纯 CSS 断言）。
//
// 为什么需要它：亮度竖条展开后要能接收滑动。曾出现两次「点了没反应 / 滑不动」，
// 都不是 JS 逻辑错，而是样式让它收不到事件：
//   1. 竖条被困在 .hero__controls（z-index: 3，自成层叠上下文）里，
//      自身 z-index 再高也只是层内比较，被 z-index: 35 的遮罩盖住 → 滑动落到遮罩上，
//      页面跟着滚。
//   2. 遮罩在控制层之上时，点空白收起与点竖条拖动必须同时成立 → 需要
//      pointer-events 分工。
// 这些都不体现在 JS 行为里，只能对样式做断言。

'use strict'

const fs = require('fs')
const path = require('path')

const WXSS = path.join(__dirname, '../pages/home/home.wxss')
const WXML = path.join(__dirname, '../pages/home/home.wxml')

// 取某个选择器的声明块。选择器可能跨多行书写（多选择器分组），
// 所以按"归一化空白后"匹配。先剥掉注释——注释里出现的花括号会把块切错。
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
  throw new Error(`样式里找不到 ${selector}`)
}

// 取块内某属性值（去掉分号与空白）。
function prop(block, name) {
  const m = block.match(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`))
  return m ? m[1].trim() : ''
}

function num(value) {
  const m = String(value).match(/-?\d+(?:\.\d+)?/)
  return m ? Number(m[0]) : NaN
}

describe('home 页层叠与命中区约束', () => {
  let css
  let wxml

  beforeEach(() => {
    css = fs.readFileSync(WXSS, 'utf8')
    wxml = fs.readFileSync(WXML, 'utf8')
  })

  test('遮罩与"抬起"的控制层都在，且控制层高于遮罩', () => {
    const maskZ = num(prop(ruleBody(css, '.brightness-mask'), 'z-index'))
    const liftedZ = num(prop(ruleBody(css, '.hero__controls--lifted'), 'z-index'))
    expect(Number.isFinite(maskZ)).toBe(true)
    expect(Number.isFinite(liftedZ)).toBe(true)
    // 展开时竖条必须比遮罩更靠上，否则滑动会被遮罩吃掉（页面滚动的根因）。
    expect(liftedZ).toBeGreaterThan(maskZ)
  })

  test('基础控制层不高于遮罩（收起态没有遮罩，此条防止有人用抬高控件来"解决"）', () => {
    const baseZ = num(prop(ruleBody(css, '.hero__controls'), 'z-index'))
    const maskZ = num(prop(ruleBody(css, '.brightness-mask'), 'z-index'))
    expect(baseZ).toBeLessThan(maskZ)
  })

  test('抬起的控制层让空白穿透，但竖条与开关本体仍可点', () => {
    const lifted = ruleBody(css, '.hero__controls--lifted')
    expect(prop(lifted, 'pointer-events')).toBe('none')

    // 竖条与开关各自恢复 auto —— 否则「点空白收起」会失效或竖条点不到。
    const barRule = ruleBody(css, '.hero__controls--lifted .hero__bar')
    const powerRule = ruleBody(css, '.hero__controls--lifted .hero__power')
    expect(prop(barRule, 'pointer-events')).toBe('auto')
    expect(prop(powerRule, 'pointer-events')).toBe('auto')
  })

  test('展开的竖条用 fixed 居中，且不被舞台 overflow 裁切', () => {
    const hero = ruleBody(css, '.hero')
    expect(prop(hero, 'overflow')).toBe('hidden')

    // fixed 的包含块要留在视口：祖先不能有 transform / filter / perspective。
    // 否则 fixed 会退化成相对该祖先定位，被 overflow: hidden 裁掉头尾。
    for (const name of ['transform', 'filter', 'perspective', 'will-change', 'contain']) {
      expect(prop(hero, name)).toBe('')
    }

    const open = ruleBody(css, '.hero__bar--open')
    expect(prop(open, 'position')).toBe('fixed')
    expect(prop(open, 'left')).toMatch(/50/)
    expect(prop(open, 'top')).toMatch(/50/)
  })

  test('展开态由 brightnessExpanded 驱动（同时抬层 + 遮罩显隐）', () => {
    // 抬层与遮罩必须同生同灭，否则要么滑不动、要么点不回去。
    // 抬层条件允许多带一个 barAnim：收起动画期间竖条仍是 fixed 的，不抬层就会被遮罩压住。
    expect(wxml).toMatch(/brightnessExpanded(?:\s*\|\|\s*barAnim)? \? 'hero__controls--lifted'/)
    // 遮罩常驻节点、用 --on 切可见性：收起时要在节点还在的情况下淡出。
    // 改成 wx:if 会回到"瞬间消失"，这也是这条断言存在的原因。
    expect(wxml).toMatch(/class="brightness-mask \{\{brightnessExpanded \? 'brightness-mask--on'/)
    const mask = ruleBody(css, '.brightness-mask')
    expect(prop(mask, 'opacity')).toBe('0') // 收起态不可见
    expect(prop(mask, 'pointer-events')).toBe('none') // 且不拦截点击
    expect(prop(mask, 'transition')).not.toBe('') // 显隐是过渡，不是瞬变
    const maskOn = ruleBody(css, '.brightness-mask--on')
    expect(prop(maskOn, 'opacity')).toBe('1')
    expect(prop(maskOn, 'pointer-events')).toBe('auto')
  })

  test('竖条形态切换有动画：动画期间脱离文档流 + 过渡覆盖全部几何', () => {
    // position 从 relative 变 fixed 不可插值，所以切换期间由 JS 内联几何驱动，
    // 样式必须为这次过渡提供 left/top/width/height 四条（缺一条就是瞬移）。
    const anim = ruleBody(css, '.hero__bar--anim')
    expect(prop(anim, 'position')).toBe('fixed')
    for (const name of ['left', 'top', 'width', 'height', 'border-radius']) {
      expect(prop(anim, 'transition')).toContain(name)
    }
    // 模板必须把内联几何与标志位绑上，否则样式规则永远不会生效。
    expect(wxml).toMatch(/barAnim \? 'hero__bar--anim'/)
    expect(wxml).toMatch(/style="\{\{barGeom\}\}"/)
  })

  test('收起动画期间控制层仍抬在遮罩之上（否则动画半途收不到手势）', () => {
    expect(wxml).toMatch(/brightnessExpanded \|\| barAnim \? 'hero__controls--lifted'/)
  })

  test('竖条绑的是 catch 触摸事件，滑动不会冒泡去滚页面', () => {
    // 用 catchtouchmove（不是 bindtouchmove）：必须阻断冒泡，否则滑亮度会带着页面滚。
    expect(wxml).toMatch(/catchtouchmove="onBrightnessDrag"/)
    // 点击不再依赖 tap（节点 catch 了触摸事件链，tap 不保证合成），改由 touchend 判定。
    expect(wxml).not.toMatch(/catchtap="onBrightnessTap"/)
  })
})
