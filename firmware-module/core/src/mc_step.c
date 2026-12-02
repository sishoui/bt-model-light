/* Step / CONFIG / STEP / STATE payload codec. See mc_step.h.
 *
 * C89: every local is declared at the top of its block.
 */
#include "mc_step.h"

/* --- effect table guards ------------------------------------------------
 *
 * The generated header declares the ids and lengths as macros, not as a table,
 * because a table of structs costs flash on an 8 KB part. The three lookups
 * below are the only place that cost is unavoidable.
 */

mc_u8 mc_effect_param_len(mc_u8 effect_id)
{
    switch (effect_id) {
    case LED_EFF_SOLID:  return (mc_u8)LED_EFF_SOLID_LEN;
    case LED_EFF_BLINK:  return (mc_u8)LED_EFF_BLINK_LEN;
    case LED_EFF_FADE:   return (mc_u8)LED_EFF_FADE_LEN;
    case LED_EFF_BREATH: return (mc_u8)LED_EFF_BREATH_LEN;
    case LED_EFF_STROBE: return (mc_u8)LED_EFF_STROBE_LEN;
    case LED_EFF_CANDLE: return (mc_u8)LED_EFF_CANDLE_LEN;
    case LED_EFF_CHASE:  return (mc_u8)LED_EFF_CHASE_LEN;
    case LED_EFF_NAV:    return (mc_u8)LED_EFF_NAV_LEN;
    default:             return (mc_u8)MC_EFFECT_ID_UNKNOWN;
    }
}

mc_u8 mc_effect_scope(mc_u8 effect_id)
{
    switch (effect_id) {
    case LED_EFF_SOLID:
    case LED_EFF_BLINK:
    case LED_EFF_FADE:
    case LED_EFF_BREATH:
    case LED_EFF_STROBE:
    case LED_EFF_CANDLE:
        return (mc_u8)MC_SCOPE_CHANNEL;
    case LED_EFF_CHASE:
    case LED_EFF_NAV:
        return (mc_u8)MC_SCOPE_MODULE;
    default:
        return (mc_u8)MC_EFFECT_ID_UNKNOWN;
    }
}

/* --- little-endian helpers ---------------------------------------------- */

static mc_u16 rd_u16le(const mc_u8 *p)
{
    return (mc_u16)((mc_u16)p[0] | ((mc_u16)p[1] << 8));
}

static void wr_u16le(mc_u8 *p, mc_u16 v)
{
    p[0] = (mc_u8)(v & 0xFF);
    p[1] = (mc_u8)(v >> 8);
}

/* --- step ---------------------------------------------------------------- */

/* A channel slot: effect_id:1 param_len:1 params:[param_len].
 * Id 0 means "off this step" and must carry no params.
 */
static mc_result_t decode_channel(const mc_u8 *in, mc_u16 n,
                                  mc_effect_t *out, mc_u16 *consumed)
{
    mc_u8 param_len;
    mc_u8 want;
    mc_u16 i;

    if (n < 2) {
        return MC_ERR_INCOMPLETE;
    }
    param_len = in[1];
    if ((mc_u16)2 + (mc_u16)param_len > n) {
        return MC_ERR_INCOMPLETE;
    }

    if (in[0] == (mc_u8)LED_EFF_NONE) {
        if (param_len != 0) {
            return MC_ERR_PARAM;
        }
        out->effect_id = (mc_u8)LED_EFF_NONE;
        out->param_len = 0;
        *consumed = 2;
        return MC_OK;
    }

    want = mc_effect_param_len(in[0]);
    if (want == (mc_u8)MC_EFFECT_ID_UNKNOWN || want != param_len) {
        return MC_ERR_PARAM;
    }
    if (mc_effect_scope(in[0]) != (mc_u8)MC_SCOPE_CHANNEL) {
        /* A module-scope effect cannot occupy a single channel slot. */
        return MC_ERR_PARAM;
    }

    out->effect_id = in[0];
    out->param_len = param_len;
    for (i = 0; i < (mc_u16)param_len; i++) {
        out->params[i] = in[2 + i];
    }
    *consumed = (mc_u16)(2 + param_len);
    return MC_OK;
}

mc_result_t mc_step_decode(const mc_u8 *in, mc_u16 n, mc_u8 channel_count,
                           mc_step_t *out, mc_u16 *consumed)
{
    mc_u16 pos;
    mc_u8 module_param_len;
    mc_u8 want;
    mc_u8 i;
    mc_u16 used;

    *consumed = 0;

    if (channel_count == 0 || channel_count > (mc_u8)MODULE_CHANNEL_MAX) {
        return MC_ERR_PARAM;
    }
    /* duration_s:2 fade:1 loop_mode:1 module_effect_id:1 module_param_len:1 */
    if (n < 6) {
        return MC_ERR_INCOMPLETE;
    }

    *consumed = 0;
    out->duration_s = rd_u16le(in);
    if (out->duration_s == 0) {
        return MC_ERR_PARAM;
    }
    out->fade = in[2];
    out->loop_mode = in[3];
    if (out->loop_mode > (mc_u8)MC_LOOP_PINGPONG) {
        return MC_ERR_PARAM;
    }
    out->module_effect_id = in[4];
    module_param_len = in[5];

    pos = 6;
    if ((mc_u16)pos + (mc_u16)module_param_len > n) {
        return MC_ERR_INCOMPLETE;
    }

    if (out->module_effect_id == (mc_u8)LED_EFF_NONE) {
        if (module_param_len != 0) {
            return MC_ERR_PARAM;
        }
        out->module_param_len = 0;
    } else {
        want = mc_effect_param_len(out->module_effect_id);
        if (want == (mc_u8)MC_EFFECT_ID_UNKNOWN || want != module_param_len) {
            return MC_ERR_PARAM;
        }
        if (mc_effect_scope(out->module_effect_id) != (mc_u8)MC_SCOPE_MODULE) {
            /* A channel-scope effect cannot take over the whole module. */
            return MC_ERR_PARAM;
        }
        out->module_param_len = module_param_len;
        for (i = 0; i < module_param_len; i++) {
            out->module_params[i] = in[pos + i];
        }
    }
    pos = (mc_u16)(pos + (mc_u16)module_param_len);

    for (i = 0; i < channel_count; i++) {
        mc_result_t r;
        r = decode_channel(&in[pos], (mc_u16)(n - pos),
                           &out->channels[i], &used);
        if (r != MC_OK) {
            return r;
        }
        pos = (mc_u16)(pos + used);
    }

    *consumed = pos;
    return MC_OK;
}

