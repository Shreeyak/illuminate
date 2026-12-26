// An earlier recipe, kept to compare with. Its shader has the name of the one in use.
#pragma once

static const char *OLD_SOURCE = R"(
#include <metal_stdlib>
using namespace metal;

kernel void knead(device float *dough [[buffer(0)]], uint at [[thread_position_in_grid]]) {
    dough[at] += 1.0f;
}
)";
