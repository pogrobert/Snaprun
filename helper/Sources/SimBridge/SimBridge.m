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
#import <xpc/xpc.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <dlfcn.h>

static NSString *const SBErrorDomain = @"Snaprun";

static NSError *SBError(NSString *message) {
  return [NSError errorWithDomain:SBErrorDomain code:1 userInfo:@{NSLocalizedDescriptionKey : message}];
}

// The digitizer (touch screen) target and the mouse event types it takes.
// The touch digitizer. (0x33 is the hardware-button target; touches sent
// there are ignored.)
static const uint32_t SBTouchTarget = 0x32;
static const uint64_t SBMouseDown = 1; // NSEventTypeLeftMouseDown
static const uint64_t SBMouseUp = 2;   // NSEventTypeLeftMouseUp

static const uint64_t SBMouseDragged = 6; // NSEventTypeLeftMouseDragged

typedef void *(*SBMouseMessageFn)(CGPoint *, CGPoint *, uint32_t, uint64_t, CGSize, uint64_t);
// IndigoHIDMessageForKeyboardArbitrary(hidUsage, 1 down / 2 up)
typedef void *(*SBKeyboardMessageFn)(uint32_t, uint32_t);
// IndigoHIDMessageForButton(source, 1 down / 2 up, target)
typedef void *(*SBButtonMessageFn)(uint32_t, uint32_t, uint32_t);
static SBMouseMessageFn SBMouseMessage;
static SBKeyboardMessageFn SBKeyboardMessage;
static SBButtonMessageFn SBButtonMessage;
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
@property (nonatomic, strong, nullable) xpc_connection_t dtuConnection;
@property (nonatomic, strong, nullable) NSDate *dtuFailedAt;
@property (nonatomic, readwrite, copy) NSString *inputTransport;
@property (nonatomic) NSInteger probedContainers;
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
    SBKeyboardMessage = (SBKeyboardMessageFn)dlsym(kit, "IndigoHIDMessageForKeyboardArbitrary");
    SBButtonMessage = (SBButtonMessageFn)dlsym(kit, "IndigoHIDMessageForButton");
    if (!SBMouseMessage || !SBKeyboardMessage || !SBButtonMessage) {
      failure = @"SimulatorKit lacks an IndigoHIDMessageFor... function (mouse, keyboard or button)";
      return;
    }

    // XCTest's automation framework, used only to recover a simulator whose
    // accessibility does not answer (see loadAccessibility:). Optional.
    dlopen([dev stringByAppendingPathComponent:@"../SharedFrameworks/XCUIAutomation.framework/XCUIAutomation"]
               .fileSystemRepresentation,
           RTLD_NOW);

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
  e.selected = [attrs[@"AXSelected"] boolValue];
  e.depth = depth;
  e.platformElement = element;
  [out addObject:e];
  NSArray *children = [element accessibilityChildren];
  // Some containers answer no children although their contents are there to
  // hit-test: React Navigation's tab bar is an AXGroup "Tab Bar" with no
  // children whose tabs a hit test finds; Stamplyn's album header is a group
  // "#Yerevan" with no children over its close and save buttons. For a
  // labeled or identified group of some size
  // with no children, probe a grid of points across it (~2 ms a probe) and
  // walk what is found as its children. At most 3 such groups per read.
  if (children.count == 0 && [e.role isEqualToString:@"AXGroup"] && (e.label.length || e.identifier.length) &&
      e.frame.size.width >= 100 &&
      e.frame.size.height >= 30 && self.probedContainers < 3) {
    self.probedContainers += 1;
    children = [self probe:e.frame];
  }
  for (id child in children) [self walk:child depth:depth + 1 into:out];
}

