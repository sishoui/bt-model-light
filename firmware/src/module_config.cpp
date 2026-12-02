// 模块配置（0x0C / 0x0D）实现。契约见 module_config.h。
//
// 校验复用模块侧解码器：mc_config_decode 与模块固件跑的是同一份
// mc_step.c。这不是"顺手复用"，而是唯一能保证两边判定一致的做法——
// 单向链路没有回程，主控若自己写一份校验，任何一处分歧都只能表现为
// "灯不亮"，且两侧各自的测试都是绿的。
//
// 上下文与同步：
//   写入/读回：BLE 回调（BTC 任务）。
//   转发/落盘：frame task。
// 两个上下文会同时碰同一份槽表，所以每次"从槽表拷一份出来再交给别人用"
// 都在极短的临界区里完成（native 构建下为空操作）。转发前先快照、落盘前
// 先快照，避免把"写了一半的 payload"编码进帧或文件；每引脚一个世代号，
// 保证发送期间到达的新写入不会被旧快照的收尾动作清掉待发标志。

#include "module_config.h"

#include <string.h>

#include "mc_step.h"
#include "module_config_persist.h"
#include "module_protocol_gen.h"
#include "protocol_gen.h"   // crc16_ccitt

#if defined(ARDUINO)
#include <Arduino.h>
static portMUX_TYPE sMux = portMUX_INITIALIZER_UNLOCKED;
#define MC_LOCK()   portENTER_CRITICAL(&sMux)
#define MC_UNLOCK() portEXIT_CRITICAL(&sMux)
#else
// native 测试是单线程的；空操作让同一份源码两种构建都成立。
#define MC_LOCK()   do { } while (0)
#define MC_UNLOCK() do { } while (0)
#endif

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

typedef struct {
    uint8_t len;                             // 0 = 该引脚无配置
    uint8_t bytes[MODULE_CONFIG_PAYLOAD_MAX];
} module_config_slot_t;

static module_config_slot_t sSlot[MODULE_LINK_PIN_COUNT];
// bit i = 1 表示引脚 i 有一份还没发出去的配置（写或恢复操作置位）。
static uint8_t sPendingForward;
// 每引脚写入世代：转发前记下，发完只清"还是这一代"的待发标志。
static uint8_t sGen[MODULE_LINK_PIN_COUNT];
// 落盘防抖（ADR-0030 同口径：一次编辑产生多次写入时只写一次 flash）。
static bool sPersistDirty;
static uint32_t sPersistDirtyAtMs;
static uint8_t sPersistGen;
static uint8_t sPersistAttempts;
// 出厂复位世代：如果复位恰好发生在一次落盘进行中，那次落盘写的是复位前的
// 内容，必须在返回后把它删掉——否则 /modules.bin 会在"复位已清空"之后
// 被 rename 复活（ADR-0030 §3 对 /config.bin 的同一问题用锁解决；这里
// 的落盘在 frame task，复位可能来自 BTC/BOOT 任务，用世代判定更轻）。
static uint8_t sResetGen;

static const uint32_t PERSIST_DEBOUNCE_MS = 600;
static const uint8_t PERSIST_MAX_ATTEMPTS = 3;

// 持久化 blob 头：magic "BTMC" + version + flags + body_len(2) + body + crc16。
#define MODULE_CONFIG_MAGIC_LE 0x434D5442u   // "BTMC"
#define MODULE_CONFIG_BLOB_VERSION 1

// ---------------------------------------------------------------------------
// 小端读写
// ---------------------------------------------------------------------------

static uint16_t rd_u16(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static void wr_u16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)(v >> 8);
}

// ---------------------------------------------------------------------------
// 校验 / 写入
// ---------------------------------------------------------------------------

mc_result_t moduleConfigWrite(uint8_t pin, bool is_module_pin,
                              const uint8_t *payload, size_t len,
                              uint32_t now_ms) {
    mc_config_t decoded;
    mc_result_t rc;

    if (pin >= MODULE_LINK_PIN_COUNT) return MC_ERR_PARAM;
    // 灯带引脚没有模块链路：写进来要么是 App 状态过期，要么是配置切换的
    // 中间态。当场拒绝，免得存下一份永远不会生效的配置。
    if (!is_module_pin) return MC_ERR_PARAM;
    if (!payload || len == 0) return MC_ERR_PARAM;
    if (len > MODULE_CONFIG_PAYLOAD_MAX) return MC_ERR_LEN;

    // 半结构校验：版本 / 模块类型 / 通道数 / 步数 / 每步效果 ID 与长度。
    // 参数值范围不在这层（module-frame-spec §11）。
    rc = mc_config_decode(payload, (mc_u8)len, &decoded);
    if (rc != MC_OK) return rc;

    MC_LOCK();
    memcpy(sSlot[pin].bytes, payload, len);
    sSlot[pin].len = (uint8_t)len;
    sGen[pin]++;
    sPendingForward |= (uint8_t)(1u << pin);
    sPersistDirty = true;
    sPersistDirtyAtMs = now_ms;
    sPersistGen++;
    sPersistAttempts = 0;
    MC_UNLOCK();
    return MC_OK;
}

