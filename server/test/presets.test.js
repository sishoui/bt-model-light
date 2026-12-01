// 端到端测试：预设广场（ADR-0038）。
//
// 真的起 HTTP listener + fetch，不 mock express。覆盖：
//   1. 广场开关：默认关时提交被拒，但仍可读；开了之后提交成功。
//   2. 浏览：匿名可读、scope/排序/搜索/分页、下架的不出现在列表与详情。
//   3. 权限：提交/我的/删除需登录；不能删别人的；404 不泄漏 id。
//   4. 载荷门：非对象、超 16KB、schema_version 非法一律 400。
//   5. 内容检测：命中 87014 → 400；检测接口抖动 → 放行（可用性优先）。
//   6. 计数：apply / report 只对 public 生效，下架后不再累加。
//   7. 管理后台：分页/筛选 + 下架/恢复 + 落审计日志。

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { makeApp, listen, req, seedUser, adminToken, cleanup } = require('./helpers')
const models = require('../src/models')
const wxMsgSec = require('../src/wxMsgSec')

// 最小合法阶段载荷（与小程序 configCodec 同形状；服务端不解析，只当 JSON）。
function stepPayload() {
  return {
    duration: 5,
    transition: 0,
    loopMode: 1,
    layers: [{ slot: 0, effect: 1, params: { color: [255, 0, 0], brightness: 128 } }],
  }
}

// 假内容安全检测：默认放行。
function fakeSecFetch(result) {
  return async (url) => {
    if (String(url).includes('/cgi-bin/token')) {
      return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 7200 }) }
    }
    if (String(url).includes('/wxa/msg_sec_check')) {
      return { ok: true, json: async () => result }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
}

function appWithGallery(extra) {
  return makeApp(
    Object.assign(
      {
        presetGallery: '1',
        // 默认内容检测放行；命中的用例单独注入。
        fetch: fakeSecFetch({ errcode: 0 }),
      },
      extra || {},
    ),
  )
}

