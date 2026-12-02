/* Module firmware shell: ring buffer, frame assembly/resync,
 * CONFIG/STEP/STATE dispatch to mc_playback_*.
 *
 * Pure C89, no SFR access, no float, no printf. Compiled by Keil C51 as
 * firmware-module/shell/src/mc_shell.c and by the host native test build as
 * firmware/src/module_shell.c — one shared source, two toolchains.
 *
 * Byte layout: protocol/module-frame-spec.md §2–§6.
 * Timing ownership: module-frame-spec.md §10 (host decides step changes, module
 * owns in-step phase).
 */
#include "mc_shell.h"

#include <string.h>

/* -------------------------------------------------------------------------- */
/* ring buffer: ISR produces, main loop consumes                              */
/* -------------------------------------------------------------------------- */

void mc_shell_rx_init(mc_shell_rx_buf_t *rx)
{
    rx->head = 0;
    rx->tail = 0;
    rx->count = 0;
}

mc_u8 mc_shell_rx_push(mc_shell_rx_buf_t *rx, mc_u8 b)
{
    rx->buf[rx->head] = b;
    rx->head = (mc_u16)((rx->head + 1) % MC_SHELL_RX_BUF_SIZE);
    if (rx->count == MC_SHELL_RX_BUF_SIZE) {
        /* Buffer full: drop the oldest byte to keep the stream moving. */
        rx->tail = (mc_u16)((rx->tail + 1) % MC_SHELL_RX_BUF_SIZE);
        return 1; /* written, but oldest byte lost */
    }
    rx->count = (mc_u16)(rx->count + 1);
    return 1;
}

mc_u8 mc_shell_rx_pop(mc_shell_rx_buf_t *rx, mc_u8 *out)
{
    if (rx->count == 0) {
        return 0;
    }
    *out = rx->buf[rx->tail];
    rx->tail = (mc_u16)((rx->tail + 1) % MC_SHELL_RX_BUF_SIZE);
    rx->count = (mc_u16)(rx->count - 1);
    return 1;
}

mc_u16 mc_shell_rx_available(const mc_shell_rx_buf_t *rx)
{
    return rx->count;
}

/* -------------------------------------------------------------------------- */
/* frame assembler                                                            */
/* -------------------------------------------------------------------------- */

void mc_shell_assembler_init(mc_shell_assembler_t *as, mc_shell_rx_buf_t *rx,
                             mc_shell_t *shell)
{
    as->rx = rx;
    as->shell = shell;
    as->frame_len = 0;
}

/* Try to decode and dispatch one complete frame sitting in as->frame[].
 * Returns MC_OK and fills *addr/*type/*payload/*payload_len when a frame was
 * accepted; otherwise returns an mc_result_t error code. *consumed is always
 * set to the frame length the shell should skip (0 for a partial frame).
 * On any non-OK result the caller discards the frame and keeps the output.
 */
static mc_result_t assembler_dispatch(mc_shell_assembler_t *as,
                                      mc_u8 *addr, mc_u8 *type,
                                      const mc_u8 **payload, mc_u8 *payload_len,
                                      mc_u16 *consumed)
{
    mc_u16 total;
    mc_u8 len;
    mc_u8 crc_got;
    mc_u8 crc_calc;

    (void)as;

    *consumed = 0;
    if (as->frame_len == 0) {
        return MC_ERR_INCOMPLETE;
    }
    if (as->frame[0] != (mc_u8)MODULE_FRAME_HEADER) {
        *consumed = 1;
        return MC_ERR_NO_HEADER;
    }
    if (as->frame_len < 4) {
        return MC_ERR_INCOMPLETE;
    }

    len = as->frame[3];
    total = (mc_u16)len + (mc_u16)MODULE_FRAME_OVERHEAD;
    if (as->frame_len < total) {
        return MC_ERR_INCOMPLETE;
    }
    *consumed = total;

    crc_got = as->frame[total - 1];
    crc_calc = mc_crc8(&as->frame[1], (mc_u16)(total - 2));
    if (crc_got != crc_calc) {
        return MC_ERR_CRC;
    }

    if (as->frame[2] != (mc_u8)MODULE_FRAME_CONFIG
        && as->frame[2] != (mc_u8)MODULE_FRAME_STEP
        && as->frame[2] != (mc_u8)MODULE_FRAME_STATE) {
        return MC_ERR_UNKNOWN_TYPE;
    }

    *addr = as->frame[1];
    *type = as->frame[2];
    *payload = &as->frame[4];
    *payload_len = len;
    return MC_OK;
}

