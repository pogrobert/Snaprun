// The private-API bridge. Everything here is reached through dlopen and the
// ObjC runtime, so a missing class or symbol is an error, not a crash at load.
//
// Accessibility: AXPTranslator (AccessibilityPlatformTranslation) turns the
// simulator's iOS accessibility tree into macOS NSAccessibility elements. It
// asks its bridge-token delegate for a callback per token; ours forwards each
// request to the SimDevice over XPC (sendAccessibilityRequestAsync:...). This is
// the approach idb's FBSimulatorAccessibilityCommands uses.
//
// Touch: SimulatorKit's IndigoHIDMessageForMouseNSEvent builds a digitizer
// message for a point, and SimDeviceLegacyHIDClient sends it. Its signature,
// read from the Xcode 27.2 disassembly:
//   IndigoMessage *IndigoHIDMessageForMouseNSEvent(CGPoint *point, CGPoint *point2,
//       uint32_t target, NSEventType type, CGSize screenSize, uint64_t edge)
// It divides the point by the size itself, so both are in points.

#import "SimBridge.h"
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <dlfcn.h>

static NSString *const SBErrorDomain = @"Snaprun";

static NSError *SBError(NSString *message) {
  return [NSError errorWithDomain:SBErrorDomain code:1 userInfo:@{NSLocalizedDescriptionKey : message}];
}

// The digitizer (touch screen) target and the mouse event types it takes.
static const uint32_t SBTouchTarget = 0x32;
static const uint64_t SBMouseDown = 1; // NSEventTypeLeftMouseDown
static const uint64_t SBMouseUp = 2;   // NSEventTypeLeftMouseUp

typedef void *(*SBMouseMessageFn)(CGPoint *, CGPoint *, uint32_t, uint64_t, CGSize, uint64_t);
static SBMouseMessageFn SBMouseMessage;
static NSString *SBDeveloperDir;

// MARK: - Translator delegate

// One delegate for the shared translator, mapping each simulator's token to
// its SimDevice.
@interface SBTranslationDispatcher : NSObject
@property (nonatomic, strong) NSMutableDictionary<NSString *, id> *devices;
@end

@implementation SBTranslationDispatcher

- (instancetype)init {
  if ((self = [super init])) _devices = [NSMutableDictionary dictionary];
  return self;
}

- (id)accessibilityTranslationDelegateBridgeCallbackWithToken:(NSString *)token {
  id device;
  @synchronized(self) {
    device = self.devices[token];
  }
  return ^id(id request) {
    if (device == nil) return nil;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block id response = nil;
    ((void (*)(id, SEL, id, dispatch_queue_t, void (^)(id)))objc_msgSend)(
        device, NSSelectorFromString(@"sendAccessibilityRequestAsync:completionQueue:completionHandler:"), request,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(id r) {
          response = r;
          dispatch_semaphore_signal(done);
        });
    uint64_t t0 = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
    double ms = (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - t0) / 1e6;
    if (getenv("SNAPRUN_TRACE") && ms > 50)
      fprintf(stderr, "slow AX request %.0f ms: type %lu\n", ms, (unsigned long)[[request valueForKey:@"requestType"] unsignedLongValue]);
    return response;
  };
}

- (CGRect)accessibilityTranslationConvertPlatformFrameToSystem:(CGRect)rect withToken:(NSString *)token {
  return rect;
}

- (id)accessibilityTranslationRootParentWithToken:(NSString *)token {
  return nil;
}

@end

static SBTranslationDispatcher *SBDispatcher;
static id SBTranslator;

// MARK: - Element

@implementation SBElement
@end

// MARK: - Simulator

@interface SBSimulator ()
@property (nonatomic, strong) id device;
@property (nonatomic, strong, nullable) id hidClient;
@property (nonatomic, copy) NSString *token;
@property (nonatomic, strong, nullable) id framebuffer; // IOSurfaceRef, bridged
@end

@implementation SBSimulator

