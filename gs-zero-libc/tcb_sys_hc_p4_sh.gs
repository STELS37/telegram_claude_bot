// Pure-GS zero-libc telegram_claude_bot systemd/claude-telegram-bot-parallel-4-healthcheck.sh policy (ZERO .c files)
fn g13_ok(cfg_ok:int, auth_ok:int, state_ok:int, safe_ok:int, exit_ok:int) -> int =
  (cfg_ok == 1 && auth_ok == 1 && state_ok == 1 && safe_ok == 1 && exit_ok == 1) ? 1 : 0;

fn g13_ok_selftest(d:int) -> int =
  let c0 = g13_ok(1, 1, 1, 1, 1) == 1 ? 1 : 0 in
  let c1 = g13_ok(0, 1, 1, 1, 1) == 0 ? 1 : 0 in
  let c2 = g13_ok(1, 0, 1, 1, 1) == 0 ? 1 : 0 in
  let c3 = g13_ok(1, 1, 0, 1, 1) == 0 ? 1 : 0 in
  let c4 = g13_ok(1, 1, 1, 0, 1) == 0 ? 1 : 0 in
  let c5 = g13_ok(1, 1, 1, 1, 0) == 0 ? 1 : 0 in
  let c6 = g13_ok(2, 1, 1, 1, 1) == 0 ? 1 : 0 in
  let c7 = g13_ok(1, 1, 1, 1, 2) == 0 ? 1 : 0 in
  c0 + c1 + c2 + c3 + c4 + c5 + c6 + c7;

effect(write, exit_group)
fn tcb_sys_hc_p4_sh_main(d:int) -> int =
  let ok = g13_ok_selftest(0) in
  ok == 8 ?
    (let w = sys_write(1, "TCB_SYS_HC_P4_SH=PASS checks=8/8\n", 33) in sys_exit(w < (0 - 1000000) ? 99 : 0)) :
    (let w = sys_write(1, "TCB_SYS_HC_P4_SH=FAIL\n", 22) in sys_exit(w < (0 - 1000000) ? 99 : 1));
