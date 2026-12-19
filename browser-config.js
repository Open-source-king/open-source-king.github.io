/* Translate the native shell.json choices into cordial-run's launch environment.
 * Browser-only capabilities deliberately override desktop backends/devices.
 */
const FRAME_LIMITS = Object.freeze({
  display: 'display', cap90: '90', cap120: '120', cap144: '144',
  cap165: '165', cap240: '240', cap360: '360', cap480: '480',
});

export function browserRuntimeEnvironment(config = {}, base = {}) {
  const env = { ...base };
  const managed = [
    'CORDIAL_GAMEMODE', 'CORDIAL_THROTTLE', 'CORDIAL_POINTER_ACCEL',
    'CORDIAL_GRAPHICS', 'CORDIAL_PRESENT_MODE', 'CORDIAL_FRAME_RATE_LIMIT',
    'CORDIAL_GAMEPAD', 'CORDIAL_RECORD', 'CORDIAL_RECORD_AUDIO',
    'CORDIAL_CLOSE_ON_LEAVE', 'CORDIAL_DEEPLINK_CARRY_TICKET',
    'CORDIAL_DEVICE_PROFILE', 'CORDIAL_PERFORMANCE', 'CORDIAL_SECRET_STORE',
    'CORDIAL_AUDIO_SINK', 'CORDIAL_AUDIO_SOURCE', 'CORDIAL_MANGOHUD',
    'CORDIAL_VKBASALT', 'CORDIAL_UNPACKED_PLUGINS',
  ];
  for (const key of managed) delete env[key];

  // The browser integration is GLES3/WebGL2 only. A shell.json value from a
  // desktop install must never make the worker attempt Vulkan or desktop GL.
  env.CORDIAL_GRAPHICS = 'gles';
  env.CORDIAL_SECRET_STORE = 'file';
  env.CORDIAL_THROTTLE = ['visible', 'unfocused', 'off'].includes(config.throttle)
    ? config.throttle : 'visible';
  env.CORDIAL_POINTER_ACCEL = config.pointer_acceleration === 'unlocked' ? 'unlocked' : 'always';
  env.CORDIAL_FRAME_RATE_LIMIT = FRAME_LIMITS[config.frame_rate_limit] || 'display';

  if (config.gamemode === false) env.CORDIAL_GAMEMODE = '0';
  if (['fifo', 'mailbox', 'immediate'].includes(config.present_mode)) {
    env.CORDIAL_PRESENT_MODE = config.present_mode;
  }
  if (config.gamepad === false) env.CORDIAL_GAMEPAD = '0';
  if (config.record_session === true) env.CORDIAL_RECORD = '1';
  if (config.record_audio === true) env.CORDIAL_RECORD_AUDIO = 'game';
  if (config.close_on_leave === true) env.CORDIAL_CLOSE_ON_LEAVE = '1';
  if (config.carry_launch_ticket === true) env.CORDIAL_DEEPLINK_CARRY_TICKET = '1';

  switch (config.graphics_optimization_mode) {
    case 'roblox-app': env.CORDIAL_DEVICE_PROFILE = 'roblox-app'; break;
    case 'mobile-tier': env.CORDIAL_DEVICE_PROFILE = 'android-tablet'; break;
    case 'more-cores': env.CORDIAL_PERFORMANCE = 'throughput'; break;
    case 'fewer-cores': env.CORDIAL_PERFORMANCE = 'latency'; break;
  }
  // Native unpacked-plugin paths are absolute desktop paths and cannot be
  // reused inside this worker's virtual filesystem. Installed profile plugins
  // use the shared XDG Cordial plugin directory staged separately by worker.js.
  // Native PipeWire node names and Vulkan-only overlays have no browser
  // equivalent. Device routing is provided by the browser host's defaults.
  return env;
}
