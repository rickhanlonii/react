/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */
'use strict';

let React, noop, act, store, root, commits, Scheduler, waitFor, assertLog;
beforeEach(() => {
  jest.resetModules();
  require('shared/ReactFeatureFlags').enableSuspenseyImages = true;

  React = require('react');
  noop = require('react-noop-renderer');
  Scheduler = require('scheduler');
  ({act, waitFor, assertLog} = require('internal-test-utils'));
  root = noop.createRoot();
  commits = [];
});
function Reader() {
  const v = React.use(store);
  Scheduler.log(v);
  return <span prop={v} />;
}
function Pair() {
  React.use(store);
  React.useLayoutEffect(() => {
    commits.push(
      root
        .getChildren()
        .slice(0, 2)
        .map(c => c.prop),
    );
  });
  return (
    <>
      <Reader />
      <Reader />
    </>
  );
}
// @gate enableStore
it('restarts a yielded transition with matching siblings', async () => {
  await checkYield();
});

// @gate enableStore
it('restarts when the lane is reused during a yield', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  await checkYield();
});

async function checkYield() {
  store = React.unstable_createStore(1);
  await act(() => root.render(<Pair />));
  assertLog([1, 1]);
  await act(async () => {
    React.startTransition(() => store.update(2));
    await waitFor([2]);
    React.startTransition(() => store.update(3));
  });
  assertLog([3, 3]);
  expect(commits).toEqual([
    [1, 1],
    [3, 3],
  ]);
}

async function checkInterleavedReplacement(schedule, interrupts) {
  store = React.unstable_createStore(0);
  let update;
  function App() {
    const value = React.use(store);
    const [count, setCount] = React.useState(0);
    update = action => {
      store.update(action);
      setCount(action);
    };
    Scheduler.log(value);
    React.useLayoutEffect(() => {
      commits.push([value, count]);
    });
    return <Reader />;
  }
  await act(() => root.render(<App />));
  assertLog([0, 0]);
  await act(async () => {
    React.startTransition(() => update(10));
    await waitFor([10]);
    schedule(() => update(1));
  });
  // Only a sync interruption leaves a skipped hook update to retry.
  assertLog(interrupts ? [1, 1, 1] : [1, 1]);
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
  ]);
}

// @gate enableStore
it('commits a default replacement with its companion hook after a yielded transition', async () => {
  await checkInterleavedReplacement(fn => fn(), false);
});

// @gate enableStore
it('commits an idle replacement with its companion hook after a yielded transition', async () => {
  await checkInterleavedReplacement(fn => noop.idleUpdates(fn), false);
});

// @gate enableStore
it('a sync replacement supersedes a yielded transition', async () => {
  await checkInterleavedReplacement(fn => noop.flushSync(fn), true);
});

// @gate enableStore
it('updates both upcoming slots in dispatch order', async () => {
  store = React.unstable_createStore(0);
  await act(() => root.render(<Pair />));
  assertLog([0, 0]);
  await act(() => {
    for (let i = 1; i <= 50; i++) {
      React.startTransition(() => store.update(-i));
      store.update(i);
    }
    expect(store._committed).toBe(0);
    expect(store._sync).toBe(50);
    expect(store._transition).toBe(50);
  });
  assertLog([50, 50]);
  expect(commits).toEqual([
    [0, 0],
    [50, 50],
  ]);
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
});

// @gate enableStore
it('includes host idle work and its companion hook in the ordinary group', async () => {
  store = React.unstable_createStore(0);
  let set;
  function App() {
    const [n, s] = React.useState(0);
    set = s;
    const v = React.use(store);
    React.useLayoutEffect(() => {
      commits.push([v, n]);
    });
    return null;
  }
  await act(() => root.render(<App />));
  await act(() => {
    noop.idleUpdates(() => {
      store.update(10);
      set(10);
    });
    noop.flushSync(() => store.update(1));
  });
  expect(commits).toEqual([
    [0, 0],
    [1, 10],
  ]);
});
// @gate enableStore
it('supersedes a finished tree waiting on a resource in the same transition lane', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  store = React.unstable_createStore(1);
  await act(() => root.render(<Pair />));
  assertLog([1, 1]);

  await act(() =>
    React.startTransition(() => {
      store.update(2);
      root.render(
        <>
          <Pair />
          <suspensey-thing src="late" />
        </>,
      );
    }),
  );
  assertLog([2, 2]);
  expect(commits).toEqual([[1, 1]]);
  await act(() =>
    React.startTransition(() => {
      store.update(3);
      root.render(<Pair />);
    }),
  );
  assertLog([3, 3]);
  await act(() => noop.resolveSuspenseyThing('late'));
  expect(commits).toEqual([
    [1, 1],
    [3, 3],
  ]);
});

