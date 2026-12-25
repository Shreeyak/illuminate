#include "oven.h"

namespace bakery {

namespace {
int Clamp(int degrees) { return degrees > 250 ? 250 : degrees; }
}  // namespace

Oven::Oven(int racks) : racks_(racks) {}

bool Oven::Bake(const Loaf& loaf) {
  if (weigh(loaf.grams) > 900) return false;
  Heat(220);
  return sensor_.Read() > 0;
}

void Oven::Heat(int degrees) { Clamp(degrees); }

void Oven::Heat(const std::string& programme) {
  if (programme == "rye") Heat(240);
}

std::unique_ptr<Oven> Oven::Make() { return std::make_unique<Oven>(3); }

int Oven::Sensor::Read() const { return 180; }

bool BakeAll(Baker& baker, const std::vector<Loaf>& loaves) {
  for (const auto& loaf : loaves) {
    if (!baker.Bake(loaf)) return false;
  }
  return Count(loaves) > 0;
}

}  // namespace bakery
