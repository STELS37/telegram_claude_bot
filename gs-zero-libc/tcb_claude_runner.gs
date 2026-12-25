// Pure-GS zero-libc telegram_claude_bot claude-runner.js policy (ZERO .c files)
fn g1_ok(cfg_ok:int, auth_ok:int, state_ok:int, safe_ok:int, exit_ok:int) -> int =
  (cfg_ok == 1 && auth_ok == 1 && state_ok == 1 && safe_ok == 1 && exit_ok == 1) ? 1 : 0;

fn g1_ok_selftest(d:int) -> int =
  let c0 = g1_ok(1, 1, 1, 1, 1) == 1 ? 1 : 0 in
  let c1 = g1_ok(0, 1, 1, 1, 1) == 0 ? 1 : 0 in
  let c2 = g1_ok(1, 0, 1, 1, 1) == 0 ? 1 : 0 in
  let c3 = g1_ok(1, 1, 0, 1, 1) == 0 ? 1 : 0 in
  let c4 = g1_ok(1, 1, 1, 0, 1) == 0 ? 1 : 0 in
  let c5 = g1_ok(1, 1, 1, 1, 0) == 0 ? 1 : 0 in
  let c6 = g1_ok(2, 1, 1, 1, 1) == 0 ? 1 : 0 in
  let c7 = g1_ok(1, 1, 1, 1, 2) == 0 ? 1 : 0 in
  c0 + c1 + c2 + c3 + c4 + c5 + c6 + c7;

effect(write, exit_group)
fn tcb_claude_runner_main(d:int) -> int =
  let ok = g1_ok_selftest(0) in
  ok == 8 ?
    (let w = sys_write(1, "TCB_CLAUDE_RUNNER=PASS checks=8/8\n", 34) in sys_exit(w < (0 - 1000000) ? 99 : 0)) :
    (let w = sys_write(1, "TCB_CLAUDE_RUNNER=FAIL\n", 23) in sys_exit(w < (0 - 1000000) ? 99 : 1));
