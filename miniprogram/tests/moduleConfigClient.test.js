// Jest 单测：miniprogram/utils/moduleConfigClient.js（issue #44）。
//
// 覆盖：
//   - 0x0C 写：负载 = [pin][CONFIG payload]，OK(code 回显 0x0C) 后 resolve；
//   - 0x0D 读：请求 [pin]，同码命令帧回 [pin][CONFIG]，返回的字节与写入一致；
//   - 旧固件回 0x02 → 归一成 MODULE_UNSUPPORTED（「该设备不支持外设模块」），
//     写/读两条路径都要降级；
//   - 0x04 参数非法透传协议错误码与友好文案；
//   - 超时 / 未连接 / 引脚越界 / 空配置；
//   - 迟到/错引脚的 0x0D 帧被忽略。

'use strict'

const { CMD, ERR } = require('../utils/protocol_gen')
const { friendlyMessage } = require('../utils/errorHandler')
const moduleConfigClient = require('../utils/moduleConfigClient')

// 最小 fake BLE client：只实现本模块用到的接缝。
function createFakeClient() {
  const statusSubs = new Set()
  const frameSubs = new Set()
  return {
    connected: true,
    sent: [],
    async sendCmd(cmd, payload) {
      this.sent.push({ cmd, payload: Array.from(payload) })
    },
    onStatus(fn) {
      statusSubs.add(fn)
      return () => statusSubs.delete(fn)
    },
    onFrame(fn) {
      frameSubs.add(fn)
      return () => frameSubs.delete(fn)
    },
    emitStatus(evt) {
      for (const fn of [...statusSubs]) fn(evt)
    },
    emitFrame(evt) {
      for (const fn of [...frameSubs]) fn(evt)
    },
    statusSubscriberCount() {
      return statusSubs.size
    },
    frameSubscriberCount() {
      return frameSubs.size
    },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('moduleConfigClient', () => {
  let client

  beforeEach(() => {
    client = createFakeClient()
  })

  // ---- 写 ---------------------------------------------------------------

  test('write：负载 = [pin][CONFIG payload]，OK(code=0x0C) 后 resolve', async () => {
    const cfg = [0x01, 0x01, 0x01, 0x01, 0x20, 0x01, 0x80]
    const done = moduleConfigClient.writeModuleConfig(3, cfg, { client })
    await flush()
    expect(client.sent).toEqual([{ cmd: CMD.WRITE_MODULE_CONFIG, payload: [3].concat(cfg) }])

    client.emitStatus({ type: 'ok', code: CMD.WRITE_MODULE_CONFIG })
    await expect(done).resolves.toBe(true)
    // 应答后监听收干净，不累积。
    expect(client.statusSubscriberCount()).toBe(0)
    expect(client.frameSubscriberCount()).toBe(0)
  })

  test('write：旧固件回 0x02 → MODULE_UNSUPPORTED（「该设备不支持外设模块」）', async () => {
    const done = moduleConfigClient.writeModuleConfig(0, [0x01], { client })
    await flush()
    client.emitStatus({ type: 'error', code: ERR.UNSUPPORTED_COMMAND })

    await expect(done).rejects.toMatchObject({
      code: moduleConfigClient.MODULE_UNSUPPORTED,
      message: '该设备不支持外设模块',
      unsupported: true,
    })
    // 归一化后的错误必须被 isModuleUnsupported 认出来（页面据此降级）。
    const err = await done.catch((e) => e)
    expect(moduleConfigClient.isModuleUnsupported(err)).toBe(true)
  })

  test('write：0x04 参数非法透传协议错误码 + 友好文案', async () => {
    const done = moduleConfigClient.writeModuleConfig(0, [0x01], { client })
    await flush()
    client.emitStatus({ type: 'error', code: ERR.INVALID_PARAMETER })

    await expect(done).rejects.toMatchObject({
      code: ERR.INVALID_PARAMETER,
      message: friendlyMessage(ERR.INVALID_PARAMETER),
    })
  })

  test('write：引脚越界 / 空配置 / 超长配置在发出前就拒绝', async () => {
    await expect(moduleConfigClient.writeModuleConfig(8, [0x01], { client })).rejects.toThrow(
      RangeError
    )
    await expect(moduleConfigClient.writeModuleConfig(-1, [0x01], { client })).rejects.toThrow(
      RangeError
    )
    await expect(moduleConfigClient.writeModuleConfig(0, [], { client })).rejects.toThrow(RangeError)
    await expect(
      moduleConfigClient.writeModuleConfig(0, new Array(256).fill(0), { client })
    ).rejects.toThrow(RangeError)
    expect(client.sent).toHaveLength(0)
    expect(client.statusSubscriberCount()).toBe(0)
  })

  test('write：未连接时拒绝，不注册监听', async () => {
    client.connected = false
    await expect(moduleConfigClient.writeModuleConfig(0, [0x01], { client })).rejects.toThrow(
      '设备未连接'
    )
    expect(client.statusSubscriberCount()).toBe(0)
  })

  test('write/read：已协商到旧固件协议（1.2）→ 直接降级，不发命令', async () => {
    client.versionInfo = { protocol: '1.2', firmware: '0.4' }
    await expect(moduleConfigClient.writeModuleConfig(0, [0x01], { client })).rejects.toMatchObject(
      { code: moduleConfigClient.MODULE_UNSUPPORTED, unsupported: true }
    )
    await expect(moduleConfigClient.readModuleConfig(0, { client })).rejects.toMatchObject({
      code: moduleConfigClient.MODULE_UNSUPPORTED,
    })
    expect(client.sent).toHaveLength(0)
  })

  test('write/read：版本协商判为不兼容（compatible=false）→ 直接降级', async () => {
    client.compatible = false
    await expect(moduleConfigClient.writeModuleConfig(0, [0x01], { client })).rejects.toMatchObject(
      { code: moduleConfigClient.MODULE_UNSUPPORTED }
    )
    expect(client.sent).toHaveLength(0)
  })

  test('write/read：固件协议 1.3 时正常发命令', async () => {
    client.versionInfo = { protocol: '1.3', firmware: '0.5' }
    const done = moduleConfigClient.writeModuleConfig(0, [0x01], { client })
    await flush()
    expect(client.sent).toEqual([{ cmd: CMD.WRITE_MODULE_CONFIG, payload: [0, 0x01] }])
    client.emitStatus({ type: 'ok', code: CMD.WRITE_MODULE_CONFIG })
    await expect(done).resolves.toBe(true)
  })

  // ---- 读 ---------------------------------------------------------------

  test('read：请求 [pin]，同码帧回 [pin][CONFIG] → 返回的字节与写入一致', async () => {
    const cfg = [0x01, 0x01, 0x02, 0x01, 0x20, 0x01, 0x7f, 0x21, 0x05, 1, 2, 3, 4, 5]
    const done = moduleConfigClient.readModuleConfig(5, { client })
    await flush()
    expect(client.sent).toEqual([{ cmd: CMD.READ_MODULE_CONFIG, payload: [5] }])

    client.emitFrame({
      cmd: CMD.READ_MODULE_CONFIG,
      seq: 7,
      payload: Uint8Array.from([5].concat(cfg)),
    })
    const got = await done
    expect(Array.from(got)).toEqual(cfg)
    expect(client.statusSubscriberCount()).toBe(0)
    expect(client.frameSubscriberCount()).toBe(0)
  })

  test('read：别的引脚的迟到 0x0D 帧被忽略', async () => {
    const done = moduleConfigClient.readModuleConfig(2, { client })
    await flush()

    client.emitFrame({ cmd: CMD.READ_MODULE_CONFIG, seq: 1, payload: Uint8Array.from([3, 0xaa]) })
    client.emitFrame({ cmd: CMD.WRITE_MODULE_CONFIG, seq: 2, payload: Uint8Array.from([2, 0xbb]) })

    client.emitFrame({ cmd: CMD.READ_MODULE_CONFIG, seq: 3, payload: Uint8Array.from([2, 0xcc]) })
    const got = await done
    expect(Array.from(got)).toEqual([0xcc])
  })

  test('read：旧固件回 0x02 → MODULE_UNSUPPORTED', async () => {
    const done = moduleConfigClient.readModuleConfig(0, { client })
    await flush()
    client.emitStatus({ type: 'error', code: ERR.UNSUPPORTED_COMMAND })

    await expect(done).rejects.toMatchObject({
      code: moduleConfigClient.MODULE_UNSUPPORTED,
      unsupported: true,
    })
  })

  // ---- 超时 -------------------------------------------------------------

  test('应答超时 → reject，监听被清理', async () => {
    jest.useFakeTimers()
    try {
      const done = moduleConfigClient.writeModuleConfig(0, [0x01], {
        client,
        timeoutMs: 50,
      })
      const expectation = expect(done).rejects.toThrow('等待设备应答超时')
      await Promise.resolve() // 让 sendCmd 的微任务跑完
      jest.advanceTimersByTime(60)
      await expectation
      expect(client.statusSubscriberCount()).toBe(0)
      expect(client.frameSubscriberCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})
