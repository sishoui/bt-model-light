// Firmware entry point for bt-model-light ESP32-C3.
//
// T2 scope:
//   - Initialize the 8-pin WS2812B driver (ADR-0013).
//   - Play the factory-default breath-rainbow effect on first boot so
//     a freshly flashed device lights up (ADR-0015).
//   - Detect a 5s long-press on BOOT (GPIO9) and restore factory
//     default by restarting the factory-default playback (ADR-0015).
//
// T3 (#23) adds:
//   - Protocol parser (pure C, ADR-0003/0006).
//   - Full state machine (ADR-0016) with illegal-transition detection
//     returning ERR_INVALID_STATE (0x05).
//   - Watchdog task (ADR-0016): resets the MCU on a 5s unfed window.
//
// T6 (#26) adds: BLE GATT service (Write + Notify), spiffs config
//   persistence (ADR-0014/0015), full 8-effect render set (ADR-0017),
//   dual-layer composition (ADR-0020), config-driven playback with
//   step duration/transition/loop (ADR-0021), GET_VERSION negotiation
//   on connect (ADR-0009).
//
// Boot flow (T6):
//   1. ledInit + bootButtonInit + stateMachineInit + watchdogInit.
//   2. configPersistInit (mount spiffs, format-on-failure).
//   3. configPersistLoad -> saved config or factory default (ADR-0015).
//      State stays IDLE; the factory-default visual plays in IDLE so the
//      user sees lights immediately. PLAYING is reserved for user-config
//      playback after APPLY.
//   4. bleServiceBegin (advertising + GATT server + notify char).
//   5. Frame task: every TICK_MS, render the active config (or factory
//      default when IDLE) + ledRefreshAll + 配置落盘轮询（ADR-0030）。
//      Watchdog fed here + in BLE command handlers (ADR-0016).
//   6. BOOT task: 5s long-press -> clear spiffs + factory default + IDLE.
//
// Note: no Serial console in T2. The ESP32-C3-DevKitM-1 has no
// USB-UART bridge, and Serial.begin() blocks when the native USB-CDC
// port is not enumerated, which would prevent the app task from
// starting. Console logging is introduced in T8 (ADR-0026).

#include <Arduino.h>
#include <esp_ota_ops.h>

#include "protocol_gen.h"
#include "effects.h"
#include "config.h"
#include "composition.h"
#include "config_persist.h"
#include "ble_service.h"
#include "factory_default.h"
#include "boot_button.h"
#include "led_driver.h"
#include "master_output.h"
#include "module_config.h"
#include "module_config_persist.h"
#include "module_link.h"
#include "module_playback.h"
#include "ota_service.h"
#include "state_machine.h"
#include "watchdog.h"

// module_link.h 不 include protocol_gen.h（模块头用 MC_SCOPE_*，主控头用
// LED_SCOPE_* 枚举，名字已分开；但 module_link.h 本就只需要引脚数），
// 所以引脚数的一致性在这里钉死。
static_assert(MODULE_LINK_PIN_COUNT == PIN_COUNT,
              "module_link pin count must match the protocol pin count");

// ---- live device state ---------------------------------------------------

static device_config_t sConfig;
static group_playback_t sPlayback[PIN_COUNT][GROUPS_PER_PIN_MAX];

// Tick clock: one tick = TICK_MS (10ms). The frame loop advances effect
// phase by one tick per iteration.
static uint32_t sTickCount = 0;

// 上次推给 LED 驱动 / 模块链路的模块引脚掩码。配置由 BLE 任务整份替换，
// 帧任务没有"配置变了"的回调，所以这里每轮从 sConfig 重算一次（8 次位操作，
// 相对一帧 24 ms 的渲染可以忽略），变了才真正下发。
static uint8_t sOwnedMask = 0x00;

static uint8_t modulePinMaskOf(const device_config_t *c) {
    uint8_t mask = 0;
    for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
        if (c->pins[pin].type == CONFIG_PIN_MODULE) mask |= (uint8_t)(1u << pin);
    }
    return mask;
}

