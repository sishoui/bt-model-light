// 模块配置客户端（0x0C 写 / 0x0D 读，ADR-0039 §6/§12）。
//
// 固件端这两个命令的语义（protocol/frame-spec.md）：
//   - 0x0C 负载 = [pin][模块 CONFIG payload]；成功回 STATUS_NOTIFY OK
//     （code 回显 0x0C），失败回 ERROR（0x04 参数非法 / 0x02 不支持）。
//   - 0x0D 负载 = [pin]；成功回**同码命令帧** cmd=0x0D，负载 = [pin][CONFIG]。
//
// 不支持时的降级（issue #44 的验收项）：
//   旧固件（protocol < 1.3）不认识这两个命令码，按 ADR-0009 回
//   `0x02 不支持的命令`。本模块把它归一成 `MODULE_UNSUPPORTED` 错误，
//   页面据此显示「该设备不支持外设模块」并禁用模块类型，而不是把裸错误码
//   丢给用户（同 ADR-0026 的口径）。
//
// 等待应答的写法与 otaClient 一致：先挂监听再发命令（OK 可能先于
// sendCmd resolve 到达），超时即失败。BLE 写本身由 bleClient 串行化。

'use strict'

const { getCurrentBleClient } = require('./bleClient')
const { CMD, ERR } = require('./protocol_gen')
const { friendlyMessage } = require('./errorHandler')

// 归一化后的「固件不支持外设模块」错误码（不是协议错误码，页面用 isModuleUnsupported 判断）。
const MODULE_UNSUPPORTED = 'MODULE_UNSUPPORTED'
const MODULE_UNSUPPORTED_MESSAGE = '该设备不支持外设模块'

const PIN_COUNT = 8
const PAYLOAD_MAX = 255
const DEFAULT_TIMEOUT_MS = 4000

function moduleUnsupportedError() {
  const e = new Error(MODULE_UNSUPPORTED_MESSAGE)
  e.code = MODULE_UNSUPPORTED
  e.unsupported = true
  return e
}

function protocolError(code) {
  if (code === ERR.UNSUPPORTED_COMMAND) return moduleUnsupportedError()
  const e = new Error(friendlyMessage(code))
  e.code = code
  return e
}

function isModuleUnsupported(err) {
  return !!err && (err.code === MODULE_UNSUPPORTED || err.code === ERR.UNSUPPORTED_COMMAND)
}

// 发一条命令并等应答。`accept` 决定什么算成功：
//   accept.status(evt) -> 非 undefined 即成功结果（OK 事件）
//   accept.frame(evt)  -> 非 undefined 即成功结果（同码命令帧）
// 任何 ERROR 事件都按协议错误失败（0x02 归一成 MODULE_UNSUPPORTED）。
function _sendAndWait(client, cmd, payload, accept, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false
    let timer = null
    const offs = []
    const finish = (fn, value) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      for (const off of offs) {
        try {
          off()
        } catch (e) {
          /* 退订异常不影响结果 */
        }
      }
      fn(value)
    }
    offs.push(
      client.onStatus((evt) => {
        if (evt.type === 'error') {
          finish(reject, protocolError(evt.code))
          return
        }
        if (accept.status) {
          const value = accept.status(evt)
          if (value !== undefined) finish(resolve, value)
        }
      })
    )
    if (accept.frame && typeof client.onFrame === 'function') {
      offs.push(
        client.onFrame((evt) => {
          const value = accept.frame(evt)
          if (value !== undefined) finish(resolve, value)
        })
      )
    }
    timer = setTimeout(
      () => finish(reject, new Error('等待设备应答超时')),
      timeoutMs || DEFAULT_TIMEOUT_MS
    )

    Promise.resolve()
      .then(() => client.sendCmd(cmd, payload))
      .catch((err) => {
        // sendCmd 失败时监听还挂着，先收掉再上报原始错误。
        finish(reject, err)
      })
  })
}

