// 路由：预设广场（ADR-0038）。
//
// 定位：用户提交的配置预设。**载荷是不透明 JSON**——服务端不解析灯组结构，
// 只做「可 parse + 体积 + schema_version」三道门（ADR-0038 §4）。
//
// 权限矩阵：
//   浏览 / 详情 / 应用计数 / 举报 → 匿名可用（BLE 离线优先，没登录也得能用预设）
//   提交 / 我的列表 / 删除自己发布的 → 需登录
//   下架 / 恢复 → 管理后台（routes/admin.js）
//
// 全部写操作（提交/删除/下架）落 audit_log；应用与举报是高频计数，不落审计。

'use strict'

const {
  ok,
  fail,
  handleError,
  audit,
  strField,
  intField,
  pageQuery,
  NICKNAME_MAX,
  SEARCH_MAX,
} = require('../http')
const models = require('../models')
const wxMsgSec = require('../wxMsgSec')

const PRESET_SCOPES = ['device', 'pin', 'group', 'step', 'effect']
// 描述上限：与小程序 presetStore.DESC_MAX 同口径。
const DESC_MAX = 100
// payload 体积上限：与小程序 presetStore.PAYLOAD_MAX_BYTES 同口径。
const PAYLOAD_MAX_BYTES = 16 * 1024
// 广场开关（ADR-0038 §9）：资质过审前默认关；`PRESET_GALLERY=1` 打开。
// 关闭时列表/详情仍可读（已存在的分享链接不失效），只有提交被拒——
// 这是"入口默认关闭"的实现口径：小程序侧也不展示广场。
function galleryEnabled(cfg) {
  const v = String((cfg && cfg.presetGallery) || '').trim()
  return v === '1' || v === 'true' || v === 'on'
}