mc_u16 mc_step_encode(const mc_step_t *s, mc_u8 channel_count, mc_u8 *out)
{
    mc_u16 pos;
    mc_u8 i;
    mc_u8 j;

    wr_u16le(out, s->duration_s);
    out[2] = s->fade;
    out[3] = s->loop_mode;
    out[4] = s->module_effect_id;
    out[5] = s->module_param_len;
    pos = 6;
    for (i = 0; i < s->module_param_len; i++) {
        out[pos] = s->module_params[i];
        pos++;
    }
    for (i = 0; i < channel_count; i++) {
        out[pos] = s->channels[i].effect_id;
        out[pos + 1] = s->channels[i].param_len;
        pos = (mc_u16)(pos + 2);
        for (j = 0; j < s->channels[i].param_len; j++) {
            out[pos] = s->channels[i].params[j];
            pos++;
        }
    }
    return pos;
}

/* --- CONFIG ------------------------------------------------------------- */

mc_result_t mc_config_decode(const mc_u8 *in, mc_u8 n, mc_config_t *out)
{
    mc_u16 pos;
    mc_u8 i;
    mc_u16 used;
    mc_result_t r;

    if (n < 4) {
        return MC_ERR_INCOMPLETE;
    }
    if (in[0] != (mc_u8)MODULE_CONFIG_VERSION) {
        return MC_ERR_VERSION;
    }
    if (in[1] != (mc_u8)MODULE_TYPE_LED) {
        return MC_ERR_PARAM;
    }
    out->channel_count = in[2];
    out->step_count = in[3];

    if (out->channel_count == 0
        || out->channel_count > (mc_u8)MODULE_CHANNEL_MAX) {
        return MC_ERR_PARAM;
    }
    if (out->step_count == 0 || out->step_count > (mc_u8)MODULE_STEP_MAX) {
        return MC_ERR_PARAM;
    }

    pos = 4;
    for (i = 0; i < out->step_count; i++) {
        r = mc_step_decode(&in[pos], (mc_u16)((mc_u16)n - pos),
                           out->channel_count, &out->steps[i], &used);
        if (r != MC_OK) {
            return r;
        }
        pos = (mc_u16)(pos + used);
    }
    /* Trailing bytes mean the host and this table disagree about the layout;
     * refuse rather than play a step table that may be misaligned. */
    if (pos != (mc_u16)n) {
        return MC_ERR_LEN;
    }
    return MC_OK;
}

mc_u16 mc_config_encode(const mc_config_t *c, mc_u8 *out)
{
    mc_u16 pos;
    mc_u8 i;

    out[0] = (mc_u8)MODULE_CONFIG_VERSION;
    out[1] = (mc_u8)MODULE_TYPE_LED;
    out[2] = c->channel_count;
    out[3] = c->step_count;
    pos = 4;
    for (i = 0; i < c->step_count; i++) {
        pos = (mc_u16)(pos + mc_step_encode(&c->steps[i], c->channel_count,
                                            &out[pos]));
    }
    return pos;
}

mc_result_t mc_step_payload_decode(const mc_u8 *in, mc_u8 n, mc_u8 channel_count,
                                   mc_u8 *step_index, mc_step_t *out)
{
    mc_u16 used;
    mc_result_t r;

    if (n < 1) {
        return MC_ERR_INCOMPLETE;
    }
    *step_index = in[0];
    r = mc_step_decode(&in[1], (mc_u16)((mc_u16)n - 1), channel_count,
                       out, &used);
    if (r != MC_OK) {
        return r;
    }
    if ((mc_u16)1 + used != (mc_u16)n) {
        return MC_ERR_LEN;
    }
    return MC_OK;
}

/* --- STATE -------------------------------------------------------------- */

mc_result_t mc_state_decode(const mc_u8 *in, mc_u8 n, mc_state_t *out)
{
    if (n != 2) {
        return MC_ERR_LEN;
    }
    out->power = in[0] ? 1 : 0;
    out->brightness = in[1];
    return MC_OK;
}

mc_u16 mc_state_encode(const mc_state_t *s, mc_u8 *out)
{
    out[0] = (mc_u8)(s->power ? 1 : 0);
    out[1] = s->brightness;
    return 2;
}
