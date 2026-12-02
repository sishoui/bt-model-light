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

void moduleLinkPortInit(void) {
    memset(sStream, 0, sizeof(sStream));
    sBusy = false;
}

bool moduleLinkPortIdle(void) {
    return !sBusy;
}

bool moduleLinkPortWrite(uint8_t pin, const uint8_t *frame, uint16_t len) {
    // 拒绝条件与真机端口保持一致（module_link_port.cpp）：引脚越界、空帧、
    // 缓冲不够。桩若比真机宽松，测试会放过真机上不会发生的写。
    if (pin >= MODULE_LINK_PIN_COUNT || !frame || len == 0) return false;
    module_link_stub_stream_t *s = &sStream[pin];
    if ((uint32_t)s->len + len > MODULE_LINK_STUB_BUF) return false;
    memcpy(&s->bytes[s->len], frame, len);
    s->len = (uint16_t)(s->len + len);
    s->pin = pin;
    return true;
}

// ---- test hooks (native only) -------------------------------------------

void moduleLinkTestReset(void) {
    memset(sStream, 0, sizeof(sStream));
    sBusy = false;
}

// 让端口假装上一帧还没发完：moduleLinkPump() 必须原地返回。
void moduleLinkTestSetBusy(bool busy) {
    sBusy = busy;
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
