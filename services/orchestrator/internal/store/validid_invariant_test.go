package store

// INV-C1 store.ValidID ≡ contracts/v1/common.schema.json#/$defs/id 的 pattern ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$。
// 证明方式（穷举）：两边都是“长度 1..128，首字符 ∈ A，其余字符 ∈ B”的形式（ValidID 按字节长度，pattern 按字符；
// 允许的字符全是 ASCII，故任何被接受的串两者一致）。下面对首位与非首位穷举全部 256 个字节值与所有
// 2 字节组合（含非法 UTF-8 / 多字节），并检查长度边界 127/128/129，即覆盖了全部判定分支。
// 运行：cd services/orchestrator && go test -run Invariant -count=1 ./internal/store/

import (
	"regexp"
	"strings"
	"testing"
)

var schemaID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`)

func TestInvariantValidIDMatchesSchema(t *testing.T) {
	check := func(s string) {
		if ValidID(s) != schemaID.MatchString(s) {
			t.Fatalf("%q：ValidID=%v schema=%v", s, ValidID(s), schemaID.MatchString(s))
		}
	}
	check("")
	for a := 0; a < 256; a++ {
		check(string([]byte{byte(a)}))
		for b := 0; b < 256; b++ {
			check(string([]byte{byte(a), byte(b)}))
			check(string([]byte{'a', byte(a), byte(b)}))
		}
	}
	for _, r := range []rune{'é', '中', '😀', ' ', 'ｱ'} {
		check("a" + string(r))
		check(string(r) + "a")
	}
	for _, n := range []int{126, 127, 128, 129, 200} {
		check(strings.Repeat("a", n))
		check("a" + strings.Repeat("-", n-1))
	}
	// 多字节字符在长度边界：127 个 ASCII + 1 个 2 字节字符 —— 两者都拒绝（字符不允许），不会出现“按字节/按字符”分歧
	check(strings.Repeat("a", 127) + "é")
}
