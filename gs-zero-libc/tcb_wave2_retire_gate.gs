// Pure-GS zero-libc tcb_wave2_retire_gate (ZERO .c files)
fn put_buf7(buf:int, off:int, v:int, n:int) -> int =
  let a = n > 0 ? buf_set_byte(buf, off, v & 255) : 0 in
  let b = n > 1 ? buf_set_byte(buf, off + 1, (v >> 8) & 255) : 0 in
  let c = n > 2 ? buf_set_byte(buf, off + 2, (v >> 16) & 255) : 0 in
  let d = n > 3 ? buf_set_byte(buf, off + 3, (v >> 24) & 255) : 0 in
  let e = n > 4 ? buf_set_byte(buf, off + 4, (v >> 32) & 255) : 0 in
  let f = n > 5 ? buf_set_byte(buf, off + 5, (v >> 40) & 255) : 0 in
  let g = n > 6 ? buf_set_byte(buf, off + 6, (v >> 48) & 255) : 0 in
  a + b + c + d + e + f + g;
fn set_dot(buf:int) -> int =
  let w = put_buf7(buf, 0, 46, 2) in buf + w * 0;
effect(openat, close)
fn exists_rel(dfd:int, p:int) -> int =
  let fd = sys_openat(dfd, p, 655360, 0) in
  fd < 0 ? 0 : (let c = sys_close(fd) in 1);

