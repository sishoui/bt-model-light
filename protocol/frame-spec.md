# 帧格式规范

> 单一真相源见 `docs/adr/0005-binary-tlv-frame.md`。本文是帧的字节级规范，供固件 `protocol_parser.c`、小程序 `frameParser.js` 与代码生成器共用。

## 总览

```
+---------+--------+--------+--------+-----------------+---------+
| 0xAA    | len    | cmd    | seq    | payload         | crc16   |
| 1 byte  | 2 byte | 1 byte | 1 byte | len byte        | 2 byte  |
| header  | LE     |        |        |                 | LE      |
+---------+--------+--------+--------+-----------------+---------+
```

整帧长度 = `7 + len` 字节（帧头1 + len2 + cmd1 + seq1 + payload + crc16 2）。

## 字段

| 偏移 | 字段 | 类型 | 长度 | 说明 |
|---|---|---|---|---|
| 0 | `header` | uint8 | 1 | 固定 `0xAA` |
| 1 | `len` | uint16le | 2 | payload 长度，0 ~ 1500 |
| 3 | `cmd` | uint8 | 1 | 命令码，见 `commands.csv` |
| 4 | `seq` | uint8 | 1 | 序列号，命令/响应配对 |
| 5 | `payload` | bytes | `len` | 命令负载，内容随 cmd 而定 |
| 5+len | `crc16` | uint16le | 2 | CRC-16/CCITT 校验，覆盖 header 到 payload 末字节 |

## 约束

- `len` 上限 **1500**（单帧 payload 上限，满足 ADR-0005 单帧 ~1.5KB / 800 颗灯配置的预算）。
- 整帧（含 header + len + crc16）上限 **1507** 字节。
- CRC 覆盖 `[header .. payload_last_byte]`，不含 crc16 自身。
- 多字节整数除特别说明外均按 **小端 (LE)**。
- RGB 色值按 **R, G, B** 顺序 3 字节。
- 预留字节（如 direction 0 保留）写入 0。

## CRC-16/CCITT

- 多项式：`0x1021`（x^16 + x^12 + x^5 + 1）
- 初始值：`0xFFFF`
- 输入：header + len + cmd + seq + payload
- 反射：无（MSB 优先）
- 最终异或：`0x0000`
- 字节序：低字节先（LE）

参考实现（C）：

```c
uint16_t crc16_ccitt(const uint8_t *data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint16_t)data[i] << 8;
        for (int b = 0; b < 8; b++) {
            crc = (crc & 0x8000) ? (crc << 1) ^ 0x1021 : (crc << 1);
        }
    }
    return crc;
}
```

## 重组（ADR-0006）

接收端维护字节流缓冲，按以下规则从流中提取一帧：

1. 找帧头 `0xAA`；非帧头字节丢弃。
2. 已收集 ≥3 字节时读 `len`（LE）。
3. 校验 `len ≤ 1500`；否则丢弃已收集字节并回到步骤 1。
4. 等待缓冲凑齐 `6 + len` 字节（header + len + cmd + seq + payload + crc16）。
5. 用 `crc16_ccitt` 校验；通过则交付一帧（cmd + seq + payload），否则丢弃该帧并回到步骤 1。
6. 不依赖 BLE 单包整帧；不引入应用层 ACK。

## STATUS_NOTIFY（0x81）负载

notify 通道统一回传布局（固件构建 / 小程序解析共用）：

| 偏移 | 字段 | 长度 | 说明 |
|---|---|---|---|
| 0 | status | 1 | 回传类型：`0`=OK / `1`=STATE / `2`=ERROR / `3`=VERSION |
| 1 | code | 1 | OK：回显触发的命令码；STATE：状态机状态值；ERROR：错误码（见 `errors.csv`）；VERSION：固定 0 |
| 2 | seq | 1 | 触发命令的 `seq` 回显；无触发（主动 notify）填 0 |
| 3 | data | 4 | 仅 VERSION：`[协议主版本, 协议次版本, 固件主版本, 固件次版本]` 各 1 字节；其余类型无 data |

