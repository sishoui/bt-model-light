/* Module link frame codec: [0xAA][addr][type][len][payload][crc8].
 *
 * Pure C89 with no Arduino, no SFR access and no globals, so the same object
 * file is linked by the Keil C51 module firmware and by the host native test
 * build (ADR-0039 section 9). Everything here is a pure function of its
 * arguments; the caller owns all storage.
 *
 * Byte-level truth: protocol/module-frame-spec.md sections 2-6.
 */
#ifndef MC_FRAME_H
#define MC_FRAME_H

#include "mc_types.h"
#include "module_protocol_gen.h"

#ifdef __cplusplus
extern "C" {
#endif

/* CRC-8/ATM: poly 0x07, init 0x00, not reflected, no final xor. Covers
 * addr..payload, i.e. everything after the 0xAA header byte.
 *
 * `buf` rather than `data`: `data` is a Keil C51 memory-space keyword and
 * naming a parameter that shuts the compiler up only until the next file.
 */
mc_u8 mc_crc8(const mc_u8 *buf, mc_u16 len);

/* Total bytes on the wire for a payload of `payload_len`: header + addr +
 * type + len + payload + crc8. Use to size the caller's output buffer.
 */
mc_u16 mc_frame_size(mc_u8 payload_len);

/* Encode one frame into `out`, which must hold mc_frame_size(payload_len)
 * bytes. Returns the number of bytes written, or 0 if payload_len does not
 * match `payload_len` (a caller bug, reported rather than written).
 */
mc_u16 mc_frame_encode(mc_u8 *out, mc_u8 addr, mc_u8 type,
                       const mc_u8 *payload, mc_u8 payload_len);

/* Parse a frame of exactly `n` bytes.
 *
 * On MC_OK: *addr, *type and *payload_len are filled, *payload points into
 * `in`, and *consumed is set to the frame length. The caller must not free
 * the pointer.
 *
 * On failure nothing is written except *consumed, which tells the shell how
 * far to skip: the frame length when the frame was well-formed enough to
 * measure but failed CRC/type checks, 1 when the header byte was wrong (so a
 * resync drops one byte at a time), and 0 when the input is a partial frame
 * that may still complete (the shell keeps those bytes buffered).
 */
mc_result_t mc_frame_parse(const mc_u8 *in, mc_u16 n,
                           mc_u8 *addr, mc_u8 *type,
                           const mc_u8 **payload, mc_u8 *payload_len,
                           mc_u16 *consumed);

#ifdef __cplusplus
}
#endif

#endif /* MC_FRAME_H */
