# Codegen

协议单一真相源：`protocol/*.csv`（定义见 `protocol/frame-spec.md`、
`protocol/module-frame-spec.md` 与 `docs/adr/0011-protocol-codegen.md`、
`docs/adr/0039-pin-function-and-peripheral-module.md`）。

## 产物（三个消费方）

| 产物 | 消费方 | 特点 |
|---|---|---|
| `firmware/include/protocol_gen.h` | 主控固件（ESP32-C3） | 灯带效果表（含 struct schema）+ LED 段 ID/长度/作用域表（半结构校验用） |
| `firmware-module/include/module_protocol_gen.h` | 模块固件（STC8G1K08A / Keil C51） | **C89、纯 ASCII、宏而非表**（8 KB Flash）；每个参数各有一组 `_TYPE/_OFF/_SIZE/_MIN/_MAX` 宏 |
| `miniprogram/utils/protocol_gen.js` | 小程序 | 两套效果表的 ID 与参数 schema |

模块头为什么用宏而不是 `struct` 表：8 KB Flash 的零件上，字符串与结构体表是纯开销；
宏在编译期展开成常量，`_TYPE` / `_OFF` / `_SIZE` / `_MIN` / `_MAX` 合起来就是机器可读的
参数 schema，类型码与主控 `param_type_t` 一致（`test_repeatable.py` 断言两侧相等）。

## 效果表的 ID 分段

两套效果集分属两个 CSV、两个 MCU，实现互不复用（ADR-0039 §5）：

| 表 | CSV | ID 段 | 产物里的名字 |
|---|---|---|---|
| 灯带（WS2812） | `effects.csv` | `0x01–0x1F` | `EFF_*` / `EFFECT_TABLE` / JS `EFF` |
| 模块（LED） | `effects-led.csv` | `0x20–0x3F` | `LED_EFF_*` / `LED_EFFECT_TABLE` / JS `LED_EFF` |

分段不是风格问题：预设系统存的是 `effect_id`，两套都从 1 起编号时，
"把灯带预设套到 LED 通道"会**静默跑出另一个效果**而不是报错。

`effects-led.csv` 的 `scope`（`channel` / `module`）与 `param_bytes` 参与生成期校验：
长度和与参数 schema 不一致、段内重复 ID、ID 越段、未知作用域，都会让生成**直接失败**。

## 用法

```sh
# 重新生成产物
python protocol/codegen/generate.py

# CI 一致性检查（产物与签入版本一致 + CSV 不变量）
python protocol/codegen/generate.py --check

# 可重复性 + 不变量测试（含模块头的 C89 编译探测）
python protocol/codegen/test_repeatable.py
```

## 约定

- 修改协议定义时，**只改 CSV**（及必要时两份 spec），然后跑 `generate.py` 重新生成产物。
- 不要手编任何 `*_gen.h` / `*_gen.js`。CI 会跑 `--check`，不一致则失败。
- `firmware-module/` 的产物必须保持 **C89 + 纯 ASCII**：Keil C51 在中文 Windows 下按本地代码页
  读源码，非 ASCII 注释会破坏解析。`test_repeatable.py` 会用宿主编译器做一次
  `-std=c89 -pedantic-errors` 语法探测（未装编译器时跳过）。
- 跨平台：脚本仅用 Python 3 标准库，可在 Windows / Linux / macOS 运行。
