package sample

// Add sums two numbers and clamps the result.
func Add(a, b int) int {
	s := a + b
	if s > 100 {
		return 100
	}
	return s
}

func Sub(a, b int) int {
	if a > b {
		return a - b
	}
	return 0
}

func One() int { return 1 }

// pull request 34 changed this
func TestIssue115_Something(t *testing.T) {
	t.Run("handles issue #7", func(t *testing.T) {})
	t.Run("handles zero", func(t *testing.T) {})
	s := "// not a comment"
	_ = s
}