// 引脚归属变了才动作：模块线引脚从 WS2812 路径摘掉（换回灯带则恢复），
// 同时更新模块链路的门控。拆除/恢复会触发一次 show()，不能每帧做。
//
// 新成为模块线的引脚立即收到一帧 STATE：模块上电后要等 STATE 才知道整机
// 开关与亮度（规格 §6/§13.3），不发就会被上一份配置的亮度或关机状态卡住。
// 同一时机补发该引脚已保存的模块 CONFIG：模块自己不落盘，断电/换线/切回
// 模块线之后，它手里那份编排要么没有、要么已经过期。
static void syncPinOwnership(void) {
    uint8_t mask = modulePinMaskOf(&sConfig);
    if (mask == sOwnedMask) return;
    uint8_t appeared = (uint8_t)(mask & ~sOwnedMask);
    uint8_t removed = (uint8_t)(sOwnedMask & ~mask);
    sOwnedMask = mask;
    ledSetEnabledMask((uint8_t)~mask);
    moduleLinkSetPinMask(mask);

    // 时间轴跟随引脚归属（#46）：易主的引脚必须停表，新上线的从第 0 步起步。
    // 先处理移除再处理新增——同一个引脚不可能同时出现在两边，但顺序固定
    // 可以避免将来改动时出现"先启后停"的意外。
    for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
        if (removed & (uint8_t)(1u << pin)) modulePlaybackPinRemoved(pin);
    }
    if (appeared) {
        for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
            if (appeared & (uint8_t)(1u << pin)) moduleConfigForwardPin(pin);
        }
        for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
            if (appeared & (uint8_t)(1u << pin)) modulePlaybackPinAppeared(pin);
        }
        moduleLinkSendState(masterGetPower() ? 1 : 0, masterGetBrightness());
    }
}

// 整机开关/亮度变更 -> 向模块引脚发 STATE（规格 §6）。
// 只在值变化时发：拖亮度条时每轮最多一帧，切步时不会被无谓的 STATE 挤掉。
// 只发 STATE、不重发 CONFIG —— 滑块连续拖动时重发 204 B 的整份配置会让
// 手感明显发涩（module-frame-spec §6 的带宽账）。
static void forwardMasterState(void) {
    static bool sLastPower = MASTER_POWER_DEFAULT;
    static uint8_t sLastBrightness = MASTER_BRIGHTNESS_DEFAULT;
    bool power = masterGetPower();
    uint8_t brightness = masterGetBrightness();
    if (power == sLastPower && brightness == sLastBrightness) return;
    sLastPower = power;
    sLastBrightness = brightness;
    modulePlaybackForwardState(power ? 1 : 0, brightness);
}

// ---- frame task ----------------------------------------------------------

static void frameTask(void *) {
    // 用真实时间差推进 tick：ledRefreshAll 对 8 个 pin 各 show() 一次，
    // RMT 推 100 灯 × 8 pin 实际耗时可能 >TICK_MS，固定 dt=1 会让 step 变慢
    // （实测 5s 步骤跑 15s）。这里按墙钟时间推进，保证 step 时长准确。
    uint32_t last_ms = 0;
    // 模块时间轴自己的上一轮时刻：last_ms 在循环顶部就更新成 now_ms 了，
    // 这里要的是"距上一轮过了多久"，所以单独记一份。
    uint32_t last_ms_step = 0;
    for (;;) {
        uint32_t now_ms = (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS);
        uint32_t dt_ticks;
        if (last_ms == 0) {
            dt_ticks = 1;
        } else {
            uint32_t elapsed_ms = now_ms - last_ms;
            dt_ticks = elapsed_ms / TICK_MS;
            if (dt_ticks == 0) dt_ticks = 1; // 至少推进 1 tick，避免 0 速
        }
        // 模块时间轴的增量（第一轮给 0：还没有"上一轮"）。
        uint32_t dt_module_ms = (last_ms_step == 0) ? 0 : (now_ms - last_ms_step);
        last_ms_step = now_ms;
        last_ms = now_ms;

        // 引脚归属（ADR-0039）：配置可能在 BLE 任务里刚被整份替换。
        syncPinOwnership();

        fw_state_t st = stateMachineState();
        if (st == FW_STATE_PLAYING) {
            // Config-driven playback: render the active config, advance
            // each group's step clock, refresh all 8 strips in order.
            composition_render_all(&sConfig, sPlayback, dt_ticks);
        } else if (st == FW_STATE_PREVIEW) {
            // Preview: same render path; the step clock was set by
            // TRIGGER_STEP. dt keeps the effect animating at real time.
            composition_render_all(&sConfig, sPlayback, dt_ticks);
        } else if (st == FW_STATE_PAUSED) {
            // Hold current frame: just refresh (no re-render, no advance).
            // The strips keep their last-written pixels.
        } else if (st == FW_STATE_CONFIGURED) {
            // 配置已收到、等 APPLY：保持上一帧，不再刷出厂彩虹（ADR-0030）。
            // 首次配置时上一帧本就是出厂默认（IDLE/CONNECTED 画的），所以
            // "开箱即亮"不变；关灯时也不会先闪一下彩虹再灭。
        } else {
            // IDLE / CONNECTED: factory-default breath-rainbow visual so the
            // device is never dark before first APPLY (ADR-0015 "开箱即亮").
            factoryDefaultFillAll(sTickCount);
        }
        ledRefreshAll();
        sTickCount++;

        // 模块链路：整机状态变化入队，然后每轮最多发一帧（ADR-0039 §8）。
        // 二者都在帧任务里，这就是"发送在单一上下文串行"的落点。
        // 模块配置的转发也走这里（0x0C 写入只在 BLE 回调里置位）。
        //
        // 换步时间轴（#46）用**墙钟增量**推进，与灯带侧同一个理由：
        // ledRefreshAll 超过 TICK_MS 时按 tick 计数会让步骤变慢。
        forwardMasterState();
        modulePlaybackTick(dt_module_ms);
        moduleConfigPollForward();
        moduleLinkPump();

        // 配置落盘轮询（ADR-0030）：WRITE_CONFIG 只改 RAM，flash 写在这里按
        // 尾部防抖执行，命令路径（含紧随其后的 APPLY）不再等落盘。
        bleServicePollPersist(now_ms);
        // 模块配置同一口径（0x0C 只改 RAM，落盘在这里防抖执行）。
        moduleConfigPollPersist(now_ms);

        // OTA 提交后的延迟重启（ADR-0034）：留时间让 OK notify 先发出。
        otaServicePollRestart();

        // Frame loop is the heartbeat; the BLE command handler also feeds
        // (ADR-0016). A hang in rendering or scheduling trips the reset.
        watchdogFeed();
        vTaskDelay(pdMS_TO_TICKS(TICK_MS));
    }
}