+ (BOOL)loadFrameworks:(NSError **)error {
  static BOOL loaded = NO;
  static NSString *failure = nil;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSString *dev = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
    if (dev.length == 0) {
      NSTask *task = [NSTask new];
      task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
      task.arguments = @[ @"-p" ];
      NSPipe *pipe = [NSPipe pipe];
      task.standardOutput = pipe;
      task.standardError = [NSFileHandle fileHandleWithNullDevice];
      if ([task launchAndReturnError:nil]) {
        [task waitUntilExit];
        NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
        dev = [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]
            stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
      }
    }
    if (dev.length == 0) dev = @"/Applications/Xcode.app/Contents/Developer";
    SBDeveloperDir = dev;

    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
      failure = [NSString stringWithFormat:@"CoreSimulator not found: %s", dlerror()];
      return;
    }
    if (!dlopen("/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/"
                "AccessibilityPlatformTranslation",
                RTLD_NOW)) {
      failure = [NSString stringWithFormat:@"AccessibilityPlatformTranslation not found: %s", dlerror()];
      return;
    }
    // Xcode 27 moved SimulatorKit to SharedFrameworks; earlier ones kept it in
    // Library/PrivateFrameworks.
    NSArray *kits = @[
      [dev stringByAppendingPathComponent:@"../SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
      [dev stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"],
    ];
    void *kit = NULL;
    for (NSString *path in kits) {
      if ((kit = dlopen(path.fileSystemRepresentation, RTLD_NOW))) break;
    }
    if (!kit) {
      failure = [NSString stringWithFormat:@"SimulatorKit not found under %@", dev];
      return;
    }
    SBMouseMessage = (SBMouseMessageFn)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
    if (!SBMouseMessage) {
      failure = @"SimulatorKit has no IndigoHIDMessageForMouseNSEvent";
      return;
    }

    Class translatorClass = NSClassFromString(@"AXPTranslator");
    if (!translatorClass) {
      failure = @"AXPTranslator class not found";
      return;
    }
    SBDispatcher = [SBTranslationDispatcher new];
    SBTranslator = ((id (*)(id, SEL))objc_msgSend)(translatorClass, NSSelectorFromString(@"sharedInstance"));
    [SBTranslator setValue:SBDispatcher forKey:@"bridgeTokenDelegate"];
    [SBTranslator setValue:@YES forKey:@"supportsDelegateTokens"];
    loaded = YES;
  });
  if (!loaded && error) *error = SBError(failure ?: @"private frameworks did not load");
  return loaded;
}

+ (id)deviceSet:(NSError **)error {
  if (![self loadFrameworks:error]) return nil;
  Class contextClass = NSClassFromString(@"SimServiceContext");
  id context = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(
      contextClass, NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), SBDeveloperDir, error);
  if (!context) return nil;
  return ((id (*)(id, SEL, NSError **))objc_msgSend)(context, NSSelectorFromString(@"defaultDeviceSetWithError:"),
                                                      error);
}

+ (NSArray<NSDictionary<NSString *, NSString *> *> *)bootedDevices:(NSError **)error {
  id set = [self deviceSet:error];
  if (!set) return @[];
  NSMutableArray *out = [NSMutableArray array];
  NSDictionary *byUDID = [set valueForKey:@"devicesByUDID"];
  for (id device in byUDID.allValues) {
    if ([[device valueForKey:@"stateString"] isEqualToString:@"Booted"]) {
      [out addObject:@{
        @"udid" : [[device valueForKey:@"UDID"] UUIDString],
        @"name" : [device valueForKey:@"name"] ?: @"",
        @"runtime" : [[device valueForKey:@"runtime"] valueForKey:@"name"] ?: @"",
      }];
    }
  }
  return out;
}