// @gate enableStore
it('an urgent first reader sees an unread write before its action settles', async () => {
  store = React.unstable_createStore(0);
  let resolve;
  const pending = new Promise(r => {
    resolve = r;
  });
  React.startTransition(async () => {
    store.update(1);
    await pending;
  });
  await act(() => noop.flushSync(() => root.render(<Pair />)));
  assertLog([1, 1]);
  await act(() => resolve());
  assertLog([]);
  expect(commits).toEqual([[1, 1]]);
});

// @gate enableStore
it('reads the committed slot after interruption under a bailed out HostRoot', async () => {
  store = React.unstable_createStore(1);
  let bump;
  function App() {
    const [n, set] = React.useState(0);
    bump = () => set(n + 1);
    return <Pair tick={n} />;
  }
  await act(() => root.render(<App />));
  assertLog([1, 1]);
  await act(async () => {
    React.startTransition(() => store.update(2));
    await waitFor([2]);
    noop.flushSync(bump);
    expect(store._committed).toBe(1);
  });
  assertLog([1, 1, 2, 2]);
  expect(commits).toEqual([
    [1, 1],
    [1, 1],
    [2, 2],
  ]);
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
});

// @gate enableStore
it('preserves the selection of a finished tree while another root commits', async () => {
  store = React.unstable_createStore(1);
  const independent = React.unstable_createStore(1);
  function Other() {
    const v = React.use(independent);
    Scheduler.log(v);
    return <span prop={v} />;
  }
  const other = noop.createRoot();
  await act(() => {
    root.render(<Pair />);
    other.render(<Other />);
  });
  assertLog([1, 1, 1]);
  await act(() =>
    React.startTransition(() => {
      store.update(2);
      independent.update(2);
      root.render(
        <>
          <Pair />
          <suspensey-thing src="waiting" />
        </>,
      );
    }),
  );
  assertLog([2, 2, 2]);
  expect(other.getChildren()[0].prop).toBe(2);
  expect(commits).toEqual([[1, 1]]);
  expect(store._committed).toBe(1);
  expect(store._transition).toBe(2);
  await act(() => noop.resolveSuspenseyThing('waiting'));
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
  expect(store._committed).toBe(2);
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
});

async function checkPriorities(interrupt) {
  store = React.unstable_createStore('');
  await act(() => root.render(<Pair />));
  assertLog(['', '']);
  await act(async () => {
    noop.idleUpdates(() => store.update('I'));
    React.startTransition(() => store.update('T'));
    await waitFor(['T']);
    if (interrupt) noop.flushSync(() => store.update('U'));
    else noop.idleUpdates(() => store.update('J'));
  });
  if (interrupt) {
    assertLog(['U', 'U']);
    expect(commits).toEqual([
      ['', ''],
      ['U', 'U'],
    ]);
  } else {
    assertLog(['J', 'J']);
    expect(commits).toEqual([
      ['', ''],
      ['J', 'J'],
    ]);
  }
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
}

// @gate enableStore
it('supersedes idle and transition writes when interrupted', async () => {
  await checkPriorities(true);
});

// @gate enableStore
it('restarts a transition after a host idle replacement', async () => {
  await checkPriorities(false);
});

// @gate enableStore
it('defers only writes after observation during overlapping actions', async () => {
  store = React.unstable_createStore('');
  let finishA;
  let finishB;
  React.startTransition(async () => {
    store.update('A');
    await new Promise(resolve => {
      finishA = resolve;
    });
  });
  await act(() => root.render(<Pair />));
  assertLog(['A', 'A']);
  await act(() => {
    React.startTransition(async () => {
      store.update('B');
      await new Promise(resolve => {
        finishB = resolve;
      });
    });
  });
  assertLog([]);
  await act(() => finishB());
  assertLog([]);
  await act(() => finishA());
  assertLog(['B', 'B']);
  expect(commits).toEqual([
    ['A', 'A'],
    ['B', 'B'],
  ]);
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
});

