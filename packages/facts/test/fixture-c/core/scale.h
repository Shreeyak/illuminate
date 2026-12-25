#ifndef BAKERY_SCALE_H
#define BAKERY_SCALE_H

#ifdef __cplusplus
extern "C" {
#endif

#define BAKERY_API __attribute__((visibility("default")))

typedef struct {
  int grams;
  int tare;
} Reading;

typedef void (*OnReading)(Reading reading);

BAKERY_API int weigh(int grams);
void watch_scale(OnReading done);

#ifdef __cplusplus
}
#endif

#endif
