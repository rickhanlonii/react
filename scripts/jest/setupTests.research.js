'use strict';

jest.mock(
  'ReactResearchFeatureFlags',
  () => jest.requireActual('shared/forks/ReactFeatureFlags.research-dynamic'),
  {virtual: true}
);

jest.mock('shared/ReactFeatureFlags', () => {
  const flags = jest.requireActual('shared/forks/ReactFeatureFlags.research');
  return process.env.IS_BUILD ? Object.freeze({...flags}) : flags;
});

// __EXPERIMENTAL__ selects the public entry points in Jest. Scheduler still
// uses its stable settings, just as it does in research bundles.
jest.mock('scheduler/src/SchedulerFeatureFlags', () => ({
  ...jest.requireActual('scheduler/src/SchedulerFeatureFlags'),
  enableAlwaysYieldScheduler: false,
}));