- STATE 状态值：`0`=IDLE / `1`=CONNECTED / `2`=CONFIGURED / `3`=PLAYING / `4`=PREVIEW / `5`=PAUSED（状态机见 `docs/adr/0016-state-machine-watchdog.md`）。
- VERSION 由小程序收到后校验协议版本主次均匹配（`docs/adr/0009-protocol-version-negotiation.md`）；ERROR 按错误码给出用户提示（`docs/adr/0026-error-handling.md`）。

## seq 语义

- 命令用 seq 标记序号，响应回显同一 seq。
- seq 从 0 起单调递增（uint8 回绕）。
- notify（cmd=0x81）的 seq 用于与触发的命令配对；无触发时 seq 可任意。
- 小程序丢弃 seq 不匹配的 notify 时记录日志。

## 单帧长度与 MTU

- 单帧 payload 上限 1500 字节（`len` 上限），整帧 1507 字节。
- BLE 默认 MTU 23，实际有效负载 ~20 字节，因此 **整帧几乎总是分多次 BLE 传输送达**。
- 重组逻辑必须容忍任意分包方式（按字节流处理，不假定传输边界）。
- 分片上限按协商 MTU 自适应（ADR-0029）：固件 local MTU 517；安卓 `wx.setBLEMTU(512)` → 509 字节/包，iOS 自动协商 185 → 182 字节/包，协商不到时退回 20 字节安全下界（首片被平台拒即整帧退回重发）。
- 空口 MTU 协商与 notify 时序由真机 smoke test 验证，不作为正确性前提（ADR-0006 / ADR-0012 / ADR-0029）。

## 配置负载（WRITE_CONFIG / READ_CONFIG）

`WRITE_CONFIG`（cmd=0x01）与 `READ_CONFIG`（cmd=0x02）的 payload 是同一份**配置 blob**（小端）。固件 `firmware/src/config.cpp` 编解码，spiffs `/config.bin` 存的就是这份 blob（含 magic + crc，便于重启自恢复与损坏检测）。层级：8 引脚 → 灯组 → 步骤 → 图层（ADR-0007/0020/0021）。

### Blob 外层（自描述 + 完整性）

| 偏移 | 字段 | 长度 | 说明 |
|---|---|---|---|
| 0 | `magic` | 4 | 固定 `42 54 4C 43`（"BTLC"，LE u32 = 0x434C5442） |
| 4 | `version` | 1 | 配置结构版本。**当前实现 = 2**（v2 相对 v1：每引脚块首字节加 `type`，ADR-0039）。固件与小程序按各自常量 `CONFIG_VERSION` 校验，不符即拒绝；v1 blob 的 body 布局与 v2 差一个字节，按 v2 读会整份错位，因此一律拒绝、由固件回退出厂默认 |
| 5 | `flags` | 1 | 预留，写 0 |
| 6 | `body_len` | 2 LE | 后续 body 字节数 |
| 8 | `body` | `body_len` | 引脚配置数据（见下） |
| 8+body_len | `crc16` | 2 LE | CRC-16/CCITT，覆盖 `magic .. body_last_byte` |

blob 总长 = `10 + body_len`。

### Body（8 个引脚块，每块必存在）

每个引脚块：

| 字段 | 长度 | 说明 |
|---|---|---|
| `type` | 1 | 引脚类型（ADR-0039）：`0` = WS2812B 灯带 / `1` = 外设模块线。wire 上必存在（v2 起）；取值非 0/1 → 固件回 `0x04 参数非法` |
| `group_count` | 1 | 该引脚灯组数，0~5（`GROUPS_PER_PIN_MAX`）。`type=1` 时必须为 0，模块配置走 `WRITE_MODULE_CONFIG` |
| 灯组 × group_count | 变长 | 见下 |

灯组：

