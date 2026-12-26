#import <Metal/Metal.h>
#include "dough_kernels.h"

// Folds a napkin. The shader has a `fold` too, which nothing here can call.
static float fold(float a, float b) { return a + b; }

class Dough {
 public:
  explicit Dough(id<MTLDevice> device) : device_(device) {
    id<MTLLibrary> library = [device newLibraryWithSource:@(DOUGH_SOURCE) options:nil error:nil];
    knead_ = Pipeline(library, "knead");
    rise_ = Pipeline(library, "rise");
  }

  void Knead(id<MTLCommandBuffer> commands, id<MTLBuffer> flour, id<MTLBuffer> dough) {
    id<MTLComputeCommandEncoder> encoder = [commands computeCommandEncoder];
    [encoder setComputePipelineState:knead_];
    [encoder setBuffer:flour offset:0 atIndex:0];
    [encoder setBuffer:dough offset:0 atIndex:1];
    [encoder dispatchThreads:MTLSizeMake(64, 1, 1) threadsPerThreadgroup:MTLSizeMake(8, 1, 1)];
    napkin_ = fold(1, 2);
    [encoder endEncoding];
  }

 private:
  id<MTLComputePipelineState> Pipeline(id<MTLLibrary> library, const char *name) {
    id<MTLFunction> function = [library newFunctionWithName:@(name)];
    return [device_ newComputePipelineStateWithFunction:function error:nil];
  }

  id<MTLDevice> device_;
  id<MTLComputePipelineState> knead_;
  id<MTLComputePipelineState> rise_;
  float napkin_ = 0;
};
