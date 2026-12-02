// 模块链路硬件端口：UART1 + GPIO 矩阵（ADR-0039 §8）。
//
// 一个引脚一条线，所以"发到哪个引脚"= 把 U1TXD 这个内部信号接到哪个 GPIO 上。
// UART 外设只有一个 TX 信号，我们每帧切一次矩阵：
//
//   1. 把此前挂过的、仍属模块线的其它引脚从 U1TXD 上摘掉
//      （接回 SIG_GPIO_OUT_IDX，即普通 GPIO 输出，并保持高电平 —— 链路空闲电平）；
//   2. 把目标引脚接到 U1TXD（uart_set_pin 走 GPIO 矩阵）；
//   3. 整帧写进 TX 环形缓冲。
//
// 第 1 步不能省：GPIO 矩阵允许一个输出信号接多个引脚，只做 uart_set_pin 的话
// 旧引脚会继续收到同一份字节，"脚位切过去了"只是错觉。
//
// 这一层是唯一接触 Arduino/ESP-IDF 的地方；native 侧由
// module_link_port_stub.cpp 顶替（见 platformio.ini 的 build_src_filter）。

#include "module_link.h"

#if defined(ARDUINO)

#include <Arduino.h>
#include <driver/gpio.h>
#include <driver/uart.h>
#include <esp_rom_gpio.h>
#include <soc/gpio_sig_map.h>

#include "led_driver.h"   // kLedPinMap：模块线与灯带共用同一组引脚

// UART0 留给 Arduino 控制台/日志，模块链路只用 UART1。
#define MODULE_LINK_UART    UART_NUM_1
#define MODULE_LINK_BAUD    38400
#define MODULE_LINK_RX_BUF  256   // 单向链路不收字节，留最小可用值
#define MODULE_LINK_TX_BUF  512   // ≥ 一帧 CONFIG（199 B）× 2

// 当前接到 U1TXD 上的引脚掩码。只在这些引脚上摘线，别碰已经交还给
// RMT（灯带）的引脚——摘掉 RMT 的矩阵连接会让整条灯带停止刷新。
static uint8_t sAttached;
static bool sReady;
// 已写进环形缓冲、但还没确认出完的字节数。
//
// 不能只靠 uart_get_tx_buffer_free_size 判断空闲：uart_write_bytes 返回后、
// UART ISR 取走数据项之前有一个窗口，此时 tx_len_tot 仍是 0（驱动只统计
// "正在搬进 FIFO 的那一项"），free 会短暂报告全额，而 FIFO 也还没开始出字节
// ——两项检查同时为真，会误判成"上一帧出完了"，于是切脚位把两帧接在一起。
// 自己记在途字节数把这个窗口堵死。
static uint16_t sOutstanding;

void moduleLinkPortInit(void) {
    if (sReady) return;

    uart_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.baud_rate  = MODULE_LINK_BAUD;
    cfg.data_bits  = UART_DATA_8_BITS;
    cfg.parity     = UART_PARITY_DISABLE;
    cfg.stop_bits  = UART_STOP_BITS_1;
    cfg.flow_ctrl  = UART_HW_FLOWCTRL_DISABLE;
    cfg.source_clk = UART_SCLK_APB;

    uart_param_config(MODULE_LINK_UART, &cfg);
    // RX 缓冲必须大于硬件 FIFO（128 B）；我们从不读，只为满足驱动要求。
    // TX 环形缓冲非 0 时 uart_write_bytes 才是"拷进缓冲即返回"的语义，
    // 否则它在 FIFO 满时会阻塞 —— 渲染循环不能接受。
    if (uart_driver_install(MODULE_LINK_UART, MODULE_LINK_RX_BUF,
                            MODULE_LINK_TX_BUF, 0, NULL, 0) != ESP_OK) {
        return;
    }
    sAttached = 0;
    sOutstanding = 0;
    sReady = true;
}

bool moduleLinkPortIdle(void) {
    if (!sReady) return false;
    if (sOutstanding == 0) return true;
    // 环形缓冲里还有本帧的字节没搬进 FIFO：此时切脚位会把剩余字节发到
    // 新引脚上，两帧就交错了。
    size_t free_tx = 0;
    if (uart_get_tx_buffer_free_size(MODULE_LINK_UART, &free_tx) != ESP_OK) return false;
    if (free_tx < MODULE_LINK_TX_BUF) return false;
    // 0 tick = 不等待：FIFO 还有字节在移出就报告忙，下一轮再来。
    if (uart_wait_tx_done(MODULE_LINK_UART, 0) != ESP_OK) return false;
    sOutstanding = 0;
    return true;
}

void moduleLinkPortForget(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    // 只清记账，不碰 GPIO：调用方（灯带侧）已经把该 GPIO 改接到 RMT/普通
    // 输出，这里再去 connect_out_signal 会把信号从 RMT 手里抢走。
    sAttached &= (uint8_t)~(1u << pin);
}

bool moduleLinkPortWrite(uint8_t pin, const uint8_t *frame, uint16_t len) {
    if (!sReady || pin >= MODULE_LINK_PIN_COUNT || len == 0) return false;

    // 缓冲放不下就一个字节都不写：半帧会让模块在后续字节里重新找 0xAA，
    // 代价远高于晚 10 ms。
    size_t free_tx = 0;
    if (uart_get_tx_buffer_free_size(MODULE_LINK_UART, &free_tx) != ESP_OK) return false;
    if (free_tx < (size_t)len) return false;

    // 已经交还给灯带的引脚：只从"已挂载"集合里忘掉，**不做任何 GPIO 操作**。
    //
    // 这是刻意的，别改成"顺手把矩阵接回 SIG_GPIO_OUT_IDX"：引脚从模块线
    // 改回灯带时，ledSetPinEnabled() 会先 clear() + show()，而 Adafruit
    // NeoPixel 的 rmtInit() 已经把该 GPIO 的矩阵输出重新接到 RMT 上，UART
    // 信号此刻已经不在那根线上了。我们再显式摘一次，等于把信号从 RMT 手里
    // 抢走，灯带会停刷新。（顺序保证：main.cpp 的 syncPinOwnership() 先
    // ledSetEnabledMask()、后 moduleLinkSetPinMask()。）
    sAttached &= moduleLinkGetPinMask();

    // 摘掉其它仍属模块线的引脚：TX 信号此刻只能出现在目标引脚上。
    for (uint8_t p = 0; p < MODULE_LINK_PIN_COUNT; p++) {
        if (p == pin || (sAttached & (uint8_t)(1u << p)) == 0) continue;
        uint8_t gpio = kLedPinMap[p];
        gpio_set_level((gpio_num_t)gpio, 1);   // 空闲电平为高
        esp_rom_gpio_connect_out_signal(gpio, SIG_GPIO_OUT_IDX, false, false);
        sAttached &= (uint8_t)~(1u << p);
    }

    if ((sAttached & (uint8_t)(1u << pin)) == 0) {
        uint8_t gpio = kLedPinMap[pin];
        gpio_set_direction((gpio_num_t)gpio, GPIO_MODE_OUTPUT);
        if (uart_set_pin(MODULE_LINK_UART, gpio, UART_PIN_NO_CHANGE,
                         UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE) != ESP_OK) {
            return false;
        }
        sAttached |= (uint8_t)(1u << pin);
    }

    int written = uart_write_bytes(MODULE_LINK_UART, (const char *)frame, len);
    if (written != (int)len) return false;
    sOutstanding = len;
    return true;
}

#endif // ARDUINO
