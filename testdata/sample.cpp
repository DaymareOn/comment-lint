#include <vector>
#define COLOR "#12"
// see #12 for details
int big = 1'000'000;
char quote = '"';
const char* raw = R"(// not a comment)";
TEST(Calc, Issue115Works) {}
TEST(Calc, AddsNumbers) {}

int clamp(int a) {
  if (a > 9) return 9;
  return a;
}

/// Doubles it.
int twice(int a) {
  if (a > 9) return 9;
  return a * 2;
}

class Box {
 public:
  int size() const { return n_; }
  void grow(int a) {
    if (a > 0) n_ += a;
  }
  int n_ = 0;
};

namespace util {
extern "C" {
int shrink(int a);
}
}