- (NSArray *)probe:(CGRect)area {
  NSMutableArray *found = [NSMutableArray array];
  NSMutableSet<NSString *> *seen = [NSMutableSet set];
  NSArray<NSNumber *> *rows = area.size.height >= 120 ? @[ @0.25, @0.5, @0.75 ] : @[ @0.5 ];
  SEL hitSel = NSSelectorFromString(@"objectAtPoint:displayId:bridgeDelegateToken:");
  SEL elementSel = NSSelectorFromString(@"macPlatformElementFromTranslation:");
  for (NSNumber *row in rows) {
    CGFloat y = CGRectGetMinY(area) + area.size.height * row.doubleValue;
    for (CGFloat x = CGRectGetMinX(area) + 10; x < CGRectGetMaxX(area); x += 20) {
      id hit = ((id (*)(id, SEL, CGPoint, unsigned, id))objc_msgSend)(SBTranslator, hitSel, CGPointMake(x, y), 0, self.token);
      if (!hit) continue;
      [hit setValue:self.token forKey:@"bridgeDelegateToken"];
      id element = ((id (*)(id, SEL, id))objc_msgSend)(SBTranslator, elementSel, hit);
      if (!element) continue;
      [element setValue:self.token forKeyPath:@"translation.bridgeDelegateToken"];
      CGRect f = [element accessibilityFrame];
      if (CGRectEqualToRect(f, area) || CGRectContainsRect(f, area)) continue; // the container itself
      NSString *key = [NSString stringWithFormat:@"%@|%@", [element accessibilityLabel], NSStringFromRect(f)];
      if ([seen containsObject:key]) continue;
      [seen addObject:key];
      [found addObject:element];
    }
  }
  return found;
}

- (NSArray<SBElement *> *)snapshot:(NSError **)error {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    SBAttributes = @[
      @"AXRole", @"AXSubrole", @"AXDescription", @"AXTitle", @"AXValue", @"AXIdentifier", @"AXFrame", @"AXEnabled",
      @"AXSelected"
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
  self.probedContainers = 0;
  [self walk:root depth:0 into:out];
  return out;
}

// A simulator whose accessibility was read too early in its first boot can
// stop answering until it is rebooted (AXe warns of the same). Loading
// accessibility through a short-lived XCTest remote automation session, as
// AXe/FBSimulatorControl do, brings it back without a reboot. ~1.1 s.
- (BOOL)loadAccessibility:(NSError **)error {
  Class providerClass = NSClassFromString(@"XCUIDeviceRemoteDaemonConnectionProvider");
  Class sessionClass = NSClassFromString(@"XCUIDeviceRemoteAutomationSession");
  if (!providerClass || !sessionClass) {
    if (error) *error = SBError(@"XCUIAutomation is not available to load accessibility");
    return NO;
  }
  id provider = ((id (*)(id, SEL, id))objc_msgSend)(providerClass, NSSelectorFromString(@"connectionProviderForSimDevice:"),
                                                     self.device);
  if (!provider) {
    if (error) *error = SBError(@"No automation daemon connection for this simulator");
    return NO;
  }
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block id session = nil;
  __block NSError *failure = nil;
  ((void (*)(id, SEL, id, void (^)(id, NSError *)))objc_msgSend)(
      sessionClass, NSSelectorFromString(@"requestSessionWithDaemonConnectionProvider:completion:"), provider,
      ^(id s, NSError *e) {
        session = s;
        failure = e;
        dispatch_semaphore_signal(done);
      });
  if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC))) != 0 || !session) {
    if (error) *error = failure ?: SBError(@"Timed out opening an automation session");
    return NO;
  }
  // The reply's first argument is a BOOL (seen as 0 and 1), not an object;
  // its meaning is unclear (0 still loaded accessibility), so only the reply
  // itself is taken as done.
  ((void (*)(id, SEL, double, void (^)(BOOL)))objc_msgSend)(
      session, NSSelectorFromString(@"loadAccessibilityWithTimeout:reply:"), 10.0, ^(BOOL loaded) {
        dispatch_semaphore_signal(done);
      });
  BOOL timedOut = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC))) != 0;
  ((void (*)(id, SEL))objc_msgSend)(session, NSSelectorFromString(@"invalidate"));
  if (timedOut) {
    if (error) *error = SBError(@"Timed out loading accessibility");
    return NO;
  }
  return YES;
}

