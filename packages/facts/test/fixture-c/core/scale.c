#include "scale.h"
#include <stdio.h>

static int calibrate(int grams);

static void print_reading(Reading reading) {
  printf("%d\n", reading.grams);
}

int weigh(int grams) {
  int new = calibrate(grams);
  return new;
}

static int calibrate(int grams) {
  return grams + 2;
}

void watch_scale(OnReading done) {
  Reading reading = {weigh(1), 0};
  done(reading);
  watch_scale(print_reading);
}
