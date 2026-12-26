fn tcb_w1_del(del_py: int, del_sh: int, total_del: int, loc: int, ext_refs: int) -> int =
    ((del_py == 1) && (del_sh == 1) && (total_del == 2) && (loc >= 324) && (ext_refs == 0)) ? 1 : 0;
fn tcb_w1_hyg(repo_c: int, repo_h: int, mjs_cnt: int, new_bad: int, ext_refs: int) -> int =
    ((repo_c == 0) && (repo_h == 0) && (mjs_cnt == 0) && (new_bad == 0) && (ext_refs == 0)) ? 1 : 0;
fn main(mode: int, a1: int, a2: int, a3: int, a4: int, a5: int) -> int =
    (mode == 0) ? tcb_w1_del(a1, a2, a3, a4, a5)
    : ((mode == 1) ? tcb_w1_hyg(a1, a2, a3, a4, a5)
    : ((mode == 2) ? (((a1 == 1) && (a2 == 1) && (a3 >= 17) && (a4 >= 35) && (a5 == 0)) ? 1 : 0)
    : 99));
