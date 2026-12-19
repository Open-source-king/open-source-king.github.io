import test from 'node:test';
import assert from 'node:assert/strict';
import { browserRuntimeEnvironment } from './browser-config.js';

test('browser backend overrides desktop renderer and secret storage', () => {
  const env = browserRuntimeEnvironment({ graphics: 'vulkan', vkbasalt: true }, {
    CORDIAL_GRAPHICS: 'vulkan', CORDIAL_SECRET_STORE: 'keyring', CORDIAL_AUDIO_SINK: 'native-node'
  });
  assert.equal(env.CORDIAL_GRAPHICS, 'gles');
  assert.equal(env.CORDIAL_SECRET_STORE, 'file');
  assert.equal('CORDIAL_AUDIO_SINK' in env, false);
  assert.equal('CORDIAL_VKBASALT' in env, false);
});

test('native frame-rate, present, throttle and pointer values reach guest launch', () => {
  const env = browserRuntimeEnvironment({
    frame_rate_limit: 'cap480', present_mode: 'immediate', throttle: 'unfocused',
    pointer_acceleration: 'unlocked'
  });
  assert.equal(env.CORDIAL_FRAME_RATE_LIMIT, '480');
  assert.equal(env.CORDIAL_PRESENT_MODE, 'immediate');
  assert.equal(env.CORDIAL_THROTTLE, 'unfocused');
  assert.equal(env.CORDIAL_POINTER_ACCEL, 'unlocked');
});

test('automatic present mode stays absent and display refresh is not a fake fixed cap', () => {
  const env = browserRuntimeEnvironment({ present_mode: 'automatic', frame_rate_limit: 'display' });
  assert.equal('CORDIAL_PRESENT_MODE' in env, false);
  assert.equal(env.CORDIAL_FRAME_RATE_LIMIT, 'display');
});

test('opt-in switches and optimization presets match Cordial env conventions', () => {
  const env = browserRuntimeEnvironment({
    gamemode: false, gamepad: false, record_session: true, record_audio: true,
    close_on_leave: true, carry_launch_ticket: true, graphics_optimization_mode: 'mobile-tier'
  });
  assert.equal(env.CORDIAL_GAMEMODE, '0');
  assert.equal(env.CORDIAL_GAMEPAD, '0');
  assert.equal(env.CORDIAL_RECORD, '1');
  assert.equal(env.CORDIAL_RECORD_AUDIO, 'game');
  assert.equal(env.CORDIAL_CLOSE_ON_LEAVE, '1');
  assert.equal(env.CORDIAL_DEEPLINK_CARRY_TICKET, '1');
  assert.equal(env.CORDIAL_DEVICE_PROFILE, 'android-tablet');
});

test('default choices leave opt-in environment switches unset', () => {
  const env = browserRuntimeEnvironment({});
  for (const key of ['CORDIAL_GAMEMODE','CORDIAL_GAMEPAD','CORDIAL_RECORD','CORDIAL_RECORD_AUDIO','CORDIAL_CLOSE_ON_LEAVE','CORDIAL_DEEPLINK_CARRY_TICKET']) {
    assert.equal(key in env, false, `${key} should stay absent`);
  }
});
