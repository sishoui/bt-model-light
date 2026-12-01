// 微信内容安全检测（ADR-0038 §9）：提交预设时检查名称/描述。
//
// 为什么放在服务端代调：`security.msgSecCheck` 要求 access_token，而 AppSecret
// 只在服务端（deploy/server.env → /etc/bt-light/api.env）。小程序直连做不了。
//
// 失败策略（关键取舍）：**检测接口本身出错时放行**。理由是内容安全是"额外的
// 合规闸门"，不是业务正确性；微信侧抖动或凭据过期时不该让用户完全无法发布。
// 但命中判定（errcode 87014）一定拒。这与"登录可选、BLE 不能被网络卡死"
// 同一套可用性优先原则（ADR-0035 §1）。
//
// 关闭开关：`WX_MSGSEC_ENABLED=0` 时整段跳过（本地开发/无资质阶段用）。

'use strict'

const WX_TOKEN_URL = 'https://api.weixin.qq.com/cgi-bin/token'
const WX_MSGSEC_URL = 'https://api.weixin.qq.com/wxa/msg_sec_check'

// access_token 缓存：微信侧有效期 7200s，这里留 5 分钟余量。
let _tokenCache = { token: '', expiresAt: 0 }

function _nowMs() {
  return Date.now()
}

async function getAccessToken(appId, appSecret, fetchImpl) {
  if (_tokenCache.token && _tokenCache.expiresAt > _nowMs()) return _tokenCache.token
  const url =
    `${WX_TOKEN_URL}?grant_type=client_credential` +
    `&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`
  const res = await fetchImpl(url, { method: 'GET' })
  if (!res.ok) {
    const e = new Error(`微信凭据服务不可用（HTTP ${res.status}）`)
    e.status = 502
    throw e
  }
  const payload = await res.json()
  if (!payload || !payload.access_token) {
    const e = new Error('微信未返回 access_token')
    e.status = 502
    throw e
  }
  const ttl = Math.max(60, Number(payload.expires_in) || 7200) - 300
  _tokenCache = { token: payload.access_token, expiresAt: _nowMs() + ttl * 1000 }
  return _tokenCache.token
}

// 检测一段文本。返回 { pass: true } / { pass: false, message }。
// 参数：appId/appSecret 来自 cfg；deps.fetch 供测试注入。
async function msgSecCheck({ appId, appSecret, openid, scene, content }, deps) {
  const fetchImpl = (deps && deps.fetch) || globalThis.fetch
  const text = String(content || '').trim()
  if (!text) return { pass: true }
  if (!appId || !appSecret) return { pass: true } // 未配置凭据：放行（同 §失败策略）
  if (!fetchImpl) return { pass: true }

  let token
  try {
    token = await getAccessToken(appId, appSecret, fetchImpl)
  } catch (e) {
    return { pass: true } // 凭据服务不可用：放行
  }

  const url = `${WX_MSGSEC_URL}?access_token=${encodeURIComponent(token)}`
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: text,
        version: 2,
        scene: scene === undefined ? 1 : scene,
        openid: openid || undefined,
      }),
    })
    if (!res.ok) return { pass: true }
    const payload = await res.json()
    if (payload && payload.errcode === 87014) {
      return { pass: false, message: '名称或描述包含违规内容，请修改后重试' }
    }
    // 其它 errcode（含 token 失效）一律放行：合规闸门不该变成发布阻塞。
    return { pass: true }
  } catch (e) {
    return { pass: true }
  }
}

// 测试钩子：清 access_token 缓存。
function resetMsgSecCache() {
  _tokenCache = { token: '', expiresAt: 0 }
}

module.exports = { getAccessToken, msgSecCheck, resetMsgSecCache }