- (BOOL)setText:(NSString *)text ofElement:(SBElement *)element error:(NSError **)error {
  id platform = element.platformElement;
  if (!platform) {
    if (error) *error = SBError(@"The element has no platform element");
    return NO;
  }
  [platform setValue:self.token forKeyPath:@"translation.bridgeDelegateToken"];
  if (![platform accessibilityIsAttributeSettable:NSAccessibilityValueAttribute]) {
    if (error) *error = SBError(@"The element's value cannot be set through accessibility");
    return NO;
  }
  [platform accessibilitySetValue:text forAttribute:NSAccessibilityValueAttribute];
  return YES;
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
  SEL propertiesSel = NSSelectorFromString(@"screenProperties");
  SEL typeSel = NSSelectorFromString(@"screenType");
  // A device lists several screens (LCD, TVOut, Wireless, Resizable); the
  // device's own display is screen type 0. Fall back to the first surface.
  id fallback = nil;
  for (id port in ports) {
    if (![port respondsToSelector:descriptorSel]) continue;
    id descriptor = ((id (*)(id, SEL))objc_msgSend)(port, descriptorSel);
    if (![descriptor respondsToSelector:surfaceSel]) continue;
    id surface = ((id (*)(id, SEL))objc_msgSend)(descriptor, surfaceSel);
    if (!surface) continue;
    BOOL isMain = NO;
    if ([descriptor respondsToSelector:propertiesSel]) {
      id props = ((id (*)(id, SEL))objc_msgSend)(descriptor, propertiesSel);
      isMain = props && ((unsigned long (*)(id, SEL))objc_msgSend)(props, typeSel) == 0;
    }
    if (isMain) {
      self.framebuffer = surface;
      return surface;
    }
    fallback = fallback ?: surface;
  }
  self.framebuffer = fallback;
  return fallback;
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

// Sends one Indigo message (freed by SimulatorKit once sent).
- (BOOL)sendMessage:(void *)message error:(NSError **)error {
  if (!message) {
    if (error) *error = SBError(@"SimulatorKit built no HID message");
    return NO;
  }
  id hid = [self hid:error];
  if (!hid) {
    free(message);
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
    if (error) *error = SBError(@"The simulator did not take the HID event within 2 s");
    return NO;
  }
  if (sendError) {
    self.hidClient = nil; // reconnect next time
    if (error) *error = sendError;
    return NO;
  }
  return YES;
}

// MARK: dtuhidd transport (Xcode 27)
//
// In Xcode 27 a simulator's input also goes through `dtuhidd`, CoreDevice's
// HID daemon inside the guest. Once a CoreDevice HID client attaches (Device
// Hub, the Claude app's simulator panel, AXe), the guest sets
// com.apple.coredevice.dtuhidd.active and drops input from the legacy Indigo
// client, for the rest of the boot. Sending through dtuhidd ourselves works
// either way. Wire format and connection as in Meta's idb (MIT),
// FBSimulatorControl/HID/DTUHID*.swift: plain XPC dictionaries
// {messageType, isBarrier, featureIdentifier, payload} on a sim-to-host XPC
// connection to the digitizer service, looked up in the guest's bootstrap
// namespace.

static NSString *const SBDigitizerService = @"com.apple.coredevice.feature.remote.hid.digitizer";

typedef xpc_object_t (*SBEndpointFromPortFn)(mach_port_t, uint64_t, uint64_t);
typedef xpc_connection_t (*SBConnectionFromEndpointFn)(xpc_object_t);
typedef void (*SBEnableSim2HostFn)(xpc_connection_t);

static xpc_object_t SBDTUMessage(const char *type, xpc_object_t payload, BOOL barrier) {
  xpc_object_t m = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_string(m, "messageType", type);
  xpc_dictionary_set_bool(m, "isBarrier", barrier);
  xpc_dictionary_set_string(m, "featureIdentifier", SBDigitizerService.UTF8String);
  xpc_dictionary_set_value(m, "payload", payload);
  return m;
}

static xpc_object_t SBKeyPayload(uint64_t usage, uint64_t state) {
  xpc_object_t p = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_uint64(p, "usageCode", usage);
  xpc_dictionary_set_uint64(p, "state", state); // 1 down, 2 up (0 is rejected)
  return p;
}

// One attempt: connect and round-trip a barrier (a key-up of usage 0, which
// the guest never sees). A lookup yields a port even when the daemon cannot
// run, and sends to it fail silently, so only a reply proves a live peer.
- (xpc_connection_t)dtuConnectOnce:(NSString **)why {
  static SBEndpointFromPortFn endpointFromPort;
  static SBConnectionFromEndpointFn connectionFromEndpoint;
  static SBEnableSim2HostFn enableSim2Host;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    endpointFromPort = (SBEndpointFromPortFn)dlsym(RTLD_DEFAULT, "xpc_endpoint_create_mach_port_4sim");
    connectionFromEndpoint = (SBConnectionFromEndpointFn)dlsym(RTLD_DEFAULT, "xpc_connection_create_from_endpoint");
    enableSim2Host = (SBEnableSim2HostFn)dlsym(RTLD_DEFAULT, "xpc_connection_enable_sim2host_4sim");
  });
  if (!endpointFromPort || !connectionFromEndpoint || !enableSim2Host) {
    *why = @"the simulator XPC functions are missing";
    return nil;
  }
  SEL lookupSel = NSSelectorFromString(@"lookup:error:");
  if (![self.device respondsToSelector:lookupSel]) {
    *why = @"SimDevice has no lookup:error:";
    return nil;
  }
  NSError *error = nil;
  mach_port_t port = ((mach_port_t (*)(id, SEL, id, NSError **))objc_msgSend)(self.device, lookupSel,
                                                                              SBDigitizerService, &error);
  if (port == MACH_PORT_NULL) {
    *why = [NSString stringWithFormat:@"no %@ in the guest (%@)", SBDigitizerService,
                                      error.localizedDescription ?: @"lookup failed"];
    return nil;
  }
  xpc_object_t endpoint = endpointFromPort(port, 0, 0);
  xpc_connection_t connection = endpoint ? connectionFromEndpoint(endpoint) : nil;
  if (!connection) {
    *why = @"could not make an XPC connection from the service port";
    return nil;
  }
  enableSim2Host(connection);
  xpc_connection_set_target_queue(connection, dispatch_queue_create("snaprun.dtuhid", DISPATCH_QUEUE_SERIAL));
  xpc_connection_set_event_handler(connection, ^(xpc_object_t event) {
  });
  xpc_connection_resume(connection);

  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block BOOL answered = NO;
  xpc_connection_send_message_with_reply(connection, SBDTUMessage("IndigoKeyboardButtonEvent", SBKeyPayload(0, 2), YES),
                                         dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
                                         ^(xpc_object_t reply) {
                                           answered = xpc_get_type(reply) != XPC_TYPE_ERROR;
                                           dispatch_semaphore_signal(done);
                                         });
  if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC))) != 0 || !answered) {
    xpc_connection_cancel(connection);
    *why = @"dtuhidd did not answer";
    return nil;
  }
  usleep(200000); // device open in the guest after the peer activates
  return connection;
}