// @gate enableStore
it('a transition replacement unblocks a suspended ordinary write and its companion', async () => {
  store = React.unstable_createStore(0);
  let write;
  const never = new Promise(() => {});
  function App() {
    const storeValue = React.use(store);
    const [state, setState] = React.useState(0);
    write = update => {
      store.update(update);
      setState(update);
    };
    React.useLayoutEffect(() => {
      Scheduler.log(['commit', storeValue, state]);
    });
    if (state === 1) {
      Scheduler.log(['suspend', storeValue, state]);
      React.use(never);
    }
    return state;
  }
  // Let the ordinary update suspend the root itself.
  await act(() => root.render(<App />));
  assertLog([['commit', 0, 0]]);
  await act(() => {
    write(1);
    React.startTransition(() => write(11));
  });
  assertLog([
    ['suspend', 1, 1],
    ['commit', 11, 11],
  ]);
});

// Give the store and the hook identical writes. Use the hook to decide when
// to suspend so we can compare their values in every tree React commits.
function useStoreAndState(reducer) {
  const storeValue = React.use(store);
  const [state, setState] = React.useState(0);
  React.useLayoutEffect(() => {
    commits.push({store: storeValue, state});
  });
  function write(update) {
    store.update(update);
    setState(reducer ? previous => reducer(previous, update) : update);
  }
  return [state, write];
}

function add(state, amount) {
  return state + amount;
}

async function checkThirdTransition(reducer) {
  store = React.unstable_createStore(0, reducer);
  const never = new Promise(() => {});
  let updateA;
  let updateB;
  function App() {
    const [a, writeA] = useStoreAndState(reducer);
    const [b, setB] = React.useState(0);
    updateA = writeA;
    updateB = setB;
    if (a === 1 || b === 1) {
      React.use(never);
    }
    return a;
  }

  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => updateB(1)));
  await act(() => React.startTransition(() => updateA(1)));
  expect(commits).toEqual([{store: 0, state: 0}]);

  await act(() => {
    React.startTransition(() => {
      updateA(reducer ? 10 : 11);
      updateB(2);
    });
  });
}

// @gate enableStore
it('matches useState when a third transition replaces two suspended values', async () => {
  await checkThirdTransition();
  expect(commits).toEqual([
    {store: 0, state: 0},
    {store: 11, state: 11},
  ]);
});

// @gate enableStore
it('a third transition includes the entangled reducer and companion writes', async () => {
  await checkThirdTransition(add);
  expect(commits).toEqual([
    {store: 0, state: 0},
    {store: 11, state: 11},
  ]);
});

async function checkDefaultRetry(reducer) {
  store = React.unstable_createStore(0, reducer);
  let resolveOne;
  let resolveEleven;
  const one = new Promise(resolve => {
    resolveOne = resolve;
  });
  const eleven = new Promise(resolve => {
    resolveEleven = resolve;
  });
  let write;
  function App() {
    const [state, update] = useStoreAndState(reducer);
    write = update;
    if (state === 1) {
      React.use(one);
    } else if (state === 11) {
      React.use(eleven);
    }
    return state;
  }

  await act(() => root.render(<App />));
  await act(() => write(1));
  await act(() => noop.flushSync(() => write(reducer ? 10 : 11)));
  expect(commits).toEqual([{store: 0, state: 0}]);

  commits.length = 0;
  await act(() => resolveOne());
  expect(commits).toEqual([]);
  await act(() => resolveEleven());
}

// @gate enableStore
it('a default retry waits for a suspended sync replacement', async () => {
  await checkDefaultRetry();
  expect(commits).toEqual([{store: 11, state: 11}]);
});

// @gate enableStore
it('a default retry waits for a suspended sync action and its companion', async () => {
  await checkDefaultRetry(add);
  expect(commits).toEqual([{store: 11, state: 11}]);
});

// @gate enableStore
it('publishes an unread synchronous transition before the next microtask', async () => {
  store = React.unstable_createStore(1);
  await act(() => {
    React.startTransition(() => store.update(2));
    noop.flushSync(() => root.render(<Pair />));
  });
  assertLog([2, 2]);
  expect(commits).toEqual([[2, 2]]);
});

// @gate enableStore
it('releases a synchronous Hook transition on return', async () => {
  store = React.unstable_createStore(1);
  let start;
  function Control() {
    [, start] = React.useTransition();
    return null;
  }
  await act(() => root.render(<Control />));
  await act(() => {
    start(() => store.update(2));
    noop.flushSync(() => root.render(<Pair />));
  });
  assertLog([2, 2]);
  expect(commits).toEqual([[2, 2]]);
});

