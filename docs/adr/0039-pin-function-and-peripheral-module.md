# ADR-0039: 引脚功能化与外设子模块（子 MCU + 单向 UART）

- 状态: 已接受（实现中：协议 1.3 与模块链路发送驱动、`0x0C/0x0D`、换步时间轴、
  预设跨类型校验已落地，见 #41/#43/#44/#46/#48；模块固件外壳 #45、小程序编辑器 #47
  在进行中；真机验收 #49 未做）
- 日期: 2026-12-01
- 标签: 固件, 协议, 小程序, 硬件
- 相关: ADR-0007（命令集）、ADR-0013/0013a（8 引脚与灯珠上限）、ADR-0014（配置持久化）、ADR-0028（灯带开关）、ADR-0031/0032（整机亮度/开关）、ADR-0038（预设五级粒度）

## 背景

当前设备只有一种输出能力：8 个 GPIO 各驱一条 WS2812B 灯带（`GLOSSARY.md:10`）。
协议、配置模型、渲染链全部围绕"引脚 = 一条灯带"建立：

- `device_config_t` 是 `pins[8] → groups[5] → steps[5] → layers[2]`（`firmware/include/config.h:56-89`）
- 命令集是 13 个逐一枚举的命令码，没有任何 channel/capability 抽象（`protocol/commands.csv`）
- `GET_PIN_CAPS` 只返回每引脚灯珠数（`protocol_gen.h:59`）

需求：同一台控制器要能驱动普通 LED（PWM 调光）、舵机等外设，由用户在配置里按引脚选择。

### 硬件约束（实测/查证）

| 资源 | 事实 | 来源 |
|---|---|---|
| 芯片 | ESP32-C3-FH4，单核 RISC-V，无 PSRAM | ADR-0001 |
| 可用 GPIO | 22 个；11–17 为 SPI Flash 不可用，18/19 为原生 USB | `soc_caps.h` `SOC_GPIO_PIN_COUNT 22` |
| 空闲 GPIO | **仅 0、1、20、21**（灯带占 2–8、10，BOOT 占 9） | `firmware/include/led_driver.h:26-33` |
| LEDC | **6 路**，无 MCPWM | `soc_caps.h:229` `SOC_LEDC_CHANNEL_NUM (6)` |
| UART | **2 路** | `soc_caps.h:412` |
| 渲染预算 | 8 灯带 × 100 灯 × 3 ms = **24 ms/帧**，已超 10 ms tick（`main.cpp:68-76` 注释记录） | `firmware/src/main.cpp` |

**关键推论**：C3 的 LEDC 只有 6 路，物理上无法做到"任意 8 个引脚都改做 PWM"。
且渲染循环已超预算 2~3 倍，没有余量再加软件 PWM 或第二个高频任务。

## 决策

### 1. 引脚功能化：每个引脚一个 `type`

`type = 0` WS2812B 灯带 / `type = 1` 外设模块线。二选一，不可同时。

- 满配的"每模块 N 通道"与"8 路灯带"是同一批引脚的两种用法，用户按需取舍。
- 8 引脚全接 LED 模块（每模块 4 通道）= 32 个调光通道；全接灯带 = 8 条灯带。
- `GET_PIN_CAPS` 扩展为返回"类型 + 能力"，不再只报灯珠数。

### 2. 外设由独立子 MCU 承担，主 MCU 只做控制

选择"子板方案"而非"主 MCU 直接驱动"，理由：

- **通道数**：C3 的 LEDC 只有 6 路，而 STC8G1K08A 一颗就有 4 路硬件 PWM，8 颗 = 32 路。
- **实时性**：主 MCU 的渲染循环已超预算（24 ms/帧），再压 PWM 任务会破坏现有灯效时序。
- **隔离**：子板挂掉不影响灯带渲染；主 MCU 不需要为每种外设扩框架。

子板选型：**STC8G1K08A**（SOP8，6 IO，4 路 15 位 PWM，1 路硬件 UART，8 KB Flash / 1 KB SRAM）。

### 3. 链路：单向 UART，一引脚一线

- 主板 TX → 模块 RX（P3.0）。**模块不回传任何字节**：无 ACK、无能力探测、无在线升级。
- 一个引脚一条线，引脚号即地址（`addr` 字段）。
- 波特率 38400（内部 IRC，无外部晶振；8 模块一轮换步 92 ms，最小步长 1 s，余量 10 倍）。
- 完整帧规范见 `protocol/module-frame-spec.md`。

**为什么不用 I2C/RS485/UART 星型九针**：见 §备选。

### 4. 步骤时钟归主 MCU，步内相位归模块

