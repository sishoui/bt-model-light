#ifndef MC_SHELL_H
#define MC_SHELL_H

#include "mc_types.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_playback.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 环形缓冲大小（字节）。38400 波特率下每字节约 260 µs，主循环一轮远
 * 快于此，64–128 B 足够。ISR 只往里推字节，主循环只从里取，无锁。 */
#ifndef MC_SHELL_RX_BUF_SIZE
#define MC_SHELL_RX_BUF_SIZE 64
#endif

/* ---- 播放器：外壳拥有，主循环喂 tick，产出 PWM 占空比 ------------------ */

typedef struct {
    mc_playback_t pb;
    mc_u8 levels[MODULE_CHANNEL_MAX];
} mc_shell_t;

void mc_shell_init(mc_shell_t *sh);
/* 安装 CONFIG：解码后设置到播放器，不立即开播（等 STEP）。 */
mc_result_t mc_shell_apply_config(mc_shell_t *sh, const mc_u8 *payload, mc_u8 n);
/* 安装 STEP：解码后切换步骤。 */
mc_result_t mc_shell_apply_step(mc_shell_t *sh, const mc_u8 *payload, mc_u8 n);
/* 安装 STATE：立即覆盖开关/亮度，下一 tick 生效。 */
mc_result_t mc_shell_apply_state(mc_shell_t *sh, const mc_u8 *payload, mc_u8 n);
/* 主循环喂 dt_ms，把各通道亮度转成占空比写进 out_levels。 */
void mc_shell_tick(mc_shell_t *sh, mc_u16 dt_ms, mc_u8 *out_levels);

/* ---- 环形缓冲：ISR 生产，主循环消费 ------------------------------------- */

typedef struct {
    mc_u8 buf[MC_SHELL_RX_BUF_SIZE];
    mc_u16 head;   /* 下一个写位置（ISR 写入） */
    mc_u16 tail;   /* 下一个读位置（主循环读取） */
    mc_u16 count;  /* 当前缓冲中字节数 */
} mc_shell_rx_buf_t;

void mc_shell_rx_init(mc_shell_rx_buf_t *rx);
/* ISR 调用：推入一个字节。缓冲满时覆盖最旧字节（丢弃旧帧，保持流动）。 */
mc_u8 mc_shell_rx_push(mc_shell_rx_buf_t *rx, mc_u8 b);
/* 主循环调用：弹出一个字节。缓冲空时返回 0，*out 不动。 */
mc_u8 mc_shell_rx_pop(mc_shell_rx_buf_t *rx, mc_u8 *out);
mc_u16 mc_shell_rx_available(const mc_shell_rx_buf_t *rx);

/* ---- 帧装配器：从环形缓冲拉字节，拼帧、重同步、分发 --------------------- */

typedef struct {
    mc_shell_rx_buf_t *rx;
    mc_shell_t *shell;      /* back-pointer: dispatch lands here */
    mc_u8 frame[MODULE_FRAME_OVERHEAD + MODULE_PAYLOAD_MAX]; /* 260 B */
    mc_u16 frame_len;   /* frame[] 中已填入的字节数 */
} mc_shell_assembler_t;

void mc_shell_assembler_init(mc_shell_assembler_t *as, mc_shell_rx_buf_t *rx,
                             mc_shell_t *shell);
/* 从环形缓冲尽可能多地拉字节并尝试解析/分发一帧。
 * 返回本轮从缓冲中取出的字节总数。 */
mc_u16 mc_shell_assembler_pump(mc_shell_assembler_t *as);

#ifdef __cplusplus
}
#endif

#endif /* MC_SHELL_H */