function installPresetRoutes(app, ctx) {
  const { db, log, cfg } = ctx

  function requireUser(req, res) {
    const session = ctx.sessionOf(req)
    if (!session) {
      fail(res, 401, 'UNAUTHORIZED', '请先登录')
      return null
    }
    return session
  }

  // 提交前的载荷门：可 parse + 是对象 + 体积 + schema_version。
  function checkPayload(raw, schemaVersion) {
    if (raw === undefined || raw === null) return { error: '缺少预设内容' }
    if (typeof raw !== 'object' || Array.isArray(raw)) return { error: '预设内容格式不正确' }
    let text
    try {
      text = JSON.stringify(raw)
    } catch (e) {
      return { error: '预设内容无法序列化' }
    }
    if (Buffer.byteLength(text, 'utf8') > PAYLOAD_MAX_BYTES) {
      return { error: '预设内容过大（上限 16KB）' }
    }
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      return { error: '缺少预设结构版本' }
    }
    return { text }
  }

  // 广场开关：小程序用它决定是否展示广场入口。
  app.get('/presets/status', (_req, res) => {
    ok(res, { enabled: galleryEnabled(cfg) })
  })

  // GET /presets?scope=&sort=latest|hot&q=&page=&size= → { items, total, page, size }
  app.get('/presets', (req, res) => {
    try {
      const query = req.query || {}
      const scope = strField(query.scope, { max: 16 })
      if (scope && !PRESET_SCOPES.includes(scope)) {
        return fail(res, 400, 'INVALID_PARAMETER', '预设级别非法')
      }
      const sort = strField(query.sort, { max: 16 }) || 'latest'
      if (sort !== 'latest' && sort !== 'hot') return fail(res, 400, 'INVALID_PARAMETER', '排序方式非法')
      const keyword = strField(query.q, { max: SEARCH_MAX }) || ''
      const { page, size, offset } = pageQuery(query, { defaultSize: 20, maxSize: 50 })
      const result = models.listPublicPresets(db, { scope: scope || '', sort, keyword, limit: size, offset })
      return ok(res, { items: result.items, total: result.total, page, size })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // GET /presets/:id → { preset }
  app.get('/presets/:id', (req, res) => {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'INVALID_PARAMETER', '预设 id 非法')
      const preset = models.findPresetById(db, id)
      // 下架的对浏览者表现为不存在（作者的「我的」列表仍看得到）。
      if (!preset || preset.status !== 'public') return fail(res, 404, 'NOT_FOUND', '预设不存在或已下架')
      return ok(res, { preset })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // POST /presets { scope, name, description?, payload, schemaVersion, meta? } → { preset }
  app.post('/presets', async (req, res) => {
    const session = requireUser(req, res)
    if (!session) return
    try {
      if (!galleryEnabled(cfg)) {
        return fail(res, 403, 'GALLERY_CLOSED', '预设广场暂未开放，可先存为本机预设')
      }
      const body = req.body || {}
      const scope = strField(body.scope, { max: 16 })
      if (!scope || !PRESET_SCOPES.includes(scope)) {
        return fail(res, 400, 'INVALID_PARAMETER', '预设级别非法')
      }
      const name = strField(body.name, { max: NICKNAME_MAX })
      if (!name) return fail(res, 400, 'INVALID_PARAMETER', '缺少预设名称')
      const description =
        body.description === undefined ? '' : strField(body.description, { max: DESC_MAX, allowEmpty: true })
      if (description === null) return fail(res, 400, 'INVALID_PARAMETER', '描述格式不正确')
      const checked = checkPayload(body.payload, body.schemaVersion)
      if (checked.error) return fail(res, 400, 'INVALID_PARAMETER', checked.error)
      const meta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {}
      // meta 只存来源提示（灯珠数/版本），体积跟着 payload 一起兜底。
      if (Buffer.byteLength(JSON.stringify(meta), 'utf8') > 2048) {
        return fail(res, 400, 'INVALID_PARAMETER', '预设来源信息过大')
      }

      // 内容安全检测：名称 + 描述（载荷本身是灯组参数，不含自由文本）。
      const sec = await wxMsgSec.msgSecCheck(
        {
          appId: cfg.wxAppId,
          appSecret: cfg.wxAppSecret,
          openid: session.user.openid,
          scene: 1,
          content: `${name}\n${description || ''}`,
        },
        { fetch: ctx.fetch },
      )
      if (!sec.pass) return fail(res, 400, 'CONTENT_REJECTED', sec.message)

      const preset = models.createPreset(db, session.user.id, {
        scope,
        name,
        description: description || '',
        payload: checked.text,
        schemaVersion: body.schemaVersion,
        meta,
        now: Math.floor(Date.now() / 1000),
      })
      audit(db, `user:${session.user.id}`, 'preset.create', `preset:${preset.id}`, { scope }, req.ip || '')
      return ok(res, { preset })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // POST /presets/:id/apply → { applyCount }。匿名可打，best-effort。
  app.post('/presets/:id/apply', (req, res) => {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'INVALID_PARAMETER', '预设 id 非法')
      const changed = models.bumpPresetApply(db, id)
      if (!changed) return fail(res, 404, 'NOT_FOUND', '预设不存在或已下架')
      const preset = models.findPresetById(db, id)
      return ok(res, { applyCount: preset ? preset.applyCount : 0 })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // POST /presets/:id/report { reason? } → { reportCount }。匿名可打。
  app.post('/presets/:id/report', (req, res) => {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'INVALID_PARAMETER', '预设 id 非法')
      // 举报原因只是后台线索，不进公开面，长度兜底即可。
      const reason =
        req.body && req.body.reason !== undefined ? strField(req.body.reason, { max: DESC_MAX, allowEmpty: true }) : ''
      const changed = models.bumpPresetReport(db, id)
      if (!changed) return fail(res, 404, 'NOT_FOUND', '预设不存在或已下架')
      const preset = models.findPresetById(db, id)
      // 举报是审计线索：落一行，便于后台追溯刷举报/被举报内容。
      audit(db, 'anonymous', 'preset.report', `preset:${id}`, { reason: reason || '' }, req.ip || '')
      return ok(res, { reportCount: preset ? preset.reportCount : 0 })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // DELETE /presets/:id → { preset }。作者软删（status='removed'）。
  app.delete('/presets/:id', (req, res) => {
    const session = requireUser(req, res)
    if (!session) return
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'INVALID_PARAMETER', '预设 id 非法')
      const preset = models.findPresetById(db, id)
      // 不存在、已下架、不是自己的：统一 404（不泄漏他人 id 是否存在）。
      if (!preset || preset.authorId !== session.user.id) return fail(res, 404, 'NOT_FOUND', '预设不存在')
      const next = models.setPresetStatus(db, id, 'removed', Math.floor(Date.now() / 1000))
      audit(db, `user:${session.user.id}`, 'preset.remove', `preset:${id}`, {}, req.ip || '')
      return ok(res, { preset: next })
    } catch (err) {
      handleError(res, err, log)
    }
  })

  // GET /me/presets?scope=&q=&page=&size= → 我的提交（含已下架）
  app.get('/me/presets', (req, res) => {
    const session = requireUser(req, res)
    if (!session) return
    try {
      const query = req.query || {}
      const scope = strField(query.scope, { max: 16 })
      if (scope && !PRESET_SCOPES.includes(scope)) {
        return fail(res, 400, 'INVALID_PARAMETER', '预设级别非法')
      }
      const keyword = strField(query.q, { max: SEARCH_MAX }) || ''
      const { page, size, offset } = pageQuery(query, { defaultSize: 20, maxSize: 50 })
      const result = models.listPresetsForUser(db, session.user.id, {
        scope: scope || '',
        keyword,
        limit: size,
        offset,
      })
      return ok(res, { items: result.items, total: result.total, page, size })
    } catch (err) {
      handleError(res, err, log)
    }
  })
}

module.exports = { installPresetRoutes, PRESET_SCOPES, DESC_MAX, PAYLOAD_MAX_BYTES, galleryEnabled }
