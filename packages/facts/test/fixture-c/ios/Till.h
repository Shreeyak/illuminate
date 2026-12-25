#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@class Shop;

typedef NS_ENUM(NSInteger, TillState) {
    TillStateOpen,
    TillStateClosed,
};

@protocol TillDelegate <NSObject>
- (void)tillDidRing:(int)pence;
@optional
- (void)tillDidClose;
@end

NS_SWIFT_NAME(CashTill)
@interface Till : NSObject

@property (nonatomic, weak, nullable) id<TillDelegate> delegate;
@property (nonatomic, readonly) TillState state;
@property (nonatomic, getter=isLoud) BOOL loud;

+ (instancetype)tillWithFloat:(int)pence NS_SWIFT_NAME(init(float:));
- (void)ring:(int)pence;
- (void)ring:(int)pence times:(int)times;
- (BOOL)close:(NSError **)error;

@end

NS_ASSUME_NONNULL_END