+ (instancetype)simulatorWithUDID:(NSString *)udid error:(NSError **)error {
  id set = [self deviceSet:error];
  if (!set) return nil;
  NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udid];
  id device = uuid ? [set valueForKey:@"devicesByUDID"][uuid] : nil;
  if (!device) {
    if (error) *error = SBError([NSString stringWithFormat:@"No simulator with UDID %@", udid]);
    return nil;
  }
  if (![[device valueForKey:@"stateString"] isEqualToString:@"Booted"]) {
    if (error) *error = SBError([NSString stringWithFormat:@"Simulator %@ is not booted", udid]);
    return nil;
  }
  SBSimulator *sim = [SBSimulator new];
  sim->_udid = [udid uppercaseString];
  sim->_name = [device valueForKey:@"name"] ?: @"";
  sim.device = device;
  sim.token = [NSUUID UUID].UUIDString;
  id type = [device valueForKey:@"deviceType"];
  CGSize pixels = [[type valueForKey:@"mainScreenSize"] sizeValue];
  float scale = [[type valueForKey:@"mainScreenScale"] floatValue];
  sim->_screenSize = scale > 0 ? CGSizeMake(pixels.width / scale, pixels.height / scale) : pixels;
  @synchronized(SBDispatcher) {
    SBDispatcher.devices[sim.token] = device;
  }
  return sim;
}

- (void)dealloc {
  @synchronized(SBDispatcher) {
    [SBDispatcher.devices removeObjectForKey:_token];
  }
}

// MARK: Accessibility

static NSString *SBString(id value) {
  if (value == nil || value == NSNull.null) return nil;
  if ([value isKindOfClass:NSString.class]) return [value length] ? value : nil;
  if ([value isKindOfClass:NSAttributedString.class]) return [value string].length ? [value string] : nil;
  if ([value isKindOfClass:NSNumber.class]) return [value stringValue];
  return [value description];
}

static NSArray *SBAttributes;

- (void)walk:(id)element depth:(NSInteger)depth into:(NSMutableArray<SBElement *> *)out {
  if (out.count >= 3000 || depth > 64) return;
  [element setValue:self.token forKeyPath:@"translation.bridgeDelegateToken"];
  NSDictionary *attrs = ((id (*)(id, SEL, id))objc_msgSend)(
      element, NSSelectorFromString(@"accessibilityMultipleAttributes:"), SBAttributes);
  SBElement *e = [SBElement new];
  e.role = SBString(attrs[@"AXRole"]) ?: @"AXUnknown";
  e.subrole = SBString(attrs[@"AXSubrole"]);
  e.label = SBString(attrs[@"AXDescription"]) ?: SBString(attrs[@"AXTitle"]);
  e.value = SBString(attrs[@"AXValue"]);
  e.identifier = SBString(attrs[@"AXIdentifier"]);
  id frame = attrs[@"AXFrame"];
  e.frame = [frame isKindOfClass:NSValue.class] ? [frame rectValue] : CGRectZero;
  id enabled = attrs[@"AXEnabled"];
  e.enabled = enabled ? [enabled boolValue] : YES;
  e.depth = depth;
  e.platformElement = element;
  [out addObject:e];
  for (id child in [element accessibilityChildren]) [self walk:child depth:depth + 1 into:out];
}

- (NSArray<SBElement *> *)snapshot:(NSError **)error {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    SBAttributes = @[
      @"AXRole", @"AXSubrole", @"AXDescription", @"AXTitle", @"AXValue", @"AXIdentifier", @"AXFrame", @"AXEnabled"
    ];
  });
  id app = ((id (*)(id, SEL, unsigned, id))objc_msgSend)(
      SBTranslator, NSSelectorFromString(@"frontmostApplicationWithDisplayId:bridgeDelegateToken:"), 0, self.token);
  if (!app) {
    if (error) *error = SBError(@"No frontmost app answered (the simulator may still be booting)");
    return nil;
  }
  [app setValue:self.token forKey:@"bridgeDelegateToken"];
  id root = ((id (*)(id, SEL, id))objc_msgSend)(SBTranslator, NSSelectorFromString(@"macPlatformElementFromTranslation:"),
                                                app);
  if (!root) {
    if (error) *error = SBError(@"The translator gave no element for the frontmost app");
    return nil;
  }
  NSMutableArray *out = [NSMutableArray array];
  [self walk:root depth:0 into:out];
  return out;
}

