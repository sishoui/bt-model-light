// BLE GATT service + command dispatch implementation (ADR-0004/0007/0009).
//
// Arduino/ESP32-specific (BLEDevice). Excluded from the native test build
// (see platformio.ini build_src_filter). The wire codec / dispatch logic is
// exercised via the pure config/notify modules in native tests.

#include "ble_service.h"

#if defined(ARDUINO)
#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>   // 配置锁（ADR-0030：延迟落盘串行化）
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <esp_system.h>   // esp_read_mac

#include "state_machine.h"
#include "watchdog.h"
#include "protocol_parser.h"
#include "notify.h"
#include "config_persist.h"
#include "master_output.h"
#include "module_config.h"
#include "module_playback.h"
#include "ota_service.h"

// ATT MTU 23 -> 20-byte notify/write chunk (frame-spec.md). This is the
// floor: notify_send() uses the negotiated MTU when the stack reports one
// (ADR-0029 / ADR-0034), which keeps OTA progress/version frames off the
// "35 bytes per round trip" path.
#define BLE_CHUNK 20
// Largest notify chunk: the stack may report the local MTU 517, but the
// central negotiated 512 (Android) -> 509 payload. Capping at 509 keeps us
// inside whatever was actually agreed instead of overrunning the first
// notify and retrying.
#define BLE_CHUNK_MAX 509

// ---- module state --------------------------------------------------------

static device_config_t *sCfg = nullptr;
static group_playback_t (*sPb)[GROUPS_PER_PIN_MAX] = nullptr;
static bool sConnected = false;

static BLECharacteristic *sNotifyChar = nullptr;
static parser_t sParser;

// ---- 配置落盘（ADR-0030） ------------------------------------------------
// WRITE_CONFIG 只更新 RAM 配置并标记待落盘，spiffs 写由 frame task 每轮调用
// bleServicePollPersist() 按尾部防抖执行——命令路径不再被 flash 写阻塞，
// APPLY 紧随 WRITE_CONFIG 时不必等落盘（代价：这段窗口内断电会丢一次配置，
// 重启回落出厂默认，ADR-0015）。
// sCfgLock 串行化"sCfg 整份赋值"与"落盘读取 sCfg"：单核可抢占，5.4KB 结构体
// 拷贝被打断会让落盘读到半新半旧的配置（写入一份自洽但错乱的 blob）。
static SemaphoreHandle_t sCfgLock = nullptr;
static bool sPersistDirty = false;
static uint32_t sPersistDirtyAtMs = 0; // 最后一次改动时刻（尾部防抖起点）
static uint8_t sPersistAttempts = 0;
static const uint32_t PERSIST_DEBOUNCE_MS = 600;
static const uint8_t PERSIST_MAX_ATTEMPTS = 3;

// ---- notify helper -------------------------------------------------------

// Send a built frame over the notify char, chunked to the negotiated MTU.
// The stack's MTU is authoritative (Android 512 -> 509, iOS 185 -> 182);
// BLE_CHUNK_MAX caps it so an unexpected large value cannot overflow the
// stack's notify buffer. Falls back to BLE_CHUNK when the MTU is unknown.
static void notify_send(const uint8_t *frame, size_t len) {
    if (!sNotifyChar) return;
    uint16_t mtu = BLEDevice::getMTU();
    size_t chunk = (mtu > 3) ? (size_t)(mtu - 3) : (size_t)BLE_CHUNK;
    if (chunk > BLE_CHUNK_MAX) chunk = BLE_CHUNK_MAX;
    for (size_t off = 0; off < len; off += chunk) {
        size_t n = (len - off < chunk) ? (len - off) : chunk;
        sNotifyChar->setValue((uint8_t *)(frame + off), n);
        sNotifyChar->notify();
    }
}

static void notify_status(uint8_t status, uint8_t code, uint8_t seq) {
    // Static buffer: this runs in the BTC task context (BLE callback), where
    // the stack is small (3072 bytes on ESP32-C3). A 1507-byte local would
    // overflow it. Static is safe because callbacks are serialized on BTC.
    static uint8_t buf[FRAME_TOTAL_MAX];
    size_t n = notify_build_status(buf, sizeof(buf), status, code, seq);
    if (n > 0) notify_send(buf, n);
}

static void notify_version(uint8_t seq) {
    static uint8_t buf[FRAME_TOTAL_MAX];
    size_t n = notify_build_version(buf, sizeof(buf), seq);
    if (n > 0) notify_send(buf, n);
}