effect(openat, close)
fn check_all(dfd:int, pbuf:int) -> int =
  let f0_0 = put_buf7(pbuf, 0, 126899883110242, 7) in
  let c0 = exists_rel(dfd, pbuf + (f0_0) * 0) == 1 ? 1 : 0 in
  let f1_0 = put_buf7(pbuf, 0, 29958884830376807, 7) in
  let f1_1 = put_buf7(pbuf, 7, 31370622297989989, 7) in
  let f1_2 = put_buf7(pbuf, 14, 110, 2) in
  let c1 = exists_rel(dfd, pbuf + (f1_0 + f1_1 + f1_2) * 0) == 1 ? 1 : 0 in
  let f2_0 = put_buf7(pbuf, 0, 27422245994590319, 7) in
  let f2_1 = put_buf7(pbuf, 7, 33039702406030453, 7) in
  let f2_2 = put_buf7(pbuf, 14, 33607073051535476, 7) in
  let f2_3 = put_buf7(pbuf, 21, 114843908862561, 7) in
  let c2 = exists_rel(dfd, pbuf + (f2_0 + f2_1 + f2_2 + f2_3) * 0) == 0 ? 1 : 0 in
  let f3_0 = put_buf7(pbuf, 0, 31082571743064175, 7) in
  let f3_1 = put_buf7(pbuf, 7, 12777924812829289, 7) in
  let f3_2 = put_buf7(pbuf, 14, 28539376769135216, 7) in
  let f3_3 = put_buf7(pbuf, 21, 32767015939485042, 7) in
  let f3_4 = put_buf7(pbuf, 28, 28554756761988467, 7) in
  let f3_5 = put_buf7(pbuf, 35, 448609020019, 6) in
  let c3 = exists_rel(dfd, pbuf + (f3_0 + f3_1 + f3_2 + f3_3 + f3_4 + f3_5) * 0) == 0 ? 1 : 0 in
  let f4_0 = put_buf7(pbuf, 0, 28267780183914867, 7) in
  let f4_1 = put_buf7(pbuf, 7, 28539427956220719, 7) in
  let f4_2 = put_buf7(pbuf, 14, 32201832652960813, 7) in
  let f4_3 = put_buf7(pbuf, 21, 12794395689315681, 7) in
  let f4_4 = put_buf7(pbuf, 28, 27980871938172264, 7) in
  let f4_5 = put_buf7(pbuf, 35, 29400040785274216, 7) in
  let f4_6 = put_buf7(pbuf, 42, 0, 1) in
  let c4 = exists_rel(dfd, pbuf + (f4_0 + f4_1 + f4_2 + f4_3 + f4_4 + f4_5 + f4_6) * 0) == 0 ? 1 : 0 in
  let f5_0 = put_buf7(pbuf, 0, 28267780183914867, 7) in
  let f5_1 = put_buf7(pbuf, 7, 28539427956220719, 7) in
  let f5_2 = put_buf7(pbuf, 14, 32201832652960813, 7) in
  let f5_3 = put_buf7(pbuf, 21, 12794395689315681, 7) in
  let f5_4 = put_buf7(pbuf, 28, 28548185394930032, 7) in
  let f5_5 = put_buf7(pbuf, 35, 27414570850266476, 7) in
  let f5_6 = put_buf7(pbuf, 42, 27977521713149036, 7) in
  let f5_7 = put_buf7(pbuf, 49, 1752378987, 5) in
  let c5 = exists_rel(dfd, pbuf + (f5_0 + f5_1 + f5_2 + f5_3 + f5_4 + f5_5 + f5_6 + f5_7) * 0) == 0 ? 1 : 0 in
  let f6_0 = put_buf7(pbuf, 0, 28267780183914867, 7) in
  let f6_1 = put_buf7(pbuf, 7, 28539427956220719, 7) in
  let f6_2 = put_buf7(pbuf, 14, 32201832652960813, 7) in
  let f6_3 = put_buf7(pbuf, 21, 12794395689315681, 7) in
  let f6_4 = put_buf7(pbuf, 28, 28548185394930032, 7) in
  let f6_5 = put_buf7(pbuf, 35, 27414570850332012, 7) in
  let f6_6 = put_buf7(pbuf, 42, 27977521713149036, 7) in
  let f6_7 = put_buf7(pbuf, 49, 1752378987, 5) in
  let c6 = exists_rel(dfd, pbuf + (f6_0 + f6_1 + f6_2 + f6_3 + f6_4 + f6_5 + f6_6 + f6_7) * 0) == 0 ? 1 : 0 in
  let f7_0 = put_buf7(pbuf, 0, 28267780183914867, 7) in
  let f7_1 = put_buf7(pbuf, 7, 28539427956220719, 7) in
  let f7_2 = put_buf7(pbuf, 14, 32201832652960813, 7) in
  let f7_3 = put_buf7(pbuf, 21, 12794395689315681, 7) in
  let f7_4 = put_buf7(pbuf, 28, 28548185394930032, 7) in
  let f7_5 = put_buf7(pbuf, 35, 32770262867389804, 7) in
  let f7_6 = put_buf7(pbuf, 42, 13065923575964520, 7) in
  let f7_7 = put_buf7(pbuf, 49, 26739, 3) in
  let c7 = exists_rel(dfd, pbuf + (f7_0 + f7_1 + f7_2 + f7_3 + f7_4 + f7_5 + f7_6 + f7_7) * 0) == 0 ? 1 : 0 in
  let f8_0 = put_buf7(pbuf, 0, 31369502581945191, 7) in
  let f8_1 = put_buf7(pbuf, 7, 33266151151201325, 7) in
  let f8_2 = put_buf7(pbuf, 14, 31630172405461605, 7) in
  let f8_3 = put_buf7(pbuf, 21, 31576296570581601, 7) in
  let f8_4 = put_buf7(pbuf, 28, 121, 2) in
  let c8 = exists_rel(dfd, pbuf + (f8_0 + f8_1 + f8_2 + f8_3 + f8_4) * 0) == 0 ? 1 : 0 in
  c0 + c1 + c2 + c3 + c4 + c5 + c6 + c7 + c8;

effect(openat, close, mmap, write, exit_group)
fn tcb_wave2_retire_gate_main(d:int) -> int =
  let pbuf = sys_mmap_rw(4096) in
  let root_ptr = cli_argc() >= 2 ? cli_argv_ptr(1) : set_dot(pbuf) in
  let dfd = sys_openat(0 - 100, root_ptr, 720896, 0) in
  dfd < 0 ?
    (let w = sys_write(1, "TCB_WAVE2_RETIRE_GATE=FAIL root_open\n", 37) in sys_exit(w < (0 - 1000000) ? 99 : 2)) :
  let ok = check_all(dfd, pbuf) in
  let cl = sys_close(dfd) in
  ok == 9 ?
    (let w = sys_write(1, "TCB_WAVE2_RETIRE_GATE=PASS live=2/2 retired=7/7 checks=9/9 nofollow=1\n", 70) in sys_exit(w < (0 - 1000000) ? 99 : 0)) :
    (let w = sys_write(1, "TCB_WAVE2_RETIRE_GATE=FAIL\n", 27) in sys_exit(w < (0 - 1000000) ? 99 : 1));
