// 模块配置（0x0C / 0x0D）的校验、存储与转发（ADR-0039 §6/§7/§12）。
//
// 三件事，按发生顺序：
//   1. 校验：把小程序发来的模块 CONFIG payload 交给模块侧同一个解码器
//      mc_config_decode()。主控放行的字节 = 模块接受的字节，不存在
//      "主控放行、模块丢弃" 的中间态（单向链路没有回程，对不上就只能
//      看到灯不亮）。
//   2. 存储：原样保存到 RAM（8 引脚 × ≤255 B），并标记待落盘。
//      落盘由 frame task 按尾部防抖执行，命令路径不等 flash（同 ADR-0030）。
//   3. 转发：frame task 每轮把待转发的引脚排进模块链路队列。
//      **不在 BLE 回调里转发**——模块链路的队列只允许单一上下文操作
//      （ADR-0039 §8），那个上下文就是 frame task。
//
// 上下文约定：写入/读回都在 BLE 回调（BTC 任务）里，彼此串行；frame task
// 只读快照。两者之间的交接用"先拷贝、后置标志"，并配一把极短的临界区
// （native 构建下为空操作，见实现）。

#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#include "mc_types.h"
#include "mc_step.h"      // mc_config_t（换步时间轴要读步骤表）
#include "module_link.h"   // MODULE_LINK_PIN_COUNT

#ifdef __cplusplus
extern "C" {
#endif

// 单引脚 CONFIG payload 上限。协议的最坏帧长是 194 B（module-frame-spec
// §4.1），这里按 BLE 帧的 1 字节长度字段取 255：任何能被 0x0C 承载的
// payload 都能原样存下并原样读回。
#define MODULE_CONFIG_PAYLOAD_MAX 255

// 持久化 blob 的固定开销：magic(4)+version(1)+flags(1)+body_len(2)+crc(2)。
#define MODULE_CONFIG_BLOB_OVERHEAD 10
// body 最坏 = 8 × (len:1 + 255) = 2048。
#define MODULE_CONFIG_BLOB_MAX \
    (MODULE_CONFIG_BLOB_OVERHEAD + MODULE_LINK_PIN_COUNT * (1 + MODULE_CONFIG_PAYLOAD_MAX))

// 校验 + 存储 + 安排转发（核心入口）。
//
// `is_module_pin` 来自当前设备配置的引脚类型：灯带引脚没有模块链路，
// 写入必须当场拒绝（0x04），而不是存下来等哪天线改成模块线再悄悄生效。
// `now_ms` 只是落盘防抖的时钟（与 bleServicePollPersist 同一毫秒基准）。
//
// 返回 MC_OK 或模块解码器的错误码（MC_ERR_PARAM / MC_ERR_LEN /
// MC_ERR_INCOMPLETE / MC_ERR_VERSION），调用方统一映射到
// ERR_INVALID_PARAMETER。参数值范围不在这里校验：那是模块的事
// （module-frame-spec §11 只要求对结构失败拒绝）。
mc_result_t moduleConfigWrite(uint8_t pin, bool is_module_pin,
                              const uint8_t *payload, size_t len,
                              uint32_t now_ms);

// 处理一条完整的 WRITE_MODULE_CONFIG 负载 `[pin:1][CONFIG payload]`
// （frame-spec.md）。`pin_mask` 的 bit i = 1 表示引脚 i 当前是模块线。
// 长度不足/引脚越界/类型不符/结构非法都返回非 MC_OK，不写不转发。
mc_result_t moduleConfigHandleWrite(const uint8_t *payload, size_t len,
                                    uint8_t pin_mask, uint32_t now_ms);

// 组装 READ_MODULE_CONFIG 的响应负载 `[pin][CONFIG payload]`，字节与写入
// 完全一致。返回字节数；0 表示该引脚没有已保存的配置（调用方回 0x04）。
size_t moduleConfigBuildRead(uint8_t pin, uint8_t *out, size_t cap);

// frame task 每轮调用：把待转发的配置排进模块链路队列。队列满就留到
// 下一轮——配置本身已经在 RAM 里，晚 10 ms 发不改变结果。
void moduleConfigPollForward(void);

// frame task 每轮调用：按尾部防抖落盘（600 ms 无新写入后写一次）。
void moduleConfigPollPersist(uint32_t now_ms);

// 把某引脚已保存的配置重新排进转发队列。模块自身不落盘，上电后要等主控
// 补发 CONFIG（module-frame-spec §13.3）；引脚从灯带切回模块线时同理。
void moduleConfigForwardPin(uint8_t pin);

// 取出某引脚已保存的模块配置（解码后的结构）。
//
// 给换步时间轴用（#46）：主控要按步骤表决定下一帧 STEP 发哪一步，就必须能
// 读到 duration_s / loop_mode。返回 true 表示该引脚有配置且拷贝成功。
// 解码结果由模块侧同一个解码器产生，与写进来的字节等价。
bool moduleConfigGet(uint8_t pin, mc_config_t *out);

// 给换步时间轴用：某引脚当前配置的"代"（每次写入 / 复位 / 恢复都会变）。
// 时间轴缓存了解码后的配置时用它判断是否需要重新取，避免每轮都解码 200 B。
uint8_t moduleConfigGen(uint8_t pin);

// 把当前全部配置编码成持久化 blob。返回字节数，0 表示缓冲不够。
size_t moduleConfigEncodeBlob(uint8_t *out, size_t cap);

// 从持久化 blob 恢复。返回恢复的引脚数；0 表示 blob 缺失/损坏/空。
// 全有或全无：任一条目不合法就整份不恢复，RAM 保持调用前的状态。
int moduleConfigRestore(const uint8_t *blob, size_t len);

// 出厂复位：清空 RAM + 清待转发表 + 擦除持久化文件。
// 与 RESET_DEFAULT 的 configPersistErase() 同一时机（BTC 上下文），
// 这里不做防抖——"复位干净"比"复位快"重要（ADR-0030 §3 同一理由）。
void moduleConfigReset(void);

#ifdef __cplusplus
}
#endif