// OTA PROGRESS forwarding for ota_service.cpp (ADR-0034). Remaining in the
// BLE layer keeps the frame builder (notify.cpp) and the char (here) in
// one place; ota_service only knows "written/total".
void bleNotifyProgress(uint32_t written, uint32_t total) {
    static uint8_t buf[FRAME_TOTAL_MAX];
    size_t n = notify_build_progress(buf, sizeof(buf), written, total);
    if (n > 0) notify_send(buf, n);
}

// ---- command handlers ----------------------------------------------------
// Each handler returns the seq it is responding to (so notify pairs with
// the triggering command). Handlers stay short: spiffs writes are deferred
// to the frame task (ADR-0030), so no handler blocks on flash.

static void handle_get_version(uint8_t seq) {
    notify_version(seq);
}

static void handle_write_config(uint8_t seq, const uint8_t *payload, size_t len) {
    // Static buffer: decoded config is ~5.4KB, too large for the BTC task
    // stack (3072 bytes on ESP32-C3). Static is safe because callbacks are
    // serialized on BTC.
    static device_config_t decoded;
    uint8_t rc = config_decode(payload, len, &decoded);
    if (rc != 0) {
        notify_status(NOTIFY_STATUS_ERROR, rc, seq);
        return;
    }
    // State transition (CONNECTED/CONFIGURED -> CONFIGURED) must succeed
    // before we commit the config (ADR-0007: APPLY from non-CONFIGURED
    // is illegal, and WRITE_CONFIG from an illegal state is rejected).
    uint8_t tr = stateMachineDispatch(FW_EVT_WRITE_CONFIG_OK);
    if (tr != 0) {
        notify_status(NOTIFY_STATUS_ERROR, tr, seq);
        return;
    }
    // Commit: copy into the live config (RAM 立即生效) and mark for deferred
    // persist (ADR-0030) — the app's APPLY right after must not wait for flash.
    xSemaphoreTake(sCfgLock, portMAX_DELAY);
    *sCfg = decoded;
    composition_init(sCfg, sPb);
    sPersistDirty = true;
    sPersistDirtyAtMs = (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS);
    sPersistAttempts = 0;
    xSemaphoreGive(sCfgLock);
    notify_status(NOTIFY_STATUS_OK, CMD_WRITE_CONFIG, seq);
}

static void handle_read_config(uint8_t seq) {
    // Encode the active config and send it back as a cmd=0x02 frame.
    // Static buffers: this runs in the BTC task context (small stack).
    static uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(sCfg, buf, sizeof(buf), &err);
    if (n == 0) {
        notify_status(NOTIFY_STATUS_ERROR, err, seq);
        return;
    }
    static uint8_t frame[FRAME_TOTAL_MAX];
    size_t fn = notify_build_frame(frame, sizeof(frame), CMD_READ_CONFIG, seq,
                                   buf, n);
    if (fn > 0) notify_send(frame, fn);
}

static void handle_apply(uint8_t seq) {
    uint8_t rc = stateMachineDispatch(FW_EVT_APPLY);
    if (rc != 0) {
        notify_status(NOTIFY_STATUS_ERROR, rc, seq);
        return;
    }
    // Reset playback clocks so the saved effect starts from step 0.
    composition_init(sCfg, sPb);
    // 模块引脚同时回到第 0 步（#46）：灯带从第 0 步重播，模块也得跟上，
    // 否则"按播放"之后两边从不同的步开始，直到下一个换步点才对齐。
    if (sCfg) {
        for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
            if (sCfg->pins[pin].type == CONFIG_PIN_MODULE) {
                modulePlaybackRequestSeek(pin, 0);
            }
        }
    }
    notify_status(NOTIFY_STATUS_OK, CMD_APPLY, seq);
}

static void handle_read_status(uint8_t seq) {
    notify_status(NOTIFY_STATUS_STATE, (uint8_t)stateMachineState(), seq);
}

