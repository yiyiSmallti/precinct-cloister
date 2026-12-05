"""cloister 区域的 Z3 证明。运行：python3 -I invariants/proofs/cloister/z3_proofs.py
每个性质以“取反后 unsat”证明；打印 PROVED / COUNTEREXAMPLE。
"""
import sys
from z3 import (Int, Ints, String, Strings, Solver, And, Or, Not, Implies, Contains, Concat, StringVal,
                Length, unsat, sat, InRe, Star, Union, Range, Re, Plus, Loop)

results = []


def prove(name, claim, *, assumptions=()):
    s = Solver()
    s.set("timeout", 60000)
    for a in assumptions:
        s.add(a)
    s.add(Not(claim))
    r = s.check()
    if r == unsat:
        results.append((name, "PROVED", None))
    elif r == sat:
        results.append((name, "COUNTEREXAMPLE", s.model()))
    else:
        results.append((name, "UNKNOWN", s.reason_unknown()))


# INV-Z1 令牌到期边界：Go 端 tokens.Verify 拒绝 ⟺ now.Unix() >= exp（now.Unix() = ⌊ns/1e9⌋）；
# TS 端 access/src/crypto.ts verifyOrgToken / 编排器令牌、bothost/src/app.ts 拒绝 ⟺ exp*1000 <= Date.now()（毫秒）。
# 同一时刻（ms = ⌊ns/1e6⌋）两边判定一致，即不存在“Go 认为过期而 TS 认为有效”或反之的时刻。
ns, exp = Ints("ns exp")
ms = ns / 1000000      # Z3 的 Int 除法对正除数是向下取整
sec = ns / 1000000000
prove("INV-Z1 Go/TS 令牌到期边界一致", (sec >= exp) == (exp * 1000 <= ms), assumptions=[ns >= 0])
# 同理，access 自己签发的 org_token：exp = ⌊now/1000⌋ + TTL，到期判定 exp*1000 <= now —— 有效期恰为
# (TTL-1, TTL] 秒；证明签发后 TTL-1 秒内一定有效、TTL 秒后一定无效。
now0, t, ttl = Ints("now0 t ttl")
exp0 = now0 / 1000 + ttl
prove("INV-Z1b org_token 有效期落在 (TTL-1, TTL] 秒",
      And(Implies(t < now0 + (ttl - 1) * 1000, Not(exp0 * 1000 <= t)), Implies(t >= now0 + ttl * 1000, exp0 * 1000 <= t)),
      assumptions=[now0 >= 0, ttl >= 1, t >= now0])

# INV-Z2 bothost 卡片 task_id = 'm_' + sha256(`${user}|${messageId}`)[:40]：哈希前的串是 (user, messageId) 的单射，
# 只要 user 不含 '|'（org_user_id 受 common.schema id 模式 ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$ 或
# 邀请里的 ^[A-Za-z0-9_.@-]{1,64}$ 约束，都不含 '|'）。哈希本身的抗碰撞不在证明范围内（160 bit 截断）。
u1, u2, m1, m2 = Strings("u1 u2 m1 m2")
bar = StringVal("|")
prove("INV-Z2 taskIdOf 的哈希输入单射",
      Implies(Concat(u1, bar, m1) == Concat(u2, bar, m2), And(u1 == u2, m1 == m2)),
      assumptions=[Not(Contains(u1, bar)), Not(Contains(u2, bar))])
# 对照：允许 user 含 '|' 时不成立（说明前提是必要的）
s = Solver(); s.add(Concat(u1, bar, m1) == Concat(u2, bar, m2), Not(And(u1 == u2, m1 == m2)))
results.append(("INV-Z2 对照（user 可含 '|'）", "COUNTEREXAMPLE（预期）" if s.check() == sat else "UNEXPECTED", s.model() if s.check() == sat else None))

# INV-Z3 两个 org_user_id 模式都不含 '|'（Z3 正则：模式语言与“含 '|'”之交为空）
idre = Concat(Union(Range("A", "Z"), Range("a", "z"), Range("0", "9")),
              Loop(Union(Range("A", "Z"), Range("a", "z"), Range("0", "9"), Re("."), Re("_"), Re(":"), Re("@"), Re("-")), 0, 127))
invre = Loop(Union(Range("A", "Z"), Range("a", "z"), Range("0", "9"), Re("_"), Re("."), Re("@"), Re("-")), 1, 64)
x = String("x")
prove("INV-Z3 id 模式不含 '|'", Implies(InRe(x, idre), Not(Contains(x, bar))))
prove("INV-Z3b 邀请 org_user_id 模式不含 '|'", Implies(InRe(x, invre), Not(Contains(x, bar))))

ok = True
for name, verdict, extra in results:
    print(f"{verdict:24} {name}" + (f"  {extra}" if extra is not None and verdict != "PROVED" else ""))
    ok = ok and (verdict == "PROVED" or verdict.endswith("（预期）"))
sys.exit(0 if ok else 1)
