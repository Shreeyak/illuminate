// The dough's shaders, compiled as the app starts.
#pragma once

static const char *DOUGH_SOURCE = R"METAL(
#include <metal_stdlib>
using namespace metal;

struct Recipe { uint grams; float water; };

// Folds one strip of dough over another.
inline float fold(float a, float b) { return a * 0.5f + b * 0.5f; }

kernel void knead(device const float *flour [[buffer(0)]],
                  device float *dough [[buffer(1)]],
                  constant Recipe &recipe [[buffer(2)]],
                  uint at [[thread_position_in_grid]]) {
    if (at >= recipe.grams) return;
    dough[at] = fold(flour[at], recipe.water);
}

kernel void rise(device float *dough [[buffer(0)]], uint at [[thread_position_in_grid]]) {
    dough[at] *= 2.0f;
}
)METAL";

inline int recipeCount() { return 2; }
