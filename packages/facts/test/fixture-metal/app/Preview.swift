import Metal

final class Preview {
    private static let racks = 4

    /// Drawn with shaders of its own, and baked with the ones in `gpu/`.
    private static let source = """
    #include <metal_stdlib>
    using namespace metal;

    struct Corner { float4 position [[position]]; float2 uv; };

    float2 middle(float2 uv) { return uv / \(racks); }

    vertex Corner show_vertex(uint id [[vertex_id]], constant float2 *corners [[buffer(0)]]) {
        return { float4(corners[id], 0, 1), middle(corners[id]) };
    }

    fragment float4 show(Corner in [[stage_in]], texture2d<float> photo [[texture(0)]]) {
        constexpr sampler nearest;
        return photo.sample(nearest, in.uv);
    }
    """

    func pipeline(on device: MTLDevice) throws -> MTLRenderPipelineState {
        let library = try device.makeLibrary(source: Self.source, options: nil)
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "show_vertex")
        descriptor.fragmentFunction = library.makeFunction(name: "show")
        return try device.makeRenderPipelineState(descriptor: descriptor)
    }

    func bake(on device: MTLDevice) -> MTLFunction? {
        device.makeDefaultLibrary()?.makeFunction(name: "bake_crust")
    }

    func middle() -> Int { Self.racks / 2 }
}
