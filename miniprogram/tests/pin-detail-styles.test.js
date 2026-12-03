// Jest 单测：pin-detail 竖向时间轴的布局约束（纯 CSS 断言）。
//
// 为什么需要它：左轴「时刻 / 节点 / 连线」三件套要连成一条不断开的线，靠的全是
// flex 几何，行为测试看不到：
//   1. 行容器必须 stretch，左轴列才能撑满整行高——改成 center 后连线会缩成一小段，
//      每张卡片下方断开一截，视觉上时间轴散架。
//   2. 连线必须 flex:1 且有 min-height，否则短卡片行里连线退化成 0 高（完全不可见）。
//   3. 卡片与轴之间不留 margin-top：节点要对齐卡片内序号行，靠的是 .tl-axis__time
//      的 margin-top 与 .tl-card 的 margin 配对，单边改就会错位。

'use strict'

const fs = require('fs')
const path = require('path')

// 阶段卡与图层行的样式在 styles/timeline.wxss（页面 @import 它），
// 断言因此读**两份的合并**：页面自己的 + 共享的。
const WXSS = path.join(__dirname, '../pages/pin-detail/pin-detail.wxss')
const SHARED_WXSS = path.join(__dirname, '../styles/timeline.wxss')
const WXML = path.join(__dirname, '../pages/pin-detail/pin-detail.wxml')

// 取某个选择器的声明块（多选择器分组、跨行书写都按归一化空白后匹配）。
// 先剥注释——注释里的花括号会把块切错。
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