mc_result_t moduleConfigHandleWrite(const uint8_t *payload, size_t len,
                                    uint8_t pin_mask, uint32_t now_ms) {
    if (!payload || len < 2) return MC_ERR_PARAM;   // [pin][payload...]
    uint8_t pin = payload[0];
    if (pin >= MODULE_LINK_PIN_COUNT) return MC_ERR_PARAM;
    bool is_module_pin = (pin_mask & (uint8_t)(1u << pin)) != 0;
    return moduleConfigWrite(pin, is_module_pin, payload + 1, len - 1, now_ms);
}

size_t moduleConfigBuildRead(uint8_t pin, uint8_t *out, size_t cap) {
    if (pin >= MODULE_LINK_PIN_COUNT || !out) return 0;
    size_t total;
    MC_LOCK();
    total = (size_t)1 + sSlot[pin].len;
    if (sSlot[pin].len != 0 && total <= cap) {
        out[0] = pin;
        memcpy(out + 1, sSlot[pin].bytes, sSlot[pin].len);
    } else {
        total = 0;
    }
    MC_UNLOCK();
    return total;
}

// ---------------------------------------------------------------------------
// 转发（只在 frame task 调用）
// ---------------------------------------------------------------------------

void moduleConfigPollForward(void) {
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        uint8_t bit = (uint8_t)(1u << pin);
        module_config_slot_t snap;
        uint8_t gen;

        MC_LOCK();
        if ((sPendingForward & bit) == 0) {
            MC_UNLOCK();
            continue;
        }
        snap = sSlot[pin];
        gen = sGen[pin];
        MC_UNLOCK();

        // 队列满说明这一轮排不进去：留着标志，下一轮再试（配置在 RAM 里，
        // 晚 10 ms 发不改变结果）。发送期间同引脚若又写了新配置，世代号
        // 会变，下一轮会带着新内容再发一次——不会被这次收尾清掉。
        if (moduleLinkSend(pin, MODULE_FRAME_CONFIG, snap.bytes, snap.len)
            == MODULE_LINK_OK) {
            MC_LOCK();
            if (sGen[pin] == gen) sPendingForward &= (uint8_t)~bit;
            MC_UNLOCK();
        }
    }
}

void moduleConfigForwardPin(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    MC_LOCK();
    if (sSlot[pin].len != 0) sPendingForward |= (uint8_t)(1u << pin);
    MC_UNLOCK();
}

bool moduleConfigGet(uint8_t pin, mc_config_t *out) {
    uint8_t snap[MODULE_CONFIG_PAYLOAD_MAX];
    uint8_t len;

    if (pin >= MODULE_LINK_PIN_COUNT || !out) return false;

    MC_LOCK();
    len = sSlot[pin].len;
    if (len != 0) memcpy(snap, sSlot[pin].bytes, len);
    MC_UNLOCK();

    if (len == 0) return false;
    // 槽里的字节在写入时已通过同一个解码器，这里再解一次只为拿到结构；
    // 解码失败说明 RAM 被外力改过，按"没有配置"处理而不是让它带着脏数据跑。
    return mc_config_decode(snap, len, out) == MC_OK;
}

uint8_t moduleConfigGen(uint8_t pin) {
    uint8_t gen;
    if (pin >= MODULE_LINK_PIN_COUNT) return 0;
    MC_LOCK();
    gen = sGen[pin];
    MC_UNLOCK();
    return gen;
}

// ---------------------------------------------------------------------------
// 落盘
// ---------------------------------------------------------------------------

void moduleConfigPollPersist(uint32_t now_ms) {
    bool dirty;
    uint32_t dirty_at;
    uint8_t gen, reset_gen;

    MC_LOCK();
    dirty = sPersistDirty;
    dirty_at = sPersistDirtyAtMs;
    gen = sPersistGen;
    reset_gen = sResetGen;
    MC_UNLOCK();

    if (!dirty) return;
    if ((uint32_t)(now_ms - dirty_at) < PERSIST_DEBOUNCE_MS) return;

    bool saved = moduleConfigPersistSave();

    MC_LOCK();
    bool reset_during_save = (sResetGen != reset_gen);
    MC_UNLOCK();
    if (reset_during_save) {
        // 本次写的是复位前的配置：删掉它。若复位后又有新写入，dirty 仍为
        // true，下一轮会把新状态写回（先删后写，不会留下旧内容）。
        (void)moduleConfigPersistErase();
        return;
    }

    MC_LOCK();
    // 落盘期间又有新写入（世代变了）：这次结果不代表最新状态，保留 dirty。
    if (sPersistGen == gen) {
        if (saved) {
            sPersistDirty = false;
            sPersistAttempts = 0;
        } else if (++sPersistAttempts >= PERSIST_MAX_ATTEMPTS) {
            sPersistDirty = false;   // 放弃本份：RAM 始终一致，spiffs 留旧 blob
            sPersistAttempts = 0;
        }
    }
    MC_UNLOCK();
}

