import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { speechGpu } from './gpu.ts';

describe('speechGpu', () => {
  it('uses Vulkan on Linux', () => {
    assert.equal(speechGpu('linux', null, '0.4.2'), 'vulkan');
  });

  it('stays on the CPU build once Vulkan failed in this version', () => {
    assert.equal(speechGpu('linux', '0.4.2', '0.4.2'), 'default');
  });

  it('tries Vulkan again after an update', () => {
    assert.equal(speechGpu('linux', '0.4.2', '0.4.3'), 'vulkan');
  });

  it('keeps the default build on macOS and Windows', () => {
    assert.equal(speechGpu('darwin', null, '0.4.2'), 'default');
    assert.equal(speechGpu('win32', null, '0.4.2'), 'default');
  });
});
