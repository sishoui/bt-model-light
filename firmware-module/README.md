# firmware-module/ —— 外设模块固件（Keil C51）

STC8G1K08A（SOP8，4 路硬件 PWM，8 KB Flash / 1 KB SRAM）经单向 UART 挂在主控的一个引脚上，
自己算效果、自己推相位、自己写 PWM。链路规范见 `protocol/module-frame-spec.md`，
决策见 `docs/adr/0039-pin-function-and-peripheral-module.md`。

**这一层不进 PlatformIO / GitHub Actions。** Keil 授权与 Windows 依赖无法在 CI 复现，
所以这里的代码只有两种验证方式：

| 验证 | 覆盖什么 | 怎么跑 |
|---|---|---|
| **native 单测**（进 CI） | `core/` 的所有逻辑：帧编解码、CRC8、8 个效果、gamma、交叉淡入 | `cd firmware && pio test -e native -f test_module_core` |
| **Keil 编译**（手动） | `core/` 在真编译器 / 真内存模型下能编译并链接 | `python firmware-module/keil-verify/build.py` |
| **真机 smoke**（人工） | ISR、PWM 寄存器、实际光感、断线保持 | `docs/smoke-test.md` 第九节 |

**没有第四条。** 别把"单测全绿"读成"模块固件已测过"——效果数学测了，硬件没测。

## 目录

```
core/                     共享纯 C 核心（Keil 与 native 两端编译同一份源码）
  include/
    mc_types.h            定宽整数（按 <limits.h> 选型，不依赖编译器 int 宽度）
    mc_frame.h            [0xAA][addr][type][len][payload][crc8] 编解码 + CRC8
    mc_step.h             CONFIG / STEP / STATE 负载编解码
    mc_effect.h           8 个效果 + 亮度合成 + gamma
    mc_playback.h         步时钟、步内相位、交叉淡入
  src/                    对应实现
  library.json            让 PlatformIO 把 core/ 当库收进 native 构建
keil-verify/              Keil 最小验证工程（不是固件外壳）
  main.c                  每个核心模块至少调一次，让链接器把 .obj 都拉进来
  startup.a51             8051 启动（CALL ?C_START，否则 BL51 无法做叠加分析）
  build.py                编译 + 链接 + 报 code size
include/
  module_protocol_gen.h   代码生成产物（protocol/codegen/generate.py），勿手改
```

## 核心约定（改代码前先读）

这些不是风格偏好，破了会在真机上以"灯不对"的形式出现，而单测可能仍然绿：

1. **C89**：变量声明在块首，不用 `//` 注释。
2. **定宽整数用 `mc_u8/mc_u16/mc_u32`**。C51 的 `int` 是 16 位、gcc 是 32 位，
   用 `unsigned int` 会让帧布局在两端悄悄不同。
3. **禁止 `printf` / `float` / `stdlib`**。`printf` 吃掉 1–2 KB Flash，浮点让代码与 RAM 同时爆。
4. **不直接访问 SFR**。寄存器写入属于模块外壳（#45），不属于 core。
5. **乘法先转 `mc_u16`**。C51 上两个 `unsigned char` 相乘会提升为有符号 16 位 `int`，
   `255*255 = 65025` 溢出成负数；两个 `mc_u16` 相乘才是无符号的。
   要用 32 位的比例（`level*t/fade`）显式走 `mc_u32`。
6. **`data` / `bit` / `code` / `xdata` 是 C51 关键字**，不能当变量名。
   参数名一律用 `buf` / `shift` 之类。
7. **亮度合成顺序固定**「效果亮度 × 整机亮度 → gamma」。反过来会让暗部过暗，
   并且 `test_composition_order_is_composite_then_gamma` 会失败。

## 跑单测（进 CI）

```sh
cd firmware
pio test -e native -f test_module_core     # 只跑模块核心
pio test -e native                          # 全套
```

`firmware/platformio.ini` 的 native env 用 `lib_extra_dirs = ../firmware-module`
把 `core/` 当库收进来，`build_flags` 里加了 `-I../firmware-module/include` 找生成头文件。
`test_module_core` 在 `test_filter` 里，所以 CI 的 `pio test -e native` 会带上它。

## 跑 Keil 编译（手动，不进 CI）

```sh
python firmware-module/keil-verify/build.py
```

需要本机装 Keil C51（默认找 `C:/Keil_v5`，也可用 `KEIL_C51_DIR` 指过去）。
脚本编译 `core/src/*.c` + `keil-verify/main.c`，用 `A51` 汇编启动文件，
再用 `BL51` 链接成 `verify.hex`，最后打印每个模块的 code size 与镜像合计。

### 实测结果（2026-12-02，Keil C51 V9.55，`--model LARGE --opt 8`）

| 模块 | code (B) |
|---|---|
| `mc_frame` | 617 |
| `mc_step` | 2189 |
| `mc_effect` | 2189 |
| `mc_playback` | 1505 |
| **core 合计** | **6500** |
| 验证外壳（不随固件发布） | ~2015 |
| 镜像合计 | 8517（data 9 / xdata 412） |

- 8 KB Flash 预算：**core 占 6500 B ≈ 79%**，留给 #45 的 UART ISR + PWM 初始化 + tick 主循环约 1.7 KB。
  这比 ADR-0039 的初步估算（~2.4 KB）高一倍多，**估算已作废，以实测为准**。
- 优化等级影响很大：`OPTIMIZE(2,SIZE)` 下 core 是 9571 B（超预算），
  `(4,SIZE)` 7362 B，`(8,SIZE)` 6500 B。**默认用 8**。