| 字段 | 长度 | 说明 |
|---|---|---|
| `led_start` | 1 | 起始灯珠索引，0~99 |
| `led_end` | 1 | 结束灯珠索引，0~99，且 ≥ led_start |
| `step_count` | 1 | 步骤数，1~5（`STEPS_PER_GROUP_MAX`） |
| 步骤 × step_count | 变长 | 见下 |

步骤（ADR-0021 步骤结构）：

| 字段 | 长度 | 说明 |
|---|---|---|
| `duration` | 2 LE | 步骤时长（秒），1~60（`STEP_DURATION_MIN/MAX`） |
| `transition` | 1 | 过渡：0=无 / 1=淡入淡出 / 2=平滑 |
| `loop_mode` | 1 | 循环：0=单次 / 1=循环 / 2=往复 |
| `layer_count` | 1 | 图层数，1~2（`LAYERS_PER_STEP_MAX`） |
| 图层 × layer_count | 变长 | 见下 |

图层：

| 字段 | 长度 | 说明 |
|---|---|---|
| `effect_id` | 1 | 灯带效果 ID，`0x01–0x1F`（`EFFECT_TABLE`）。LED 模块效果是另一段 `0x20–0x3F`，**不得出现在本 blob 里**（ADR-0039） |
| `param_len` | 1 | 参数块字节数（按 effect_id 查表应为定值；置 0 表示用默认） |
| `params` | `param_len` | 参数块，按 `EFFECT_PARAMS` schema 顺序拼接：rgb=3B(R,G,B)、u8=1B、u16=2B LE、u32=4B LE |

### 约束

- `version` 当前 = **2**（每引脚块首字节 `type`）。`version` 不符 → 固件按损坏处理，fallback 出厂默认（ADR-0015）；设备上残留的 v1 配置即按此路径回退出厂默认。
- `10 + body_len ≤ FRAME_LEN_MAX(1500)`，否则固件回 `0x03 配置超限`。
- 典型配置（8 引脚 × 2 灯组 × 2 步骤 × 2 图层）约 700~750 字节（v2 加 8 字节 ≈ 746），单帧可承载。
- 最坏情况（8×5×5×2）超 1500，按超限拒绝（ADR-0013a 预算针对典型场景）。
- `effect_id` 未知 / `param_len` 与查表不符 / 索引越界 → 固件回 `0x04 参数非法`，不崩溃。
- `group_count = 0` 表示该引脚无灯组：固件渲染时清空整条灯带。小程序把"引脚灯带开关关闭"编码为这一形态（灯组配置仍保留在 Storage，ADR-0028）。
- `type = 1`（模块线）时该引脚不参与灯带渲染（渲染器连清空都不做——此时该引脚是 UART TX，不是 WS2812 数据线）；wire 上该引脚块 `group_count` 必须为 0，否则回 `0x04 参数非法`。小程序 Storage 里该引脚的灯组**保留**（切换类型不丢配置，同 `pin.power`），由编码器下发 `group_count=0`。
- `layer_count` 仍为 1~2（固件校验不变）。小程序 UI 允许把某阶段的两个图层槽位都删空，此时以**单层 SOLID 全黑**（`color=000`、`brightness=0`）下发，渲染结果同样是该阶段不亮；"固定双槽（背景/动效）"的槽位语义只在 App 层维护，不上线（ADR-0033）。
- spiffs 加载：magic/version/crc 任一不符 → 视为损坏，fallback 出厂默认（ADR-0015）。

## WRITE_MODULE_CONFIG（0x0C）/ READ_MODULE_CONFIG（0x0D）负载

> **状态：已实现（protocol 1.3）。** 旧固件不认识这两个命令码，按 ADR-0009 回
> `0x02 不支持的命令`；小程序据此降级为「该设备不支持外设模块」，不发任何模块配置。见 ADR-0039。

外设模块（ADR-0039）的通道与步骤配置**不进设备配置 blob**，走这两个独立命令。
主板不做语义解析，只做半结构校验后原样转发到模块链路。