| 职责 | 归属 |
|---|---|
| 步骤时长、换步时刻 | 主 MCU（发 STEP 帧） |
| 步内效果相位（呼吸/闪烁节拍） | 模块自己推进 |
| 交叉淡入 | 模块（按 `fade` 字段插值） |

理由：主板到模块一轮 92 ms，参数不可能每 10 ms 下发；若相位依赖主控，任何丢帧都会卡住动作。
换步由 STEP 帧强制对齐，因此漂移不累积。

### 5. 效果集按外设类型隔离，ID 全局分段

- 每个类型一个 CSV：`effects.csv`（WS2812，`0x01–0x1F`）、`effects-led.csv`（LED，`0x20–0x3F`）、将来的舵机（`0x40–0x5F`）。
- **实现不复用**：主固件只编 WS2812 效果，模块固件只编 LED 效果，两块板的镜像里不存在对方的效果代码。
- **ID 全局唯一分段**：预设系统存的是 `effect_id`（`configCodec.js` layer.effect）。若两套都从 1 起编号，"把 WS2812 预设套到 LED 通道"会静默跑出另一个效果而非报错。

**为什么不给单通道 LED 复用 8 个 WS2812 效果**：RAINBOW / MARQUEE / METEOR / RHYTHM 依赖"多灯珠"的空间语义，
打到单通道上只会退化成"整体变色/整体亮暗"，是假的功能。

LED 效果集 v1（8 个）：

| ID | 名称 | 作用域 | 语义 |
|---|---|---|---|
| `0x20` | SOLID | 单通道 | 常亮 |
| `0x21` | BLINK | 单通道 | 亮/灭切换 |
| `0x22` | FADE | 单通道 | 渐变到目标亮度 |
| `0x23` | BREATH | 单通道 | 呼吸 |
| `0x24` | STROBE | 单通道 | 周期内闪 N 次 |
| `0x25` | CANDLE | 单通道 | 随机烛光 |
| `0x26` | CHASE | 模块级 | 亮窗在通道间前进 |
| `0x27` | NAV | 模块级 | 通道奇偶两组交替（航行灯） |

### 6. 配置存储：主 blob 只加 `type`，模块配置独立

- 主配置 blob 每个引脚块 +1 字节 `type`，`CONFIG_VERSION` 1 → 2（共 +8 字节）。
- 模块的通道/步骤配置**不进主 blob**，走新 BLE 命令 `0x0C WRITE_MODULE_CONFIG`（`[pin:1][CONFIG payload]`），主板原样转发。
- 主 MCU 存 spiffs `/modules.bin`，并在 RAM 保留播放所需的时间轴（每引脚 ≤5 步 ≈ 130 B，8 引脚满配 ≈ 1 KB）。
- **主 blob 不因此膨胀**：`FRAME_LEN_MAX` 保持 1500，`PARSER_BUF_SIZE` 不变。

### 7. 主板做"半结构校验"，不做全解析

- 校验 `effect_id` 落在 `0x20–0x3F`；
- 校验 `param_len` 等于长度表（8 项 × 2 B ≈ 20 B）；
- **不校验参数语义与范围**——那是模块的事。

这样坏配置当场回 `0x04 参数非法`，而不是静默流过链路让用户只看到"灯不对"。

### 8. 整机开关/亮度向模块转发

`SET_POWER` / `SET_BRIGHTNESS` 变更时向所有模块引脚发 STATE 帧（7 B，8 模块一轮 56 B ≈ 15 ms）。
用户在设备图上按"关机"期望整只模型暗掉，只关一半会被当成 bug。

### 9. 亮度合成顺序：先合成后 gamma，gamma 在模块内

```
level = (effect_level × master_brightness) / 255
duty  = (level × level + level) >> 8    // ≈ level²/255
if (level > 0 && duty == 0) duty = 1
```

- 先合成再 gamma：人眼感知近似幂律叠加，反过来算错。
- PWM 锁 **8 位 / 93.75 kHz**：15 位满量程会降到 732 Hz，手机拍摄出现滚动黑条。
- **接受与 WS2812 的不一致**：现有渲染链未做 gamma（`master_output.cpp` 只线性缩放），本轮不改。

## 影响

