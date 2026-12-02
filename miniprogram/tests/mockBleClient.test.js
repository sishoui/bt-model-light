// Jest 单测：模拟 BLE 客户端（utils/mockBleClient.js）的模块配置语义。
//
// 模拟客户端不是"玩具"：页面在模拟模式下走的代码路径与真机相同，所以它对
// 0x0C/0x0D 的应答必须与固件一致（frame-spec.md）——OK 回显命令码、0x0D
// 回同码命令帧、没写过的引脚回 0x04。否则 #47 的模块编辑器在模拟模式下
// 会一直等到超时，而真机上是好的。

'use strict'

const { CMD, ERR } = require('../utils/protocol_gen')
const { createSimBleClient, SIM_DEVICE_ID } = require('../utils/mockBleClient')
const moduleConfigClient = require('../utils/moduleConfigClient')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('mockBleClient 模块配置', () => {
  let client

  beforeEach(async () => {
    client = createSimBleClient()
    await client.connect(SIM_DEVICE_ID)
  })

  afterEach(async () => {
    await client.disconnect()
  })

  test('0x0C 写入后 0x0D 原样读回', async () => {
    const cfg = [0x01, 0x01, 0x02, 0x01, 0x20, 0x01, 0x80, 0x21, 0x05, 1, 2, 3, 4, 5]
    await moduleConfigClient.writeModuleConfig(2, cfg, { client, timeoutMs: 1000 })

    const got = await moduleConfigClient.readModuleConfig(2, { client, timeoutMs: 1000 })
    expect(Array.from(got)).toEqual(cfg)
  })

  test('没写过的引脚读回 0x04（与固件同口径）', async () => {
    await expect(
      moduleConfigClient.readModuleConfig(5, { client, timeoutMs: 1000 })
    ).rejects.toMatchObject({ code: ERR.INVALID_PARAMETER })
  })

  test('空负载 / 缺引脚按参数非法处理', async () => {
    await expect(
      moduleConfigClient.writeModuleConfig(1, [], { client })
    ).rejects.toThrow(RangeError) // 客户端侧先拦
    // 绕过客户端校验直接发：mock 侧回 0x04。
    const waitError = new Promise((resolve) => {
      const off = client.onStatus((evt) => {
        if (evt.type === 'error') {
          off()
          resolve(evt.code)
        }
      })
    })
    await client.sendCmd(CMD.WRITE_MODULE_CONFIG, [1])
    await expect(waitError).resolves.toBe(ERR.INVALID_PARAMETER)
  })

  test('别的命令的 OK 回显各自的命令码', async () => {
    const codes = []
    const off = client.onStatus((evt) => {
      if (evt.type === 'ok') codes.push(evt.code)
    })
    await client.sendCmd(CMD.APPLY, [])
    await client.sendCmd(CMD.SET_POWER, [1])
    await sleep(80)
    off()
    expect(codes).toEqual([CMD.APPLY, CMD.SET_POWER])
  })
})
