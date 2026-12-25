#include <vector>

#include "oven.h"

int main() {
  auto oven = bakery::Oven::Make();
  oven->Heat("rye");
  std::vector<bakery::Loaf> loaves = {{"rye", 800}};
  bool baked = bakery::BakeAll(*oven, loaves);
  auto count = [&] { return oven->racks() + weigh(1); };
  return baked && count() ? 0 : 1;
}