| 面 | 改动 |
|---|---|
| 协议 | 新增 2 个 BLE 命令（0x0C/0x0D）；新增 `effects-led.csv`；新增 `module-frame-spec.md`；`CONFIG_VERSION` 1→2 |
| 主固件 | `config.h` 加 `type` 字段；新增模块链路编码器 + TX 驱动（`uart_set_pin` 切换）；新增 `/modules.bin` 持久化；`master_output` 门控扩到模块转发 |
| 模块固件 | 新建 Keil C51 工程（不进 PlatformIO CI）：UART 收帧 + CRC8 + 4 路 PWM + 8 个效果 |
| 小程序 | `configCodec.js` 编码加 `type`；`pin-detail` 加引脚类型选择；模块通道编辑器（8 个 LED 效果）；预设校验加 ID 段检查 |
| 测试 | 主固件 native 测试新增模块编码器与长度表用例；小程序 Jest 加 `type` 兼容与 ID 段校验用例 |
| **不兼容** | 新 App 配旧固件 → 固件因 `CONFIG_VERSION` 2≠1 回退出厂默认（表现为闪一下彩虹）。自迭代可接受，正式发版需版本门禁 |

## 已知限制（必须写进用户文档）

1. **模块无法 OTA**。STC 的 ISP 是双向协议（需 P3.0+P3.1 回读握手），单线做不到。
   量产必须用夹具在装配前烧录，**PCB 上必须留 4 个测试点：P3.0 / P3.1 / VCC / GND**。
   推论：模块固件必须在量产前冻结。
2. **无故障检测**。模块没插/线断/跑飞，主板一律不知情，用户看到"灯不亮"。
3. **无能力上报**。`channel_count` 由配置静态声明；换板后旧配置可能越界，主板校验必须用协议上限而非描述符值。
4. **模块引脚不支持单引脚关机（本期）**。小程序的 `pin.power` 在灯带引脚上靠
   "编码时 `group_count = 0`" 表达（ADR-0028），而模块引脚的 `group_count`
   本来就恒为 0，配置 blob 里也没有 `power` 字段——所以固件无从得知"这个模块
   引脚被单独关掉了"。要关模块只能**整机关机**（`SET_POWER`），或把该引脚改回
   灯带类型。
   固件侧的发送能力**已经实现并测试**（`modulePlaybackSetPinPower()`：发一帧
   全通道熄灭的 STEP 再停表），等哪天加 `power` 字节（CONFIG_VERSION 2→3）即可
   直接接上，不用重做。
   为什么本期不加字段：只有"单独关一个模块引脚"这一个场景受益，代价是又一次
   配置版本断裂（#41 刚升过 v2）与旧固件回退出厂默认。

5. **不继承整机亮度以外的设备级状态**（如未来若加"云端同步亮度"，需同步扩 STATE 帧）。
6. **模块 Flash 超预算，需换料或缩范围（2026-12-02 实测）**。完整实现（8 个效果 +
   UART 外壳）在 STC8G1K08A 上是 **10304 B / 8 KB（126%，超 2112 B）**，
   已用最省的 `LARGE + OPTIMIZE(8,SIZE)`。三条出路：
   (a) **换 16 KB 器件**（如 STC8G1K17，同系列同封装），代码不用改——推荐；
   (b) 缩协议范围到 3 个效果（SOLID/BLINK/BREATH），需同时改 `effects-led.csv`、
       主控半结构校验与小程序编辑器，避免"文档说支持、实际报参数非法"；
   (c) 砍 FADE/STROBE/CANDLE/CHASE/NAV 后仍约 8890 B，还需再砍交叉淡入——会牺牲
       #46 的"淡入生效"验收项，不建议。
   **当前状态**：代码与协议保持完整（不悄悄缩范围），`module.hex` 已生成、可烧录到
   更大 Flash 的器件；量产选型前必须先定这一条。

7. **内存模型必须是 LARGE**。`mc_config_t` 192 B + `mc_playback_t` 210 B 装不进 SMALL 的 128 B DATA。
   实测 LARGE 下 xdata 412 B，1 KB SRAM 够用；若器件实测无 XRAM 则需重做数据结构。

## 备选（及其被否原因）

| 方案 | 通道数 | 被否原因 |
|---|---|---|
| 主 MCU 直接用 LEDC | ≤6 路 | C3 只有 6 路 LEDC，且渲染循环已超预算；8 引脚全 PWM 物理不可能 |
| 挂 PCA9685（I2C 扩展） | 16 路/颗 | 需要 2 个空闲 GPIO 做 I2C；要占掉灯带引脚名额；且它是"哑"驱动（只管 PWM 输出，没有效果引擎），时间轴仍需主 MCU 维护 |
| 子 MCU 经 I2C 挂总线 | 127 地址 | ESP32 作 I2C 从机不稳；且 I2C 上一块板拉低会锁死整条总线，故障隔离性差 |
| 子 MCU 经 RS485 | 32 节点 | 每节点 +收发器 BOM；单线可做到的功能不必上差分 |
| 子 MCU 经"1 线 UART 分时复用"共享总线 | — | UART 是点对点，无地址无仲裁；自造总线协议是负资产 |
| 子 MCU 用 STC32G12K128 | 8 路/颗 | 需 Keil C251 授权（评估版限 2 KB，固定开销就 2.0 KB）；价格 4–5 倍；128 KB Flash 的收益（可装 50–100 种效果）用不上 |
| 子 MCU 用 CH32V003 / STM32 | 4–8 路 | 工具链更友好，但 OTA 同样不可能；本场景 STC 的 4 路 15 位 PWM + 5V 容错 + 价格更优 |