// The dtuhidd connection, or nil to use the legacy client. A failed connect
// is retried at most every 10 s (dtuhidd can abort early in a boot, and
// launchd throttles its respawn).
- (xpc_connection_t)dtu {
  if (self.dtuConnection) return self.dtuConnection;
  if (getenv("SNAPRUN_LEGACY_HID")) return nil;
  NSDate *now = [NSDate date];
  if (self.dtuFailedAt && [now timeIntervalSinceDate:self.dtuFailedAt] < 10) return nil;
  NSString *why = nil;
  xpc_connection_t c = [self dtuConnectOnce:&why];
  if (c) {
    self.dtuConnection = c;
    self.dtuFailedAt = nil;
    self.inputTransport = @"dtuhidd";
  } else {
    self.dtuFailedAt = now;
    self.inputTransport = [NSString stringWithFormat:@"legacy Indigo (dtuhidd: %@)", why];
  }
  return c;
}

- (BOOL)dtuSend:(const char *)type payload:(xpc_object_t)payload error:(NSError **)error {
  xpc_connection_t c = self.dtuConnection;
  if (!c) {
    if (error) *error = SBError(@"No dtuhidd connection");
    return NO;
  }
  xpc_connection_send_message(c, SBDTUMessage(type, payload, NO));
  return YES;
}