- **内存模型必须 LARGE**：`mc_config_t` 192 B、`mc_playback_t` 210 B，
  而 SMALL 模型的 DATA 只有 128 B。SMALL 下 BL51 报 `ADDRESS SPACE OVERFLOW`。
  ADR-0039 §13.1 里"未核实 SRAM 前用 small"的说法在这里行不通——LARGE 实测 xdata 412 B，
  1 KB SRAM 装得下。
- 启动文件里必须 `CALL ?C_START`，且段名必须用 `?C_C51STARTUP`。
  自己声明 `?C_STARTUP` 段会与库冲突（L7），直接 `LJMP main` 会让 BL51 报
  "CANNOT DETERMINE ROOT SEGMENT" 从而关掉叠加分析，DATA 立刻假性溢出。

## 边界：这里不做什么

- **模块 OTA**：物理不可能（ISP 需要 P3.0 + P3.1 双向握手，接线只有一根）。
- **热插拔检测 / 能力上报**：单向链路没有回程。
- **模块自身持久化**：每次上电等主控下发 CONFIG（ADR-0039 Out of Scope）。
- **真实 ISR / PWM 写入**：属于 #45。core 只提供"给定相位返回亮度"的纯函数。

## 真外壳（issue #45，Keil C51，不进 CI）

目录：

```
module/            真实工程外壳（STC8G1K08A，输出 build/module.hex）
  main.c           UART1 ISR（只收字节进环形缓冲）+ PWMA 初始化 + Timer0 1 ms tick + 主循环
  startup.a51      Keil 启动（?C_C51STARTUP，CALL ?C_START）
  build.py         C51/A51/BL51 脚本式编译链接，打印 per-object code size 与镜像合计
```

构建（仓库根目录，需本机 Keil C51）：

```sh
python firmware-module/module/build.py          # 退出码 0 = 编译链接通过
python firmware-module/module/build.py --keep   # 保留中间文件
```

默认 `--model LARGE --opt 8`（内存模型必须 LARGE，见下）。输出每个目标文件的 code size、core+shell 合计、镜像合计、data/xdata。

### 实测结果（2026-12-02，Keil C51 V9.55，`--model LARGE --opt 8`）

`mc_step` 已按集成分支 `feat/peripheral-module-39` 的 `loop_mode` 布局（`MODULE_CONFIG_VERSION` 1→2）重测，8 个 LED 效果全部保留（未按已知限制 5 裁剪，保持与 `protocol/module-frame-spec.md` §7 的协议契约一致）。

| 模块 | code (B) |
|---|---|
| `mc_frame` | 617 |
| `mc_step` | 2255 |
| `mc_effect` | 2189 |
| `mc_playback` | 1505 |
| `mc_shell` | 1626 |
| `main` (+startup) | 418 |
| **镜像合计** | **10304**（data=83 / xdata=936） |

- 8 KB Flash 预算：**镜像 10304 B，超 2112 B**（占 126%）。core+shell 合计 8192 B，留给寄存器外壳约 0 B，实际 main 418 B —— 超出由 `mc_effect`（8 个效果，2189 B）、`mc_step`（2255 B）与 `mc_shell`（帧装配器 260 B 缓冲）共同贡献，`main` 本身仅 418 B。
- 1 KB SRAM：xdata 936 B ≈ 91%，勉强装下。`g_rx`/`g_duty` 已放 `data` 段；`g_shell`（`mc_playback_t` 210 B + `mc_config_t` 192 B）和装配器帧缓冲 `frame[260]` 在 xdata。
- **超预算处理（遗留，需决策）**：如实报告超 8 KB 2112 B。按 ADR-0039 已知限制 5，若必须入 8 KB，优先手段是砍效果（不降优化等级），砍 FADE/STROBE/CANDLE/CHASE/NAV 可把 `mc_effect` 从 2189 B 降到约 775 B，整体回到约 8890 B；再砍交叉淡入或把 32 位除法改为 16 位可进一步压，但这会**主动缩小交付范围**（FADE/STROBE/CANDLE/CHASE/NAV 下发会被模块判"参数非法"），需在 issue #45 里明确，不能悄悄做。具体裁剪方案留待用户确认。
- 优化等级：`OPTIMIZE(8,SIZE)` 必需；`(2,SIZE)` 下 core 单核就超预算。
- 内存模型必须 **LARGE**：`mc_config_t` 192 B + `mc_playback_t` 210 B 装不进 SMALL 的 128 B DATA。

### PWM 频率与位宽推导

系统时钟 24 MHz（1T 8051）。PWMA 配置为 8 位、预分频 1、周期寄存器 256 拍：

```
周期 = 256 个系统时钟
频率 = 24,000,000 Hz / 256 = 93,750 Hz ≈ 93.75 kHz
分辨率 = 8 位（duty 0..255，与效果亮度 0..255 同幅）
```

远高于手机快门范围，拍摄无滚动黑条；15 位满量程约 732 Hz 会出现黑条，故禁止（module-frame-spec.md §9）。

### 烧录

STC-ISP 四线：P3.0(RX) / P3.1(TX) / VCC / GND，双向握手。PCB 必须留 4 个测试点（module-frame-spec.md §13.2）。模块无 OTA，量产前须用夹具烧录并冻结固件。

### 边界：这里不做什么

- 模块不回传任何字节（无 ACK、无能力探测、无 OTA）。
- ISR 只把字节收进环形缓冲；帧解析在主循环 `mc_shell_assembler_pump()` 做（中断里不解析）。
- 上电后全通道输出 0，收到第一帧 CONFIG 前不输出（`mc_playback` 语义：`has_config=0` 前全灭）。
