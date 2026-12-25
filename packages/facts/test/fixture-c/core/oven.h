#pragma once

#include <memory>
#include <string>
#include <vector>

#include "scale.h"

namespace bakery {

struct Loaf {
  std::string name;
  int grams = 0;
};

class Baker {
 public:
  virtual ~Baker() = default;
  virtual bool Bake(const Loaf& loaf) = 0;
};

class BAKERY_API Oven : public Baker {
 public:
  explicit Oven(int racks);
  bool Bake(const Loaf& loaf) override;
  void Heat(int degrees);
  void Heat(const std::string& programme);
  int racks() const { return racks_; }
  static std::unique_ptr<Oven> Make();

 private:
  class Sensor {
   public:
    int Read() const;
  };
  int racks_;
  Sensor sensor_;
};

template <typename T>
int Count(const std::vector<T>& items) {
  return static_cast<int>(items.size());
}

bool BakeAll(Baker& baker, const std::vector<Loaf>& loaves);

}  // namespace bakery
