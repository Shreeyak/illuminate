#pragma once
#include <metal_stdlib>
using namespace metal;

struct CrustOptions {
    float heat;
    uint racks;
};

inline float brown(float heat, float time) {
    return saturate(heat * time);
}

inline float brown(float heat) {
    return brown(heat, 1.0f);
}

template <typename T>
METAL_FUNC T average(device const T *trays, uint count) {
    T sum = 0;
    for (uint i = 0; i < count; ++i) sum += trays[i];
    return sum / T(count);
}
