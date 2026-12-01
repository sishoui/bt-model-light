# keil-verify/ —— 共享核心的 Keil 编译验证

**这不是模块固件。** 真外壳（UART ISR + PWMA + 1 ms tick 主循环）是 #45。
这里只回答一个 CI 回答不了的问题：**`core/` 还能被 Keil C51 编译并链接吗？**

CI 跑的是 gcc/clang，Keil 用 16 位 `int`、有内存模型、有汇编写法。两边都过，
才能说"同一份源码两端可用"。这个目录就是让这件事有据可查，而不是一句"应该没问题"。

## 跑

```sh
python firmware-module/keil-verify/build.py
```

- 自动找 `C:/Keil_v5`、`C:/Keil`、`C:/Keil_v4`；也可 `set KEIL_C51_DIR=C:/Keil_v5`。
- 编译 `../core/src/*.c` 与 `main.c`，汇编 `startup.a51`，`BL51` 链接成 `build/verify.hex`。
- 打印每个模块的 code size、core 合计、镜像合计、data/xdata 占用。
- 退出码：0 = 全部编译并链接成功且 core 在预算内；1 = 有编译/链接失败或超预算；2 = 没找到 Keil。

`--model SMALL|COMPACT|LARGE`（默认 LARGE）与 `--opt 2..8`（默认 8）可调；
调之前先看下面"为什么是 LARGE"。

## 为什么是 LARGE 模型

`mc_config_t` 192 B、`mc_playback_t` 210 B，SMALL 模型的 DATA 只有 128 B，
BL51 直接报 `ADDRESS SPACE OVERFLOW`。LARGE 把所有变量放 xdata，
实测 xdata 412 B，1 KB SRAM 够用。

ADR-0039 §13.1 写的是"未核实 SRAM 前先 small"——本工程实测证明 small 走不通，
文档已按实测更新。若日后确认器件有 XRAM，LARGE 就是正确选择；没有的话需要
把 config 拆小，那是 #45 的设计问题。

## 为什么启动文件必须这么写

```asm
?C_C51STARTUP  SEGMENT  CODE
?STACK         SEGMENT  IDATA
               EXTRN    CODE (?C_START)
?C_STARTUP:    LJMP     STARTUP1
STARTUP1:      MOV      SP,#?STACK-1
               LJMP     ?C_START
```

三个都不能省：

- **段名 `?C_C51STARTUP`**：C51 库自己已占用 `?C_STARTUP`，自己再声明会
  `WARNING L7: MODULE NAME NOT UNIQUE`，随后一片 `L118 ERRONEOUS EXTERNAL`。
- **`CALL/LJMP ?C_START`**：`?C_START` 是 C 库入口（初始化 DATA/IDATA 再调 `main`）。
  直接 `LJMP main` 看起来等价，但 BL51 会报 `WARNING L10: CANNOT DETERMINE ROOT SEGMENT`，
  于是关掉叠加分析，每个函数的参数区各占一份 DATA，128 B 瞬间爆掉——
  这个故障信息（一堆 `ADDRESS SPACE OVERFLOW`）指向的是"变量太多"，
  实际原因却在启动文件，很容易查错方向。
- **`MOV SP,#?STACK-1`**：不设栈指针，中断一进来就崩。

`startup.a51` 是 Keil 自带的 `C51/LIB/STARTUP.A51` 的裁剪副本，放在仓库里是为了
不依赖安装目录结构（只依赖编译器本身）。

## 为什么 main.c 要"串起来调"

两个原因：

1. **链接器会丢弃未被引用的函数**。只编译不调用，一个编不过的文件也可能"通过"。
   所以每个模块至少调一次。
2. **BL51 只对能证明互不调用的函数做参数区叠加**。如果所有调用都用 `(void)` 丢掉返回值，
   BL51 看到的是平铺的调用图，叠不起来，DATA 又假性溢出。所以四个 `phase_*`
   函数串成一条链（后者吃前者的返回值）。

即便如此，`mc_effect` 的 33 B 正弦表是静态 DATA，加上几条无法叠加的深调用链，
SMALL 模型仍然不够——所以最终选 LARGE。

## 实测记录

见 `../README.md` 的"实测结果"。要点：core 6500 B（8 KB 的 79%），
`OPTIMIZE(8,SIZE)` 比 `(2,SIZE)` 省 3 KB。