// ---- BOOT button task ----------------------------------------------------

static void bootButtonTask(void *) {
    for (;;) {
        if (bootButtonPoll()) {
            // 5s long-press complete -> factory reset (ADR-0015).
            configPersistErase();
            // 模块配置同属设备配置（ADR-0039 §6），复位一并清空。
            moduleConfigReset();
            config_load_factory_default(&sConfig);
            composition_init(&sConfig, sPlayback);
            // 整机开关/亮度同属出厂态（ADR-0031/0032）：回开机 + 满亮度。
            masterResetDefaults();
            // Back to IDLE: the frame loop shows factory-default visuals.
            // (If we were PLAYING, RESET_DEFAULT -> IDLE is legal; from
            // any other state it's a no-op or self-loop. Force to IDLE so
            // the visual path is deterministic regardless of prior state.)
            stateMachineForce(FW_STATE_IDLE);
            sTickCount = 0;
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

// ---- setup / loop --------------------------------------------------------

void setup() {
    ledInit();
    // 模块链路（ADR-0039 §8）：装 UART1 与 TX 环形缓冲。必须在任何任务
    // 开始 pump 之前完成；引脚门控由 frameTask 的 syncPinOwnership() 推入。
    moduleLinkInit();
    // 换步时间轴（#46）：每引脚的步骤时钟。配置由 moduleConfigPersistLoad
    // 稍后恢复，时间轴在帧循环里按世代号自动跟上。
    modulePlaybackInit();
    bootButtonInit();
    stateMachineInit();
    watchdogInit();

    // Mount spiffs and restore the saved config, or fall back to the
    // factory default if missing/corrupt (ADR-0015 重启自恢复).
    configPersistInit();
    int rc = configPersistLoad(&sConfig);
    // rc: 1 = loaded saved config, 0 = missing (-> factory default already
    // loaded by Load), -1 = corrupt (-> factory default already loaded).
    // Either way sConfig now holds a valid config. Reset playback clocks.
    composition_init(&sConfig, sPlayback);

    // 模块配置（ADR-0039 §12）：与 /config.bin 并列的一份 /modules.bin。
    // 缺失/损坏时 RAM 保持空（不阻断启动），等小程序重新下发。
    // 恢复成功的条目在下面按引脚类型补发（模块上电是空的）。
    (void)moduleConfigPersistLoad();

    // 若从 SPIFFS 恢复了用户配置（rc==1），直接进 PLAYING 渲染保存的灯效，
    // 而不是 IDLE 播出厂默认（ADR-0015 修订：重启后保持用户配置）。
    // 无保存配置（rc!=1）时保持 IDLE，frameTask 播出厂呼吸彩光「开箱即亮」。
    if (rc == 1) {
        stateMachineForce(FW_STATE_PLAYING);
    }

    // Start the BLE GATT service (advertising + Write/Notify chars).
    bleServiceBegin(&sConfig, sPlayback);

    // Three RTOS tasks: LED frame loop, BOOT button polling, watchdog.
    xTaskCreate(frameTask, "frame", 4096, nullptr, 5, nullptr);
    xTaskCreate(bootButtonTask, "bootbtn", 2048, nullptr, 3, nullptr);
    xTaskCreate(watchdogTask, "wdt", 2048, nullptr, 1, nullptr);

    // OTA 回滚门禁（ADR-0034 / sdkconfig CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE）：
    // 新镜像跑到这里即视为"启动成功"，取消回滚。放在任务创建之后，确保
    // BLE/渲染/看门狗都已起来——若在 setup 早期崩溃，bootloader 会回滚。
    esp_ota_mark_app_valid_cancel_rollback();
}

void loop() {
    // All work is in dedicated RTOS tasks; nothing to do here.
    vTaskDelay(pdMS_TO_TICKS(1000));
}