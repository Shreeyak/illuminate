#import "Shop.h"
#include "oven.h"

class Queue {
 public:
  void Add(int grams) { waiting_.push_back(weigh(grams)); }
  std::vector<int> waiting_;
};

@interface Shop ()
@property (nonatomic, strong) Till *till;
@property (nonatomic, strong) UIButton *button;
@end

@implementation Shop {
    std::unique_ptr<bakery::Oven> _oven;
    Queue _queue;
}

- (void)open {
    _oven = bakery::Oven::Make();
    self.till = [Till tillWithFloat:500];
    self.till.delegate = self;
    [self.button addTarget:self action:@selector(tapped) forControlEvents:UIControlEventTouchUpInside];
}

- (void)sell:(NSString *)name grams:(int)grams {
    bakery::Loaf loaf{std::string([name UTF8String]), grams};
    std::vector<bakery::Loaf> loaves = {loaf};
    if (bakery::BakeAll(*_oven, loaves)) {
        [self.till ring:grams * 2];
    }
    for (const auto& each : loaves) {
        _oven->Bake(each);
        _queue.Add(each.grams);
    }
}

- (void)tapped {
    [self.button bakery_flash];
    [self sell:@"rye" grams:800];
}

- (void)tillDidRing:(int)pence {
    NSLog(@"%d", pence);
}

@end

@implementation UIButton (Bakery)
- (void)bakery_flash {
    self.alpha = 0.5;
}
@end