async function checkNested(afterAwait) {
  store = React.unstable_createStore(1);
  await act(() => root.render(<Pair />));
  assertLog([1, 1]);
  let finish;
  const gate = new Promise(resolve => {
    finish = resolve;
  });
  await act(() => {
    React.startTransition(async () => {
      if (afterAwait) await Promise.resolve();
      React.startTransition(() => store.update(2));
      await gate;
    });
  });
  expect(commits).toEqual([[1, 1]]);
  Scheduler.unstable_clearLog();
  await act(() => finish());
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
  Scheduler.unstable_clearLog();
}

// @gate enableStore
it('joins the outer action when a nested scope writes before await', async () =>
  checkNested(false));

// @gate enableStore
it('joins the renderer action group on a first write after await', async () =>
  checkNested(true));

async function checkFailedScope(asyncFailure) {
  store = React.unstable_createStore(1);
  const error = new Error('action failed');
  await expect(
    act(() => {
      React.startTransition(() => {
        store.update(2);
        if (asyncFailure) return Promise.reject(error);
        throw error;
      });
    }),
  ).rejects.toThrow(error);
  await act(() => root.render(<Pair />));
  assertLog([2, 2]);
}

// @gate enableStore
it('releases accepted writes on synchronous throw', async () =>
  checkFailedScope(false));

// @gate enableStore
it('releases accepted writes on action rejection', async () =>
  checkFailedScope(true));

// @gate enableStore
it('preserves a write during mutation after publishing the selected slot', async () => {
  store = React.unstable_createStore(0);
  class WriteOnUnmount extends React.Component {
    componentWillUnmount() {
      store.update(11);
    }
    render() {
      return null;
    }
  }
  function App() {
    const value = React.use(store);
    return (
      <>
        {value === 0 && <WriteOnUnmount />}
        <Pair />
      </>
    );
  }
  await act(() => root.render(<App />));
  assertLog([0, 0]);
  await act(() => React.startTransition(() => store.update(1)));
  assertLog([1, 1, 11, 11]);
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
    [11, 11],
  ]);
});

// @gate enableStore
it('shares each intermediate reduction across readers', async () => {
  const reductions = [];
  store = React.unstable_createStore('', (value, letter) => {
    reductions.push(value + letter);
    return value + letter;
  });
  await act(() => root.render(<Pair />));
  assertLog(['', '']);
  await act(() => {
    React.startTransition(() => store.update('A'));
    noop.flushSync(() => store.update('B'));
    expect(reductions).toEqual(['A', 'AB', 'B']);
  });
  assertLog(['B', 'B', 'AB', 'AB']);
  expect(reductions).toEqual(['A', 'AB', 'B']);
});

async function checkReducerPriorities(interrupt) {
  store = React.unstable_createStore('', (state, letter) => state + letter);
  await act(() => root.render(<Pair />));
  assertLog(['', '']);
  await act(async () => {
    noop.idleUpdates(() => store.update('I'));
    React.startTransition(() => store.update('T'));
    await waitFor(['IT']);
    if (interrupt) noop.flushSync(() => store.update('U'));
    else noop.idleUpdates(() => store.update('J'));
  });
  if (interrupt) {
    assertLog(['IU', 'IU', 'ITU', 'ITU']);
    expect(commits).toEqual([
      ['', ''],
      ['IU', 'IU'],
      ['ITU', 'ITU'],
    ]);
  } else {
    assertLog(['ITJ', 'ITJ']);
    expect(commits).toEqual([
      ['', ''],
      ['ITJ', 'ITJ'],
    ]);
  }
  expect(store._committed).toBe(store._transition);
  expect(store._sync).toBe(store._committed);
}

// @gate enableStore
it('a fixed reducer includes host idle actions in an interrupting ordinary render', async () => {
  await checkReducerPriorities(true);
});

// @gate enableStore
it('a fixed reducer includes host idle actions in a restarted transition', async () => {
  await checkReducerPriorities(false);
});

