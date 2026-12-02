// 模块配置持久化（ADR-0039 / issue #47）。
//
// 模块配置另存一份（与固件 /modules.bin 对应），不进设备配置 blob：
//
//   Storage key: bt_module_config_<deviceId>
//   形状: { [pin]: <moduleConfigObj> }
//
// moduleConfigObj 形状（与 moduleCodec 编解码对象同源）：
//   {
//     channelCount: 1..4,
//     stepCount: 1..5,
//     steps: [
//       { duration: 1..60, fade: 0..255, loopMode: 0|1|2,
//         moduleEffect: null | { name: 'CHASE'|'NAV', params: {} },
//         channels: [ { effect: null | 'SOLID'|..., params: {} }, ... ]
//       }
//     ]
//   }
//
// 模块线引脚切回灯带时**保留**该配置（与 pin.power / 灯组保留语义一致），
// 仅在显式重新配置时覆盖。缺省（从未配置过）返回 null。
//
// 依赖 wx Storage（Jest 下用 wx-mock），不 import wx，双端可用。

'use strict'

const STORAGE_PREFIX = 'bt_module_config_'

function _wx() {
  if (typeof wx === 'undefined') {
    throw new Error('moduleStore requires the wx runtime (call it inside miniprogram or install wx-mock in tests)')
  }
  return wx
}

function _key(deviceId) {
  return `${STORAGE_PREFIX}${deviceId}`
}

// 进程内缓存：与 deviceStore 同一模式（globalThis 槽），避免 isolateModules 副本间快照错位。
const CACHE_KEY = '__btModuleConfigsCache'
function _cacheRoot() {
  return typeof globalThis !== 'undefined' ? globalThis : global
}
function _getCache() {
  return _cacheRoot()[CACHE_KEY] || null
}
function _setCache(cache) {
  _cacheRoot()[CACHE_KEY] = cache
}

function _readAll(deviceId) {
  const cached = _getCache()
  if (cached && cached[deviceId] !== undefined) return cached[deviceId]
  const raw = _wx().getStorageSync(_key(deviceId))
  let map = {}
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed
    } catch (e) {
      map = {} // 损坏存储视为空
    }
  }
  // 合并进缓存（不覆盖其他设备的条目）
  const all = _getCache() || {}
  all[deviceId] = map
  _setCache(all)
  return map
}

function _writeAll(deviceId, map) {
  const all = _getCache() || {}
  all[deviceId] = map
  _setCache(all)
  _wx().setStorageSync(_key(deviceId), JSON.stringify(map))
}

// 读某引脚的模块配置；未配置过返回 null。
function getModuleConfig(deviceId, pin) {
  if (!deviceId || !Number.isInteger(pin)) return null
  const map = _readAll(deviceId)
  const v = map[String(pin)]
  return v === undefined ? null : v
}

// 写某引脚的模块配置（合并进该设备的 map，其它引脚原样保留）。
function saveModuleConfig(deviceId, pin, obj) {
  if (!deviceId || !Number.isInteger(pin)) return
  const map = _readAll(deviceId)
  map[String(pin)] = obj
  _writeAll(deviceId, map)
}

// 删某引脚的模块配置（切回灯带时通常不删，保留配置；此函数供“重置”用途）。
function removeModuleConfig(deviceId, pin) {
  if (!deviceId || !Number.isInteger(pin)) return
  const map = _readAll(deviceId)
  if (map[String(pin)] === undefined) return
  delete map[String(pin)]
  _writeAll(deviceId, map)
}

// 测试钩子：清掉进程内缓存（Storage mock 每个测试重建，缓存必须同步失效）。
function resetModuleStore() {
  _cacheRoot()[CACHE_KEY] = null
}

module.exports = {
  STORAGE_PREFIX,
  getModuleConfig,
  saveModuleConfig,
  removeModuleConfig,
  resetModuleStore,
}
