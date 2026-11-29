// Jest 单测：全局"尺寸/显隐变化必须有动效"约束（纯 CSS 断言）。
//
// 为什么需要它：宽高、位移、显隐的直接跳变在接口测试里完全看不出来，
// 只有在真机上才表现为"一顿一顿的"。这条约束靠人肉 review 守不住，所以：
//   1. 所有页面/组件/全局样式里，凡是**动态**会改几何或可见性的规则，
//      必须自带 transition 或 animation（或在基类里已有）；
//   2. 动效时长/缓动统一取 app.wxss 的 --bt-dur-* / --bt-ease-* token，
//      页面里不许再写裸数字（改一处缓动，全站一致）。
//
// 判定口径刻意宽松（只查明显会瞬变的属性），避免把静态布局也算进来。

'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const APP_WXSS = path.join(ROOT, 'app.wxss')

// 会让人眼感知到"跳"的属性。
const GEOM_PROPS = [
  'width',
  'height',
  'min-height',
  'max-height',
  'padding',
  'margin',
  'margin-top',
  'transform',
  'opacity',
  'grid-template-rows',
]

// 收集样式文件（页面 / 组件 / 自定义 tabBar / 全局）。
function styleFiles() {
  const out = [APP_WXSS]
  for (const dir of ['pages', 'components', 'custom-tab-bar']) {
    const base = path.join(ROOT, dir)
    if (!fs.existsSync(base)) continue
    for (const entry of fs.readdirSync(base)) {
      const sub = path.join(base, entry)
      if (!fs.statSync(sub).isDirectory()) continue
      const wxss = path.join(sub, `${entry}.wxss`)
      if (fs.existsSync(wxss)) out.push(wxss)
    }
  }
  return out
}

// 解析成 [{ selector, block }]，先剥注释（注释里的花括号会切错块）。
function rules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(stripped))) {
    out.push({ selector: m[1].replace(/\s+/g, ' ').trim(), block: m[2] })
  }
  return out
}

function prop(block, name) {
  const m = block.match(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`))
  return m ? m[1].trim() : ''
}

// 该规则是否是"状态切换"（同一条规则在两种形态间来回）。
// 伪元素（图标几何）与纯 CSS 图标不算：它们不随交互改变尺寸。
function isStateful(selector) {
  if (/::(before|after)/.test(selector)) return false
  if (/\.bt-ico--|\.ico--/.test(selector)) return false
  // 状态修饰符：BEM 的 --on/--off/--open，或原生 :active/:checked/:disabled。
  return /--[a-z]|:active|:checked|:disabled/.test(selector)
}

// 过渡可能挂在这一层，而不是状态层。逐个候选：
//   '.color-cell--recent:active' → '.color-cell--recent'（只去伪类）
//                                → '.color-cell'（再去 BEM 修饰符）
function baseSelectors(selector) {
  const withoutPseudo = selector.replace(/:(active|checked|disabled)/g, '')
  const withoutMod = withoutPseudo.replace(/--[a-z][\w-]*/g, '')
  const out = []
  for (const variant of [withoutPseudo, withoutMod]) {
    for (const part of variant.split(/\s+/).filter(Boolean)) out.push(part)
  }
  return out
}

// 某条 transition/animation 是否覆盖了这些属性（all 视为全覆盖）。
function coversMotion(motion, props) {
  if (!motion) return false
  if (/\ball\b/.test(motion)) return true
  return props.some((p) => motion.includes(p))
}

describe('动效约束：尺寸/显隐不得瞬变', () => {
  test('动态几何规则都带 transition 或 animation（含基类级联）', () => {
    const offenders = []
    for (const file of styleFiles()) {
      const all = rules(fs.readFileSync(file, 'utf8'))
      for (const { selector, block } of all) {
        if (!isStateful(selector)) continue
        if (prop(block, 'transition') || prop(block, 'animation')) continue
        const geom = GEOM_PROPS.filter((p) => prop(block, p))
        if (!geom.length) continue
        // 自己没写，也可能从基类规则级联继承（例如 .pin-card 上的过渡覆盖 --off 态）。
        const inherited = baseSelectors(selector).some((base) => {
          const owner = all.find((r) => r.selector === base)
          if (!owner) return false
          const motion = `${prop(owner.block, 'transition')} ${prop(owner.block, 'animation')}`
          return coversMotion(motion, geom)
        })
        if (!inherited) {
          offenders.push(`${path.relative(ROOT, file)} → ${selector} (${geom.join(', ')})`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test('动效 token 在 page / .bt-tokens 上定义齐全（时长 + 缓动）', () => {
    // token 定义在 styles/tokens.wxss，同时挂在 page 与 .bt-tokens 上
    // （page 外的自定义组件拿不到 page{} 的变量）。
    const tokens = fs.readFileSync(path.join(ROOT, 'styles/tokens.wxss'), 'utf8')
    const page = rules(tokens).find((r) => r.selector === 'page, .bt-tokens')
    expect(page).toBeTruthy()
    for (const name of [
      '--bt-dur-fast',
      '--bt-dur',
      '--bt-dur-slow',
      '--bt-ease-out',
      '--bt-ease-in-out',
      '--bt-ease-pop',
    ]) {
      expect(prop(page.block, name)).not.toBe('')
    }
  })

  test('页面样式不再写裸时长（统一走 token）', () => {
    // app.wxss 是 token 的定义处，允许它自己是字面量。
    // home.wxss 的入场延时按"第几张卡"递增，是阶梯而不是时长，允许 0.2s/0.24s 这类延迟。
    const bare = []
    for (const file of styleFiles()) {
      if (file === APP_WXSS) continue
      const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      for (const { selector, block } of rules(css)) {
        const motion = `${prop(block, 'transition')} ${prop(block, 'animation')}`.trim()
        if (!motion) continue
        // 匹配 "0.25s" 这种字面时长；var(--bt-*) 不算。
        if (/(?:^|[\s,])0?\.\d+s\b/.test(motion) && !/var\(--bt-dur/.test(motion)) {
          bare.push(`${path.relative(ROOT, file)} → ${selector}: ${motion}`)
        }
      }
    }
    expect(bare).toEqual([])
  })

  test('入场关键帧齐全（页面统一引用这套语汇）', () => {
    const css = fs.readFileSync(APP_WXSS, 'utf8')
    for (const kf of ['bt-fade-in', 'bt-rise-in', 'bt-pop-in', 'bt-sheet-up']) {
      expect(css).toContain(`@keyframes ${kf}`)
    }
  })
})
