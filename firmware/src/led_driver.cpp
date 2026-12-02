// LED driver implementation.

#include "led_driver.h"
#include "master_output.h"   // 输出级整机开关门控 + 整机亮度缩放（ADR-0031/0032）

#if defined(ARDUINO)
#include <Adafruit_NeoPixel.h>
#include <Arduino.h>

// Static strip objects: one per pin. Static allocation avoids heap
// fragmentation on a 7x24 embedded device (no malloc/free churn at
// runtime). Each strip is sized to LEDS_PER_PIN_MAX (worst case);
// T6 will read actual counts from config.
static Adafruit_NeoPixel sStrips[PIN_COUNT] = {
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[0], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[1], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[2], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[3], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[4], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[5], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[6], NEO_GRB + NEO_KHZ800),
    Adafruit_NeoPixel(LEDS_PER_PIN_MAX, kLedPinMap[7], NEO_GRB + NEO_KHZ800),
};

static bool sInit = false;
#endif

// 引脚启用掩码（ADR-0039）：模块线引脚不是灯带数据线，不写像素也不 show()。
static uint8_t sEnabledMask = 0xFF;

void ledSetPinEnabled(uint8_t pin, bool enabled) {
    if (pin >= PIN_COUNT) return;
    uint8_t bit = (uint8_t)(1u << pin);
    bool was = (sEnabledMask & bit) != 0;
    if (enabled) {
        sEnabledMask |= bit;
    } else {
        sEnabledMask &= (uint8_t)~bit;
    }
    if (was == enabled) return;
#if defined(ARDUINO)
    // 熄掉那一刻把灯带推到全黑再撒手：切到模块线后这条 GPIO 就归 UART1
    // 所有，再也没有机会给它发 WS2812 数据了。引脚本身不需要显式释放 RMT
    // ——下一次 uart_set_pin() 重绑 GPIO 矩阵输出信号时就接管了。
    sStrips[pin].clear();
    sStrips[pin].show();
#endif
}

void ledSetEnabledMask(uint8_t mask) {
    for (uint8_t p = 0; p < PIN_COUNT; p++) {
        ledSetPinEnabled(p, (mask & (uint8_t)(1u << p)) != 0);
    }
}

uint8_t ledGetEnabledMask(void) {
    return sEnabledMask;
}

bool ledInit() {
#if defined(ARDUINO)
    if (sInit) return true;
    for (uint8_t p = 0; p < PIN_COUNT; p++) {
        sStrips[p].begin();
        sStrips[p].clear();
        sStrips[p].show();
    }
    sInit = true;
    return true;
#else
    return true;
#endif
}

void ledSetPixel(uint8_t pin, uint16_t idx, Rgb color) {
    if (pin >= PIN_COUNT) return;
    if (idx >= LEDS_PER_PIN_MAX) return;
    // 模块线引脚：UART 在用它，写像素没有意义还会在下次 show() 时把
    // WS2812 时序打到模块链路上（ADR-0039 §8）。
    if ((sEnabledMask & (uint8_t)(1u << pin)) == 0) return;
    // 整机开关/亮度在这里（所有渲染路径的唯一出口）统一门控与缩放。
    color = masterApplyOutput(color);
#if defined(ARDUINO)
    sStrips[pin].setPixelColor(idx, sStrips[pin].Color(color.r, color.g, color.b));
#else
    (void)idx; (void)color;
#endif
}

void ledFill(uint8_t pin, Rgb color) {
    if (pin >= PIN_COUNT) return;
    for (uint16_t i = 0; i < LEDS_PER_PIN_MAX; i++) {
        ledSetPixel(pin, i, color);
    }
}

void ledRefreshAll() {
#if defined(ARDUINO)
    // Sequential refresh: pin0.show() -> pin1.show() -> ... -> pin7.show().
    // Each show() pushes the strip's CRGB buffer out over RMT. 模块线引脚
    // 已停用（见 ledSetPinEnabled），直接跳过：show() 会把 RMT 输出重新接到
    // 那个 GPIO 上，与 UART1 的 TX 抢同一根线。
    for (uint8_t p = 0; p < PIN_COUNT; p++) {
        if ((sEnabledMask & (uint8_t)(1u << p)) == 0) continue;
        sStrips[p].show();
    }
#endif
}