## 待办（实现顺序）

1. `protocol/frame-spec.md` 增补 `type` 字段与 `0x0C/0x0D` 负载（本 ADR 配套已改）。
2. ~~`protocol/effects-led.csv` + codegen 支持多 target~~（已完成，见 #40）：三份产物
   `firmware/include/protocol_gen.h`（灯带表 + LED 段 ID/长度表）、
   `firmware-module/include/module_protocol_gen.h`（C89/ASCII，宏而非表）、
   `miniprogram/utils/protocol_gen.js`（两套表）；段边界、长度和与重复 ID 由生成期断言兜底。
3. 主固件：模块链路编码器 + TX 驱动（已完成，见 #43）+ `/modules.bin` 持久化与
   0x0C/0x0D（已完成，见 #44：`firmware/src/module_config.cpp` 复用模块侧
   `mc_config_decode()` 做半结构校验，落盘与转发都在 frame task，避免 BTC 回调
   直接操作链路队列）。可用第二个 USB-TTL 抓帧独立验证，不依赖 STC 存在。
4. ~~共享纯 C 核心：帧编解码 / CRC8 / 8 个效果 / gamma~~（已完成，见 #42）：
   `firmware-module/core/`，Keil 与 native 编译同一份源码，Unity 用例进 CI（数量见 `pio test` 输出）；
   Keil 编译验证与实测 code size 见 `firmware-module/README.md`。
5. 模块固件：Keil C51 工程外壳（UART ISR + 4 路 PWM + 主循环），链接第 4 步的核心（#45，进行中）。
6. 小程序：引脚类型 + 模块通道编辑器（#47，进行中；模块配置读写客户端已完成，见 #44：
   `miniprogram/utils/moduleConfigClient.js`）。
7. 真机 smoke test（见 `docs/smoke-test.md` 第九节，#49）。

### 实施备注（#46，协议 1.3 / 模块配置 v2）

- **步骤结构加了 `loop_mode`**（`MODULE_CONFIG_VERSION` 1→2）。原规范没有它，
  而"模块步骤的循环模式与灯带同构"要求主控能从模块配置里读出循环模式——
  模块自己不推进步号（§4），这个字段是给主控的时间轴读的。v1 帧按 v2 解析
  会整份错位，因此不做兼容读取（模块只接受 v2）。
- **时间轴按毫秒推进**（`firmware/src/module_timeline.cpp`），不复用灯带侧的
  tick 计数：满配渲染一帧超过 10 ms 时按 tick 算会把 5 秒跑成 15 秒，灯带侧
  踩过这个坑。跨步只减掉这一整步的时长，余量留给下一步，所以长跑不累积误差。
- **STEP 只在换步时刻发**。每轮都发会让模块把每帧都当换步，交叉淡入永远
  走不完（表现为灯在抖）。
- **亮度连续跟随只发 STATE**，不重发 CONFIG（§6 的带宽账），有测试盯着。
- **重连补发 STATE** 走"置标志 + 帧任务兑现"，不在 BLE 回调里入队——链路
  队列只允许 frame task 一个上下文操作（§8）。

## 实施备注（#44，协议 1.3）

- **作用域宏改名**：模块生成头原先把作用域发成 `LED_SCOPE_*`，与主控头的同名枚举
  冲突，两个生成头无法进同一个 TU。主控要复用模块解码器就必须改，现为
  `MC_SCOPE_*`（生成器里 `led_scope_c_name(scope, 'MC_SCOPE')`）。
- **落盘格式**：`/modules.bin` = `magic("BTMC") + version + flags + body_len:2 + body + crc16`，
  body 为 8 个 `(len:1 + bytes)` 槽位；恢复时每份 payload 再过一次解码器，
  坏条目整份放弃（不加载"主控放行、模块会丢"的配置）。
- **转发时机**：0x0C 只改 RAM 并置待发位，frame task 的 `moduleConfigPollForward()`
  才入链路队列。每引脚一个世代号，避免发送期间的同引脚新写入被旧快照收尾时清掉。