// 0x0C/0x0D 在 protocol 1.3 引入。更旧的固件即使还能连上（例如 VERSION
// 尚未到达、或未来放宽版本门禁），也没有这两个命令码，一律按"不支持外设
// 模块"降级——这是 issue #44 要求的用户可见行为。
//
// 注意：ADR-0009 的严格主次匹配会在更宏观的层面拦下旧固件（首页弹"版本
// 不兼容"）；本模块的版本判定保证模块编辑器得到的是**动作层面的**明确
// 结论，而不是让用户去猜"为什么模块选项没反应"。
const MODULE_CONFIG_MIN_PROTOCOL = { major: 1, minor: 3 }

function parseProtocol(text) {
  const m = /^(\d+)\.(\d+)$/.exec(String(text || '').trim())
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null
}

// 已知固件版本低于 1.3 → 该设备不支持外设模块。
function _assertFirmwareSupports(client) {
  // 版本协商已判定不兼容：sendCmd 会拒绝一切命令，对模块功能来说结论相同。
  if (client && client.compatible === false) throw moduleUnsupportedError()

  const info = client && client.versionInfo
  const ver = info && parseProtocol(info.protocol)
  if (!ver) return // 版本未知：发出去让固件自己回（0x02 也会被归一）
  const min = MODULE_CONFIG_MIN_PROTOCOL
  if (ver.major < min.major || (ver.major === min.major && ver.minor < min.minor)) {
    throw moduleUnsupportedError()
  }
}

function _resolveClient(client) {
  const c = client || getCurrentBleClient()
  if (!c || !c.connected) throw new Error('设备未连接')
  return c
}

function _checkPin(pin) {
  if (!Number.isInteger(pin) || pin < 0 || pin >= PIN_COUNT) {
    throw new RangeError(`引脚索引越界：${pin}`)
  }
}

function _checkConfig(config) {
  const bytes = config ? Array.from(config) : []
  if (bytes.length === 0 || bytes.length > PAYLOAD_MAX) {
    throw new RangeError(`模块配置长度非法：${bytes.length}`)
  }
  return bytes
}

// 写入某引脚的模块 CONFIG payload（不含引脚字节）。成功后 resolve。
// opts: { client, timeoutMs }（client 缺省取 bleClient 单例，便于页面直接调用）
async function writeModuleConfig(pin, config, opts) {
  _checkPin(pin)
  const bytes = _checkConfig(config)
  const client = _resolveClient(opts && opts.client)
  _assertFirmwareSupports(client)
  await _sendAndWait(
    client,
    CMD.WRITE_MODULE_CONFIG,
    [pin].concat(bytes),
    {
      status: (evt) => (evt.type === 'ok' && evt.code === CMD.WRITE_MODULE_CONFIG ? true : undefined),
    },
    opts && opts.timeoutMs
  )
  return true
}

// 读回某引脚的模块 CONFIG payload（不含引脚字节）。返回 Uint8Array 拷贝；
// 该引脚没有已保存的配置时固件回 0x04，本函数以该错误 reject。
// opts: { client, timeoutMs }
async function readModuleConfig(pin, opts) {
  _checkPin(pin)
  const client = _resolveClient(opts && opts.client)
  _assertFirmwareSupports(client)
  const result = await _sendAndWait(
    client,
    CMD.READ_MODULE_CONFIG,
    [pin],
    {
      frame: (evt) => {
        if (evt.cmd !== CMD.READ_MODULE_CONFIG) return undefined
        const p = evt.payload
        if (!p || p.length < 1) return undefined
        // 回包首字节应等于请求引脚；不符说明是别的引脚的迟到应答，忽略。
        if (p[0] !== pin) return undefined
        return p.slice(1)
      },
    },
    opts && opts.timeoutMs
  )
  return result
}

module.exports = {
  MODULE_UNSUPPORTED,
  MODULE_CONFIG_MIN_PROTOCOL,
  MODULE_UNSUPPORTED_MESSAGE,
  PIN_COUNT,
  PAYLOAD_MAX,
  DEFAULT_TIMEOUT_MS,
  isModuleUnsupported,
  writeModuleConfig,
  readModuleConfig,
}
