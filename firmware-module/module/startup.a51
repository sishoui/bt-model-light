; Minimal 8051 startup for the STC8G1K08A module firmware (issue #45).
;
; Segment must be ?C_C51STARTUP and entry CALL ?C_START so BL51 identifies this
; as the root segment and can perform parameter-area overlay analysis.
; ?C_START is the C library entry (initialises DATA/IDATA, then calls main).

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
