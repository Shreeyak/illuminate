// Calls between Swift and Objective-C or C in one app. The compiler renames as it goes from one to the other, and the
// code alone doesn't say how, so what these find is always a `maybe`.
import { beforeAll, describe, expect, it } from 'vitest';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';
import { isSelector, namesAcross, swiftNames } from '../src/facts/swift-objc';

beforeAll(async () => { await initTreeSitter(); });

const APP: Record<string, string> = {
  'Till.h': `#import <Foundation/Foundation.h>
@class Loaf;
@protocol TillDelegate <NSObject>
- (void)till:(Till *)till didRing:(int)pence;
@end
@interface Till : NSObject
@property (weak) id<TillDelegate> delegate;
@property (class, readonly) Till *front;
- (void)addKeeper:(id<Keeper>)keeper;
+ (instancetype)tillWithFloat:(int)pence;
- (instancetype)initWithName:(NSString *)name;
- (void)ring:(int)pence times:(int)times;
- (void)sellLoaf:(Loaf *)loaf;
- (BOOL)closeAndReturnError:(NSError **)error;
- (void)countWithCompletion:(void (^)(int))completion;
@end
@interface UIImageView (Bakery)
- (void)bakery_setImageWithURL:(NSURL *)url;
@end
int weigh(int grams);
int BakeryTotal(void);
`,
  'Till.m': `#import "Till.h"
#import "Bakery-Swift.h"
@implementation Till
+ (instancetype)tillWithFloat:(int)pence { return [[Till alloc] init]; }
- (instancetype)initWithName:(NSString *)name { return self; }
- (void)ring:(int)pence times:(int)times { [self.delegate till:self didRing:pence]; [self hidden:pence]; }
- (void)sellLoaf:(Loaf *)loaf {}
- (void)addKeeper:(id<Keeper>)keeper {}
+ (Till *)front { return nil; }
- (void)hidden:(int)pence {}
- (BOOL)closeAndReturnError:(NSError **)error { return YES; }
- (void)countWithCompletion:(void (^)(int))completion {}
- (void)bakeAll:(id)anything {
    Oven *oven = [[Oven alloc] initWithRacks:3];
    [oven bakeWithLoaf:nil slowly:YES];
    [anything preheat];
}
- (void)elsewhere { NSString *name = @"rye"; [name preheat]; }
@end
int weigh(int grams) { return grams; }
int BakeryTotal(void) { return 0; }
`,
  'Oven.swift': `import Foundation
@objc class Oven: NSObject {
  @objc init(racks: Int) {}
  @objc func bake(loaf: Loaf?, slowly: Bool) {}
  @objc func preheat() {}
}
struct Toaster { func preheat() {} }
`,
  'Counter.swift': `import UIKit
class Counter: UIViewController, TillDelegate {
  let till = Till(name: "front")
  func till(_ till: Till, didRing pence: Int32) {}
  func open(loaf: Loaf, view: UIImageView) async throws {
    let other = Till(float: 3)
    till.ring(5, times: 2)
    till.sell(loaf)
    try till.close()
    till.count { print($0) }
    view.bakery_setImage(with: loaf.url)
    till.hidden(3)
    till.ring(5)
    weigh(3)
    weigh(3, 4)
  }
}
class LoudTill: Till { func shout() { ring(1, times: 1) } }
func close(keeper: Keeper) { Till.front.add(keeper); print(BakeryTotal()) }
`,
};
const maybeFrom = (path: string, from: string) => {
  const { facts } = extractTreeSitter(path, APP[path]!, { files: () => Object.keys(APP), read: (p) => APP[p] ?? null });
  return (facts.maybe ?? []).filter((c) => c.from === `${path}#${from}`).map((c) => c.to);
};

