#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

/// One accessibility element of the frontmost app, as read in one snapshot.
@interface SBElement : NSObject
@property (nonatomic, copy) NSString *role;          // AXButton, AXStaticText, ...
@property (nonatomic, copy, nullable) NSString *subrole;
@property (nonatomic, copy, nullable) NSString *label;
@property (nonatomic, copy, nullable) NSString *value;
@property (nonatomic, copy, nullable) NSString *identifier;
@property (nonatomic) CGRect frame;                  // device points, top-left origin
@property (nonatomic) BOOL enabled;
@property (nonatomic) NSInteger depth;               // 0 for the application
/// The AXPMacPlatformElement it was read from, for an accessibility press.
@property (nonatomic, strong, nullable) id platformElement;
@end

/// A booted simulator, with its accessibility and HID connections kept open.
@interface SBSimulator : NSObject
@property (nonatomic, readonly, copy) NSString *udid;
@property (nonatomic, readonly, copy) NSString *name;
/// The main screen in points (portrait).
@property (nonatomic, readonly) CGSize screenSize;

/// Loads the private frameworks once. Fails when Xcode or a framework is missing.
+ (BOOL)loadFrameworks:(NSError **)error;
/// Booted simulators as [{udid, name, runtime}].
+ (NSArray<NSDictionary<NSString *, NSString *> *> *)bootedDevices:(NSError **)error;
+ (nullable instancetype)simulatorWithUDID:(NSString *)udid error:(NSError **)error;

/// Reads the frontmost app's accessibility tree, flattened depth first.
- (nullable NSArray<SBElement *> *)snapshot:(NSError **)error;
/// A tap at a point in device points: touch down, then up.
- (BOOL)tapAtPoint:(CGPoint)point error:(NSError **)error;
/// The framebuffer IOSurface's seed: it changes whenever the simulator draws a
/// new frame. 0 when the framebuffer cannot be reached.
- (uint32_t)screenSeed;
/// An accessibility press (AXPress) on an element of a snapshot.
- (BOOL)pressElement:(SBElement *)element error:(NSError **)error;
@end

NS_ASSUME_NONNULL_END
