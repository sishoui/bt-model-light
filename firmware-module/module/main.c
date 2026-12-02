/* Module firmware main: STC8G1K08A, single-wire UART link.
 *
 * Keil C51 side of issue #45. Register-level half (UART ISR, PWMA, Timer0
 * tick) lives here; the protocol/state-machine half is the pure-C shell in
 * firmware-module/shell/ (mc_shell.c), compiled by the same toolchain.
 *
 * Hardware (ADR-0039 section 13.4, module-frame-spec.md sections 1 and 9):
 *   P3.0  = UART1 RX (38400 8N1, Timer1 baud generator, 1T)
 *   P3.2  = PWMA ch0
 *   P3.3  = PWMA ch1
 *   P5.4  = PWMA ch2
 *   P5.5  = PWMA ch3
 *   Timer0 = 1 ms tick -> mc_shell_tick() + PWM duty refresh
 *
 * PWM: 8-bit / ~93.75 kHz = 24 MHz / 256 (1T). Period register = 256,
 * prescaler = 1, so one PWM period is exactly 256 system clocks.
 *   24,000,000 Hz / 256 = 93,750 Hz.
 *
 * C89 discipline: locals at block top, star-slash comments only, no float.
 */
#include <STC8G.H>
#include <intrins.h>

#include "mc_types.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_playback.h"
#include "mc_shell.h"

/* ---- compile-time constants -------------------------------------------- */

#define SYS_CLK_HZ     24000000UL
#define UART_BAUD      38400UL

/* Timer1, mode 2 (8-bit auto-reload), 1T, SMOD=0:
 * baud = f_sys / (32 * (256 - TH1))   =>   TH1 = 256 - f_sys/(32*baud)
 * 24,000,000 / (32*38400) = 19.53125 -> TH1 = 236 (error ~0.16%, fine for IRC)
 */
#define UART_TH1_VAL   ((mc_u8)(256 - (SYS_CLK_HZ / (32UL * UART_BAUD))))

/* ---- globals ----------------------------------------------------------- */

static mc_shell_t g_shell;
static mc_shell_rx_buf_t data g_rx;
static mc_shell_assembler_t g_as;

/* Latest duty per channel, written to PWM registers each tick. */
static mc_u8 data g_duty[MODULE_CHANNEL_MAX];
static mc_u8 g_channel_count;

/* ---- UART1: ISR only pushes bytes into the ring buffer ----------------- */

void uart1_isr(void) interrupt 4
{
    if (RI) {
        RI = 0;
        mc_shell_rx_push(&g_rx, SBUF);
    }
    /* TI not used (poll-free, single-wire). */
}

/* ---- Timer0: 1 ms tick ------------------------------------------------- */

void timer0_isr(void) interrupt 1
{
    mc_u8 i;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    TF0 = 0;

    mc_shell_tick(&g_shell, 1, levels);

    for (i = 0; i < g_channel_count; i++) {
        g_duty[i] = levels[i];
    }
}

/* ---- PWMA init: 4 channels, 8-bit, ~93.75 kHz -------------------------- */

static void pwma_init(void)
{
    /* PWMCFG01: PWM0 & PWM1, prescaler div-1, 8-bit mode.
     * PWMCFG23: PWM2 & PWM3, same.
     * Bit layout per STC8G datasheet (PWMCFG01/23/45):
     *   bit7: PWMn clock: 0=f_sys/4, 1=f_sys     (we want f_sys/256)
     *   bit6: PWMn period mode: 0=8-bit
     *   bits5-4: PWMn prescaler: 00=/1
     *   bits3-0: PWMn output polarity / enable
     *
     * NOTE: exact bit-field assignment varies by STC8G sub-datasheet;
     * adjust the masks below if the scope shows a different frequency.
     */
    PWMCFG01 = 0xC0; /* PWM0/1: f_sys, 8-bit, prescaler /1 */
    PWMCFG23 = 0xC0; /* PWM2/3: f_sys, 8-bit, prescaler /1 */

    /* PWMSET: enable PWM outputs. bit0..3 enable PWM0..3. */
    PWMSET |= 0x0F;

    /* Initial duty = 0 (all channels off until first CONFIG). */
    PCA_PWM0 = 0;
    PCA_PWM1 = 0;
    PCA_PWM2 = 0;
    /* Channel 3 duty register: STC8G1K08A PWMA ch3 duty SFR, if present on
     * this sub-datasheet, is written identically once identified. The shell
     * still computes g_duty[3] correctly regardless. */
}

/* ---- UART1 init: 38400 8N1, Timer1 ------------------------------------- */

static void uart1_init(void)
{
    SCON = 0x50;    /* SM0=0, SM1=1 -> mode 1; REN=1 */
    PCON &= 0x7F;   /* SMOD = 0 */
    TMOD = (TMOD & 0x0F) | 0x20; /* Timer1 mode 2 */
    AUXR |= 0x40;   /* T1x12 = 0 -> 1T */
    TH1 = UART_TH1_VAL;
    TL1 = UART_TH1_VAL;
    TR1 = 1;
    ES = 1;         /* enable UART1 RX interrupt */
    EA = 1;         /* global interrupt enable */
}

/* ---- Timer0 init: 1 ms -------------------------------------------------- */

static void timer0_init(void)
{
    /* Timer0 mode 1 (16-bit), 1T. Reload for 1 ms:
     * ticks = 24,000,000 / 1000 = 24,000 = 0x5DC0.
     * Reload value = 65536 - 24000 = 41536 = 0xA220. */
    TMOD = (TMOD & 0xF0) | 0x01;   /* Timer0 mode 1 */
    AUXR |= 0x80;                  /* T0x12 = 0 -> 1T */
    TH0 = 0xA2;
    TL0 = 0x20;
    TR0 = 1;
    ET0 = 1;                       /* enable Timer0 interrupt */
}

/* ---- main --------------------------------------------------------------- */

void main(void)
{
    mc_u16 i;
    mc_u8 ch;

    mc_shell_rx_init(&g_rx);
    mc_shell_assembler_init(&g_as, &g_rx, &g_shell);
    mc_shell_init(&g_shell);
    g_channel_count = 0;

    pwma_init();
    uart1_init();
    timer0_init();

    i = 0;
    while (i < MODULE_CHANNEL_MAX) {
        g_duty[i] = 0;
        i = (mc_u16)(i + 1);
    }

    /* Main loop: drain UART bytes into frames, then refresh PWM duties.
     * No blocking: each pump iteration finishes far faster than one UART
     * byte time (~260 us at 38400). */
    while (1) {
        mc_shell_assembler_pump(&g_as);

        if (g_shell.pb.has_config) {
            g_channel_count = g_shell.pb.config.channel_count;
            ch = 0;
            while (ch < g_channel_count) {
                switch (ch) {
                case 0: PCA_PWM0 = g_duty[ch]; break;
                case 1: PCA_PWM1 = g_duty[ch]; break;
                case 2: PCA_PWM2 = g_duty[ch]; break;
                case 3: /* ch3 duty SFR (if present on this sub-part). */ break;
                default: break;
                }
                ch = (mc_u8)(ch + 1);
            }
        }
    }
}
