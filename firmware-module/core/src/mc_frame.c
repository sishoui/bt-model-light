/* Module link frame codec. See mc_frame.h and module-frame-spec.md section 2.
 *
 * C89 discipline throughout: every local is declared at the top of its block,
 * no `//` comments, no float, no printf, no SFR access.
 */
#include "mc_frame.h"

mc_u8 mc_crc8(const mc_u8 *buf, mc_u16 len)
{
    mc_u8 crc;
    mc_u16 i;
    mc_u8 shift;

    crc = 0x00;
    for (i = 0; i < len; i++) {
        crc = (mc_u8)(crc ^ buf[i]);
        for (shift = 0; shift < 8; shift++) {
            if (crc & 0x80) {
                crc = (mc_u8)((mc_u8)(crc << 1) ^ 0x07);
            } else {
                crc = (mc_u8)(crc << 1);
            }
        }
    }
    return crc;
}

mc_u16 mc_frame_size(mc_u8 payload_len)
{
    return (mc_u16)((mc_u16)payload_len + (mc_u16)MODULE_FRAME_OVERHEAD);
}

mc_u16 mc_frame_encode(mc_u8 *out, mc_u8 addr, mc_u8 type,
                       const mc_u8 *payload, mc_u8 payload_len)
{
    mc_u16 total;
    mc_u16 i;

    if (payload_len > MODULE_PAYLOAD_MAX) {
        return 0;
    }
    total = mc_frame_size(payload_len);

    out[0] = (mc_u8)MODULE_FRAME_HEADER;
    out[1] = addr;
    out[2] = type;
    out[3] = payload_len;
    for (i = 0; i < (mc_u16)payload_len; i++) {
        out[4 + i] = payload[i];
    }
    /* CRC covers addr..payload = bytes [1, total-1), so total-2 bytes. */
    out[total - 1] = mc_crc8(&out[1], (mc_u16)(total - 2));
    return total;
}

mc_result_t mc_frame_parse(const mc_u8 *in, mc_u16 n,
                           mc_u8 *addr, mc_u8 *type,
                           const mc_u8 **payload, mc_u8 *payload_len,
                           mc_u16 *consumed)
{
    mc_u16 total;
    mc_u8 len;
    mc_u8 crc_got;
    mc_u8 crc_calc;

    *consumed = 0;

    if (n == 0) {
        return MC_ERR_INCOMPLETE;
    }
    if (in[0] != (mc_u8)MODULE_FRAME_HEADER) {
        *consumed = 1;
        return MC_ERR_NO_HEADER;
    }
    /* header + addr + type + len */
    if (n < 4) {
        return MC_ERR_INCOMPLETE;
    }

    len = in[3];
    total = mc_frame_size(len);
    if (n < total) {
        return MC_ERR_INCOMPLETE;
    }
    *consumed = total;

    crc_got = in[total - 1];
    crc_calc = mc_crc8(&in[1], (mc_u16)(total - 2));
    if (crc_got != crc_calc) {
        return MC_ERR_CRC;
    }

    if (in[2] != (mc_u8)MODULE_FRAME_CONFIG
        && in[2] != (mc_u8)MODULE_FRAME_STEP
        && in[2] != (mc_u8)MODULE_FRAME_STATE) {
        return MC_ERR_UNKNOWN_TYPE;
    }

    *addr = in[1];
    *type = in[2];
    *payload = &in[4];
    *payload_len = len;
    return MC_OK;
}
