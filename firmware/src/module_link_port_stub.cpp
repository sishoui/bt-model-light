// 模块链路硬件端口的 native 桩（issue #43 的验收项：
// "发送驱动对 native 测试暴露一个可断言的桩：给定帧 → 字节进入缓冲"）。
//
// 与 led_driver_stub.cpp 同一套路：真机版本是 module_link_port.cpp，CI 里
// 换成这一份。此处不模拟波特率与 GPIO —— 那两件事只能上真机（docs/smoke-test.md
// 第九节），这里只记录"哪个引脚收到了哪些字节"，让编码、门控与串行三件事
// 可以在主机上断言。

#include "module_link.h"

#ifndef ARDUINO

#include <string.h>

// 每个引脚一条记录流。按发送先后追加，读出来就是线上字节的顺序。
#define MODULE_LINK_STUB_BUF 1024

typedef struct {
    uint8_t  pin;
    uint16_t len;
    uint8_t  bytes[MODULE_LINK_STUB_BUF];
} module_link_stub_stream_t;

static module_link_stub_stream_t sStream[MODULE_LINK_PIN_COUNT];
static bool sBusy;
// 与真机端口同名的记账：哪些引脚当前被 UART 路由占用（桩里只做计数用）。
static uint8_t sAttached;

void moduleLinkPortInit(void) {
    memset(sStream, 0, sizeof(sStream));
    sBusy = false;
    sAttached = 0;
}

bool moduleLinkPortIdle(void) {
    return !sBusy;
}

void moduleLinkPortForget(uint8_t pin) {
    // 桩不模拟 GPIO 路由，但要把"忘掉"这件事记下来，测试才能断言灯带
    // 引脚被重新变回模块线时会重新走一次路由（真机上是 uart_set_pin）。
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    sAttached &= (uint8_t)~(1u << pin);
}

bool moduleLinkPortWrite(uint8_t pin, const uint8_t *frame, uint16_t len) {
    // 拒绝条件与真机端口保持一致（module_link_port.cpp）：引脚越界、空帧、
    // 缓冲不够。桩若比真机宽松，测试会放过真机上不会发生的写。
    if (pin >= MODULE_LINK_PIN_COUNT || !frame || len == 0) return false;
    module_link_stub_stream_t *s = &sStream[pin];
    if ((uint32_t)s->len + len > MODULE_LINK_STUB_BUF) return false;
    // 与真机同一个记账：重复写同一引脚不重新路由，但一个"被忘掉"的引脚
    // 重新出现在这里必须重新挂上——下面的 sAttached 位就是证据。
    sAttached |= (uint8_t)(1u << pin);
    memcpy(&s->bytes[s->len], frame, len);
    s->len = (uint16_t)(s->len + len);
    s->pin = pin;
    return true;
}

// ---- test hooks (native only) -------------------------------------------

void moduleLinkTestReset(void) {
    memset(sStream, 0, sizeof(sStream));
    sBusy = false;
    sAttached = 0;
}

// 让端口假装上一帧还没发完：moduleLinkPump() 必须原地返回。
void moduleLinkTestSetBusy(bool busy) {
    sBusy = busy;
}

// 当前被 UART 路由占用的引脚掩码（真机上是 sAttached）。
uint8_t moduleLinkTestAttached(void) {
    return sAttached;
}

// 某个引脚收到的全部字节；没有就返回 0。
uint16_t moduleLinkTestTakeBytes(uint8_t pin, uint8_t *out, uint16_t cap) {
    if (pin >= MODULE_LINK_PIN_COUNT || !out) return 0;
    const module_link_stub_stream_t *s = &sStream[pin];
    uint16_t n = s->len < cap ? s->len : cap;
    memcpy(out, s->bytes, n);
    return n;
}

uint16_t moduleLinkTestByteCount(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return 0;
    return sStream[pin].len;
}

#endif // !ARDUINO