| 偏移 | 字段 | 长度 | 说明 |
|---|---|---|---|
| 0 | `pin` | 1 | 目标引脚索引 0..7。写入要求该引脚当前 `type = 1`（模块线） |
| 1 | `payload` | `len-1` | 模块 CONFIG 帧的 payload，**原样字节**（见 `module-frame-spec.md` §4） |

- `len < 2` → 固件回 `0x04 参数非法`。
- `pin` 越界，或（写入时）该引脚 `type != 1` → `0x04 参数非法`。
- **半结构校验**（主板做）：payload 必须是一份结构完整的模块 CONFIG（`module-frame-spec.md` §4）——
  `version = 1`、`module_type = 0x01`、`channel_count` 1..4、`step_count` 1..5，每步
  `duration_s` 非 0，每个 `effect_id` 落在 `0x20–0x3F` 且作用域匹配（单通道槽位只收
  channel 级、模块级槽位只收 module 级），每个 `param_len` 等于 `effects-led.csv` 声明的长度。
  这些由主控用模块侧的同一个解码器 `mc_config_decode()` 判定，**主控接受的字节 = 模块接受的字节**。
  - 参数**语义与范围不校验**（模块负责）：`period_ms` 超出 100..10000 之类不算非法，
    过宽的取值必须能通过写入。
  - 模块级效果为 0 时 `module_param_len` 必须为 0；通道效果为 0（该通道本步熄灭）时
    `param_len` 必须为 0。
- 校验失败 → `0x04 参数非法`，模块配置保持不变（不转发、不落盘）。
- 校验通过 → 主板立即回 `STATUS_NOTIFY OK`（seq 回显），配置进 RAM；落盘 `/modules.bin`
  与转发 `CONFIG` 帧由 frame task 随后执行（落盘按 600 ms 尾部防抖，ADR-0030；转发下一轮即发）。
  命令路径不等 flash，因此 OK **不代表**已落盘——断电窗口内可能丢这一次写入。
  读回按 RAM 答复：OK 之后立刻 `READ_MODULE_CONFIG` 一定能拿到同一份字节。
- `READ_MODULE_CONFIG` 的 payload 只有 `pin:1`；回 `cmd=0x0D` 帧，payload =
  `[pin][模块 CONFIG payload]`，与写入字节完全一致。
  读回**不要求**引脚当前仍是模块线（切回灯带后配置仍保留，与 `pin.power` 同一口径）；
  只在该引脚从未写入过模块配置时回 `0x04 参数非法`。
- **协议版本要求**：`0x0C/0x0D` 属于 protocol 1.3；旧固件回 `0x02 不支持的命令`，小程序按此降级为"该设备不支持外设模块"。

## SET_BRIGHTNESS（0x0A）负载

| 偏移 | 字段 | 长度 | 说明 |
|---|---|---|---|
| 0 | `brightness` | 1 | 整机亮度 0~255：255 = 不缩放（原样）/ 0 = 全黑 / 其余按 `value/255` 整数缩放 |

- 缩放发生在**输出级**：固件在写灯珠像素前把颜色乘以 `brightness/255`（整数除法），
  因此对配置播放、预览与 IDLE 出厂默认彩虹一律生效，且不改动任何灯组/图层参数
  （与图层参数里的 `brightness` 是相乘关系）。
- `len != 1` → 固件回 `0x04 参数非法`，亮度保持不变。
- 任意状态可发（含 IDLE/CONNECTED）：亮度不是状态迁移，不改变状态机状态。
- 亮度是设备 RAM 态，不落 spiffs（ADR-0031）；断连/重启后由小程序补发。

## SET_POWER（0x0B）负载

| 偏移 | 字段 | 长度 | 说明 |
|---|---|---|---|
| 0 | `on` | 1 | 整机开关：`0` = 关机（输出全黑）/ `1` = 开机（正常渲染） |

- 门控发生在**输出级**：关机时固件在写灯珠像素前把颜色置黑——**不改动配置、不改动
  各引脚自己的灯带开关状态**（`pin.power`），开机后各引脚按原状态继续渲染（ADR-0032）。
  与 SET_BRIGHTNESS 同一个出口，因此对配置播放、预览与 IDLE 出厂默认彩虹一律生效。