- (BOOL)pressElement:(SBElement *)element error:(NSError **)error {
  id platform = element.platformElement;
  if (!platform) {
    if (error) *error = SBError(@"The element has no platform element to press");
    return NO;
  }
  [platform setValue:self.token forKeyPath:@"translation.bridgeDelegateToken"];
  BOOL ok = [platform accessibilityPerformPress];
  if (!ok && error) *error = SBError(@"The app refused the accessibility press");
  return ok;
}

// MARK: Framebuffer

// device.io.ioPorts holds remote proxies; a port whose descriptor answers
// framebufferSurface is the screen. Reading the surface's seed is local.
- (id)framebufferSurface {
  if (self.framebuffer) return self.framebuffer;
  id io = [self.device valueForKey:@"io"];
  NSArray *ports = ((id (*)(id, SEL))objc_msgSend)(io, NSSelectorFromString(@"ioPorts"));
  SEL descriptorSel = NSSelectorFromString(@"descriptor");
  SEL surfaceSel = NSSelectorFromString(@"framebufferSurface");
  for (id port in ports) {
    if (![port respondsToSelector:descriptorSel]) continue;
    id descriptor = ((id (*)(id, SEL))objc_msgSend)(port, descriptorSel);
    if (![descriptor respondsToSelector:surfaceSel]) continue;
    id surface = ((id (*)(id, SEL))objc_msgSend)(descriptor, surfaceSel);
    if (surface) {
      self.framebuffer = surface;
      return surface;
    }
  }
  return nil;
}

- (uint32_t)screenSeed {
  @try {
    id surface = [self framebufferSurface];
    return surface ? IOSurfaceGetSeed((__bridge IOSurfaceRef)surface) : 0;
  } @catch (NSException *e) {
    self.framebuffer = nil;
    return 0;
  }
}

// MARK: Touch

- (id)hid:(NSError **)error {
  if (self.hidClient) return self.hidClient;
  Class cls = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient")
                  ?: NSClassFromString(@"SimDeviceLegacyHIDClient");
  if (!cls) {
    if (error) *error = SBError(@"SimDeviceLegacyHIDClient class not found");
    return nil;
  }
  self.hidClient = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(
      [cls alloc], NSSelectorFromString(@"initWithDevice:error:"), self.device, error);
  return self.hidClient;
}

- (BOOL)send:(uint64_t)type at:(CGPoint)point error:(NSError **)error {
  id hid = [self hid:error];
  if (!hid) return NO;
  void *message = SBMouseMessage(&point, NULL, SBTouchTarget, type, self.screenSize, 0);
  if (!message) {
    if (error) *error = SBError(@"SimulatorKit built no touch message");
    return NO;
  }
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block NSError *sendError = nil;
  ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void (^)(NSError *)))objc_msgSend)(
      hid, NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:"), message, YES,
      dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(NSError *e) {
        sendError = e;
        dispatch_semaphore_signal(done);
      });
  if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC))) != 0) {
    if (error) *error = SBError(@"The simulator did not take the touch within 2 s");
    return NO;
  }
  if (sendError) {
    self.hidClient = nil; // reconnect next time
    if (error) *error = sendError;
    return NO;
  }
  return YES;
}

- (BOOL)tapAtPoint:(CGPoint)point error:(NSError **)error {
  if (point.x < 0 || point.y < 0 || point.x > self.screenSize.width || point.y > self.screenSize.height) {
    if (error)
      *error = SBError([NSString stringWithFormat:@"(%.0f, %.0f) is off the %.0fx%.0f screen", point.x, point.y,
                                                  self.screenSize.width, self.screenSize.height]);
    return NO;
  }
  return [self send:SBMouseDown at:point error:error] && [self send:SBMouseUp at:point error:error];
}

@end
