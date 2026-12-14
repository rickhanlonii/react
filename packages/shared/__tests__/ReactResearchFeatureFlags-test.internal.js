/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */

'use strict';

jest.mock(
  'ReactResearchFeatureFlags',
  () => jest.requireActual('shared/forks/ReactFeatureFlags.research-dynamic'),
  {virtual: true},
);

it('uses stable defaults except for flags supplied by the research host', () => {
  const experimental = global.__EXPERIMENTAL__;
  try {
    jest.isolateModules(() => {
      global.__EXPERIMENTAL__ = false;
      const stable = jest.requireActual('shared/ReactFeatureFlags');
      global.__EXPERIMENTAL__ = true;
      const research = require('shared/forks/ReactFeatureFlags.research');
      expect({...research}).toEqual({
        ...stable,
        ...require('ReactResearchFeatureFlags'),
      });
    });
  } finally {
    global.__EXPERIMENTAL__ = experimental;
  }
});

if (gate(flags => flags.research)) {
  it('selects experimental entry points independently of feature flags', () => {
    expect(gate(flags => flags.channel)).toBe('research');
    expect(require('react').unstable_getCacheForType).toEqual(
      expect.any(Function),
    );
    expect(gate(flags => flags.enableLegacyCache)).toBe(false);
    expect(gate(flags => flags.enableAlwaysYieldScheduler)).toBe(false);
  });
}