size_t moduleConfigEncodeBlob(uint8_t *out, size_t cap) {
    if (!out) return 0;

    // 先在锁内冻结整表，再在锁外编码：CRC 要遍历 ~2KB，不适合关中断做。
    // 快照放静态区：2KB 放 frame task 栈上会吃掉一半栈预算。
    static module_config_slot_t tmp[MODULE_LINK_PIN_COUNT];
    MC_LOCK();
    memcpy(tmp, sSlot, sizeof(sSlot));
    MC_UNLOCK();

    size_t body = 0;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        body += (size_t)1 + tmp[pin].len;
    }
    size_t total = MODULE_CONFIG_BLOB_OVERHEAD + body;
    if (total > cap) return 0;

    out[0] = (uint8_t)(MODULE_CONFIG_MAGIC_LE & 0xFF);
    out[1] = (uint8_t)((MODULE_CONFIG_MAGIC_LE >> 8) & 0xFF);
    out[2] = (uint8_t)((MODULE_CONFIG_MAGIC_LE >> 16) & 0xFF);
    out[3] = (uint8_t)((MODULE_CONFIG_MAGIC_LE >> 24) & 0xFF);
    out[4] = MODULE_CONFIG_BLOB_VERSION;
    out[5] = 0;                                // flags，预留
    wr_u16(out + 6, (uint16_t)body);

    size_t off = 8;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        out[off++] = tmp[pin].len;
        if (tmp[pin].len > 0) {
            memcpy(out + off, tmp[pin].bytes, tmp[pin].len);
            off += tmp[pin].len;
        }
    }
    wr_u16(out + off, crc16_ccitt(out, off));
    return off + 2;
}

int moduleConfigRestore(const uint8_t *blob, size_t len) {
    if (!blob || len < MODULE_CONFIG_BLOB_OVERHEAD) return 0;
    if (rd_u16(blob) != (uint16_t)(MODULE_CONFIG_MAGIC_LE & 0xFFFF) ||
        rd_u16(blob + 2) != (uint16_t)(MODULE_CONFIG_MAGIC_LE >> 16)) {
        return 0;
    }
    if (blob[4] != MODULE_CONFIG_BLOB_VERSION) return 0;

    size_t body_len = rd_u16(blob + 6);
    if (MODULE_CONFIG_BLOB_OVERHEAD + body_len != len) return 0;

    size_t crc_off = 8 + body_len;
    if (crc16_ccitt(blob, crc_off) != rd_u16(blob + crc_off)) return 0;

    // 先解码到临时槽表：任一条目坏掉就整份放弃，绝不留下半份配置。
    static module_config_slot_t tmp[MODULE_LINK_PIN_COUNT];
    memset(tmp, 0, sizeof(tmp));
    size_t off = 8;
    int restored = 0;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        if (off >= crc_off) return 0;
        uint8_t n = blob[off++];
        if (n > MODULE_CONFIG_PAYLOAD_MAX) return 0;
        if (off + n > crc_off) return 0;
        if (n > 0) {
            // 落盘的字节必须仍然通过同一个解码器：配置文件被手改、或
            // 模块协议版本变了（模块生成头的 MODULE_CONFIG_VERSION）时，
            // 载入一份"主控放行、模块会丢"的配置比丢配置更糟。
            mc_config_t scratch;
            if (mc_config_decode(blob + off, (mc_u8)n, &scratch) != MC_OK) {
                return 0;
            }
            memcpy(tmp[pin].bytes, blob + off, n);
            tmp[pin].len = n;
            restored++;
        }
        off += n;
    }
    if (off != crc_off) return 0;   // 尾部多余字节：布局对不上

    MC_LOCK();
    memcpy(sSlot, tmp, sizeof(sSlot));
    // 恢复出来的配置只进 RAM：模块上电是空的（module-frame-spec §13.3），
    // 由 main 的 syncPinOwnership() 在引脚确认为模块线时逐脚调
    // moduleConfigForwardPin() 补发。
    sPendingForward = 0;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) sGen[pin]++;
    sPersistDirty = false;
    sPersistAttempts = 0;
    MC_UNLOCK();
    return restored;
}

void moduleConfigReset(void) {
    MC_LOCK();
    memset(sSlot, 0, sizeof(sSlot));
    sPendingForward = 0;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) sGen[pin]++;
    sPersistDirty = false;
    sPersistAttempts = 0;
    sResetGen++;
    MC_UNLOCK();
    (void)moduleConfigPersistErase();
}
