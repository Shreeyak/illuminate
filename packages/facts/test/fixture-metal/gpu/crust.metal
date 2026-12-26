#include "crust.h"

constant float kMaxHeat = 230.0;

struct LoafVertex {
    float4 position [[position]];
    float2 uv;
};

// How warm the middle of a loaf is.
static float warmth(constant CrustOptions &options, float time) {
    return min(brown(options.heat, time), kMaxHeat);
}

kernel void bake_crust(device float *trays [[buffer(0)]],
                       constant CrustOptions &options [[buffer(1)]],
                       texture2d<float, access::read> flour [[texture(0)]],
                       uint at [[thread_position_in_grid]]) {
    float before = average<float>(trays, options.racks);
    trays[at] = before + warmth(options, flour.read(uint2(at, 0)).x);
}

vertex LoafVertex loaf_vertex(uint id [[vertex_id]], constant float2 *corners [[buffer(0)]]) {
    LoafVertex out;
    out.position = float4(corners[id], 0, 1);
    out.uv = corners[id];
    return out;
}

fragment float4 glaze(LoafVertex in [[stage_in]], constant CrustOptions &options [[buffer(0)]]) {
    return float4(brown(options.heat), in.uv, 1);
}

[[kernel]] void cool_down(device float *trays [[buffer(0)]], uint at [[thread_position_in_grid]]) {
    trays[at] = brown(trays[at]);
}