test('预设广场：开关/提交/浏览/权限/计数/后台', async (t) => {
  // 广场开关的 token 缓存是模块级，用例之间要清，否则会跨文件串味。
  wxMsgSec.resetMsgSecCache()

  await t.test('广场关闭时：提交被拒 403，但仍可读已存在的公开预设', async () => {
    const { app, db, dbPath } = makeApp({ presetGallery: '0', fetch: fakeSecFetch({ errcode: 0 }) })
    const srv = await listen(app)
    try {
      const { token } = seedUser(app)
      // 直接落一条（绕过路由）来验证"关着也能读"。
      models.createPreset(db, 1, {
        scope: 'step',
        name: '已存在的',
        description: '',
        payload: JSON.stringify(stepPayload()),
        schemaVersion: 1,
        meta: {},
        now: Math.floor(Date.now() / 1000),
      })
      const status = await req(srv.base, 'GET', '/presets/status')
      assert.equal(status.status, 200)
      assert.equal(status.body.enabled, false)

      const post = await req(srv.base, 'POST', '/presets', {
        token,
        body: { scope: 'step', name: '新的', payload: stepPayload(), schemaVersion: 1 },
      })
      assert.equal(post.status, 403)
      assert.equal(post.body.error.code, 'GALLERY_CLOSED')

      const list = await req(srv.base, 'GET', '/presets')
      assert.equal(list.status, 200)
      assert.equal(list.body.total, 1)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('提交 → 列表 → 详情（匿名可读）', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const { token } = seedUser(app, { nickname: '小明' })
      const post = await req(srv.base, 'POST', '/presets', {
        token,
        body: {
          scope: 'step',
          name: '红色呼吸',
          description: '适合卧室',
          payload: stepPayload(),
          schemaVersion: 1,
          meta: { ledCount: 30 },
        },
      })
      assert.equal(post.status, 200)
      const preset = post.body.preset
      assert.equal(preset.name, '红色呼吸')
      assert.equal(preset.scope, 'step')
      assert.equal(preset.authorName, '小明')
      assert.equal(preset.status, 'public')
      assert.deepEqual(preset.payload, stepPayload())

      // 匿名读列表与详情。
      const list = await req(srv.base, 'GET', '/presets')
      assert.equal(list.status, 200)
      assert.equal(list.body.total, 1)
      assert.equal(list.body.items[0].id, preset.id)

      const detail = await req(srv.base, 'GET', `/presets/${preset.id}`)
      assert.equal(detail.status, 200)
      assert.equal(detail.body.preset.id, preset.id)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('载荷门：非对象 / 超大 / schema_version 非法 → 400', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const { token } = seedUser(app)
      const cases = [
        { scope: 'step', name: 'x', payload: 'not-an-object', schemaVersion: 1 },
        { scope: 'step', name: 'x', payload: [1, 2], schemaVersion: 1 },
        { scope: 'step', name: 'x', payload: stepPayload() }, // 缺 schemaVersion
        { scope: 'step', name: 'x', payload: stepPayload(), schemaVersion: '1' },
        { scope: 'bogus', name: 'x', payload: stepPayload(), schemaVersion: 1 },
        { scope: 'step', name: '', payload: stepPayload(), schemaVersion: 1 },
      ]
      for (const body of cases) {
        const res = await req(srv.base, 'POST', '/presets', { token, body })
        assert.equal(res.status, 400, JSON.stringify(body))
        assert.equal(res.body.error.code, 'INVALID_PARAMETER')
      }
      // 超 16KB
      const big = stepPayload()
      big.layers[0].params.color = new Array(9000).fill(1)
      const res = await req(srv.base, 'POST', '/presets', {
        token,
        body: { scope: 'step', name: '大', payload: big, schemaVersion: 1 },
      })
      assert.equal(res.status, 400)
      assert.match(res.body.error.message, /过大/)

      const listed = await req(srv.base, 'GET', '/presets')
      assert.equal(listed.body.total, 0)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('权限：提交/我的/删除需登录；不能删别人的', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const b = seedUser(app)
      const anonPost = await req(srv.base, 'POST', '/presets', {
        body: { scope: 'step', name: 'x', payload: stepPayload(), schemaVersion: 1 },
      })
      assert.equal(anonPost.status, 401)
      assert.equal((await req(srv.base, 'GET', '/me/presets')).status, 401)

      const created = await req(srv.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'step', name: '小明的', payload: stepPayload(), schemaVersion: 1 },
      })
      assert.equal(created.status, 200)
      const id = created.body.preset.id

      // B 删 A 的：404（不泄漏 id 是否存在）。
      const del = await req(srv.base, 'DELETE', `/presets/${id}`, { token: b.token })
      assert.equal(del.status, 404)

      // A 自己的「我的」列表有；B 的空。
      const mineA = await req(srv.base, 'GET', '/me/presets', { token: a.token })
      assert.equal(mineA.body.total, 1)
      assert.equal((await req(srv.base, 'GET', '/me/presets', { token: b.token })).body.total, 0)

      // 匿名删 → 401
      assert.equal((await req(srv.base, 'DELETE', `/presets/${id}`)).status, 401)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('作者删除 → 软删：列表/详情不可见，我的列表仍可见', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const created = await req(srv.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'group', name: '要删的', payload: { name: '', steps: [] }, schemaVersion: 1 },
      })
      const id = created.body.preset.id

      const del = await req(srv.base, 'DELETE', `/presets/${id}`, { token: a.token })
      assert.equal(del.status, 200)
      assert.equal(del.body.preset.status, 'removed')

      assert.equal((await req(srv.base, 'GET', `/presets/${id}`)).status, 404)
      const list = await req(srv.base, 'GET', '/presets')
      assert.equal(list.body.total, 0)

      // 作者的「我的」仍看得见（带 removed 状态）。
      const mine = await req(srv.base, 'GET', '/me/presets', { token: a.token })
      assert.equal(mine.body.total, 1)
      assert.equal(mine.body.items[0].status, 'removed')
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('筛选与排序：scope / 搜索 / 最热按应用次数', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const mk = (scope, name) =>
        req(srv.base, 'POST', '/presets', {
          token: a.token,
          body: { scope, name, payload: scope === 'effect' ? { effect: 1, params: {} } : stepPayload(), schemaVersion: 1 },
        })
      const p1 = (await mk('step', '呼吸灯')).body.preset
      const p2 = (await mk('step', '闪烁灯')).body.preset
      const p3 = (await mk('effect', '常亮')).body.preset

      // 应用计数：p2 打两次 → 最热排序第一。
      await req(srv.base, 'POST', `/presets/${p2.id}/apply`)
      await req(srv.base, 'POST', `/presets/${p2.id}/apply`)

      const hot = await req(srv.base, 'GET', '/presets?sort=hot')
      assert.equal(hot.body.items[0].id, p2.id)

      const latest = await req(srv.base, 'GET', '/presets?sort=latest')
      assert.equal(latest.body.items[0].id, p3.id)

      const byScope = await req(srv.base, 'GET', '/presets?scope=effect')
      assert.equal(byScope.body.total, 1)
      assert.equal(byScope.body.items[0].id, p3.id)

      const byQ = await req(srv.base, 'GET', '/presets?q=' + encodeURIComponent('闪烁'))
      assert.equal(byQ.body.total, 1)
      assert.equal(byQ.body.items[0].id, p2.id)

      // 非法参数
      assert.equal((await req(srv.base, 'GET', '/presets?scope=bogus')).status, 400)
      assert.equal((await req(srv.base, 'GET', '/presets?sort=bogus')).status, 400)

      // 未命中的 id
      assert.equal((await req(srv.base, 'GET', '/presets/9999')).status, 404)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('内容检测命中 87014 → 400；检测接口出错 → 放行', async () => {
    wxMsgSec.resetMsgSecCache()
    const { app, dbPath } = appWithGallery({ fetch: fakeSecFetch({ errcode: 87014 }) })
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const rejected = await req(srv.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'step', name: '违规内容', payload: stepPayload(), schemaVersion: 1 },
      })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.error.code, 'CONTENT_REJECTED')
      assert.equal((await req(srv.base, 'GET', '/presets')).body.total, 0)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }

    // 检测服务整体不可用：仍然允许发布（合规闸门不该阻塞业务）。
    wxMsgSec.resetMsgSecCache()
    const brokenFetch = async () => {
      throw new Error('network down')
    }
    const { app: app2, dbPath: dbPath2 } = appWithGallery({ fetch: brokenFetch })
    const srv2 = await listen(app2)
    try {
      const a = seedUser(app2)
      const res = await req(srv2.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'step', name: '照常发布', payload: stepPayload(), schemaVersion: 1 },
      })
      assert.equal(res.status, 200)
    } finally {
      await srv2.close()
      cleanup(dbPath2)
    }
  })

  await t.test('应用/举报计数：下架后不再累加', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const admin = adminToken(app)
      const created = await req(srv.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'step', name: '计数', payload: stepPayload(), schemaVersion: 1 },
      })
      const id = created.body.preset.id

      const apply1 = await req(srv.base, 'POST', `/presets/${id}/apply`)
      assert.equal(apply1.status, 200)
      assert.equal(apply1.body.applyCount, 1)

      const report1 = await req(srv.base, 'POST', `/presets/${id}/report`, { body: { reason: '内容不适' } })
      assert.equal(report1.status, 200)
      assert.equal(report1.body.reportCount, 1)

      // 后台下架 → 计数不再累加（404）。
      assert.equal(
        (await req(srv.base, 'PATCH', `/admin/presets/${id}`, { token: admin, body: { action: 'remove' } })).status,
        200,
      )
      assert.equal((await req(srv.base, 'POST', `/presets/${id}/apply`)).status, 404)
      assert.equal((await req(srv.base, 'POST', `/presets/${id}/report`)).status, 404)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('管理后台：列表/筛选/下架/恢复 + 落审计日志', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app, { nickname: '作者甲' })
      const admin = adminToken(app)
      const made = []
      for (const scope of ['step', 'effect']) {
        const r = await req(srv.base, 'POST', '/presets', {
          token: a.token,
          body: {
            scope,
            name: `${scope}-预设`,
            payload: scope === 'effect' ? { effect: 1, params: {} } : stepPayload(),
            schemaVersion: 1,
          },
        })
        made.push(r.body.preset)
      }

      const all = await req(srv.base, 'GET', '/admin/presets', { token: admin })
      assert.equal(all.status, 200)
      assert.equal(all.body.total, 2)
      assert.equal(all.body.items[0].authorName, '作者甲')

      const byScope = await req(srv.base, 'GET', '/admin/presets?scope=effect', { token: admin })
      assert.equal(byScope.body.total, 1)

      const byQ = await req(srv.base, 'GET', '/admin/presets?keyword=' + encodeURIComponent('作者甲'), { token: admin })
      assert.equal(byQ.body.total, 2)

      assert.equal((await req(srv.base, 'GET', '/admin/presets?scope=bogus', { token: admin })).status, 400)
      assert.equal((await req(srv.base, 'GET', '/admin/presets', { token: a.token })).status, 403)

      const id = made[0].id
      const removed = await req(srv.base, 'PATCH', `/admin/presets/${id}`, { token: admin, body: { action: 'remove' } })
      assert.equal(removed.status, 200)
      assert.equal(removed.body.preset.status, 'removed')

      const removedList = await req(srv.base, 'GET', '/admin/presets?status=removed', { token: admin })
      assert.equal(removedList.body.total, 1)
      assert.equal(removedList.body.items[0].id, id)

      // 下架后对浏览者不可见，但后台仍在。
      assert.equal((await req(srv.base, 'GET', `/presets/${id}`)).status, 404)
      assert.equal((await req(srv.base, 'GET', '/presets')).body.total, 1)

      const restored = await req(srv.base, 'PATCH', `/admin/presets/${id}`, { token: admin, body: { action: 'restore' } })
      assert.equal(restored.status, 200)
      assert.equal(restored.body.preset.status, 'public')
      assert.equal((await req(srv.base, 'GET', '/presets')).body.total, 2)

      // 非法 action / 不存在的 id
      assert.equal(
        (await req(srv.base, 'PATCH', `/admin/presets/${id}`, { token: admin, body: { action: 'bogus' } })).status,
        400,
      )
      assert.equal(
        (await req(srv.base, 'PATCH', '/admin/presets/9999', { token: admin, body: { action: 'remove' } })).status,
        404,
      )

      // 审计日志：preset.create ×2、preset.remove、preset.restore。
      const audit = await req(srv.base, 'GET', '/admin/audit', { token: admin })
      const actions = audit.body.items.map((r) => r.action)
      assert.ok(actions.filter((x) => x === 'preset.create').length >= 2)
      assert.ok(actions.includes('preset.remove'))
      assert.ok(actions.includes('preset.restore'))
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('分页：total 与页大小、非法 page/size 收敛', async () => {
    const { app, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      for (let i = 0; i < 5; i++) {
        await req(srv.base, 'POST', '/presets', {
          token: a.token,
          body: { scope: 'step', name: `预设${i}`, payload: stepPayload(), schemaVersion: 1 },
        })
      }
      const p1 = await req(srv.base, 'GET', '/presets?page=1&size=2')
      assert.equal(p1.body.items.length, 2)
      assert.equal(p1.body.total, 5)
      assert.equal(p1.body.page, 1)
      assert.equal(p1.body.size, 2)

      const p3 = await req(srv.base, 'GET', '/presets?page=3&size=2')
      assert.equal(p3.body.items.length, 1)

      // 非法值收敛到默认（不报错）。
      const bogus = await req(srv.base, 'GET', '/presets?page=-1&size=999')
      assert.equal(bogus.status, 200)
      assert.equal(bogus.body.page, 1)
      assert.ok(bogus.body.size <= 50)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })

  await t.test('损坏的 payload 行：列表过滤掉、详情 404，而不是 500', async () => {
    const { app, db, dbPath } = appWithGallery()
    const srv = await listen(app)
    try {
      const a = seedUser(app)
      const created = await req(srv.base, 'POST', '/presets', {
        token: a.token,
        body: { scope: 'step', name: '好行', payload: stepPayload(), schemaVersion: 1 },
      })
      // 直接改坏库里的 payload（模拟历史脏数据/迁移事故）。
      db.prepare('update presets set payload = ? where id = ?').run('{{{bad json', created.body.preset.id)

      const list = await req(srv.base, 'GET', '/presets')
      assert.equal(list.status, 200)
      assert.equal(list.body.total, 1) // total 是 SQL 计数，含坏行
      assert.equal(list.body.items.length, 0) // items 过滤掉坏行

      assert.equal((await req(srv.base, 'GET', `/presets/${created.body.preset.id}`)).status, 404)
    } finally {
      await srv.close()
      cleanup(dbPath)
    }
  })
})