/* Feed one fully-assembled, CRC-valid frame to the playback layer. */
static void assembler_apply(mc_shell_t *sh, mc_u8 addr, mc_u8 type,
                            const mc_u8 *payload, mc_u8 payload_len)
{
    (void)addr; /* single-wire link: addr == pin index, shell has one instance */
    switch (type) {
    case MODULE_FRAME_CONFIG:
        (void)mc_shell_apply_config(sh, payload, payload_len);
        break;
    case MODULE_FRAME_STEP:
        (void)mc_shell_apply_step(sh, payload, payload_len);
        break;
    case MODULE_FRAME_STATE:
        (void)mc_shell_apply_state(sh, payload, payload_len);
        break;
    default:
        /* Unknown type: section 11 says discard and keep output. */
        break;
    }
}

mc_u16 mc_shell_assembler_pump(mc_shell_assembler_t *as)
{
    mc_u8 byte;
    mc_u16 popped;
    mc_result_t r;
    mc_u8 addr;
    mc_u8 type;
    const mc_u8 *payload;
    mc_u8 payload_len;
    mc_u16 consumed;

    popped = 0;

    for (;;) {
        /* Resync to header byte. */
        while (as->frame_len == 0 || as->frame[0] != (mc_u8)MODULE_FRAME_HEADER) {
            if (!mc_shell_rx_pop(as->rx, &byte)) {
                return popped;
            }
            popped = (mc_u16)(popped + 1);
            if (byte == (mc_u8)MODULE_FRAME_HEADER) {
                as->frame[0] = byte;
                as->frame_len = 1;
            }
        }

        /* Collect header + addr + type + len (4 bytes) before we know length. */
        while (as->frame_len < 4) {
            if (!mc_shell_rx_pop(as->rx, &byte)) {
                return popped;
            }
            popped = (mc_u16)(popped + 1);
            as->frame[as->frame_len] = byte;
            as->frame_len = (mc_u16)(as->frame_len + 1);
        }

        /* Collect the rest of the frame. */
        {
            mc_u16 total = (mc_u16)as->frame[3] + (mc_u16)MODULE_FRAME_OVERHEAD;
            while (as->frame_len < total) {
                if (!mc_shell_rx_pop(as->rx, &byte)) {
                    return popped;
                }
                popped = (mc_u16)(popped + 1);
                as->frame[as->frame_len] = byte;
                as->frame_len = (mc_u16)(as->frame_len + 1);
            }
        }

        r = assembler_dispatch(as, &addr, &type, &payload, &payload_len,
                               &consumed);
        if (r == MC_OK && as->shell != 0) {
            assembler_apply(as->shell, addr, type, payload, payload_len);
        }

        /* Consume the whole frame (good or bad) and resync. */
        as->frame_len = 0;
    }
    return popped;
}

/* -------------------------------------------------------------------------- */
/* playback shell                                                             */
/* -------------------------------------------------------------------------- */

void mc_shell_init(mc_shell_t *sh)
{
    mc_playback_init(&sh->pb);
    memset(sh->levels, 0, sizeof(sh->levels));
}

mc_result_t mc_shell_apply_config(mc_shell_t *sh, const mc_u8 *payload,
                                  mc_u8 n)
{
    mc_config_t cfg;
    mc_result_t r;

    r = mc_config_decode(payload, n, &cfg);
    if (r != MC_OK) {
        return r;
    }
    mc_playback_set_config(&sh->pb, &cfg);
    return MC_OK;
}

mc_result_t mc_shell_apply_step(mc_shell_t *sh, const mc_u8 *payload,
                                mc_u8 n)
{
    mc_u8 step_index;
    mc_step_t step;
    mc_result_t r;

    r = mc_step_payload_decode(payload, n, sh->pb.config.channel_count,
                               &step_index, &step);
    if (r != MC_OK) {
        return r;
    }
    /* STEP 帧携带完整步骤参数（module-frame-spec.md §5）：安装到表中再
     * 切换，否则下次 tick 仍会读旧 CONFIG 里的 step。 */
    sh->pb.config.steps[step_index] = step;
    mc_playback_set_step(&sh->pb, step_index, (const mc_u8 *)0);
    return MC_OK;
}

mc_result_t mc_shell_apply_state(mc_shell_t *sh, const mc_u8 *payload,
                                 mc_u8 n)
{
    mc_state_t state;
    mc_result_t r;

    r = mc_state_decode(payload, n, &state);
    if (r != MC_OK) {
        return r;
    }
    mc_playback_set_state(&sh->pb, &state);
    return MC_OK;
}

void mc_shell_tick(mc_shell_t *sh, mc_u16 dt_ms, mc_u8 *out_levels)
{
    mc_u8 i;
    mc_u8 channel_count;

    mc_playback_tick(&sh->pb, dt_ms, sh->levels);
    channel_count = sh->pb.config.channel_count;
    for (i = 0; i < MODULE_CHANNEL_MAX; i++) {
        out_levels[i] = (i < channel_count) ? sh->levels[i] : 0;
    }
}