function prop(block, name) {
  const m = block.match(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`))
  return m ? m[1].trim() : ''
}

// 取数值（z-index 这类比较用）：缺失或非数字返回 NaN，比较时天然失败。
function num(value) {
  const m = String(value).match(/-?\d+/)
  return m ? Number(m[0]) : NaN
}

describe('pin-detail 竖向时间轴布局约束', () => {
  let css
  let wxml

  beforeEach(() => {
    // @import 行在正则下不是合法规则（无声明块），会让它后面的块被切歪；
    // 先剥掉再拼，两份文件才能当成一份 CSS 解析。
    const strip = (s) => s.replace(/^\s*@import[^\n]*$/gm, '')
    css = strip(fs.readFileSync(WXSS, 'utf8')) + '\n' + strip(fs.readFileSync(SHARED_WXSS, 'utf8'))
    wxml = fs.readFileSync(WXML, 'utf8')
  })

  test('行容器 stretch：左轴列才能撑满整行，连线连到下一节点', () => {
    expect(prop(ruleBody(css, '.tl-row'), 'align-items')).toBe('stretch')
    // 左轴列纵向排布（时刻 → 节点 → 连线）。
    expect(prop(ruleBody(css, '.tl-axis'), 'flex-direction')).toBe('column')
  })

  test('连线撑满剩余高度并留有最小长度，否则短卡片行里不可见', () => {
    const line = ruleBody(css, '.tl-axis__line')
    expect(prop(line, 'flex')).toMatch(/^1(\s|$)/)
    expect(prop(line, 'min-height')).not.toBe('')
    expect(prop(line, 'width')).not.toBe('')
  })

  test('节点是圆环：等宽高 + 50% 圆角 + 描边（环色由内联 style 覆盖）', () => {
    const dot = ruleBody(css, '.tl-axis__dot')
    expect(prop(dot, 'border-radius')).toBe('50%')
    expect(prop(dot, 'border')).not.toBe('')
    const w = prop(dot, 'width')
    expect(prop(dot, 'height')).toBe(w)
  })

  test('模板里节点环色是条件内联：有灯效色才写 border-color', () => {
    expect(wxml).toContain('stepAxis[si].color')
    expect(wxml).toMatch(/border-color/)
  })

  test('模板已无旧阶段条 / 甘特 / 气泡卡的选择器与绑定', () => {
    expect(wxml).not.toContain('stage-seg')
    expect(wxml).not.toContain('stage-inner')
    expect(wxml).not.toContain('timeline__')
    expect(wxml).not.toContain('step-bubble')
    expect(wxml).not.toContain('onSelectStage')
  })

  test('阶段排序是长按左侧时长圆点拖拽：手势绑在轴点，旧 ↑↓ 按钮已删干净', () => {
    // 拖拽三件套绑在**左轴时长圆点**上（不是卡片）：卡片里全是可拖控件，
    // 在卡上起手会和刻度轴/输入框抢手势。
    const dotBlock = wxml.slice(wxml.indexOf('class="tl-axis__dot'), wxml.indexOf('class="tl-card'))
    for (const ev of ['bindtouchstart="onStepTouchStart"', 'bindtouchmove="onStepTouchMove"', 'bindtouchend="onStepTouchEnd"']) {
      expect(dotBlock).toContain(ev)
    }
    // 轴点同时保留单击开时长轴：catchtap 才不会被 touch 事件链吃掉。
    expect(dotBlock).toContain('catchtap="onToggleGauge"')
    // 卡片上不再挂拖拽手势（否则卡内控件又会被抢）。
    const cardOpen = wxml.slice(wxml.indexOf('class="tl-card '), wxml.indexOf('<!-- 卡头'))
    expect(cardOpen).not.toContain('onStepTouchStart')
    // 旧 ↑↓ 按钮（onMoveStep / data-dir / .tl-card__move）不得回归。
    expect(wxml).not.toContain('onMoveStep')
    expect(wxml).not.toContain('data-dir=')
    expect(wxml).not.toContain('tl-card__move')
    expect(css).not.toContain('.tl-card__move')
    // 拖动态靠 page-style 锁页面滚动（纵向拖动与滚动抢手势的根治手段）。
    expect(wxml).toMatch(/<page-meta[^>]*page-style="\{\{pageScrollLocked/)
    // 被拖卡浮起跟手（fixed 钉在按下位置，独立合成层）；其余卡收成标题行并让位：
    // 两组状态类都要有几何过渡，不允许瞬变。
    const drag = ruleBody(css, '.tl-card--drag')
    expect(prop(drag, 'position')).toBe('fixed')
    expect(prop(drag, 'transform')).toContain('--drag-y')
    expect(prop(drag, 'will-change')).toContain('transform')
    expect(prop(drag, 'transition')).not.toBe('')
    const collapsed = ruleBody(css, '.tl-card--collapsed')
    expect(prop(collapsed, 'transform')).toContain('--shift')
    expect(prop(collapsed, 'transition')).not.toBe('')
  })

  test('拖拽行距：CSS 行高与 JS 的 STEP_ROW_PITCH_RPX 必须一致', () => {
    // 落点换算与让位位移都用 JS 那个常量（px），行高由 CSS 钉住（rpx）。
    // 两边漂了会表现为"拖一行却跳两行 / 永远差半行"，接口测试看不出来。
    const row = ruleBody(css, '.timeline--dragging .tl-row')
    const cssRpx = Number((prop(row, 'height').match(/-?\d+/) || [])[0])
    expect(cssRpx).toBeGreaterThan(0)
    const js = fs.readFileSync(path.join(__dirname, '../pages/pin-detail/pin-detail.js'), 'utf8')
    const jsRpx = Number((js.match(/STEP_ROW_PITCH_RPX\s*=\s*(\d+)/) || [])[1])
    expect(jsRpx).toBe(cssRpx)
  })

  test('跟手位移只在容器上引用一次：挂在卡片循环里会让每帧重算全部样式', () => {
    // 这是拖拽卡顿的根因，纯性能缺陷、接口断言抓不到，只能在这里守。
    // 模板里 stepDragY 只允许出现在 .timeline 容器的 style 上（被拖卡继承 CSS 变量）。
    const body = wxml.replace(/<!--[\s\S]*?-->/g, '') // 剥掉注释再数
    const hits = body.split('stepDragY').length - 1
    expect(hits).toBe(1)
    // 且那一次必须在容器（timeline）上，不在卡片循环体内。
    const timelineTag = body.slice(body.indexOf('class="timeline'), body.indexOf('class="tl-row'))
    expect(timelineTag).toContain('stepDragY')
    const cardTag = body.slice(body.indexOf('class="tl-card '), body.indexOf('<!-- 卡头'))
    expect(cardTag).not.toContain('stepDragY')
    // 跟手不能带 transform 过渡：过渡会让卡片始终慢手指一帧，连续拖动就是"发涩"。
    const drag = ruleBody(css, '.tl-card--drag')
    expect(prop(drag, 'transition')).not.toContain('transform')
  })

  test('拖拽手柄（左轴圆点）有按下/拖动态反馈', () => {
    const on = ruleBody(css, '.tl-axis__dot--drag')
    expect(prop(on, 'transform')).toContain('scale(')
    expect(prop(on, 'transition') || prop(ruleBody(css, '.tl-axis__dot'), 'transition')).not.toBe('')
    expect(wxml).toContain('tl-axis__dot--drag')
  })

  test('拖动态卡片只剩标题：正文走 grid 0fr 收起，松手一起展开', () => {
    // 正文（图层区 + 时长轴 + 空提示）在拖动态收成零高，卡头那句不跟着收。
    expect(wxml).toMatch(/class="tl-card__body \{\{dragStep >= 0 \? 'tl-card__body--closed'/)
    expect(wxml.indexOf('tl-card__head')).toBeLessThan(wxml.indexOf('tl-card__body'))
    const body = ruleBody(css, '.tl-card__body')
    expect(prop(body, 'display')).toBe('grid')
    expect(prop(body, 'grid-template-rows')).toBe('1fr')
    expect(prop(body, 'transition')).toContain('grid-template-rows')
    const closed = ruleBody(css, '.tl-card__body--closed')
    expect(prop(closed, 'grid-template-rows')).toBe('0fr')
    // 内层必须 min-height:0 + overflow:hidden，零高时才收得干净。
    const inner = ruleBody(css, '.tl-card__body-inner')
    expect(prop(inner, 'min-height')).toBe('0')
    expect(prop(inner, 'overflow')).toBe('hidden')
  })

  test('入场动画用 backwards：both 会把终帧 transform 永久占住，拖拽位移就失效', () => {
    const card = ruleBody(css, '.tl-card')
    expect(prop(card, 'animation')).toMatch(/backwards/)
    // 位移/让位都走 transform，卡上必须有 transform 过渡。
    expect(prop(card, 'transition')).toContain('transform')
  })

  test('模板已无图层配置弹窗与 3D 预览（改圆环 + 刻度轴）', () => {
    expect(wxml).not.toContain('layerEditorOpen')
    expect(wxml).not.toContain('effect3d')
    expect(wxml).not.toContain('onOpenLayerEditor')
  })

  test('阶段卡片里没有时长滑块与过渡/循环选择器（时长归左轴圆点）', () => {
    expect(wxml).not.toContain('onDurationChange')
    expect(wxml).not.toContain('onTransitionChange')
    expect(wxml).not.toContain('onLoopChange')
    expect(wxml).not.toContain('transitionOptions')
    expect(wxml).not.toContain('loopOptions')
  })

  test('图层纵向一列：.layer-row 不再是两列 calc 宽度', () => {
    const row = ruleBody(css, '.layer-row')
    expect(prop(row, 'width')).toBe('') // 由父级 flex 列决定，不写死两列宽
    expect(ruleBody(css, '.layer-list')).not.toBe('')
  })

  test('参数圆环是细边环：外环 2rpx 挖空，环长由 conic-gradient 驱动', () => {
    const ring = ruleBody(css, '.ring-item__ring')
    expect(prop(ring, 'border-radius')).toBe('50%')
    const w = prop(ring, 'width')
    expect(prop(ring, 'height')).toBe(w)
    // 挖空层四边各 2rpx → 环宽就是 2rpx（细边）
    const hole = ruleBody(css, '.ring-item__hole')
    expect(prop(hole, 'top')).toBe('2rpx')
    expect(prop(hole, 'left')).toBe('2rpx')
    expect(prop(hole, 'right')).toBe('2rpx')
    expect(prop(hole, 'bottom')).toBe('2rpx')
    // 环长来自 WXML 内联 conic-gradient（fld.ring 百分比）——同一行内同时出现即可
    // （不能对括号内做 [^)]* 贪婪，conic-gradient 里还嵌着 var(...)）。
    const gradientLine = wxml.split('\n').find((l) => l.includes('conic-gradient') && l.includes('fld.ring'))
    expect(gradientLine).toBeTruthy()
  })

  test('参数图标：环内 bt-ico 画框小于挖空直径', () => {
    expect(wxml).toMatch(/ring-item__hole[\s\S]{0,200}bt-ico--p-\{\{fld\.icon\}\}/)
    // 挖空直径 60rpx（64 - 2×2），参数图标 28rpx 留出足够内边距。
    const ico = ruleBody(css, '.ring-item__hole .bt-ico')
    expect(prop(ico, 'width')).toBe('28rpx')
    expect(prop(ico, 'height')).toBe('28rpx')
  })

  test('灯效磁贴：卡头是方框图标 + 名称，8 种灯效图标都有定义', () => {
    // 卡头方块 + 面板磁贴共用一套图标，靠 --ico-size 缩放。
    expect(prop(ruleBody(css, '.effect-tile__icon'), '--ico-size')).not.toBe('')
    expect(prop(ruleBody(css, '.pick-card__icon'), '--ico-size')).not.toBe('')
    for (const name of ['solid', 'breath', 'blink', 'marquee', 'rainbow', 'meteor', 'dual', 'rhythm']) {
      expect(css).toContain(`.bt-ico--e-${name}::before`)
    }
    // 面板里每枚磁贴都有图标 + 名称，点它换灯效。
    expect(wxml).toMatch(/pick-card__icon[\s\S]{0,200}pick-card__name/)
    expect(wxml).toContain('onPickEffect')
  })

  test('引脚页灯组全在一行等分撑满：1 个占满整行，5 个各占 1/5', () => {
    // 一行 flex + 每卡 flex:1 → 灯组数变化时自动等分，不会留空槽也不会挤在左边。
    expect(wxml).toContain('class="group-row"')
    expect(wxml).toMatch(/class="group-card[^"]*"\s+data-group="\{\{gi\}\}"\s+bindtap="onPickGroup"/)
    const row = ruleBody(css, '.group-row')
    expect(prop(row, 'display')).toBe('flex')
    // 不能是 grid 固定 5 列：只有 1 组时那样会挤在一格。
    expect(prop(row, 'grid-template-columns')).toBe('')
    expect(prop(ruleBody(css, '.group-card'), 'flex')).toMatch(/^1(\s|$)/)
    // flex 子项默认不缩：必须 min-width:0 + 省略号，5 等分才不会撑破整行。
    expect(prop(ruleBody(css, '.group-card'), 'min-width')).toBe('0')
    expect(prop(ruleBody(css, '.group-card__name'), 'text-overflow')).toBe('ellipsis')
    expect(prop(ruleBody(css, '.group-card__range'), 'text-overflow')).toBe('ellipsis')
    // 卡内三行：组号 + 名称 + 灯珠区间。
    expect(wxml).toMatch(/group-card__no[\s\S]{0,200}group-card__name[\s\S]{0,200}group-card__range/)
    // 旧的药丸选择器、灯组弹板、以及上一版的纵向横条样式都已清理。
    expect(wxml).not.toContain('onOpenGroupPicker')
    expect(wxml).not.toContain('groupPickerOpen')
    expect(wxml).not.toMatch(/pick-panel__title">选择灯组/)
    expect(css).not.toContain('.group-select')
    expect(css).not.toContain('.pick-grid--groups')
    expect(css).not.toContain('.group-list')
    expect(css).not.toContain('.group-card__mark')
    expect(css).not.toContain('.group-card__dot')
    // 更早的两轮重构留下的东西也别回来。
    expect(wxml).not.toContain('mode="selector"')
    expect(css).not.toContain('.effect-panel')
    expect(css).not.toContain('.effect-card')
    // 灯效面板仍在（只删灯组那一个面板）。
    expect(wxml).toMatch(/pick-panel__title">选择灯效/)
  })

  test('配置弹窗灯组方块：显示灯珠范围，满 5 组时添加块不渲染', () => {
    // 方块列表在弹窗内（切换/新增/删除都在这里，引脚页只管切组）。
    expect(wxml).toContain('class="group-tiles"')
    expect(wxml).toMatch(/class="group-tile[^"]*"\s+data-group="\{\{gi\}\}"\s+bindtap="onPickGroup"/)
    const tile = ruleBody(css, '.group-tile')
    expect(prop(tile, 'border-radius')).not.toBe('') // 圆角
    expect(prop(tile, 'height')).not.toBe('') // 方块有明确高度
    // 方块里三行：组号 + 灯珠范围 + 颗数（长名称放不下，归下方输入框）。
    expect(wxml).toMatch(/group-tile__no[\s\S]{0,300}group-tile__leds[\s\S]{0,200}group-tile__count/)
    expect(wxml).toMatch(/group-tile__leds[^>]*>\{\{grp\.ledStart === 255 \? '未选' : grp\.ledStart \+ '-' \+ grp\.ledEnd\}\}/)
    // 新增块：虚线 + 加号；满 5 组时整个块 wx:if 掉（不留禁用态。
    expect(wxml).toMatch(/group-tile--add[\s\S]{0,200}onAddGroup/)
    expect(wxml).toMatch(/wx:if="\{\{groups\.length < groupsPerPinMax\}\}"[\s\S]{0,200}group-tile--add/)
    expect(wxml).toMatch(/group-tile__plus">＋/)
    expect(prop(ruleBody(css, '.group-tile--add'), 'border')).toMatch(/dashed/)
    expect(wxml).not.toContain('group-tile--add-off')
    expect(css).not.toContain('.group-tile--add-off')
    // 删除钮：只有当前组且不止一组时出现，catchtap 拦住冒泡（删的时候不会先切组）。
    expect(wxml).toMatch(/groups\.length > 1 && activeGroup === gi[\s\S]{0,300}catchtap="onDeleteGroup"/)
    // 引脚页那套横条样式不要混进弹窗（反之亦然）。
    expect(css).not.toContain('.group-grid')
  })

  test('点击只描边高亮，不给内圈染底（否则进度弧 + 染盘会被读成扇形）', () => {
    const on = ruleBody(css, '.ring-item__ring--on')
    expect(prop(on, 'box-shadow')).not.toBe('') // 描边高亮
    // 关键：激活态不得改内圈的 background（进度弧仍是唯一的"填充"）
    const onHole = ruleBody(css, '.ring-item__ring--on .ring-item__hole')
    expect(prop(onHole, 'background')).toBe('')
    // 也不许再放大（放大会让进度弧看起来更像一块饼）
    expect(prop(on, 'transform')).toBe('')
  })

  test('数字轴极简：一行 flex（轴 + 读数），轴上只有手柄', () => {
    const track = ruleBody(css, '.gauge__track')
    expect(prop(track, 'position')).toBe('relative')
    expect(prop(track, 'flex')).toMatch(/^1(\s|$)/)
    // 手柄 left 绑 gauge.ratio；不画进度填充、不排刻度数字。
    expect(wxml).toMatch(/gauge__handle"[^>]*left:\s*\{\{gauge\.ratio/)
    expect(wxml).not.toContain('gauge__fill')
    expect(wxml).not.toContain('gauge__tick')
    expect(wxml).not.toContain('gauge__head')
    // 两段横排，轴吃剩余宽度；名称不再占一列（圆环下那行已有）。
    expect(prop(ruleBody(css, '.gauge'), 'align-items')).toBe('center')
    expect(prop(ruleBody(css, '.gauge__value'), 'flex')).toMatch(/^0/)
    // 轴本身不再是一块 tint 底色卡片，只用分隔线标记"这是卡片内的附加行"。
    expect(prop(ruleBody(css, '.gauge'), 'background')).toBe('')
  })

  test('数字轴展开/收起走高度过渡，容器不再瞬时挪动', () => {
    const slot = ruleBody(css, '.gauge-slot')
    expect(prop(slot, 'grid-template-rows')).toBe('0fr')
    expect(prop(slot, 'transition')).not.toBe('')
    const open = ruleBody(css, '.gauge-slot--open')
    expect(prop(open, 'grid-template-rows')).toBe('1fr')
  })

  test('数值参数的说明文字与百分比同一行（不再分两行）', () => {
    // 模板里环下只有一条 caption（名称 + 值），旧的 label/value 双行已移除。
    expect(wxml).not.toContain('ring-item__label')
    expect(wxml).not.toContain('ring-item__value')
    expect(wxml).toMatch(/ring-item__caption">\{\{fld\.label\}\} \{\{fld\.valueText\}\}/)
  })

  test('枚举参数是选项卡：模板不再给枚举画圆环', () => {
    expect(wxml).toContain('option-tabs__item')
    // 圆环区只遍历 ringFields（数值 + 色盘），枚举走 optionFields。
    expect(wxml).toMatch(/wx:for="\{\{layer\.ringFields\}\}"/)
    expect(wxml).toMatch(/wx:for="\{\{layer\.optionFields\}\}"/)
  })

  test('左轴圆点同时是时长入口：数据绑 kind="duration"', () => {
    expect(wxml).toMatch(/data-kind="duration"[\s\S]{0,200}onToggleGauge/)
  })

  // ---- 加/删图层的过渡（实测"点了没动画"的回归） ------------------------------

  test('图层两种形态是常驻节点 + 高度互斥展开，不用 wx:if 换节点', () => {
    // 根因：wx:if 会把整块节点销毁重建，任何 transition 都插不进"旧→新"的过程。
    // 现在两套内容都常驻，靠 --open 切 grid-template-rows: 0fr ↔ 1fr。
    const emptyIdx = wxml.indexOf('layer-row__content layer-row__content--')
    expect(emptyIdx).toBeGreaterThan(-1)
    // 空槽与已配置各有一个 content 容器，且互斥。
    const opens = wxml.match(/layer-row__content--\{\{layer\.empty \? 'open' : 'closed'\}\}/g) || []
    const closes = wxml.match(/layer-row__content--\{\{layer\.empty \? 'closed' : 'open'\}\}/g) || []
    expect(opens).toHaveLength(1)
    expect(closes).toHaveLength(1)

    const content = ruleBody(css, '.layer-row__content')
    expect(prop(content, 'grid-template-rows')).toBe('0fr')
    expect(prop(content, 'transition')).not.toBe('')
    const open = ruleBody(css, '.layer-row__content--open')
    expect(prop(open, 'grid-template-rows')).toBe('1fr')
    // 过渡期间内容不能溢出（与数字轴同一约束）。
    expect(prop(ruleBody(css, '.layer-row__inner'), 'overflow')).toBe('hidden')
  })

  test('空槽卡片只有一行添加：卡头在已配置内容里，跟着一起收起', () => {
    // 空槽不再单独收起磁贴/删除按钮——整个卡头搬进「已配置」那个 content 容器，
    // 空槽时随 grid-template-rows: 0fr 一起收成零高，卡片高度就是一行添加。
    const emptyPart = wxml.slice(0, wxml.indexOf('layer-row__content--{{layer.empty ? \'closed\''))
    expect(emptyPart).not.toContain('layer-row__head')
    expect(emptyPart).not.toContain('effect-tile')
    expect(emptyPart).not.toContain('layer-row__del')
    expect(emptyPart).toContain('layer-row__add-text')

    // 旧的逐元素收起机制已无节点使用，类名与过渡一并清掉。
    expect(wxml).not.toMatch(/effect-tile--gone/)
    expect(wxml).not.toMatch(/layer-row__del--gone/)
    expect(css).not.toContain('.effect-tile--gone')
    expect(css).not.toContain('.layer-row__del--gone')
    // 「图层 N · 角色」标题已删除。
    expect(css).not.toContain('.layer-row__title')
  })

  test('空槽不再为卡头留 padding，高度压到一行', () => {
    const empty = ruleBody(css, '.layer-row--empty')
    expect(prop(empty, 'padding')).toBe('0 20rpx')
    // 收起 padding 也是过渡的，换态不跳。
    expect(prop(ruleBody(css, '.layer-row'), 'transition')).toContain('padding')
  })

  test('空槽虚线框不参与布局（border 会让换态时整行重排）', () => {
    // 描边走 ::after 绝对定位；行本身不能有 border。
    const row = ruleBody(css, '.layer-row')
    expect(prop(row, 'border')).toBe('')
    const frame = ruleBody(css, '.layer-row::after')
    expect(prop(frame, 'position')).toBe('absolute')
    expect(prop(frame, 'border')).not.toBe('')
    // 显隐是透明度过渡，不是 display 切换。
    expect(prop(frame, 'opacity')).toBe('0')
    expect(prop(ruleBody(css, '.layer-row--empty::after'), 'opacity')).toBe('1')
  })

  // 顶部舞台改成与首页同一语汇（图铺满屏宽、不套卡片、名称/开关压在图下缘）。
  // 这几条守的是"别退回小卡片"：退回后 128rpx 的小方图 + bt-card 白底会重新出现，
  // 而那正是这次要改掉的东西。
  describe('顶部舞台（与首页同一语汇）', () => {
    test('图铺满屏宽，不再被卡片包裹', () => {
      // 舞台不能是 bt-card：白底 + 圆角 + 外 margin 会把图缩回卡片里。
      expect(wxml).not.toMatch(/class="[^"]*bt-card[^"]*pin-head-card/)
      expect(wxml).not.toContain('pin-head-card')
      const stage = ruleBody(css, '.pin-stage')
      expect(prop(stage, 'position')).toBe('relative')
      expect(prop(stage, 'width')).toBe('100%')
      // 舞台不留横向 margin/padding，图才能贴到屏幕两边。
      expect(prop(stage, 'margin')).toBe('')
    })

    test('图片撑满舞台，带底部压暗保证压图文字可读', () => {
      const img = ruleBody(css, '.pin-stage__img')
      expect(prop(img, 'position')).toBe('absolute')
      expect(prop(img, 'width')).toBe('100%')
      expect(prop(img, 'height')).toBe('100%')
      // 有图才渲染压暗层：无图空态走柔光底，压暗没有意义。
      expect(wxml).toMatch(/wx:if="\{\{img\}\}" class="pin-stage__scrim"/)
      expect(prop(ruleBody(css, '.pin-stage__scrim'), 'background')).not.toBe('')
    })

    test('名称与开关同一行：名称可伸缩、开关不被压扁', () => {
      // input 不能省略号，所以超长名字会横滚；靠 gap 留呼吸位而不是挤压开关。
      const name = ruleBody(css, '.pin-stage__name')
      expect(prop(name, 'flex')).toBe('1')
      expect(prop(name, 'min-width')).toBe('0')
      expect(parseInt(prop(ruleBody(css, '.pin-stage__row'), 'gap'), 10)).toBeGreaterThan(16)
      expect(prop(ruleBody(css, '.pin-stage__switch'), 'flex-shrink')).toBe('0')
    })

    test('无图空态有自己的灯泡占位，不依赖有图背景', () => {
      expect(wxml).toMatch(/wx:if="\{\{!img\}\}" class="pin-stage__placeholder"/)
      expect(wxml).toContain('pin-stage__placeholder-bulb')
      expect(prop(ruleBody(css, '.pin-stage--empty::after'), 'background')).not.toBe('')
    })

    // 沉浸式：图要顶到屏幕最上，代价是原生返回键没了，必须自绘一个。
    test('关掉原生导航栏，图才能铺到屏幕最顶', () => {
      const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '../pages/pin-detail/pin-detail.json'), 'utf8'))
      expect(cfg.navigationStyle).toBe('custom')
      // 舞台不能有上边距/上内边距——那会把图顶下来一截。
      const stage = ruleBody(css, '.pin-stage')
      expect(prop(stage, 'margin-top')).toBe('')
      const pageBlock = ruleBody(css, '.page')
      expect(prop(pageBlock, 'padding').split(/\s+/)[0]).toBe('0')
    })

    test('自绘返回钮：与胶囊同一行，且绑了返回处理', () => {
      // navTop 由 onLoad 量胶囊的 top 后内联；缺失时钮会钻到状态栏里。
      expect(wxml).toMatch(/class="pin-stage__nav"\s+style="top: \{\{navTop\}\}px;/)
      expect(wxml).toMatch(/class="pin-stage__back[^"]*"\s+bindtap="onNavBack"/)
      // 沉浸式下没有原生返回键，这个钮是唯一出路，不能被别的层盖住。
      const nav = ruleBody(css, '.pin-stage__nav')
      expect(prop(nav, 'position')).toBe('absolute')
      expect(num(prop(nav, 'z-index'))).toBeGreaterThan(num(prop(ruleBody(css, '.pin-stage__scrim'), 'z-index')))
    })

    test('顶栏右沿让开原生胶囊（「预设」钮必须停在胶囊左边）', () => {
      // 这一行与胶囊同一水平带；胶囊是原生层，永远盖在小程序内容之上。
      // 右沿只给设计边距时，「预设」钮整个落在胶囊下面 → 点了没反应。
      // 所以右沿必须内联 navRight（= 屏宽 − 胶囊左沿 + 8），与首页名称行同一算法。
      expect(wxml).toMatch(/class="pin-stage__nav"\s+style="top: \{\{navTop\}\}px; right: \{\{navRight\}\}px;"/)
      // 页面数据里要有 navRight，且默认值不能让钮贴死右沿。
      const js = fs.readFileSync(path.join(__dirname, '../pages/pin-detail/pin-detail.js'), 'utf8')
      expect(js).toMatch(/navRight:\s*\d+/)
      // 量算函数里必须从胶囊矩形反推右沿，而不是写死。
      expect(js).toMatch(/navRight:\s*Math\.round\(hasMenu \? winWidth - menu\.left \+ 8 : 16\)/)
    })

    test('模拟提示条避到胶囊下方（不能与胶囊同高）', () => {
      // 提示条是通栏的，与胶囊同高会被它压住整段文字。
      expect(wxml).toMatch(/class="sim-banner-safe"\s+style="padding-top: \{\{bannerTop\}\}px;"/)
    })
  })
})

describe('pin-detail 模块线编辑器（#47）', () => {
  let css
  let wxml
  let js

  beforeEach(() => {
    const strip = (s) => s.replace(/^\s*@import\s[^\n]*$/gm, '')
    css = strip(fs.readFileSync(WXSS, 'utf8')) + '\n' + strip(fs.readFileSync(SHARED_WXSS, 'utf8'))
    wxml = fs.readFileSync(WXML, 'utf8')
    js = fs.readFileSync(path.join(__dirname, '../pages/pin-detail/pin-detail.js'), 'utf8')
  })

  test('引脚类型是下拉选择，旧的二选一按钮已删干净', () => {
    // picker + 下标驱动的选中态：切换走 onPinTypeChange → onPinTypeToggle。
    expect(wxml).toContain('bindchange="onPinTypeChange"')
    expect(wxml).toContain('range="{{pinTypeLabels}}"')
    expect(wxml).toContain('value="{{pinTypeIndex}}"')
    expect(wxml).not.toContain('pin-type-toggle')
    expect(css).not.toContain('.pin-type-toggle')
    // 下拉入口在无图/有图两种舞台下都要读得清：两种底各有一条规则。
    expect(prop(ruleBody(css, '.pin-type-row__value'), 'background')).not.toBe('')
    expect(prop(ruleBody(css, '.pin-type-row__value--on-img'), 'background')).toContain('rgba')
  })

  test('模块编辑器与灯带编辑器是两套分支，不复用同一块模板', () => {
    // 灯带那套挂在 STRIP 上；模块那套再按 moduleKind 分 LED / 舵机（ADR-0040）。
    expect(wxml).toContain("pinType === PIN_TYPE.STRIP && groups.length")
    expect(wxml).toContain('pinType === PIN_TYPE.MODULE && moduleKind !== MODULE_KIND.SERVO && moduleConfig')
    expect(wxml).toContain('pinType === PIN_TYPE.MODULE && moduleKind === MODULE_KIND.SERVO && servoConfig')
    // 模块编辑器不再出现"模块级效果"入口（本期下线），也没有旧的全局滑块式布局。
    expect(wxml).not.toContain('onModuleStepModuleEffect')
    expect(wxml).not.toContain('module-effect-pill')
    expect(wxml).not.toContain('channel-effect-pill')
    expect(wxml).not.toContain('module-editor__slider')
    expect(css).not.toContain('.module-editor__slider')
    expect(css).not.toContain('.module-effect-pill')
    // 代码里也没有模块级效果的写入口了。
    expect(js).not.toContain('onModuleStepModuleEffect')
    expect(js).not.toMatch(/moduleEffect:\s*\{/)
  })

  test('模块时间轴复用灯带的左轴结构（时刻 / 圆点 / 连线）', () => {
    // 从模块编辑器那个 block 起切到灯效面板之前（注释里也提到这些类名，
    // 所以要按标签切，不能按注释里的自然语言切）。
    const modStart = wxml.indexOf('<block wx:if="{{pinType === PIN_TYPE.MODULE')
    const modBlock = wxml.slice(modStart, wxml.indexOf('<!-- 模块线灯效面板', modStart))
    expect(modBlock).toContain('tl-axis__time')
    expect(modBlock).toContain('tl-axis__dot')
    expect(modBlock).toContain('tl-axis__line')
    // 时长圆点开的是模块自己的轴（kind 前缀 m-），不会写进灯带的 groups。
    expect(modBlock).toContain('data-kind="m-duration"')
    expect(modBlock).toContain('onToggleModuleGauge')
  })

  test('模块参数用圆环 + 刻度轴，刻度轴 kind 覆盖时长/淡入/参数三类', () => {
    expect(wxml).toContain('data-kind="m-param"')
    expect(wxml).toContain('data-kind="m-fade"')
    for (const kind of ["'m-duration'", "'m-fade'", "'m-param'"]) {
      expect(js).toContain(kind)
    }
    // 三类轴都从同一个手势入口进 _writeGauge，写回分派在那里。
    expect(js).toMatch(/_writeGauge\(value, opts\)\s*\{[\s\S]*indexOf\('m-'\)/)
  })

  test('灯效面板两个：灯带一套（图层）、模块一套（步骤中的当前通道）', () => {
    // 模块面板以自己的开关与写入口驱动，不借用灯带图层的 effectPickerTarget。
    expect(wxml).toContain('moduleEffectPickerOpen')
    expect(wxml).toContain('onPickModuleEffect')
    expect(js).toContain('moduleEffectPickerStep')
    // 两套面板都在，且各自有独立的关闭入口。
    expect(wxml).toContain('onCloseEffectPicker')
    expect(wxml).toContain('onCloseModuleEffectPicker')
  })

  test('模块侧补了三个独有效果图标（熄灭/渐变/频闪/烛光），常亮闪烁呼吸复用灯带图标', () => {
    for (const name of ['off', 'fade', 'strobe', 'candle']) {
      expect(css).toContain(`.bt-ico--e-${name}`)
    }
    // 复用意味着它们不能重复定义（自定义会与灯带那套漂移）。
    const count = (css.match(/\.bt-ico--e-solid::before/g) || []).length
    expect(count).toBe(1)
  })
})