// Run the controls in independent roots so a hook queue cannot entangle
// lanes on behalf of the store.
async function checkTransitionAfterSyncReplacement(source) {
  const tree = noop.createRoot();
  let write;
  let block;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  const values = [];
  function App() {
    const [state, set] = React.useState(0);
    const [blocked, setBlocked] = React.useState(false);
    write = source === null ? set : source.update;
    block = setBlocked;
    const value = source === null ? state : React.use(source);
    React.useLayoutEffect(() => {
      values.push([value, blocked]);
    });
    if (blocked) React.use(resource);
    return value;
  }
  await act(() => tree.render(<App />));
  await act(() =>
    React.startTransition(() => {
      write(1);
      block(true);
    }),
  );
  await act(() => noop.flushSync(() => write(2)));
  expect(values).toEqual([
    [0, false],
    [2, false],
  ]);
  values.length = 0;
  await act(() => React.startTransition(() => write(3)));
  const beforeResolve = values.slice();
  values.length = 0;
  await act(() => resolve());
  expect(values).toEqual([[3, true]]);
  return beforeResolve;
}

// @gate enableStore
it('preserves same-store entanglement after a sync replacement supersedes a suspended write', async () => {
  const explicit = React.unstable_createStore(0, (_, value) => value);
  const implicit = React.unstable_createStore(0);
  expect(await checkTransitionAfterSyncReplacement(null)).toEqual([]);
  expect(await checkTransitionAfterSyncReplacement(explicit)).toEqual([]);
  expect(await checkTransitionAfterSyncReplacement(implicit)).toEqual([]);
});

// @gate enableStore
it('does not entangle a finished store transition with another store reusing its lane', async () => {
  const source = React.unstable_createStore(0);
  const other = React.unstable_createStore(false);
  const never = new Promise(() => {});
  function App() {
    const value = React.use(source);
    if (React.use(other)) React.use(never);
    return value;
  }
  await act(() => root.render(<App />));
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  const requestLane = jest.spyOn(scheduler, 'requestTransitionLane');
  requestLane.mockReturnValue(lane);
  try {
    await act(() => {
      React.startTransition(() => source.update(1));
      noop.flushSync(() => source.update(2));
    });
    expect(root).toMatchRenderedOutput('2');
    expect(source._committed).toBe(source._transition);
    expect(source._sync).toBe(source._committed);
    await act(() => React.startTransition(() => other.update(true)));
  } finally {
    requestLane.mockRestore();
  }
  await act(() => React.startTransition(() => source.update(3)));
  expect(root).toMatchRenderedOutput('3');
});

async function checkHiddenPrerender(withStore) {
  const tree = noop.createRoot();
  const never = new Promise(() => {});
  const source = React.unstable_createStore(never);
  let write;
  function HiddenReader({resource}) {
    const selected = withStore ? React.use(source) : resource;
    return <span prop={React.use(selected)} />;
  }
  function App({mode}) {
    const [resource, set] = React.useState(never);
    write = withStore ? source.update : set;
    return (
      <React.Activity mode={mode}>
        <HiddenReader resource={resource} />
      </React.Activity>
    );
  }
  await act(() => tree.render(<App mode="hidden" />));
  expect(tree.getChildren()).toEqual([]);
  await act(() => write(Promise.resolve('ready')));
  const hidden = tree.getChildren().map(child => child.prop);
  await act(() => tree.render(<App mode="visible" />));
  expect(tree).toMatchRenderedOutput(<span prop="ready" />);
  return hidden;
}

// @gate enableStore
it('misses a replacement resource after the first read suspends in a hidden Activity', async () => {
  expect(await checkHiddenPrerender(false)).toEqual(['ready']);
  // TODO: The write should unblock the hidden prerender. The reader never
  // mounted and the hidden tree has no retry subscription, so it waits for reveal.
  expect(await checkHiddenPrerender(true)).toEqual([]);
});

// @gate enableStore
it('a transition includes suspended ordinary reducer work and its companion', async () => {
  store = React.unstable_createStore(0, add);
  let block, resolve;
  const gate = new Promise(r => (resolve = r));
  function App() {
    const [blocked, setBlocked] = React.useState(false);
    block = setBlocked;
    const value = React.use(store);
    React.useLayoutEffect(() => {
      commits.push([value, blocked]);
    });
    if (blocked) React.use(gate);
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => {
    store.update(1);
    block(true);
  });
  await act(() => React.startTransition(() => store.update(10)));
  expect(commits).toEqual([[0, false]]);
  expect(store._sync).toBe(1);
  expect(store._transition).toBe(11);
  await act(() => resolve());
  expect(commits).toEqual([
    [0, false],
    [1, true],
    [11, true],
  ]);
});

