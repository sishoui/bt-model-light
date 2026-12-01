// 预设广场 API 客户端（ADR-0038）：本机预设 ↔ 服务端 presets 表。
//
// 与本机轨（presetStore）的分工：
//   presetStore  不登录、不联网，是「存为预设」的唯一落点；
//   本文件        只负责广场：浏览 / 发布 / 举报 / 删除 / 我的。
//
// 发布是**独立动作**（两段式，ADR-0038 §2）：本机存好之后由用户显式点发布，
// 失败不影响本机那份。发布成功回填广场 id（presetStore.markPublished）。
//
// 广场开关（ADR-0038 §9，微信 UGC 合规）：默认关闭，只开本机预设。
// 远程/运行时三种口子，优先级从高到低：
//   1. Storage `bt_gallery_enabled`（'1'/'0'）——调试与灰度用，改完立即生效；
//   2. 服务端 `/presets/status` 返回的 enabled（资质过审后由后台打开）；
//   3. 默认 false。
// 入口在「我的 → 预设广场」；关闭时该行显示不可用，不报错也不留空白页。

'use strict'

const apiClient = require('./apiClient')
const presetStore = require('./presetStore')
const { scopeLabel } = require('./presetPreview')
const { validatePresetPayload, CONFIG_VERSION } = require('./configCodec')

const GALLERY_SWITCH_KEY = 'bt_gallery_enabled'
// 广场开关的服务端缓存（一次会话内不反复问；下拉刷新会重查）。
let _remoteEnabled = null

function _wx() {
  if (typeof wx === 'undefined') {
    throw new Error('presetApi requires the wx runtime (call it inside miniprogram or install wx-mock in tests)')
  }
  return wx
}

// 本地覆写：'1' 强制开、'0' 强制关、其它值跟随服务端。
function getLocalOverride() {
  const raw = _wx().getStorageSync(GALLERY_SWITCH_KEY)
  if (raw === '1' || raw === 1 || raw === true) return true
  if (raw === '0' || raw === 0 || raw === false) return false
  return null
}

function setLocalOverride(on) {
  if (on === null || on === undefined) _wx().removeStorageSync(GALLERY_SWITCH_KEY)
  else _wx().setStorageSync(GALLERY_SWITCH_KEY, on ? '1' : '0')
}

// 广场是否可用：本地覆写 → 服务端 → 默认关。
// 不做网络请求，只用已缓存的服务端结论（首帧渲染要同步返回）。
function isGalleryEnabled() {
  const local = getLocalOverride()
  if (local !== null) return local
  return _remoteEnabled === true
}

// 主动刷新服务端开关（页面 onShow 调用；失败保持原值，不阻塞 UI）。
function refreshGalleryEnabled() {
  const local = getLocalOverride()
  if (local !== null) return Promise.resolve(local)
  return apiClient
    .request('/presets/status')
    .then((res) => {
      _remoteEnabled = !!(res && res.enabled)
      return _remoteEnabled
    })
    .catch(() => _remoteEnabled === true)
}

// 测试钩子：清掉服务端开关缓存。
function resetGalleryCache() {
  _remoteEnabled = null
}

// ---- 浏览 -------------------------------------------------------------------

// 列表：scope/sort/q/page/size。返回 { items, total, page, size }。
function listPresets(opts) {
  const o = opts || {}
  const params = []
  if (o.scope) params.push(`scope=${encodeURIComponent(o.scope)}`)
  if (o.sort) params.push(`sort=${encodeURIComponent(o.sort)}`)
  if (o.q) params.push(`q=${encodeURIComponent(o.q)}`)
  if (o.page) params.push(`page=${encodeURIComponent(o.page)}`)
  if (o.size) params.push(`size=${encodeURIComponent(o.size)}`)
  const qs = params.length ? `?${params.join('&')}` : ''
  return apiClient.request(`/presets${qs}`).then(_normalizeList)
}

function getPreset(id) {
  return apiClient.request(`/presets/${encodeURIComponent(id)}`).then((res) => (res && res.preset) || null)
}

function _normalizeList(res) {
  const items = (res && Array.isArray(res.items) ? res.items : []).map((p) =>
    Object.assign({}, p, {
      // 列表里直接给可读的级别名（模板不做映射）。
      scopeLabel: scopeLabel(p.scope),
    })
  )
  return {
    items,
    total: (res && res.total) || items.length,
    page: (res && res.page) || 1,
    size: (res && res.size) || items.length,
  }
}

// ---- 发布 -------------------------------------------------------------------

// 发布本机预设：先在本机再校验一遍（服务端不解析载荷，这里是最后一道门），
// 成功后回填广场 id 并返回服务端条目。
function publishLocalPreset(localId) {
  const preset = presetStore.getPreset(localId)
  if (!preset) return Promise.reject(new Error('本机预设不存在'))
  const verr = validatePresetPayload(preset.scope, preset.payload)
  if (verr) return Promise.reject(new Error(verr.message))
  return apiClient
    .request('/presets', {
      method: 'POST',
      data: {
        scope: preset.scope,
        name: preset.name,
        description: preset.description,
        payload: preset.payload,
        schemaVersion: CONFIG_VERSION,
        meta: preset.meta || {},
      },
    })
    .then((res) => {
      const remote = (res && res.preset) || null
      if (remote && remote.id) presetStore.markPublished(localId, remote.id)
      return remote
    })
}

// ---- 计数 / 举报 / 删除 -----------------------------------------------------

// 应用计数 +1：best-effort（失败不阻塞本地套用，ADR-0038 §7）。
function reportApply(id) {
  return apiClient.request(`/presets/${encodeURIComponent(id)}/apply`, { method: 'POST' }).catch(() => null)
}

// 举报：累加计数，后台高亮，不自动下架。
function reportPreset(id, reason) {
  return apiClient.request(`/presets/${encodeURIComponent(id)}/report`, {
    method: 'POST',
    data: { reason: String(reason || '').slice(0, 100) },
  })
}

// 删除自己发布的：软删（status='removed'）。
function removeRemotePreset(id) {
  return apiClient.request(`/presets/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// 我的提交（含已被下架的，带 status 以便标注）。
function listMyPresets() {
  return apiClient.request('/me/presets').then(_normalizeList)
}

module.exports = {
  GALLERY_SWITCH_KEY,
  getLocalOverride,
  setLocalOverride,
  isGalleryEnabled,
  refreshGalleryEnabled,
  resetGalleryCache,
  listPresets,
  getPreset,
  publishLocalPreset,
  reportApply,
  reportPreset,
  removeRemotePreset,
  listMyPresets,
}
