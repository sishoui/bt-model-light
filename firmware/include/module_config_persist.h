// /modules.bin 持久化（ADR-0039 §12）。
//
// 与 /config.bin（config_persist.cpp）并列的一份 spiffs 文件：RAM 里的
// module_config 槽按 moduleConfigEncodeBlob() 编码后整份写入。原子性沿用
// config_persist 的套路：写 temp → 删旧 → rename。
//
// 与 config_persist.cpp 的区别：这份文件由 module_config.cpp 的防抖轮询
// 调用（ADR-0030 同一口径），所以这里只做文件 I/O，不关心时机。
// native 构建拿到的是本文件末尾的桩：返回 false / 记录调用次数，让
// module_config 的防抖与"落盘失败重试"能在 CI 里断言。

#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// 读 /modules.bin 并恢复 RAM。返回 true 表示文件存在且完整恢复；
// false 表示文件缺失/损坏（RAM 保持调用前的状态，调用方从空配置起步）。
bool moduleConfigPersistLoad(void);

// 把当前 RAM 编码写入 /modules.bin（temp + rename）。返回 true 表示成功。
bool moduleConfigPersistSave(void);

// 删除 /modules.bin（出厂复位）。返回 true 表示文件已不存在。
bool moduleConfigPersistErase(void);

#ifdef __cplusplus
}
#endif