static void handle_trigger_step(uint8_t seq, const uint8_t *payload, size_t len) {
    // payload: [group_idx:1][step_idx:1] (ADR-0007). For T6 we just enter
    // PREVIEW; the step selection is applied by resetting the group's
    // clock to the requested step if the payload is present.
    uint8_t rc = stateMachineDispatch(FW_EVT_TRIGGER_STEP);
    if (rc != 0) {
        notify_status(NOTIFY_STATUS_ERROR, rc, seq);
        return;
    }
    if (len >= 2 && sCfg) {
        uint8_t g = payload[0];
        uint8_t si = payload[1];
        // Apply to all pins (preview the step globally); clamp to valid.
        for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
            config_pin_t *p = &sCfg->pins[pin];
            if (g < p->group_count && si < p->groups[g].step_count) {
                sPb[pin][g].step_idx = si;
                sPb[pin][g].step_ticks = 0;
                sPb[pin][g].dir = +1;
            }
            // 模块引脚没有灯组（type=module ⇒ group_count=0），上面的分支
            // 永远进不去；它的"预览第 N 步"由时间轴对齐完成（#46）。
            // 步号越界由 modulePlaybackSeekPin 夹到 0。
            if (p->type == CONFIG_PIN_MODULE) {
                modulePlaybackRequestSeek(pin, si);
            }
        }
    }
    notify_status(NOTIFY_STATUS_OK, CMD_TRIGGER_STEP, seq);
}

static void handle_stop(uint8_t seq) {
    uint8_t rc = stateMachineDispatch(FW_EVT_STOP);
    if (rc != 0) {
        notify_status(NOTIFY_STATUS_ERROR, rc, seq);
        return;
    }
    notify_status(NOTIFY_STATUS_OK, CMD_STOP, seq);
}

static void handle_reset_default(uint8_t seq) {
    // Clear spiffs, restore factory default in RAM, back to IDLE.
    // 放弃未落盘的旧改动（ADR-0030）：否则 frame task 稍后会把复位前的配置
    // 又写回 spiffs，复位就不干净了。
    xSemaphoreTake(sCfgLock, portMAX_DELAY);
    sPersistDirty = false;
    sPersistAttempts = 0;
    configPersistErase();
    // 模块配置同属设备配置的一部分（ADR-0039 §6）：复位时一并清空，
    // 否则灯带回了出厂态、模块还留着上一份编排。
    moduleConfigReset();
    config_load_factory_default(sCfg);
    composition_init(sCfg, sPb);
    xSemaphoreGive(sCfgLock);
    // 整机开关/亮度也属出厂态（ADR-0031/0032）：回开机 + 满亮度。
    masterResetDefaults();
    stateMachineDispatch(FW_EVT_RESET_DEFAULT);
    notify_status(NOTIFY_STATUS_OK, CMD_RESET_DEFAULT, seq);
}