- `len != 1` 或取值不为 0/1 → 固件回 `0x04 参数非法`，开关状态保持不变。
- 任意状态可发（含 IDLE/CONNECTED）：整机开关不是状态迁移，不改变状态机状态。
- 整机开关是设备 RAM 态，不落 spiffs（ADR-0032）；断连/重启后由小程序补发。
## OTA（0xF0）负载

固件升级走 BLE 直传（设备只跑 BLE，无 WiFi 凭据，无法自行 HTTP 下载），
小程序先从 HTTP 拉 `.bin`、校验，再按帧分块写入（ADR-0034）。

### 子命令（`payload[0]`，见 `protocol/ota.csv`）

| 值 | 名称 | 方向 | 负载 |
|---|---|---|---|
| `0x01` | `BEGIN` | app→fw | `[0x01][total:u32le][crc32:u32le][version_major:u8][version_minor:u8]` |
| `0x02` | `DATA` | app→fw | `[0x02][offset:u32le][bytes...]` |
| `0x03` | `END` | app→fw | `[0x03]` |
| `0x04` | `ABORT` | app→fw | `[0x04]` |
| `0x05` | `PROGRESS` | fw→app（STATUS_NOTIFY 载荷） | `[0x05][written:u32le][total:u32le]` |

### 语义

- **一个 seq 一条命令**：`BEGIN` / 每块 `DATA` / `END` / `ABORT` 各自编一帧，固件对每条命令
  回 `STATUS_NOTIFY OK`（`code` 回显命令码 `0xF0`），因此上传是"发一帧等一帧"的停等流控，
  不引入额外的应用层 ACK。
- **`DATA.offset` 必须等于已接收字节数**：乱序/重发直接回 `0x04 参数非法`。丢帧由停等
  超时在小程序侧重发同一块（offset 不变），固件不需要支持随机写。
- **`total` 上限 = `ota_0`/`ota_1` 分区大小 `0x1E0000`（1.875MB）**，超出回
  `0x03 配置超限`（不新开 error code，语义就是"超出容量"）。
- **`BEGIN` 时 `crc32` 是整份镜像的 CRC-32（IEEE 802.3，`zlib.crc32` 同款）**；`END`
  时固件比对累计值，不符回 `0x01 校验和错误` 且**不**切换分区。帧级 CRC-16 只保护单帧，
  整镜像完整性靠这层 CRC-32。
- **`END` 成功**：写入 `otadata` 切到新分区并延迟重启（约 300ms 让 OK notify 先发出去）。
  重启后新镜像未调用 `esp_ota_mark_app_valid_cancel_rollback()` 就崩溃/复位，bootloader
  回滚到上一版（`CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`）。
- **`version_major/minor`**：被升级镜像期望的 `firmware_version`（仅回显/日志用，固件不做
  兼容性校验——版本判定在小程序侧，见 ADR-0009 / ADR-0034）。
- **升级中拒绝其它写命令**：`WRITE_CONFIG` / `APPLY` / `READ_CONFIG` / `RESET_DEFAULT` /
  `WRITE_MODULE_CONFIG` / `READ_MODULE_CONFIG` 回 `0x05 状态非法`，避免闪写与配置写交错；
  `GET_VERSION` / `READ_STATUS` 始终可用。
- **`PROGRESS`** 走 `STATUS_NOTIFY`（`cmd=0x81`）通道，`payload[0]=0x05` 区分于普通
  status/code 布局（3 字节前缀在 OTA 包里不适用）。每累计 256KB 与终态各发一次，
  小程序只用来画进度条，不作为正确性前提。
- **MTU 下限**：写分片 < 64 字节（如退回 20）时小程序拒绝升级并提示"信号/MTU 不足"，
  1.875MB ÷ 35B ≈ 5.5 万帧，实际不可完成（ADR-0034）。
- **中断**：`ABORT` 或断连 → 固件 `esp_ota_abort()`，当前固件继续运行，已写分区作废。
