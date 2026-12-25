#import "Till.h"

static int total(int pence, int times) {
    return pence * times;
}

@interface Till () {
    NSMutableArray<NSNumber *> *_takings;
}
@property (nonatomic, readwrite) TillState state;
- (void)record:(int)pence;
@end

@implementation Till

+ (instancetype)tillWithFloat:(int)pence {
    Till *till = [[self alloc] init];
    [till record:pence];
    return till;
}

- (void)ring:(int)pence {
    [self ring:pence times:1];
}

- (void)ring:(int)pence times:(int)times {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self record:total(pence, times)];
        [self.delegate tillDidRing:pence];
    });
    if (self.isLoud) self.loud = NO;
}

- (void)record:(int)pence {
    [_takings addObject:@(pence)];
}

- (BOOL)isLoud {
    return _takings.count > 3;
}

- (BOOL)close:(NSError **)error {
    @try {
        NSDictionary *day = @{ @"takings": _takings, @"state": self.state == TillStateOpen ? @"open" : @"closed", };
        return [NSJSONSerialization isValidJSONObject:day];
    } @catch (NSException *problem) {
        return NO;
    }
}

@end