static void handle_set_brightness(uint8_t seq, const uint8_t *payload, size_t len) {
    // payload: [brightness:1] 0~255，255 = 不缩放（frame-spec.md / ADR-0031）。
    // 亮度是输出级缩放，不是状态迁移：任何状态可发（含 IDLE/CONNECTED）。
    if (len != 1) {
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    masterSetBrightness(payload[0]);
    notify_status(NOTIFY_STATUS_OK, CMD_SET_BRIGHTNESS, seq);
}

static void handle_set_power(uint8_t seq, const uint8_t *payload, size_t len) {
    // payload: [on:1] 0 = 关机（输出全黑）/ 1 = 开机（frame-spec.md / ADR-0032）。
    // 只门控输出，不动配置与各引脚自己的开关状态；任何状态可发。
    if (len != 1 || payload[0] > 1) {
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    masterSetPower(payload[0] == 1);
    notify_status(NOTIFY_STATUS_OK, CMD_SET_POWER, seq);
}

static void handle_get_pin_caps(uint8_t seq) {
    // T6 returns 8 bytes: each pin's LED count. We report LEDS_PER_PIN_MAX
    // for every pin as the conservative capability (actual strip lengths
    // come from a future GET_PIN_CAPS v2; see ADR-0013a).
    uint8_t caps[PIN_COUNT];
    for (uint8_t i = 0; i < PIN_COUNT; i++) caps[i] = LEDS_PER_PIN_MAX;
    // Static buffer (BTC task stack is small; see notify_status above).
    static uint8_t frame[FRAME_TOTAL_MAX];
    size_t n = notify_build_frame(frame, sizeof(frame), CMD_GET_PIN_CAPS, seq,
                                  caps, PIN_COUNT);
    if (n > 0) notify_send(frame, n);
}

// 引脚类型掩码（ADR-0039）：bit i = 1 表示引脚 i 是模块线。模块配置的
// 写入/读回都以它为准——灯带引脚没有模块链路。
static uint8_t modulePinMask() {
    uint8_t mask = 0;
    if (!sCfg) return 0;
    for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
        if (sCfg->pins[pin].type == CONFIG_PIN_MODULE) mask |= (uint8_t)(1u << pin);
    }
    return mask;
}

// WRITE_MODULE_CONFIG（0x0C，frame-spec.md）：payload = [pin][CONFIG payload]。
// 校验通过后只写 RAM 并安排转发，转发与落盘都由 frame task 执行
// （ADR-0039 §8 的单上下文串行 + ADR-0030 的落盘延后）。
static void handle_write_module_config(uint8_t seq, const uint8_t *payload,
                                       size_t len) {
    uint32_t now = (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS);
    mc_result_t rc = moduleConfigHandleWrite(payload, len, modulePinMask(), now);
    if (rc != MC_OK) {
        // 模块解码器的结构错误统一映射为「参数非法」：对 App 来说就是
        // "这份配置不能用"，具体是版本/长度/效果 ID 的哪一种由设备日志
        // 侧排查（单向链路本来也没有更细的回传价值）。
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    notify_status(NOTIFY_STATUS_OK, CMD_WRITE_MODULE_CONFIG, seq);
}

// READ_MODULE_CONFIG（0x0D）：payload = [pin]；回 cmd=0x0D 帧，
// 负载 = [pin][CONFIG payload]，与写入字节完全一致。
//
// 只要求引脚有已保存的配置，不要求它当前仍是模块线：用户把引脚切回灯带后
// 那份模块配置仍保留在 RAM/Storage（切换类型不丢配置，与 pin.power 同口径），
// 读回必须能拿到，否则"写入后可原样读回"就被类型切换破坏了。
static void handle_read_module_config(uint8_t seq, const uint8_t *payload,
                                      size_t len) {
    if (len != 1) {
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    uint8_t pin = payload[0];
    if (pin >= PIN_COUNT) {
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    // Static buffers: BTC 任务栈小（同 notify_status 的说明）。
    static uint8_t buf[1 + MODULE_CONFIG_PAYLOAD_MAX];
    size_t n = moduleConfigBuildRead(pin, buf, sizeof(buf));
    if (n == 0) {
        // 该引脚从没写过模块配置：没有可回读的字节。
        notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_PARAMETER, seq);
        return;
    }
    static uint8_t frame[FRAME_TOTAL_MAX];
    size_t fn = notify_build_frame(frame, sizeof(frame), CMD_READ_MODULE_CONFIG,
                                   seq, buf, n);
    if (fn > 0) notify_send(frame, fn);
}

// OTA (0xF0, ADR-0034): payload[0] selects BEGIN/DATA/END/ABORT. Session
// legality lives in ota_protocol.c (native-tested); the partition writes in
// ota_service.cpp. Replying OK per frame gives the app a stop-and-wait
// flow control without a separate ACK.
static void handle_ota(uint8_t seq, const uint8_t *payload, size_t len) {
    uint8_t rc = otaServiceHandle(payload, len);
    if (rc != 0) {
        notify_status(NOTIFY_STATUS_ERROR, rc, seq);
        return;
    }
    notify_status(NOTIFY_STATUS_OK, CMD_OTA, seq);
}

// Dispatch one decoded frame. `payload` points into the parser buffer and
// is only valid for this call.
static void dispatch_frame(const parsed_frame_t *fr) {
    const uint8_t *pl = fr->payload;
    size_t len = fr->len;
    // 升级期间拒绝会与 flash 写交错或打断播放的命令（ADR-0034）。
    // 模块配置与设备配置同属 flash 落盘路径，一并拒绝；GET_VERSION /
    // READ_STATUS / SET_POWER / SET_BRIGHTNESS 保持可用。
    if (otaServiceBusy()) {
        switch (fr->cmd) {
            case CMD_WRITE_CONFIG:
            case CMD_READ_CONFIG:
            case CMD_APPLY:
            case CMD_TRIGGER_STEP:
            case CMD_RESET_DEFAULT:
            case CMD_WRITE_MODULE_CONFIG:
            case CMD_READ_MODULE_CONFIG:
                notify_status(NOTIFY_STATUS_ERROR, ERR_INVALID_STATE, fr->seq);
                return;
            default:
                break;
        }
    }
    switch (fr->cmd) {
        case CMD_GET_VERSION:    handle_get_version(fr->seq); break;
        case CMD_WRITE_CONFIG:   handle_write_config(fr->seq, pl, len); break;
        case CMD_READ_CONFIG:    handle_read_config(fr->seq); break;
        case CMD_APPLY:          handle_apply(fr->seq); break;
        case CMD_READ_STATUS:    handle_read_status(fr->seq); break;
        case CMD_TRIGGER_STEP:   handle_trigger_step(fr->seq, pl, len); break;
        case CMD_STOP:           handle_stop(fr->seq); break;
        case CMD_RESET_DEFAULT:  handle_reset_default(fr->seq); break;
        case CMD_GET_PIN_CAPS:   handle_get_pin_caps(fr->seq); break;
        case CMD_SET_BRIGHTNESS: handle_set_brightness(fr->seq, pl, len); break;
        case CMD_SET_POWER:      handle_set_power(fr->seq, pl, len); break;
        case CMD_WRITE_MODULE_CONFIG:
            handle_write_module_config(fr->seq, pl, len);
            break;
        case CMD_READ_MODULE_CONFIG:
            handle_read_module_config(fr->seq, pl, len);
            break;
        case CMD_OTA:            handle_ota(fr->seq, pl, len); break;
        default:
            notify_status(NOTIFY_STATUS_ERROR, ERR_UNSUPPORTED_COMMAND, fr->seq);
            break;
    }
    // Feed the watchdog from the command handler so a chatty BLE session
    // keeps the device alive (ADR-0016). The frame loop also feeds it.
    watchdogFeed();
}

// Drain all complete frames currently in the parser buffer.
static void drain_parser() {
    parsed_frame_t fr;
    for (;;) {
        parse_result_t r = parser_next(&sParser, &fr);
        if (r == PARSE_OK) {
            dispatch_frame(&fr);
        } else if (r == PARSE_INCOMPLETE) {
            break;
        } else {
            // PARSE_INVALID_CRC / UNKNOWN_COMMAND / LEN_OVERFLOW /
            // NO_HEADER: the parser already advanced past the bad bytes.
            // Surface as an error notify for CRC (the most common wire
            // issue); stay silent for NO_HEADER (noise before a frame).
            if (r == PARSE_INVALID_CRC) {
                notify_status(NOTIFY_STATUS_ERROR, ERR_CRC_ERROR, 0);
            } else if (r == PARSE_UNKNOWN_COMMAND) {
                notify_status(NOTIFY_STATUS_ERROR, ERR_UNSUPPORTED_COMMAND, 0);
            }
            // Avoid an infinite loop if the parser doesn't advance.
            if (sParser.pos >= sParser.len) break;
        }
    }
}

// ---- BLE callbacks -------------------------------------------------------

class WriteCallbacks : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic *c) override {
        // The central may split a frame across many writes; feed each
        // chunk into the streaming parser and drain.
        std::string v = c->getValue();
        if (v.empty()) return;
        parser_feed(&sParser, (const uint8_t *)v.data(), v.size());
        drain_parser();
    }
};

class ServerCallbacks : public BLEServerCallbacks {
    void onConnect(BLEServer *s) override {
        (void)s;
        sConnected = true;
        // IDLE -> CONNECTED. From PLAYING (factory default playing) this is
        // illegal; we stay in PLAYING and let the app issue WRITE_CONFIG,
        // which handle_write_config forces to CONFIGURED.
        if (stateMachineState() == FW_STATE_IDLE) {
            stateMachineDispatch(FW_EVT_CONNECT);
        }
        // Send current state so the app knows where we are.
        notify_status(NOTIFY_STATUS_STATE, (uint8_t)stateMachineState(), 0);
        // 重连后补发整机开关/亮度给模块（#46 验收项）：模块的 STATE 是 RAM 态，
        // 断线期间可能错过了拖动。链路队列归 frame task 独占，这里只置标志。
        modulePlaybackRequestStateResend();
        // 连接即上报固件版本（ADR-0034）：小程序无需等到 GET_VERSION 就能
        // 显示版本号，也用它判定"该固件是否具备 OTA 能力"。
        notify_version(0);
    }
    void onDisconnect(BLEServer *s) override {
        (void)s;
        sConnected = false;
        // 断连中断升级：否则分区只写了一半，且下一次 BEGIN 会撞上"进行中"
        // 状态。ABORT 是幂等的（无会话时什么也不做）。
        if (otaServiceBusy()) {
            uint8_t abort_pl[1] = {OTA_SUB_ABORT};
            otaServiceHandle(abort_pl, sizeof(abort_pl));
        }
        // 保持当前灯效：PLAYING/PREVIEW/PAUSED 状态下不断电、不回 IDLE，
        // 让 frameTask 继续用 sConfig 渲染用户配置（ADR-0015 修订：断连
        // 不丢配置）。仅 CONNECTED/CONFIGURED（尚未 APPLY）回 IDLE 显示
        // 出厂默认呼吸彩光。
        fw_state_t st = stateMachineState();
        if (st == FW_STATE_CONNECTED || st == FW_STATE_CONFIGURED) {
            stateMachineDispatch(FW_EVT_DISCONNECT);
        }
        // PLAYING / PREVIEW / PAUSED：保持状态，frameTask 继续渲染。
        // Restart advertising so the device is discoverable again (ADR-0025).
        BLEDevice::startAdvertising();
    }
};

// ---- public API ----------------------------------------------------------

void bleServiceBegin(device_config_t *cfg,
                     group_playback_t (*pb)[GROUPS_PER_PIN_MAX]) {
    sCfg = cfg;
    sPb = pb;
    sConnected = false;
    parser_init(&sParser);
    // 配置锁先于任何回调创建（广告开始后随时可能有写命令进来）。
    if (!sCfgLock) sCfgLock = xSemaphoreCreateMutex();

    // Device name: BTLight_ + 4 hex chars of the MAC (ADR-0025 prefix).
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    char name[32];
    snprintf(name, sizeof(name), "%s%02X%02X",
             BLE_NAME_PREFIX, mac[4], mac[5]);

    BLEDevice::init(name);
    // 空口 MTU：框架默认 local MTU 23 → 小程序只能 20 字节/包，整份配置要
    // 30+ 包（每包等一个 ATT 响应，约 1~2s）。提到 517（框架上限，ADR-0029）：
    // 安卓由小程序 wx.setBLEMTU(512) 协商到 512 → 509 字节/包（2 包发完），
    // iOS 系统自动请求 185 → 182 字节/包；旧小程序固定 20 字节分包不受影响。
    BLEDevice::setMTU(517);

    BLEServer *server = BLEDevice::createServer();
    server->setCallbacks(new ServerCallbacks());

    BLEService *svc = server->createService(BLE_SERVICE_UUID);

    // Write characteristic (app -> fw).
    BLECharacteristic *writeChar = svc->createCharacteristic(
        BLE_WRITE_CHAR_UUID,
        BLECharacteristic::PROPERTY_WRITE);
    writeChar->setCallbacks(new WriteCallbacks());

    // Notify characteristic (fw -> app).
    sNotifyChar = svc->createCharacteristic(
        BLE_NOTIFY_CHAR_UUID,
        BLECharacteristic::PROPERTY_NOTIFY);
    BLE2902 *desc = new BLE2902();
    desc->setNotifications(true);
    sNotifyChar->addDescriptor(desc);

    svc->start();

    BLEAdvertising *adv = BLEDevice::getAdvertising();
    adv->addServiceUUID(BLE_SERVICE_UUID);
    adv->setScanResponse(true);
    BLEDevice::startAdvertising();
}

bool bleServiceConnected() {
    return sConnected;
}

// 延迟落盘（ADR-0030）：frame task 每轮调用。尾部防抖 600ms（最后一次
// WRITE_CONFIG 起算，期间又有改动就顺延），避免拖拽参数时每次改动都写 flash。
// 锁拿不到（BTC 正在整份改配置）就下一轮再来；写失败重试 PERSIST_MAX_ATTEMPTS
// 次后放弃 —— RAM 配置始终一致，spiffs 保留上一份 blob（best-effort）。
void bleServicePollPersist(uint32_t now_ms) {
    if (!sCfg || !sCfgLock || !sPersistDirty) return;
    if ((uint32_t)(now_ms - sPersistDirtyAtMs) < PERSIST_DEBOUNCE_MS) return;
    if (xSemaphoreTake(sCfgLock, 0) != pdTRUE) return;
    bool saved = configPersistSave(sCfg);
    xSemaphoreGive(sCfgLock);
    if (saved || ++sPersistAttempts >= PERSIST_MAX_ATTEMPTS) {
        sPersistDirty = false;
        sPersistAttempts = 0;
    }
}

#else
// Native / non-Arduino build: stubs so files that include ble_service.h
// still link. ble_service.cpp is excluded from the native test build, so
// these are never called there.
void bleServiceBegin(device_config_t *cfg,
                     group_playback_t (*pb)[GROUPS_PER_PIN_MAX]) {
    (void)cfg; (void)pb;
}
bool bleServiceConnected() { return false; }
void bleServicePollPersist(uint32_t now_ms) { (void)now_ms; }
#endif