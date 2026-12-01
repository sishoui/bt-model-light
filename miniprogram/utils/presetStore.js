// 本机预设持久化（ADR-0038）。
//
// 预设是把配置的某一级存下来、之后一键套到别处。五级粒度与数据模型同构：
//   device 整机 / pin 引脚 / group 灯组 / step 阶段 / effect 灯效
//
// 本文件只管**本机**这一轨（Storage），不联网、不登录也能用：
//   bt_presets_local = [{ id, scope, name, description, payload, schemaVersion,
//                         meta, source, createdAt }]
//
// 与广场（服务端 presets 表）的关系：两段式——「存为预设」只写这里，
// 本机列表里再单独「发布到广场」。理由是 BLE 离线优先（ADR-0038 §2）：
// 发布失败不该丢用户刚调好的配置。
//
// payload 是 JSON 片段，不是 wire blob（低四级没有 wire 格式）；结构校验在
// configCodec.validatePresetPayload，本文件只管存取与元数据。
//
// 与 deviceStore 同样的约束：只通过全局 wx 访问 Storage（不 import wx），
// 便于 Jest 双端运行；缓存走 globalThis 槽而不是模块级变量（页面经
// jest.isolateModules 加载时与测试各持一份模块副本）。

'use strict'

const STORAGE_KEY_PRESETS = 'bt_presets_local'

// 名称/描述上限与后端口径一致（server/src/http.js 的 name/description 常量）。
const NAME_MAX = 32
const DESC_MAX = 100
// 单条预设的 payload 上限（序列化后字节）。后端同口径拒收，这里先拦。
const PAYLOAD_MAX_BYTES = 16 * 1024

const CACHE_KEY = '__btPresetsCache'

function _cacheRoot() {
  return typeof globalThis !== 'undefined' ? globalThis : global
}

function _wx() {
  if (typeof wx === 'undefined') {
    throw new Error('presetStore requires the wx runtime (call it inside miniprogram or install wx-mock in tests)')
  }
  return wx
}

// 读本机预设；损坏（非 JSON / 非数组）按空表处理（ADR-0026 容错）。
function _read() {
  const cached = _cacheRoot()[CACHE_KEY]
  if (cached) return cached
  const raw = _wx().getStorageSync(STORAGE_KEY_PRESETS)
  let arr = []
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed.filter((p) => p && p.id && p.scope)
    } catch (e) {
      arr = []
    }
  }
  _cacheRoot()[CACHE_KEY] = arr
  return arr
}

function _write(list) {
  _cacheRoot()[CACHE_KEY] = list
  _wx().setStorageSync(STORAGE_KEY_PRESETS, JSON.stringify(list))
}

// 本地唯一 id：时间戳 + 随机后缀（同 deviceStore._genId）。
function _genId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function _byteLength(str) {
  // 小程序环境有 TextEncoder/unescape 差异；用 UTF-8 估算（中文 3 字节）。
  return JSON.stringify(str || '').length
}

// 截断到上限（中文按字符计，与后端 substring 口径一致）。
function _clip(s, max) {
  const v = String(s === undefined || s === null ? '' : s)
  return v.length > max ? v.slice(0, max) : v
}

// ---- 元数据规范化 -----------------------------------------------------------

// 把调用方给的草稿补齐成一条完整记录。不校验 payload 结构（那是 configCodec 的事），
// 只保证字段齐全、长度合规、体积可控；超体积返回 null 由调用方提示。
function normalizePreset(draft) {
  const d = draft || {}
  const payload = d.payload === undefined ? null : d.payload
  // 数组也是 object，但预设载荷必须是结构体（五级各自的对象形状）。
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (_byteLength(payload) > PAYLOAD_MAX_BYTES) return null
  return {
    id: d.id || _genId(),
    scope: d.scope,
    name: _clip(d.name, NAME_MAX) || '未命名预设',
    description: _clip(d.description, DESC_MAX),
    payload: JSON.parse(JSON.stringify(payload)),
    // 来源版本：套用前比对，高于本机 CONFIG_VERSION 拒绝（ADR-0038 §4）。
    schemaVersion: Number.isInteger(d.schemaVersion) ? d.schemaVersion : 1,
    // 来源信息（灯珠数/固件版本等），只用于兼容提示与展示。
    meta: d.meta && typeof d.meta === 'object' ? d.meta : {},
    // 'local' = 只在本机；发布成功后记下广场 id，便于"已发布"标记。
    source: d.source === 'gallery' ? { kind: 'gallery', presetId: d.sourceId || null } : { kind: 'local' },
    createdAt: d.createdAt || Date.now(),
  }
}

// ---- CRUD -------------------------------------------------------------------

// 列出本机预设（scope 缺省 = 全部）。按创建时间倒序（最新在前）。
function listPresets(scope) {
  const all = _read().slice()
  const out = scope ? all.filter((p) => p.scope === scope) : all
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

function getPreset(id) {
  return _read().find((p) => p.id === id) || null
}

// 新增：返回落盘记录；payload 非法/超体积返回 null（调用方提示）。
function addPreset(draft) {
  const entry = normalizePreset(draft)
  if (!entry) return null
  const list = _read().slice()
  list.push(entry)
  _write(list)
  return entry
}

// 覆盖更新（只允许改名称/描述/元数据——payload 不可编辑，ADR-0038 §10）。
function updatePreset(id, patch) {
  const list = _read().slice()
  const idx = list.findIndex((p) => p.id === id)
  if (idx < 0) return null
  const next = Object.assign({}, list[idx])
  if (patch && patch.name !== undefined) next.name = _clip(patch.name, NAME_MAX) || next.name
  if (patch && patch.description !== undefined) next.description = _clip(patch.description, DESC_MAX)
  if (patch && patch.meta !== undefined && patch.meta && typeof patch.meta === 'object') {
    next.meta = patch.meta
  }
  list[idx] = next
  _write(list)
  return next
}

function removePreset(id) {
  const list = _read()
  const next = list.filter((p) => p.id !== id)
  if (next.length === list.length) return false
  _write(next)
  return true
}

// 发布成功后回填广场 id（本机条目仍是真相源，广场只是镜像）。
function markPublished(id, galleryId) {
  const list = _read().slice()
  const idx = list.findIndex((p) => p.id === id)
  if (idx < 0) return null
  list[idx] = Object.assign({}, list[idx], { source: { kind: 'gallery', presetId: galleryId || null } })
  _write(list)
  return list[idx]
}

// 测试钩子：清缓存（Storage mock 每测试重建，缓存必须同步失效）。
function resetPresetStore() {
  _cacheRoot()[CACHE_KEY] = null
}

module.exports = {
  STORAGE_KEY_PRESETS,
  NAME_MAX,
  DESC_MAX,
  PAYLOAD_MAX_BYTES,
  normalizePreset,
  listPresets,
  getPreset,
  addPreset,
  updatePreset,
  removePreset,
  markPublished,
  resetPresetStore,
}
