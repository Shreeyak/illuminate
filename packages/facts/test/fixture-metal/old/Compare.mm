#import <Metal/Metal.h>
#include "kernels.h"

id<MTLFunction> oldKnead(id<MTLDevice> device) {
  id<MTLLibrary> library = [device newLibraryWithSource:@(OLD_SOURCE) options:nil error:nil];
  return [library newFunctionWithName:@"knead"];
}