// MARK: Touch

// One phase of a single-finger contact: 0 start, 1 position, 2 end.
- (BOOL)touch:(int)phase at:(CGPoint)point error:(NSError **)error {
  if ([self dtu]) {
    xpc_object_t p = xpc_dictionary_create(NULL, NULL, 0);
    xpc_object_t pt = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_double(pt, "x", point.x / self.screenSize.width);
    xpc_dictionary_set_double(pt, "y", point.y / self.screenSize.height);
    xpc_dictionary_set_value(p, "pointOne", pt);
    xpc_dictionary_set_uint64(p, "eventType", (uint64_t)phase);
    xpc_dictionary_set_uint64(p, "edge", 0);
    xpc_dictionary_set_uint64(p, "target", 0);
    return [self dtuSend:"IndigoDigitizerEvent" payload:p error:error];
  }
  // Legacy Indigo: a drag repeats touch-down at each point, as idb does.
  uint64_t type = phase == 2 ? SBMouseUp : SBMouseDown;
  return [self sendMessage:SBMouseMessage(&point, NULL, SBTouchTarget, type, self.screenSize, 0) error:error];
}

- (BOOL)checkPoint:(CGPoint)point error:(NSError **)error {
  if (point.x < 0 || point.y < 0 || point.x > self.screenSize.width || point.y > self.screenSize.height) {
    if (error)
      *error = SBError([NSString stringWithFormat:@"(%.0f, %.0f) is off the %.0fx%.0f screen", point.x, point.y,
                                                  self.screenSize.width, self.screenSize.height]);
    return NO;
  }
  return YES;
}

- (BOOL)tapAtPoint:(CGPoint)point error:(NSError **)error {
  if (![self checkPoint:point error:error]) return NO;
  if (![self touch:0 at:point error:error]) return NO;
  usleep(30000); // a finger rests a few tens of ms
  return [self touch:2 at:point error:error];
}