- **读回的前置条件**：只要求该引脚有已保存的配置，**不要求它当前仍是模块线**
  （切回灯带后配置保留，与 `pin.power` 同口径）；从未写过模块配置的引脚回 `0x04`。
  `READ_MODULE_CONFIG` 的响应是 cmd=0x0D 的命令帧（不走 STATUS_NOTIFY）。

## 13 模块固件工程实测（Keil C51，#45）

### 13.5 共享核心 + 模块外壳实测（2026-12-02，Keil C51 V9.55，`--model LARGE --opt 8`）

`mc_step` 已按集成分支 `feat/peripheral-module-39` 的 `loop_mode` 布局（`MODULE_CONFIG_VERSION` 1→2）重测，8 个 LED 效果全部保留（未按已知限制 5 裁剪，保持与 `module-frame-spec.md` §7 的协议契约一致）。

| 模块 | code (B) | 内容 |
|---|---|---|
| `mc_frame` | 617 | 帧编解码 + CRC8 |
| `mc_step` | 2255 | CONFIG / STEP / STATE 负载（含 `loop_mode` 字节） |
| `mc_effect` | 2189 | 8 个效果 + gamma + 亮度合成 + 33 B 正弦表 |
| `mc_playback` | 1505 | 步时钟 + 交叉淡入 |
| `mc_shell` | 1626 | 环形缓冲 + 帧装配/重同步 + CONFIG/STEP/STATE 分发 |
| `main` (+startup) | 418 | UART1 ISR + PWMA 初始化 + Timer0 1 ms tick + 主循环 |
| **镜像合计** | **10304** | **data=83 / xdata=936，8 KB 的 126%（超 2112 B）** |

- 8 KB Flash 预算：**镜像 10304 B，超 2112 B**（占 126%）。core+shell 合计 8192 B，留给寄存器外壳约 0 B，实际 main 418 B —— 超出由 `mc_effect`（8 个效果，2189 B）、`mc_step`（2255 B）与 `mc_shell`（帧装配器 260 B 缓冲）共同贡献，`main` 本身仅 418 B。
- 1 KB SRAM：xdata 936 B ≈ 91%，勉强装下。`g_rx`/`g_duty` 已放 `data` 段；`g_shell`（`mc_playback_t` 210 B + `mc_config_t` 192 B）和装配器帧缓冲 `frame[260]` 在 xdata。
- **已知限制（超预算，遗留）**：8 KB 放不下完整 8 个效果 + 外壳。按 ADR-0039 已知限制 5，若必须入 8 KB，优先手段是砍效果（不降优化等级），砍 FADE/STROBE/CANDLE/CHASE/NAV 可把 `mc_effect` 从 2189 B 降到约 775 B，整体回到约 8890 B；再砍交叉淡入或把 32 位除法改为 16 位可进一步压，但这会**主动缩小交付范围**（下发这五个效果 id 会被模块判"参数非法"），需在 issue #45 里明确，不能悄悄做。具体裁剪方案留待用户确认。
- 优化等级：`OPTIMIZE(8,SIZE)` 必需；`(2,SIZE)` 下 core 单核就超预算。
- 内存模型必须 **LARGE**：`mc_config_t` 192 B + `mc_playback_t` 210 B 装不进 SMALL 的 128 B DATA。LARGE 下 xdata 936 B，1 KB SRAM 装得下。
- 复现：`python firmware-module/module/build.py`。

### 13.6 PWM 频率与位宽推导（工程值）

系统时钟 24 MHz（1T 8051）。PWMA 配置为 8 位、预分频 1、周期 256 拍：

```
周期 = 256 个系统时钟
频率 = 24,000,000 Hz / 256 = 93,750 Hz ≈ 93.75 kHz
分辨率 = 8 位（duty 0..255，与效果亮度 0..255 同幅）
```

远高于手机快门范围，拍摄无滚动黑条。15 位满量程约 732 Hz 会出现滚动黑条，故禁止（`module-frame-spec.md` §9）。

## 14 不在本规范内的事

- **模块 OTA**：物理不可能。STC 的 ISP 是双向协议（需 P3.0+P3.1 回读握手），单线做不到。
  量产必须用夹具在装配前烧录，**PCB 上必须留 4 个测试点：P3.0 / P3.1 / VCC / GND**。
- **热插拔检测**：单线下无回程，主板无法感知模块缺失。
- **能力上报**：`channel_count` 由配置静态声明，不是探测结果。换板后旧配置可能越界——主板校验必须用**协议允许的上限**，不能用描述符里的值。
