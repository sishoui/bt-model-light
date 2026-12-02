// /modules.bin 持久化实现（ADR-0039 §12）。契约见 module_config_persist.h。
//
// Arduino 构建走 SPIFFS，原子性沿用 config_persist.cpp：写 temp → 删旧 →
// rename。native 构建只有桩，但桩带计数器/可注入结果——module_config 的
// 防抖与重试路径要能在 CI 里断言（"3 次失败后放弃"这类语义）。

#include "module_config_persist.h"

#if defined(ARDUINO)

#include <SPIFFS.h>
#include <Arduino.h>

#include "module_config.h"

#define MODULE_CONFIG_FILE      "/modules.bin"
#define MODULE_CONFIG_FILE_TMP  "/modules.bin.tmp"

bool moduleConfigPersistLoad(void) {
    if (!SPIFFS.exists(MODULE_CONFIG_FILE)) return false;
    File f = SPIFFS.open(MODULE_CONFIG_FILE, FILE_READ);
    if (!f) return false;
    size_t n = f.size();
    if (n == 0 || n > MODULE_CONFIG_BLOB_MAX) {
        f.close();
        return false;
    }
    // Static buffer：BTC 任务栈只有 ~12KB（sdkconfig 已调大），2KB 的局部
    // 数组虽然放得下，但这里与 config_persist 保持同一写法（回调用静态）。
    static uint8_t buf[MODULE_CONFIG_BLOB_MAX];
    size_t got = f.read(buf, n);
    f.close();
    if (got != n) return false;
    return moduleConfigRestore(buf, n) > 0;
}

bool moduleConfigPersistSave(void) {
    static uint8_t buf[MODULE_CONFIG_BLOB_MAX];
    size_t n = moduleConfigEncodeBlob(buf, sizeof(buf));
    if (n == 0) return false;

    File tmp = SPIFFS.open(MODULE_CONFIG_FILE_TMP, FILE_WRITE);
    if (!tmp) return false;
    size_t written = tmp.write(buf, n);
    tmp.flush();
    tmp.close();
    if (written != n) {
        SPIFFS.remove(MODULE_CONFIG_FILE_TMP);
        return false;
    }
    if (SPIFFS.exists(MODULE_CONFIG_FILE)) {
        SPIFFS.remove(MODULE_CONFIG_FILE);
    }
    return SPIFFS.rename(MODULE_CONFIG_FILE_TMP, MODULE_CONFIG_FILE);
}

bool moduleConfigPersistErase(void) {
    if (SPIFFS.remove(MODULE_CONFIG_FILE)) return true;
    // remove() 在文件不存在时返回 false；幂等复位按成功处理。
    return !SPIFFS.exists(MODULE_CONFIG_FILE);
}

#else  // !ARDUINO —— native 测试桩

static bool sSaveResult = true;
static int sSaveCalls = 0;
static int sEraseCalls = 0;
static void (*sSaveHook)(void) = NULL;

bool moduleConfigPersistLoad(void) { return false; }

bool moduleConfigPersistSave(void) {
    sSaveCalls++;
    // 允许测试在"写盘进行中"注入一次操作（例如 factory reset），
    // 用来断言复位与在途落盘的交错处理。
    if (sSaveHook) sSaveHook();
    return sSaveResult;
}

bool moduleConfigPersistErase(void) {
    sEraseCalls++;
    return true;
}

// ---- test hooks (native only) -------------------------------------------

void moduleConfigPersistTestReset(bool saveResult) {
    sSaveResult = saveResult;
    sSaveCalls = 0;
    sEraseCalls = 0;
    sSaveHook = NULL;
}

void moduleConfigPersistTestSetSaveHook(void (*fn)(void)) { sSaveHook = fn; }

void moduleConfigPersistTestSetResult(bool saveResult) {
    sSaveResult = saveResult;
}

int moduleConfigPersistTestSaveCalls(void) { return sSaveCalls; }

int moduleConfigPersistTestEraseCalls(void) { return sEraseCalls; }

#endif  // ARDUINO
