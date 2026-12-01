/* Fixed-width integer types for the shared module core.
 *
 * The core is compiled twice: by Keil C51 (where `int` is 16 bit and there is
 * no <stdint.h> in C89 mode) and by the host gcc/clang (where `int` is 32 bit
 * and `unsigned long` is 64 bit on LP64). Picking a type by name would change
 * the width between the two builds, and the frame layout with it. The width is
 * therefore chosen from <limits.h>, which both toolchains implement.
 *
 * Result codes live here too because the frame codec and the step codec both
 * return them and neither should have to include the other.
 */
#ifndef MC_TYPES_H
#define MC_TYPES_H

#include <limits.h>

/* The host firmware is C++ (Arduino), so every header in this core carries a
 * C-linkage guard: without it the host side mangles the names and the archive
 * links as a pile of undefined symbols. Keil C51 ignores the macro entirely.
 */
#ifdef __cplusplus
extern "C" {
#endif

#if UCHAR_MAX == 0xFF
typedef unsigned char mc_u8;
#else
#error "mc_u8: unsigned char is not 8 bits"
#endif

#if USHRT_MAX == 0xFFFF
typedef unsigned short mc_u16;
#else
#error "mc_u16: unsigned short is not 16 bits"
#endif

#if UINT_MAX == 0xFFFFFFFFUL
typedef unsigned int mc_u32;
#elif ULONG_MAX == 0xFFFFFFFFUL
typedef unsigned long mc_u32;
#else
#error "mc_u32: neither unsigned int nor unsigned long is 32 bits"
#endif

/* Every failure below means "discard the frame, keep the current output"
 * (module-frame-spec.md section 11). The codes are distinct so the module shell
 * can decide what to log or ignore; the renderer never sees them.
 */
typedef enum {
    MC_OK = 0,
    MC_ERR_NO_HEADER = 1,    /* first byte is not 0xAA */
    MC_ERR_INCOMPLETE = 2,   /* fewer bytes than the frame claims */
    MC_ERR_CRC = 3,          /* CRC-8 mismatch over addr..payload */
    MC_ERR_UNKNOWN_TYPE = 4, /* type not in CONFIG/STEP/STATE */
    MC_ERR_LEN = 5,          /* payload length wrong for this type */
    MC_ERR_VERSION = 6,      /* CONFIG version mismatch */
    MC_ERR_PARAM = 7         /* unknown effect, wrong param len, out of range */
} mc_result_t;

#ifdef __cplusplus
}
#endif

#endif /* MC_TYPES_H */