// A drag: touch down at `from`, positions every 20 ms along the line, touch
// up at `to`. (The legacy builder drops events closer than ~16 ms.) `hold`
// keeps the finger still at the end before lifting, which stops a scroll
// view from flinging on.
- (BOOL)swipeFrom:(CGPoint)from to:(CGPoint)to duration:(NSTimeInterval)duration hold:(NSTimeInterval)hold
            error:(NSError **)error {
  if (![self checkPoint:from error:error] || ![self checkPoint:to error:error]) return NO;
  const NSTimeInterval step = 0.020;
  NSInteger steps = MAX(2, (NSInteger)llround(duration / step));
  if (![self touch:0 at:from error:error]) return NO;
  for (NSInteger i = 1; i <= steps; i++) {
    usleep((useconds_t)(step * 1e6));
    double t = (double)i / steps;
    CGPoint p = CGPointMake(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    if (![self touch:1 at:p error:error]) return NO;
  }
  NSInteger holds = hold > 0 ? MAX(1, (NSInteger)llround(hold / step)) : 0;
  for (NSInteger i = 0; i < holds; i++) {
    usleep((useconds_t)(step * 1e6));
    if (![self touch:1 at:to error:error]) return NO;
  }
  return [self touch:2 at:to error:error];
}

// MARK: Keyboard and buttons

- (BOOL)key:(uint32_t)usage down:(BOOL)down error:(NSError **)error {
  if ([self dtu])
    return [self dtuSend:"IndigoKeyboardButtonEvent" payload:SBKeyPayload(usage, down ? 1 : 2) error:error];
  return [self sendMessage:SBKeyboardMessage(usage, down ? 1 : 2) error:error];
}

- (BOOL)pressKey:(uint32_t)usage modifiers:(NSArray<NSNumber *> *)modifiers error:(NSError **)error {
  for (NSNumber *m in modifiers) {
    if (![self key:m.unsignedIntValue down:YES error:error]) return NO;
    usleep(5000);
  }
  // iOS can drop a key whose down and up arrive within microseconds; real key
  // presses last tens of ms.
  BOOL ok = [self key:usage down:YES error:error];
  usleep(15000);
  ok = ok && [self key:usage down:NO error:error];
  usleep(5000);
  for (NSNumber *m in modifiers.reverseObjectEnumerator)
    ok = [self key:m.unsignedIntValue down:NO error:error] && ok;
  return ok;
}

- (BOOL)pressButton:(NSString *)name error:(NSError **)error {
  // Legacy Indigo sources (idb's ButtonEventSource) and, for dtuhidd, HID
  // Consumer-page usages (idb's SimulatorHIDButtonIdentity). Target 0x33 is
  // the legacy hardware-button target.
  NSDictionary<NSString *, NSArray<NSNumber *> *> *buttons = @{
    @"home" : @[ @0x0, @0x40 ], @"lock" : @[ @0x1, @0x30 ], @"side" : @[ @0xbb8, @0x30 ],
    @"siri" : @[ @0x400002, @0xCF ], @"volumeup" : @[ @-1, @0xE9 ], @"volumedown" : @[ @-1, @0xEA ],
  };
  NSArray<NSNumber *> *b = buttons[name.lowercaseString];
  if (!b) {
    if (error)
      *error = SBError([NSString stringWithFormat:@"No button %@; one of %@", name,
                                                  [buttons.allKeys componentsJoinedByString:@", "]]);
    return NO;
  }
  if ([self dtu]) {
    for (uint64_t state = 1; state <= 2; state++) {
      xpc_object_t p = xpc_dictionary_create(NULL, NULL, 0);
      xpc_dictionary_set_uint64(p, "usagePage", 0x0C);
      xpc_dictionary_set_uint64(p, "usageCode", b[1].unsignedLongLongValue);
      xpc_dictionary_set_uint64(p, "state", state);
      if (![self dtuSend:"IndigoButtonEvent" payload:p error:error]) return NO;
      if (state == 1) usleep(80000);
    }
    return YES;
  }
  if (b[0].intValue < 0) {
    if (error) *error = SBError([NSString stringWithFormat:@"%@ needs the dtuhidd transport", name]);
    return NO;
  }
  uint32_t src = b[0].unsignedIntValue;
  if (![self sendMessage:SBButtonMessage(src, 1, 0x33) error:error]) return NO;
  usleep(80000);
  return [self sendMessage:SBButtonMessage(src, 2, 0x33) error:error];
}

// MARK: Apps

- (pid_t)launchApp:(NSString *)bundleID error:(NSError **)error {
  pid_t pid = 0;
  BOOL ok = ((BOOL (*)(id, SEL, id, id, pid_t *, NSError **))objc_msgSend)(
      self.device, NSSelectorFromString(@"launchApplicationWithID:options:pid:error:"), bundleID, @{}, &pid, error);
  return ok ? MAX(pid, 1) : 0;
}

- (pid_t)frontmostPid {
  id app = ((id (*)(id, SEL, unsigned, id))objc_msgSend)(
      SBTranslator, NSSelectorFromString(@"frontmostApplicationWithDisplayId:bridgeDelegateToken:"), 0, self.token);
  return app ? [[app valueForKey:@"pid"] intValue] : 0;
}

- (BOOL)terminateApp:(NSString *)bundleID error:(NSError **)error {
  return ((BOOL (*)(id, SEL, id, NSError **))objc_msgSend)(
      self.device, NSSelectorFromString(@"terminateApplicationWithID:error:"), bundleID, error);
}

- (BOOL)openURL:(NSString *)url error:(NSError **)error {
  NSURL *u = [NSURL URLWithString:url];
  if (!u) {
    if (error) *error = SBError([NSString stringWithFormat:@"Not a URL: %@", url]);
    return NO;
  }
  return ((BOOL (*)(id, SEL, id, NSError **))objc_msgSend)(self.device, NSSelectorFromString(@"openURL:error:"), u,
                                                           error);
}

@end
