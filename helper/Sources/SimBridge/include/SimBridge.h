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
@property (nonatomic) BOOL selected;                 // AXSelected: a chosen option, tab or segment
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
/// Which input path the last input used: "dtuhidd" or "legacy Indigo (...)".
@property (nonatomic, readonly, copy) NSString *inputTransport;

/// Loads the private frameworks once. Fails when Xcode or a framework is missing.
+ (BOOL)loadFrameworks:(NSError **)error;
/// Booted simulators as [{udid, name, runtime}].
+ (NSArray<NSDictionary<NSString *, NSString *> *> *)bootedDevices:(NSError **)error;
+ (nullable instancetype)simulatorWithUDID:(NSString *)udid error:(NSError **)error;

/// Reads the frontmost app's accessibility tree, flattened depth first.
- (nullable NSArray<SBElement *> *)snapshot:(NSError **)error;
/// A tap at a point in device points: touch down, then up.
- (BOOL)tapAtPoint:(CGPoint)point error:(NSError **)error;
/// A drag from one point to another over `duration` seconds, holding still at
/// the end for `hold` seconds before lifting (0 lets a scroll view fling).
- (BOOL)swipeFrom:(CGPoint)from
               to:(CGPoint)to
         duration:(NSTimeInterval)duration
             hold:(NSTimeInterval)hold
            error:(NSError **)error;
/// One key down or up, by USB HID usage (page 7: 0x04 is A, 0x28 Return).
- (BOOL)key:(uint32_t)usage down:(BOOL)down error:(NSError **)error;
/// A key press with modifier usages held around it (0xE1 shift, 0xE3 command).
- (BOOL)pressKey:(uint32_t)usage modifiers:(NSArray<NSNumber *> *)modifiers error:(NSError **)error;
/// A hardware button press: home, lock, side, siri, volumeup or volumedown.
- (BOOL)pressButton:(NSString *)name error:(NSError **)error;
/// Launches an app; answers its pid, or 0 on failure.
- (pid_t)launchApp:(NSString *)bundleID error:(NSError **)error;
/// The pid of the app accessibility reports as frontmost; 0 when none answers.
- (pid_t)frontmostPid;
- (BOOL)terminateApp:(NSString *)bundleID error:(NSError **)error;
- (BOOL)openURL:(NSString *)url error:(NSError **)error;
/// The framebuffer IOSurface's seed: it changes whenever the simulator draws a
/// new frame. 0 when the framebuffer cannot be reached.
- (uint32_t)screenSeed;
/// Loads accessibility in the simulator through an XCTest automation session:
/// the fix for a simulator that has stopped answering accessibility requests.
- (BOOL)loadAccessibility:(NSError **)error;
/// Sets a text element's value through accessibility (AXValue), for text a
/// US keyboard layout cannot type.
- (BOOL)setText:(NSString *)text ofElement:(SBElement *)element error:(NSError **)error;
/// An accessibility press (AXPress) on an element of a snapshot.
- (BOOL)pressElement:(SBElement *)element error:(NSError **)error;
@end

NS_ASSUME_NONNULL_END
