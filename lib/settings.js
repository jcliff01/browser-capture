export const DEFAULT_SETTINGS = {
  redact: true,                 // strip tokens / cookies / passwords
  statsIntervalMs: 5000,        // WebRTC getStats() interval, normal mode
  debugStatsIntervalMs: 1000,   // WebRTC getStats() interval, debug mode
  captureBodiesNormal: false,   // response bodies outside debug mode
  maxBodyKB: 256,               // max response body / WS frame kept (debug)
  normalFrameKB: 4,             // max WS frame kept (normal mode)
  customFlags: []               // [{ match, key, value }] localStorage flags set by "Enable debug"
};
