#import <UIKit/UIKit.h>
#import "Till.h"

@interface Shop : NSObject <TillDelegate>
- (void)open;
- (void)sell:(NSString *)name grams:(int)grams;
@end

@interface UIButton (Bakery)
- (void)bakery_flash;
@end