// @gate enableStore
it('one fiber can read the committed slot of A and the transition slot of B', async () => {
  const a = React.unstable_createStore(0);
  const b = React.unstable_createStore(0);
  const never = new Promise(() => {});
  function App() {
    const first = React.use(a);
    const second = React.use(b);
    if (first === 1) React.use(never);
    return first + ':' + second;
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => a.update(1)));
  await act(() => React.startTransition(() => b.update(1)));
  expect(root).toMatchRenderedOutput('0:1');
});

// T4 connects two suspended queues. With hooks alone the first batch
// includes T2 but skips T3. The store needs T3's companion whenever it
// exposes the latest transition value.
async function navigateWithOverlappingQueues(useHook, newBoundary) {
  store = useHook ? null : React.unstable_createStore(0);
  let write, setB, setC, setCompanion, navigate, resolve;
  const gate = new Promise(r => (resolve = r));
  const never = new Promise(() => {});
  function Detail({value, companion}) {
    if (companion === 2) React.use(gate);
    return value + ':' + companion;
  }
  function App() {
    const [state, setState] = React.useState(0);
    const [b, updateB] = React.useState(0);
    const [c, updateC] = React.useState(0);
    const [companion, updateCompanion] = React.useState(0);
    const [away, setAway] = React.useState(false);
    write = useHook ? setState : store.update;
    setB = updateB;
    setC = updateC;
    setCompanion = updateCompanion;
    navigate = setAway;
    const value = useHook ? state : React.use(store);
    if (b === 1 || c === 1) React.use(never);
    const detail = <Detail value={value} companion={companion} />;
    return (
      <React.Suspense fallback="Outer">
        {away ? (
          <>
            Destination{' '}
            {newBoundary ? (
              <React.Suspense fallback="Loading">{detail}</React.Suspense>
            ) : (
              detail
            )}
          </>
        ) : (
          'Home'
        )}
      </React.Suspense>
    );
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => setB(1)));
  await act(() =>
    React.startTransition(() => {
      write(1);
      setC(1);
    }),
  );
  await act(() =>
    React.startTransition(() => {
      write(2);
      setCompanion(2);
    }),
  );
  expect(root).toMatchRenderedOutput('Home');
  await act(() =>
    React.startTransition(() => {
      setB(2);
      setC(2);
      navigate(true);
    }),
  );
  if (useHook) {
    expect(root).toMatchRenderedOutput('Destination 1:0');
  } else if (newBoundary) {
    expect(root).toMatchRenderedOutput('Destination Loading');
    expect(store._committed).toBe(2);
  } else {
    expect(root).toMatchRenderedOutput('Home');
    expect(store._committed).toBe(0);
  }
  await act(() => resolve());
  expect(root).toMatchRenderedOutput('Destination 2:2');
}

it('hook-only navigation can finish with the earlier pair', async () => {
  await navigateWithOverlappingQueues(true, false);
});

// @gate enableStore
it('connected store writes commit the destination fallback together', async () => {
  await navigateWithOverlappingQueues(false, true);
});

// @gate enableStore
it('connected store writes wait together at a revealed boundary', async () => {
  await navigateWithOverlappingQueues(false, false);
});

// @gate enableStore
it('a layout write starts from the just committed transition', async () => {
  store = React.unstable_createStore(0, add);
  function ReaderWithEffect() {
    const value = React.use(store);
    React.useLayoutEffect(() => {
      commits.push(value);
      if (value === 10) store.update(1);
    }, [value]);
    return value;
  }
  await act(() => root.render(<ReaderWithEffect />));
  await act(() => React.startTransition(() => store.update(10)));
  expect(commits).toEqual([0, 10, 11]);
});

// @gate enableStore
it('coalesces repeated invalidations until both siblings finish', async () => {
  store = React.unstable_createStore(0, add);
  await act(() => root.render(<Pair />));
  assertLog([0, 0]);
  await act(async () => {
    for (let i = 1; i <= 12; i++) {
      React.startTransition(() => store.update(1));
      await waitFor([i]);
      // Each attempt yields after the first sibling. A sustained stream
      // can delay visible progress until an attempt gets to finish.
      expect(commits).toEqual([[0, 0]]);
    }
  });
  assertLog([12]);
  expect(commits).toEqual([
    [0, 0],
    [12, 12],
  ]);
});
