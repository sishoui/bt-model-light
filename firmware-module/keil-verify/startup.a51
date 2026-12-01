; Minimal 8051 startup for the Keil verification build only.
;
; The real module firmware (issue #45) will use STC-ISP's generated startup
; with the correct STC8G memory initialisation. This one exists so BL51 can
; link a .hex from the core objects, which is what proves the core is
; C51-clean: a compiler that accepts the source but a linker that cannot
; place it is not a pass.
;
; The segment must be ?C_C51STARTUP and the entry must CALL ?C_START. ?C_START
; is the C library's own entry point (it initialises DATA/IDATA, then calls
; main) and calling it is what lets BL51 identify the startup as the root.
; Declaring our own ?C_STARTUP segment instead clashes with the library's
; (linker warning L7, module name not unique); jumping straight to main leaves
; BL51 at "CANNOT DETERMINE ROOT SEGMENT", which disables overlay analysis.
;
; Keil ships this file as C51\LIB\STARTUP.A51. It is copied here so the build
; does not depend on the installer's layout beyond the compiler itself.

; ---------------------------------------------------------------------------

                NAME    ?C_STARTUP

?C_C51STARTUP   SEGMENT   CODE
?STACK          SEGMENT   IDATA

                RSEG    ?STACK
                DS      1

                EXTRN CODE (?C_START)
                PUBLIC  ?C_STARTUP

                CSEG    AT      0
?C_STARTUP:     LJMP    STARTUP1

                RSEG    ?C_C51STARTUP

STARTUP1:

                MOV     SP,#?STACK-1

                LJMP    ?C_START

                END
