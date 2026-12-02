// 主控侧模块链路发送驱动（ADR-0039 §8；字节布局见
// protocol/module-frame-spec.md §2）。
//
// 这层只做三件事，且只有这三件事：
//   1. 编码：[0xAA][addr=pin][type][len][payload][crc8]，CRC-8/ATM 覆盖
//      addr..payload（不含帧头）；
//   2. 门控：只有「引脚类型 = 模块线」的引脚才有帧可发，灯带引脚直接拒绝；
//   3. 串行：只在 UART 空闲时切一次引脚、发一帧——两个引脚的字节不会交错。
//
// 何时发 CONFIG / STEP 不在这里（见 #44 / #46），本层对负载字节完全透明。
// UART1 与 GPIO 矩阵的访问在 module_link_port.cpp；native 测试用
// module_link_port_stub.cpp 顶替，因此编码、门控、串行三条在 CI 里都能断言。
//
// 渲染预算是硬约束：frameTask 每 10 ms 一轮，8 条灯带满配已经超预算。
// moduleLinkPump() 每轮最多把一帧拷进 UART 环形缓冲，且缓冲不够就等下一轮，
// 绝不走 uart_write_bytes 的阻塞等空间路径。

#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// 主控引脚数。与 protocol_gen.h 的 PIN_COUNT 同值；这里不 include 那个头，
// 是因为它和模块侧生成的 module_protocol_gen.h 在 LED_SCOPE_* 上有一处
// enum/macro 重名（见 module_link.cpp 顶部注释），两个头不该进同一个 TU。
// main.cpp 有一条 static_assert 把两者钉在一起。
#define MODULE_LINK_PIN_COUNT 8

// moduleLinkSend() 的返回码。只有 MODULE_LINK_OK 表示帧进了队列。
typedef enum {
    MODULE_LINK_OK = 0,
    MODULE_LINK_ERR_PIN = 1,        // 引脚索引越界
    MODULE_LINK_ERR_PIN_TYPE = 2,   // 该引脚不是模块线
    MODULE_LINK_ERR_QUEUE_FULL = 3, // 待发队列满（帧被丢弃）
    MODULE_LINK_ERR_LEN = 4,        // 负载长度非法（> 255）
    MODULE_LINK_ERR_TYPE = 5,       // 帧类型不是 CONFIG/STEP/STATE
} module_link_result_t;

// 计数器，给真机抓帧/排查用：sent 是真正写进 UART 的帧数，dropped 是因
// 队列满或引脚在排队期间被改回灯带而丢掉的帧数。
typedef struct {
    uint16_t sent;
    uint16_t dropped;
} module_link_stats_t;

// 初始化（启动 UART1 并把队列清空）。只需在 setup 里调用一次。
void moduleLinkInit(void);

// ---- 硬件端口（由 module_link_port.cpp / _port_stub.cpp 提供） ----------
//
// 这三个是 module_link.cpp 与硬件之间的全部接触面。抽出来是为了让编码、
// 门控与串行在 native 测试里可断言：stub 把字节记进一张表，测试直接读表。

// 初始化 UART1（38400 8N1）与发送引脚状态。
void moduleLinkPortInit(void);

// TX 是否已空闲到可以接收一整帧新数据。false 表示上一帧还没出完。
bool moduleLinkPortIdle(void);

// 把 TX 矩阵切到 `pin` 对应的 GPIO 并写出一整帧。
// 返回 false 表示当前写不下（缓冲不够），一个字节都不应落下。
bool moduleLinkPortWrite(uint8_t pin, const uint8_t *frame, uint16_t len);

// 忘掉某条引脚的 TX 路由（不碰 GPIO 本身）。
//
// 引脚在"模块线"与"灯带"之间切换时由 moduleLinkSetPinMask() 调用：灯带侧
// 会把那个 GPIO 改接到 RMT，端口原先记录的"UART 已挂在此脚"随即失效。
// 不通知的话，快速来回切（模块 → 灯带 → 模块）之后端口仍以为路由还在，
// 跳过 uart_set_pin，字节就发到已归 RMT 的引脚上、直接丢掉。
void moduleLinkPortForget(uint8_t pin);

// 引脚类型掩码：bit i = 1 表示引脚 i 是模块线。main 每轮从 device_config_t
// 推导后推入，配置一变门控就跟着变（排队中的帧在出队时还会复核一次）。
void moduleLinkSetPinMask(uint8_t mask);
uint8_t moduleLinkGetPinMask(void);

// 编码一帧并入队。`type` 为 MODULE_FRAME_*（0x01/0x02/0x03），`addr` 恒等于
// `pin`——一个引脚一条线，引脚号即地址。
module_link_result_t moduleLinkSend(uint8_t pin, uint8_t type,
                                    const uint8_t *payload, size_t len);

// 向所有模块引脚发一帧 STATE（整机开关 + 整机亮度）。两个字节总是同时携带，
// 天然幂等；同一引脚还没发出去的旧 STATE 会被新值覆盖，所以拖亮度条不会把
// 队列塞满。
void moduleLinkSendState(uint8_t power, uint8_t brightness);

// 每轮（frameTask）调用一次：最多发一帧。UART 还在送上一帧、或 TX 环形缓冲
// 装不下时直接返回，等下一轮。
void moduleLinkPump(void);

void moduleLinkStats(module_link_stats_t *out);

#ifdef __cplusplus
}
#endif
