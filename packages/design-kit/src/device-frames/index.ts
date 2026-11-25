// Device frames (plan Faz C): Apple's official bezels, their measured screen openings, the layout
// arithmetic every engine shares, the HTML / SVG markup and the recognition of a frame in a post.
// Isomorphic. The bezel files themselves are read by the worker (`@studio/design-kit/render`
// `createDeviceFrameResolver`) from the vendored folder.
export {
  type DetectImageInfo,
  type DetectOptions,
  type DeviceDetection,
  type DeviceDetectionSource,
  detectDeviceFramesInFacts,
  detectDeviceFramesInMarkup,
  detectDeviceFramesInSlide,
  summariseDeviceFrames,
} from "./detect.ts";
export {
  coverFit,
  DEVICE_FRAME_URL_PREFIX,
  DEVICE_FRAMES,
  DEVICE_FRAMES_MISSING,
  DEVICE_LAYER_PREFIX,
  DEVICE_SCREENSHOT_MISSING,
  type DeviceFamily,
  type DeviceFrame,
  type DeviceFrameLayout,
  type DeviceFrameQuery,
  type DeviceOrientation,
  type DevicePlacement,
  deviceColourWord,
  deviceFrameCatalogue,
  deviceFrameLayerName,
  deviceFrameUrl,
  findDeviceFrame,
  layoutDeviceFrame,
  orientationOf,
  parseDeviceFrameLayerName,
  type Rect,
} from "./frames.ts";
export {
  DEVICE_SHADOW_CSS,
  type DeviceMarkupOptions,
  deviceFrameGeometryLines,
  deviceFrameHtml,
  deviceFramePromptNote,
  deviceFrameSvg,
} from "./markup.ts";
export { measureBezel, type PixelRect, type ScreenMeasure } from "./measure.ts";