describe('calls between Swift and Objective-C or C', () => {
  it('finds what Swift could reach in Objective-C and C, by the names Swift gives it', () => {
    expect(maybeFrom('Counter.swift', 'Counter.open')).toEqual([
      'Till.m#Till', 'Till.m#Till.tillWithFloat:', 'Till.m#Till.ring:times:', 'Till.m#Till.sellLoaf:', 'Till.m#Till.closeAndReturnError:',
      'Till.m#Till.countWithCompletion:', 'Till.h#UIImageView.bakery_setImageWithURL:', 'Till.m#weigh',
    ]);
    expect(maybeFrom('Counter.swift', 'LoudTill.shout')).toEqual(['Till.m#Till.ring:times:']);
    expect(maybeFrom('Counter.swift', 'close').sort()).toEqual(['Till.m#BakeryTotal', 'Till.m#Till.addKeeper:', 'Till.m#Till.front']);
  });

  it('finds what Objective-C could reach in Swift: a class written there, and a delegate', () => {
    expect(maybeFrom('Till.m', 'Till.bakeAll:')).toEqual(['Oven.swift#Oven.init', 'Oven.swift#Oven', 'Oven.swift#Oven.bake', 'Oven.swift#Oven.preheat']);
    expect(maybeFrom('Till.m', 'Till.ring:times:')).toEqual(['Counter.swift#Counter.till(_:didRing:)']);
    expect(maybeFrom('Till.m', 'Till.elsewhere')).toEqual([]);
  });

  it('doesn\'t settle on the one Objective-C class that follows a protocol when a Swift one does too', () => {
    const files: Record<string, string> = {
      'Till.m': '@protocol TillDelegate\n- (void)tillDidRing;\n@end\n@interface Till : NSObject\n@property (weak) id<TillDelegate> delegate;\n@end\n@implementation Till\n- (void)ring { [self.delegate tillDidRing]; }\n@end\n',
      'Shop.m': '@interface Shop : NSObject <TillDelegate>\n@end\n@implementation Shop\n- (void)tillDidRing {}\n@end\n',
    };
    const found = () => {
      const { facts } = extractTreeSitter('Till.m', files['Till.m']!, { files: () => Object.keys(files), read: (p) => files[p] ?? null });
      return [facts.calls.map((c) => `${c.to} ${c.confidence}`), (facts.maybe ?? []).map((c) => c.to)];
    };
    expect(found()).toEqual([['Till.m#TillDelegate.tillDidRing syntactic', 'Shop.m#Shop.tillDidRing dispatch'], []]);
    files['Cafe.swift'] = 'class Cafe: NSObject, TillDelegate {\n  func tillDidRing() {}\n}\n';
    expect(found()).toEqual([['Till.m#TillDelegate.tillDidRing syntactic'], ['Shop.m#Shop.tillDidRing', 'Cafe.swift#Cafe.tillDidRing']]);
  });
});

describe('a selector and its name in Swift', () => {
  const fits = (name: string, types: (string | null)[], swift: string, labels: (string | null)[], trailing: null[] = []) => isSelector({ name, types }, swift, { labels, trailing });
  it('match when the words left out repeat the type', () => {
    expect(fits('sellLoaf:', ['Loaf'], 'sell', [null])).toBe(true);
    expect(fits('sellLoaf:', ['Cake'], 'sell', [null])).toBe(false);
    expect(fits('seller:', ['Loaf'], 'sell', [null])).toBe(false);
    expect(fits('moveToShelf:atIndex:', ['Shelf', 'NSInteger'], 'move', ['to', 'at'])).toBe(true);
    expect(fits('moveToShelf:atIndex:', ['Shelf', 'NSInteger'], 'move', ['to', 'from'])).toBe(false);
    expect(fits('initWithURL:', ['NSURL'], 'init', ['url'])).toBe(true);
    expect(fits('load:completion:', ['Loaf', null], 'load', [null], [null])).toBe(true);
    expect(fits('load:completion:', ['Loaf', null], 'load', [null])).toBe(true); // `await load(loaf)`
    expect(fits('load:times:', ['Loaf', 'int'], 'load', [null])).toBe(false);
    expect(swiftNames('bakeWithLoaf:slowly:')).toEqual(['bake', 'bakeWith', 'bakeWithLoaf']);
  });
  it('are recognised in a cited line', () => {
    expect(['sell', 'Shop', 'sells'].map((w) => namesAcross(w, 'Shop.m#Shop.sellLoaf:'))).toEqual([true, false, false]);
    expect(['Till', 'till'].map((w) => namesAcross(w, 'Till.m#Till.initWithName:'))).toEqual([true, false]);
    expect(namesAcross('bakeWithLoaf', 'Oven.swift#Oven.bake(loaf:)')).toBe(true);
  });
});
