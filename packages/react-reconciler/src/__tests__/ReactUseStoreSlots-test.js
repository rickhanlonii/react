/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */
'use strict';

let React,
  noop,
  act,
  store,
  root,
  commits,
  Scheduler,
  waitFor,
  waitForPaint,
  assertLog;
beforeEach(() => {
  jest.resetModules();
  require('shared/ReactFeatureFlags').enableSuspenseyImages = true;

  React = require('react');
  noop = require('react-noop-renderer');
  Scheduler = require('scheduler');
  ({act, waitFor, waitForPaint, assertLog} = require('internal-test-utils'));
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
it('applies the optimistic update to the committed value on the first store read', async () => {
  const count = React.unstable_createStore(0);
  let resolve;
  const ready = new Promise(r => (resolve = r));
  let click;
  function App() {
    const [shown, setShown] = React.useState(false);
    const base = shown ? React.use(count) : 0;
    const [value, addOptimistic] = React.useOptimistic(base);
    click = () => {
      setShown(true);
      React.startTransition(() => {
        addOptimistic(n => n + 1);
        count.update(1);
      });
    };
    if (base === 1 && value === 1) React.use(ready);
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => noop.discreteUpdates(click));
  // The urgent screen applies +1 to 0. If it also reads the transition's
  // store value, this one click would display 2 until the transition finishes.
  expect(root).toMatchRenderedOutput('1');

  await act(async () => resolve());
  expect(root).toMatchRenderedOutput('1');
});

// @gate enableStore
it('finishes a yielded transition with matching siblings before the next transition', async () => {
  await checkYield();
});

// @gate enableStore
it('preserves both writes when the lane is reused during a yield', async () => {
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
  assertLog([2, 3, 3]);
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
    [3, 3],
  ]);
}

// @gate enableStore
it('resumes and publishes its own store values after another tree prepares', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const {
    prepareStoreRender,
    enterStoreRender,
    readStore,
    exitStoreRender,
    isStoreRenderInvalid,
  } = require('../ReactFiberStore');
  const first = React.unstable_createStore(0);
  const second = React.unstable_createStore(0);
  function Sibling() {
    const values = [React.use(first), React.use(second)];
    Scheduler.log(values);
    React.useLayoutEffect(() => {
      commits.push([values, [first._committed, second._committed]]);
    });
    return null;
  }
  await act(() =>
    root.render(
      <>
        <Sibling />
        <Sibling />
      </>,
    ),
  );
  const initial = [0, 0];
  const earlier = [1, undefined];
  const later = [2, 2];
  assertLog([initial, initial]);
  commits.length = 0;
  const fiberRoot = first._owner;
  const otherTree = {};
  await act(async () => {
    React.startTransition(() => {
      first.update(1);
      second.update(undefined);
    });
    await waitFor([earlier]);
    React.startTransition(() => {
      first.update(2);
      second.update(2);
    });

    // The work loop has one alternate. Model a second HostRoot preparing
    // against the same committed tree while the first is between siblings.
    prepareStoreRender(fiberRoot, otherTree, lane);
    enterStoreRender(fiberRoot, otherTree);
    expect(readStore(first, fiberRoot)).toBe(2);
    expect(readStore(second, fiberRoot)).toBe(2);
    exitStoreRender();
  });
  assertLog([earlier, later, later]);
  expect(commits).toEqual([
    [earlier, earlier],
    [earlier, earlier],
    [later, later],
    [later, later],
  ]);
  expect(isStoreRenderInvalid(fiberRoot, otherTree)).toBe(true);
});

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
it('an urgent first reader waits to show a write until its action settles', async () => {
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
  assertLog([0, 0]);
  expect(commits).toEqual([[0, 0]]);
  await act(() => resolve());
  assertLog([1, 1]);
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
  ]);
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
it('a pending store write can unblock a first read that suspended at the shell', async () => {
  const initial = new Promise(() => {});
  store = React.unstable_createStore(initial);
  let finish;
  const action = new Promise(resolve => {
    finish = resolve;
  });
  function Page() {
    return React.use(React.use(store));
  }
  await act(() => root.render('previous page'));
  await act(() => {
    React.startTransition(() => {
      store.update(Promise.resolve('new page'));
      return action;
    });
  });
  await act(() => root.render(<Page />));
  expect(root).toMatchRenderedOutput('previous page');

  // The initial resource never settles. Only the pending write can retry
  // the page, which has yet to commit and register its subscription.
  await act(() => finish());
  expect(root).toMatchRenderedOutput('new page');
});

// @gate enableStore
it('a first reader waits for both overlapping actions to finish', async () => {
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
  assertLog(['', '']);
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
    ['', ''],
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
it('does not publish an unread transition ahead of its subscribed companion', async () => {
  const parent = React.unstable_createStore(0);
  const detail = React.unstable_createStore(0);
  let reveal;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function Screen() {
    const [visible, show] = React.useState(false);
    reveal = () => show(true);
    const left = React.use(parent);
    if (left === 2) React.use(resource);
    const right = visible ? React.use(detail) : 'hidden';
    React.useLayoutEffect(() => {
      commits.push([left, right]);
    });
    return null;
  }
  function write(value) {
    React.startTransition(() => {
      parent.update(value);
      detail.update(value);
    });
  }
  await act(() => root.render(<Screen />));
  await act(() => write(1));
  await act(() => write(2));
  expect(detail._owner).toBe(null);
  expect(detail._transition).toBe(2);
  expect(detail._committed).toBe(0);
  expect(detail._sync).toBe(0);

  // The first read needs the completed write, even though the detail
  // had no reader for either transition.
  await act(() => noop.flushSync(reveal));
  expect(detail._committed).toBe(1);
  expect(detail._sync).toBe(1);
  expect(commits).toEqual([
    [0, 'hidden'],
    [1, 'hidden'],
    [1, 1],
  ]);
  await act(() => resolve());
  expect(commits).toEqual([
    [0, 'hidden'],
    [1, 'hidden'],
    [1, 1],
    [2, 2],
  ]);
});

// @gate enableStore
it('skips a standalone transition when the first reader mounts urgently in the same event', async () => {
  store = React.unstable_createStore(1);
  await act(() => {
    React.startTransition(() => store.update(2));
    noop.flushSync(() => root.render(<Pair />));
    expect(commits).toEqual([[1, 1]]);
  });
  assertLog([1, 1, 2, 2]);
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
});

// @gate enableStore
it('a first reader joins the pending work of a synchronous useTransition callback', async () => {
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
    expect(commits).toEqual([[1, 1]]);
  });
  assertLog([1, 1, 2, 2]);
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
});

async function checkNested(afterAwait) {
  store = React.unstable_createStore(1);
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
  await act(() => noop.flushSync(() => root.render(<Pair />)));
  expect(commits).toEqual([[1, 1]]);
  assertLog([1, 1]);
  await act(() => finish());
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
  assertLog([2, 2]);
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
it('keeps an equal hook update entangled after a store write on the same component', async () => {
  async function check(source) {
    const tree = noop.createRoot();
    let write;
    let setCompanion;
    let setBlocked;
    let resolve;
    const pending = new Promise(r => (resolve = r));

    function CompanionReader() {
      const [state, setState] = React.useState(0);
      const [companion, set] = React.useState(0);
      write = source === null ? setState : source.update;
      setCompanion = set;
      const value = source === null ? state : React.use(source);
      return value + '/' + companion;
    }

    function Sibling() {
      const [blocked, set] = React.useState(false);
      setBlocked = set;
      if (blocked) React.use(pending);
      return null;
    }

    await act(() =>
      tree.render(
        <>
          <CompanionReader />
          <Sibling />
        </>,
      ),
    );
    await act(() =>
      React.startTransition(() => {
        write(1);
        // The reader already has work, so this equal update joins the transition.
        setCompanion(0);
        setBlocked(true);
      }),
    );
    expect(tree).toMatchRenderedOutput('0/0');

    await act(() => React.startTransition(() => setCompanion(1)));
    expect(tree).toMatchRenderedOutput('0/0');

    await act(() => resolve());
    expect(tree).toMatchRenderedOutput('1/1');
  }

  await check(null);
  await check(React.unstable_createStore(0));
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
it('keeps making progress while transition writes arrive between siblings', async () => {
  store = React.unstable_createStore(0, add);
  await act(() => root.render(<Pair />));
  assertLog([0, 0]);
  await act(async () => {
    for (let i = 1; i <= 12; i++) {
      React.startTransition(() => store.update(1));
      // Deliver one write per sibling, faster than the pair can render.
      await waitFor([expect.any(Number)]);
    }
    expect(commits.length).toBeGreaterThan(1);
  });
  assertLog([12, 12]);
  for (let i = 1; i < commits.length; i++) {
    expect(commits[i][0]).toBe(commits[i][1]);
    expect(commits[i][0]).toBeGreaterThan(commits[i - 1][0]);
  }
  expect(commits[commits.length - 1]).toEqual([12, 12]);
});

// @gate enableStore
it('starts an urgent reduction from the committed value after a transition yields', async () => {
  store = React.unstable_createStore(0, add);
  await act(() => root.render(<Pair />));
  assertLog([0, 0]);
  await act(async () => {
    React.startTransition(() => store.update(1));
    await waitFor([1]);
    React.startTransition(() => store.update(2));
    noop.flushSync(() => store.update(10));
  });
  assertLog([10, 10, 13, 13]);
  expect(commits).toEqual([
    [0, 0],
    [10, 10],
    [13, 13],
  ]);
});

// @gate enableStore
it('finishes the earlier store and hook writes together when the hook renders after a yield', async () => {
  store = React.unstable_createStore(0, add);
  let setCount;
  function Companion() {
    const [count, set] = React.useState(0);
    setCount = set;
    const value = React.use(store);
    React.useLayoutEffect(() => {
      commits.push([root.getChildren()[0].prop, value, count]);
    });
    return count;
  }
  function update() {
    React.startTransition(() => {
      store.update(1);
      setCount(x => x + 1);
    });
  }
  await act(() =>
    root.render(
      <>
        <Reader />
        <Companion />
      </>,
    ),
  );
  assertLog([0]);
  await act(async () => {
    update();
    await waitFor([1]);
    update();
    update();
  });
  assertLog([3]);
  expect(commits).toEqual([
    [0, 0, 0],
    [1, 1, 1],
    [3, 3, 3],
  ]);
});

// @gate enableStore
it('retries with a newer transition if the earlier sibling suspends after the yield', async () => {
  const blocked = new Promise(() => {});
  store = React.unstable_createStore(0);
  function Detail() {
    const value = React.use(store);
    if (value === 1) React.use(blocked);
    React.useLayoutEffect(() => {
      commits.push([root.getChildren()[0].prop, value]);
    });
    return value;
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="loading">
        <Reader />
        <Detail />
      </React.Suspense>,
    ),
  );
  assertLog([0]);
  await act(async () => {
    React.startTransition(() => store.update(1));
    await waitFor([1]);
    React.startTransition(() => store.update(2));
  });
  assertLog([2]);
  expect(commits).toEqual([
    [0, 0],
    [2, 2],
  ]);
});

// @gate enableStore
it('preserves the ordinary slot when a combined render is superseded', async () => {
  const blocked = new Promise(() => {});
  store = React.unstable_createStore(0, add);
  function Screen() {
    const value = React.use(store);
    if (value === 1) React.use(blocked);
    return <Pair />;
  }
  await act(() => root.render(<Screen />));
  assertLog([0, 0]);
  await act(() => store.update(1));
  await act(async () => {
    React.startTransition(() => store.update(10));
    await waitFor([11]);
    React.startTransition(() => store.update(100));
    expect(store._sync).toBe(1);
  });
  assertLog([111, 111]);
  expect(commits).toEqual([
    [0, 0],
    [111, 111],
  ]);
});

// @gate enableStore
it('keeps an equal write in a reused lane entangled with its companion', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  const requestLane = jest
    .spyOn(scheduler, 'requestTransitionLane')
    .mockReturnValue(lane);
  store = React.unstable_createStore(0);
  let block;
  let resolve;
  const pending = new Promise(r => {
    resolve = r;
  });
  function App() {
    const value = React.use(store);
    const [blocked, setBlocked] = React.useState(false);
    block = setBlocked;
    if (value === 1 && !blocked) Scheduler.log(1);
    if (blocked) React.use(pending);
    React.useLayoutEffect(() => {
      commits.push([value, blocked]);
    });
    return <span prop={value} />;
  }

  await act(() => root.render(<App />));
  await act(async () => {
    React.startTransition(() => store.update(1));
    await waitFor([1]);
    React.startTransition(() => {
      store.update(1);
      block(true);
    });
  });
  requestLane.mockReturnValue(lane << 1);
  await act(() => React.startTransition(() => store.update(3)));
  expect(commits).toEqual([
    [0, false],
    [1, false],
  ]);
  await act(() => resolve());
  expect(commits).toEqual([
    [0, false],
    [1, false],
    [3, true],
  ]);
});

// @gate enableStore
it('preserves an ordinary write when another store reuses the active lane', async () => {
  await checkOrdinaryWriteInReusedLane(true, noop.idleUpdates);
});

// @gate enableStore
it('preserves an ordinary write to an unread store when the lane is reused', async () => {
  await checkOrdinaryWriteInReusedLane(false, fn => fn());
});

async function checkOrdinaryWriteInReusedLane(initiallyObserved, schedule) {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const a = React.unstable_createStore(0);
  const b = React.unstable_createStore(0, (n, delta) => n + delta);
  let committed;
  let setCount, block, resolve;
  const pending = new Promise(r => {
    resolve = r;
  });
  function First() {
    const value = React.use(a);
    if (value === 1) Scheduler.log(1);
    React.useLayoutEffect(() => {
      committed = value;
    });
    return null;
  }
  function Second() {
    const [count, set] = React.useReducer((n, delta) => n + delta, 0);
    const [blocked, setBlocked] = React.useState(false);
    setCount = set;
    block = setBlocked;
    if (count === 1 || blocked) React.use(pending);
    const value = initiallyObserved || count !== 0 ? React.use(b) : null;
    return value + '/' + count;
  }
  function change(n) {
    b.update(n);
    setCount(n);
  }
  await act(() =>
    root.render(
      <>
        <First />
        <Second />
      </>,
    ),
  );
  await act(() => schedule(() => change(1)));
  await act(async () => {
    React.startTransition(() => a.update(1));
    await waitFor([1]);
    React.startTransition(() => {
      change(10);
      block(true);
    });
  });
  Scheduler.unstable_clearLog();
  // The first transition can publish while the later one is still blocked.
  expect(committed).toBe(1);
  await act(() => noop.flushSync(() => change(100)));
  Scheduler.unstable_clearLog();
  expect(root).toMatchRenderedOutput('101/101');
  await act(() => resolve());
  Scheduler.unstable_clearLog();
  expect(root).toMatchRenderedOutput('111/111');
}

// @gate enableStore
it('two stores observed throughout the yield commit matching revisions', async () => {
  await checkSubscriptionLifetime('continuous');
});

// @gate enableStore
it('a first reader after a yield sees the same revision as its parent', async () => {
  await checkSubscriptionLifetime('first read');
});

// @gate enableStore
it('a remount after a subscription gap sees the revision committed by its parent', async () => {
  await checkSubscriptionLifetime('remount');
});

// @gate enableStore
it('keeps the first reader consistent across commits of two plain transitions', async () => {
  await checkSubscriptionLifetime('first read', false);
});

// @gate enableStore
it('a first reader after a yield sees the earlier write when its lane is reused', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  await checkSubscriptionLifetime('first read', false);
});

// @gate enableStore
it('can finish a tree prepared before the root received its first store write', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const detail = React.unstable_createStore(0);
  let setRevision;
  let finish;
  const action = new Promise(resolve => {
    finish = resolve;
  });
  function Detail({revision}) {
    const value = React.use(detail);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return null;
  }
  function App() {
    const [revision, set] = React.useState(null);
    setRevision = set;
    if (revision === null) return null;
    Scheduler.log(revision);
    return <Detail revision={revision} />;
  }
  await act(() => root.render(<App />));
  await act(async () => {
    React.startTransition(() => setRevision(0));
    await waitFor([0]);
    // The parent selected 0 before the root had any store work. The first
    // read in the child belongs to that tree, even if the lane is reused.
    React.startTransition(() => {
      detail.update(1);
      setRevision(1);
      return action;
    });
  });
  expect(commits).toEqual([[0, 0]]);
  await act(() => finish());
  assertLog([1]);
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
  ]);
});

async function checkSubscriptionLifetime(lifetime, holdSecond = true) {
  const detail = React.unstable_createStore(0);
  const screen = React.unstable_createStore(0);
  let reveal;
  let resolve;
  const pending = new Promise(r => {
    resolve = r;
  });
  function Detail({revision}) {
    const value = React.use(detail);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  function App() {
    const revision = React.use(screen);
    const [visible, setVisible] = React.useState(false);
    reveal = setVisible;
    Scheduler.log(revision);
    const hidden =
      (lifetime === 'first read' && revision === 0) ||
      (lifetime === 'remount' && revision === 1 && !visible);
    return hidden ? 'hidden' : <Detail revision={revision} />;
  }
  function write(revision) {
    screen.update(revision);
    detail.update(revision);
  }
  await act(() => root.render(<App />));
  assertLog([0]);
  commits.length = 0;
  await act(async () => {
    React.startTransition(() => write(1));
    await waitFor([1]);
    React.startTransition(() => {
      write(2);
      if (holdSecond) return pending;
    });
  });
  assertLog(holdSecond ? [] : [2]);
  if (lifetime === 'remount') {
    expect(root).toMatchRenderedOutput('hidden');
    await act(() => noop.flushSync(() => reveal(true)));
    assertLog([1]);
  }
  if (holdSecond) {
    expect(root).toMatchRenderedOutput('1/1');
    await act(() => resolve());
    assertLog([2]);
  }
  expect(root).toMatchRenderedOutput('2/2');
  expect(commits).toEqual([
    [1, 1],
    [2, 2],
  ]);
}

async function mountConditionalReader(resource) {
  const detail = React.unstable_createStore(0, add);
  let dispatch;
  let reveal;
  function App() {
    const [total, setTotal] = React.useReducer(add, 0);
    const [visible, setVisible] = React.useState(false);
    dispatch = setTotal;
    reveal = () => setVisible(true);
    if (resource && total === 1) React.use(resource);
    return total + '/' + (visible ? React.use(detail) : 'hidden');
  }
  await act(() => root.render(<App />));
  return {detail, dispatch, reveal};
}

function countItems(count, action) {
  if (action === 'create') return 0;
  if (count === null) throw Error('Create the list first');
  return count + action;
}

// @gate enableStore
it('waits for a prerequisite when both writes precede the first renderer', async () => {
  jest.resetModules();
  React = require('react');
  const badge = React.unstable_createStore(null);
  const items = React.unstable_createStore(null, countItems);
  let finish;
  const pending = new Promise(resolve => (finish = resolve));
  React.startTransition(() => {
    badge.update(0);
    items.update('create');
    return pending;
  });
  // The badge can advance immediately, but the count needs the list created
  // by the pending Action. The first reader must wait for both.
  badge.update(1);
  items.update(1);

  noop = require('react-noop-renderer');
  ({act} = require('internal-test-utils'));
  root = noop.createRoot();
  function List() {
    const pair = React.use(badge) + '/' + React.use(items);
    React.useLayoutEffect(() => {
      commits.push(pair);
    });
    return pair;
  }
  await act(() => noop.flushSync(() => root.render(<List />)));
  expect(root).toMatchRenderedOutput(null);
  await act(() => finish());
  expect(commits).toEqual(['1/1']);
});

// @gate enableStore
it('waits to publish a dependent edit together with its companion state', async () => {
  store = React.unstable_createStore(null, countItems);
  let finish;
  const pending = new Promise(resolve => {
    finish = resolve;
  });
  let addItems;
  function List() {
    const [badge, setBadge] = React.useState(0);
    addItems = n => {
      setBadge(count => count + n);
      store.update(n);
    };
    const count = React.use(store) ?? 0;
    React.useLayoutEffect(() => {
      commits.push([count, badge]);
    });
    return count + '/' + badge;
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="loading">
        <List />
      </React.Suspense>,
    ),
  );
  await act(() => {
    React.startTransition(() => {
      store.update('create');
      return pending;
    });
  });
  // Both edits require the list created by the transition. Keep the old
  // screen until the list and badge can advance together.
  await act(() => noop.flushSync(() => addItems(1)));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => noop.flushSync(() => addItems(2)));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('3/3');
  for (let i = 0; i < commits.length; i++) {
    const [count, badge] = commits[i];
    expect(count).toBe(badge);
  }
});

// @gate enableStore
it('can remove a reader while its edit waits for a prerequisite', async () => {
  store = React.unstable_createStore(null, countItems);
  let finish;
  const pending = new Promise(resolve => {
    finish = resolve;
  });
  let setBadge;
  function List({show}) {
    const [badge, update] = React.useState(0);
    setBadge = update;
    const count = show ? (React.use(store) ?? 0) : 'hidden';
    return count + '/' + badge;
  }
  await act(() => root.render(<List show={true} />));
  await act(() => {
    React.startTransition(() => {
      store.update('create');
      return pending;
    });
  });
  await act(() =>
    noop.flushSync(() => {
      store.update(1);
      setBadge(1);
      root.render(<List show={false} />);
    }),
  );
  expect(root).toMatchRenderedOutput('hidden/1');
  // The badge has already committed. Revealing the count now needs the
  // transition, even though the urgent lane has been consumed.
  await act(() => noop.flushSync(() => root.render(<List show={true} />)));
  expect(root).toMatchRenderedOutput('hidden/1');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('a first reader includes an urgent reduction while its companion transition is pending', async () => {
  const {detail, dispatch, reveal} = await mountConditionalReader();
  function write(delta) {
    dispatch(delta);
    detail.update(delta);
  }
  let resolve;
  await act(() => {
    React.startTransition(async () => {
      write(10);
      await new Promise(r => (resolve = r));
    });
  });
  await act(() =>
    noop.flushSync(() => {
      write(1);
      reveal();
    }),
  );
  expect(root).toMatchRenderedOutput('1/1');
  await act(() => resolve());
  expect(root).toMatchRenderedOutput('11/11');
});

// @gate enableStore
it('a first reader skips idle work while its companion hook update is pending', async () => {
  const {detail, dispatch, reveal} = await mountConditionalReader();
  await act(() => {
    noop.idleUpdates(() => {
      dispatch(1);
      detail.update(1);
    });
    noop.flushSync(reveal);
    expect(root).toMatchRenderedOutput('0/0');
  });
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('a first reader flushed inside a transition skips a write from its nested scope', async () => {
  const {detail, dispatch, reveal} = await mountConditionalReader();
  await act(() => {
    React.startTransition(() => {
      React.startTransition(() => detail.update(1));
      // The hook update hasn't scheduled the root yet.
      noop.flushSync(reveal);
      dispatch(1);
    });
    expect(root).toMatchRenderedOutput('0/0');
  });
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('keeps unread and hook writes from separate scopes of the same event together', async () => {
  const {detail, dispatch, reveal} = await mountConditionalReader();
  await act(() => {
    React.startTransition(() => detail.update(1));
    React.startTransition(() => dispatch(1));
    noop.flushSync(reveal);
    expect(root).toMatchRenderedOutput('0/0');
  });
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('revealing two unread stores skips their shared transition when only one has an urgent write', async () => {
  await checkUnreadPair(false);
});

// @gate enableStore
it('keeps a transition to two unread stores together after a sync flush in the same event', async () => {
  await checkUnreadPair(true);
});

async function checkUnreadPair(flushMount) {
  const visible = React.unstable_createStore(flushMount);
  const left = React.unstable_createStore(-1, add);
  const right = React.unstable_createStore(0, add);
  function App() {
    const pair = React.use(visible) ? [React.use(left), React.use(right)] : [];
    React.useLayoutEffect(() => {
      commits.push(pair);
    });
    return null;
  }
  if (!flushMount) {
    await act(() => root.render(<App />));
  }
  await act(() => {
    if (flushMount) {
      noop.flushSync(() => {
        visible.update(false);
        root.render(<App />);
      });
    }
    React.startTransition(() => {
      right.update(1);
      left.update(1);
    });
    noop.discreteUpdates(() => {
      // Only the reveal schedules React work. Neither counter has a reader.
      left.update(1);
      visible.update(true);
    });
  });
  expect(commits).toEqual([[], [0, 0], [1, 1]]);
}

// @gate enableStore
it('does not replay an old value after an unrelated Action settles', async () => {
  const count = React.unstable_createStore(0);
  const detail = React.unstable_createStore('old');
  let finish;
  function Count() {
    return React.use(count);
  }
  function Detail() {
    const value = React.use(detail);
    React.useLayoutEffect(() => {
      commits.push(value);
    });
    return value;
  }
  await act(() => root.render(<Count />));
  await act(() =>
    React.startTransition(() => new Promise(resolve => (finish = resolve))),
  );
  await act(() => noop.flushSync(() => count.update(1)));
  // Neither this root nor the pending Action has read or written detail.
  await act(() => detail.update('new'));
  await act(() => finish());
  await act(() => noop.flushSync(() => root.render(<Detail />)));
  expect(commits).toEqual(['new']);
});

// @gate enableStore
it('keeps two unread stores together when one has a pending write from an earlier event', async () => {
  const left = React.unstable_createStore(0);
  const right = React.unstable_createStore(0);
  let block;
  let reveal;
  let resolve;
  const pending = new Promise(r => (resolve = r));
  function App() {
    const [blocked, setBlocked] = React.useState(false);
    const [visible, setVisible] = React.useState(false);
    block = setBlocked;
    reveal = setVisible;
    if (blocked) React.use(pending);
    const pair = visible ? React.use(left) + '/' + React.use(right) : null;
    React.useLayoutEffect(() => {
      if (pair !== null) commits.push(pair);
    });
    return pair;
  }
  await act(() => root.render(<App />));
  await act(() =>
    React.startTransition(() => {
      block(true);
      right.update(1);
    }),
  );
  // This event schedules no hook update. The write to right connects it to
  // the suspended transition, including the write to left that came first.
  await act(() =>
    React.startTransition(() => {
      left.update(2);
      right.update(2);
    }),
  );
  await act(() => noop.flushSync(() => reveal(true)));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => resolve());
  expect(commits).toEqual(['0/0', '2/2']);
});

// @gate enableStore
it('a reader taking ownership skips a transition its root has yet to commit', async () => {
  await checkOwnershipTransfer('published');
});

// @gate enableStore
it('an equal write in the current owner updates the ordinary slot for its next owner', async () => {
  await checkOwnershipTransfer('equal');
});

// @gate enableStore
it('the next owner starts from its own previous commit while the old owner is suspended', async () => {
  await checkOwnershipTransfer('suspended');
});

async function checkOwnershipTransfer(previous) {
  const detail = React.unstable_createStore(0);
  const first = noop.createRoot();
  let resolve;
  const resource = new Promise(r => (resolve = r));
  let reveal;
  let block;
  let write;
  function CurrentOwner() {
    const value = React.use(detail);
    if (previous === 'suspended' && value > 0) React.use(resource);
    return value;
  }
  function NextOwner() {
    const [revision, setRevision] = React.useState(0);
    const [blocked, setBlocked] = React.useState(false);
    const [visible, setVisible] = React.useState(false);
    write = n => {
      detail.update(n);
      setRevision(n);
    };
    block = () => setBlocked(true);
    reveal = () => setVisible(true);
    if (blocked) React.use(resource);
    const value = visible ? React.use(detail) : null;
    React.useLayoutEffect(() => {
      if (visible) commits.push([revision, value]);
    });
    return revision + '/' + value;
  }

  await act(() => root.render(<NextOwner />));
  if (previous !== 'equal') await act(() => first.render(<CurrentOwner />));
  if (previous === 'suspended') {
    await act(() => React.startTransition(() => write(1)));
    expect(first).toMatchRenderedOutput('0');
    expect(root).toMatchRenderedOutput('1/null');
  }

  const next = previous === 'suspended' ? 2 : 1;
  await act(() =>
    React.startTransition(() => {
      block();
      write(next);
    }),
  );
  if (previous === 'equal') {
    // The next owner already has a pending transition. Repeating the write
    // urgently changes its ordinary value even though the old owner shows 1.
    await act(() => first.render(<CurrentOwner />));
    expect(first).toMatchRenderedOutput('1');
    await act(() => noop.flushSync(() => write(1)));
  }
  await act(() => first.render(null));
  await act(() => noop.flushSync(reveal));
  const expected = previous === 'published' ? 0 : 1;
  expect(root).toMatchRenderedOutput(expected + '/' + expected);
  await act(() => resolve());
  expect(root).toMatchRenderedOutput(next + '/' + next);
  for (let i = 0; i < commits.length; i++) {
    expect(commits[i][0]).toBe(commits[i][1]);
  }
}

// @gate enableStore
it('a first reader joins its own root when a transition also schedules another root', async () => {
  const other = noop.createRoot();
  const {detail, dispatch, reveal} = await mountConditionalReader();
  await act(() => {
    React.startTransition(() => {
      other.render('unrelated');
      detail.update(1);
      dispatch(1);
    });
    noop.flushSync(reveal);
    expect(root).toMatchRenderedOutput('0/0');
  });
  expect(other).toMatchRenderedOutput('unrelated');
  expect(root).toMatchRenderedOutput('1/1');
});

async function checkActionAcrossAwait(storeFirst) {
  const {detail, dispatch, reveal} = await mountConditionalReader();
  const writeStore = () => detail.update(1);
  const writeHook = () => dispatch(1);
  const before = storeFirst ? writeStore : writeHook;
  const after = storeFirst ? writeHook : writeStore;
  let resume;
  let finish;
  await act(() => {
    React.startTransition(async () => {
      before();
      await new Promise(r => (resume = r));
      React.startTransition(after);
      await new Promise(r => (finish = r));
    });
  });
  await act(() => resume());
  await act(() => noop.flushSync(reveal));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('1/1');
}

// @gate enableStore
it('a first reader waits for the companion hook dispatched after an await', async () => {
  await checkActionAcrossAwait(true);
});

// @gate enableStore
it('a first read of a store written after an await waits for the earlier hook update', async () => {
  await checkActionAcrossAwait(false);
});

// @gate enableStore
it('links a first store write after await to a hook in a suspended root', async () => {
  const revision = React.unstable_createStore(0);
  const pendingResource = new Promise(() => {});
  let resource = null;
  let finishAction;
  const response = new Promise(resolve => (finishAction = resolve));
  let show;
  let setRevision;
  function App() {
    const [shown, setShown] = React.useState(false);
    show = setShown;
    if (!shown && resource !== null) React.use(resource);
    const [version, setVersion] = React.useState(0);
    setRevision = setVersion;
    const detail = shown ? React.use(revision) : null;
    React.useLayoutEffect(() => {
      commits.push([version, detail]);
    });
    return version + '/' + detail;
  }
  await act(() => root.render(<App />));
  resource = pendingResource;
  await act(() =>
    React.startTransition(async () => {
      setRevision(1);
      await response;
      React.startTransition(() => revision.update(1));
    }),
  );
  // The root suspended on the resource before reaching the hook. Finishing
  // the Action won't ping it. The urgent reveal must still skip both writes.
  await act(() => finishAction());
  await act(() => noop.flushSync(() => show(true)));
  expect(commits).toEqual([
    [0, null],
    [0, 0],
    [1, 1],
  ]);
});

// @gate enableStore
it('keeps an unread write pending when its action settles but the companion still suspends', async () => {
  let resolve;
  const resource = new Promise(r => (resolve = r));
  const {detail, dispatch, reveal} = await mountConditionalReader(resource);
  let finish;
  await act(() => {
    React.startTransition(async () => {
      detail.update(1);
      await new Promise(r => (finish = r));
      React.startTransition(() => dispatch(1));
    });
  });
  await act(() => finish());
  await act(() => noop.flushSync(reveal));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => resolve());
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('publishes an ordinary action result with the store reduction that includes its predecessor', async () => {
  const total = React.unstable_createStore(0, (prev, n) => prev + n);
  let dispatch;
  function action(prev, n) {
    total.update(n);
    return prev + n;
  }
  function App() {
    const [result, send] = React.useActionState(action, 0);
    dispatch = send;
    const value = React.use(total);
    React.useLayoutEffect(() => {
      commits.push([result, value]);
    });
    return result + '/' + value;
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => dispatch(1));
    // The next callback receives 1 even though the current screen shows 0.
    noop.flushSync(() => dispatch(10));
  });
  expect(root).toMatchRenderedOutput('11/11');
  commits.forEach(([result, value]) => {
    expect(value).toBe(result);
  });
});

// @gate enableStore
it('publishes an ordinary action without waiting for an unrelated store transition', async () => {
  const count = React.unstable_createStore(0);
  const detail = React.unstable_createStore(0);
  let dispatch;
  let finish;
  function action(_, n) {
    count.update(n);
    return n;
  }
  function App() {
    const [result, send] = React.useActionState(action, 0);
    dispatch = send;
    return result + '/' + React.use(count);
  }
  await act(() => root.render(<App />));
  await act(() =>
    noop.flushSync(() => {
      dispatch(1);
      // The callback returned before this transition started.
      React.startTransition(() => {
        detail.update(1);
        return new Promise(resolve => (finish = resolve));
      });
    }),
  );
  expect(root).toMatchRenderedOutput('1/1');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('skips a pending reducer edit when an ordinary action writes no stores', async () => {
  const total = React.unstable_createStore(0, (prev, n) => prev + n);
  let dispatch;
  let finish;
  function App() {
    const [result, send] = React.useActionState((_, n) => n, 0);
    dispatch = send;
    return result + '/' + React.use(total);
  }
  await act(() => root.render(<App />));
  await act(() =>
    React.startTransition(() => {
      total.update(1);
      return new Promise(resolve => (finish = resolve));
    }),
  );
  await act(() =>
    noop.flushSync(() => {
      dispatch(1);
      // This edit can apply to the committed total while the +1 is pending.
      total.update(10);
    }),
  );
  expect(root).toMatchRenderedOutput('1/10');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('1/11');
});

// @gate enableStore
it('pairs an ordinary action result with a first store read when the callback starts a transition', async () => {
  const detail = React.unstable_createStore(0);
  let dispatch;
  let finish;
  function action(_, n) {
    React.startTransition(() => {
      detail.update(n);
      return new Promise(resolve => (finish = resolve));
    });
    return n;
  }
  function App() {
    const [result, send] = React.useActionState(action, 0);
    dispatch = send;
    if (result === 0) return 'hidden';
    return result + '/' + React.use(detail);
  }
  await act(() => root.render(<App />));
  await act(() => dispatch(1));
  expect(root).toMatchRenderedOutput('hidden');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('1/1');
});

// @gate enableStore
it('publishes an inherited field of an action result with its store write', async () => {
  const count = React.unstable_createStore(0);
  let dispatch;
  function action(previous, field) {
    if (field === 'count') count.update(1);
    return {...previous, [field]: 1};
  }
  function App() {
    const [result, send] = React.useActionState(action, {count: 0, page: 0});
    dispatch = send;
    const value = result.page === 1 ? React.use(count) : null;
    React.useLayoutEffect(() => {
      if (value !== null) commits.push([result.count, value]);
    });
    return result.page;
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => dispatch('count'));
    // This result already includes the count from the first callback.
    noop.flushSync(() => dispatch('page'));
  });
  expect(root).toMatchRenderedOutput('1');
  expect(commits).toContainEqual([1, 1]);
  for (let i = 0; i < commits.length; i++) {
    const [result, value] = commits[i];
    expect(value).toBe(result);
  }
});

// @gate enableStore
it('includes the store write beside a skipped idle action when a later result inherits it', async () => {
  const count = React.unstable_createStore(0);
  let dispatch;
  function App() {
    const [result, send] = React.useActionState(
      (previous, field) => ({...previous, [field]: 1}),
      {count: 0, page: 0},
    );
    dispatch = send;
    const value = React.use(count);
    React.useLayoutEffect(() => {
      commits.push([result.count, value]);
    });
    return result.page;
  }
  await act(() => root.render(<App />));
  await act(() => {
    noop.idleUpdates(() => {
      dispatch('count');
      count.update(1);
    });
    noop.flushSync(() => dispatch('page'));
  });
  expect(root).toMatchRenderedOutput('1');
  expect(commits).toContainEqual([1, 1]);
  for (let i = 0; i < commits.length; i++) {
    const [result, value] = commits[i];
    expect(value).toBe(result);
  }
});

// @gate enableStore
it('a queued action publishes an unread store write with its useActionState result', async () => {
  const detail = React.unstable_createStore(0);
  let dispatch;
  let reveal;
  let finishFirst;
  let finishSecond;
  async function action(previous, next) {
    if (next === 1) {
      await new Promise(r => (finishFirst = r));
    } else {
      detail.update(next);
      await new Promise(r => (finishSecond = r));
    }
    return next;
  }
  function App() {
    const [revision, update] = React.useActionState(action, 0);
    const [visible, setVisible] = React.useState(false);
    dispatch = update;
    reveal = () => setVisible(true);
    const value = visible ? React.use(detail) : 'hidden';
    React.useLayoutEffect(() => {
      if (visible) commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => {
      dispatch(1);
      dispatch(2);
    });
  });
  // The second action writes after the event that enqueued its hook update.
  await act(() => finishFirst());
  await act(() => noop.flushSync(reveal));
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => finishSecond());
  expect(root).toMatchRenderedOutput('2/2');
  expect(commits).toEqual([
    [0, 0],
    [2, 2],
  ]);
});

// @gate enableStore
it('pairs an unread store with a discrete action queued behind an async action', async () => {
  store = React.unstable_createStore(0);
  let finish;
  const first = new Promise(r => (finish = r));
  let resolve;
  const resource = new Promise(r => (resolve = r));
  let dispatch;
  let reveal;
  function action(_, next) {
    if (next === 1) return first;
    store.update(next);
    return next;
  }
  function App() {
    const [result, update] = React.useActionState(action, 0);
    const [visible, setVisible] = React.useState(false);
    dispatch = update;
    reveal = () => setVisible(true);
    if (result === 2) React.use(resource);
    const value = visible ? React.use(store) : null;
    React.useLayoutEffect(() => {
      if (visible) commits.push([result, value]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => dispatch(1)));
  await act(() => noop.discreteUpdates(() => dispatch(2)));
  // The second action writes after the discrete event, at default priority.
  await act(() => finish(0));
  await act(() => React.startTransition(reveal));
  await act(() => resolve());
  expect(root).toMatchRenderedOutput('2');
  commits.forEach(([result, value]) => {
    expect(value).toBe(result);
  });
});

// @gate enableStore
it('pairs a queued result with its first store read when retrying a fallback', async () => {
  const detail = React.unstable_createStore(0);
  let finish;
  const first = new Promise(r => (finish = r));
  let dispatch;
  function action(previous, revision) {
    if (revision === 1) {
      return first.then(() => {
        React.startTransition(() => detail.update(revision));
        return revision;
      });
    }
    detail.update(revision);
    return revision;
  }
  function App() {
    const [revision, send] = React.useActionState(action, 0);
    dispatch = send;
    const value = revision === 0 ? null : React.use(detail);
    React.useLayoutEffect(() => {
      if (value !== null) commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  await act(() => {
    root.render(
      <React.Suspense fallback="waiting">
        <App />
      </React.Suspense>,
    );
  });
  await act(() => React.startTransition(() => dispatch(1)));
  await act(() => noop.flushSync(() => dispatch(2)));
  expect(root).toMatchRenderedOutput('waiting');
  // Let the retry commit before any further renders can catch up.
  Scheduler.unstable_advanceTime(500);
  await act(() => finish());
  expect(root).toMatchRenderedOutput('2/2');
  commits.forEach(([revision, value]) => {
    expect(value).toBe(revision);
  });
});

// @gate enableStore
it('keeps a queued result paired when a pending Action restores the committed value', async () => {
  const detail = React.unstable_createStore(0);
  let dispatch;
  let finishFirst;
  let finishOuter;
  function action(previous, value) {
    if (value === null) return new Promise(resolve => (finishFirst = resolve));
    detail.update(value);
    return value;
  }
  function App() {
    const [result, send] = React.useActionState(action, 0);
    dispatch = send;
    const value = React.use(detail);
    React.useLayoutEffect(() => {
      commits.push([result, value]);
    });
    return result + '/' + value;
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="Loading">
        <App />
      </React.Suspense>,
    ),
  );
  await act(() =>
    React.startTransition(() => {
      dispatch(null);
      return new Promise(resolve => (finishOuter = resolve));
    }),
  );
  await act(() => {
    dispatch(1);
    React.startTransition(() => dispatch(0));
  });
  // Both callbacks run while the outer Action still holds the transition.
  // The ordinary result is 1, even though the complete value is back to 0.
  await act(() => finishFirst(0));
  await act(() => finishOuter());
  expect(root).toMatchRenderedOutput('0/0');
  commits.forEach(([result, value]) => {
    expect(value).toBe(result);
  });
});

// @gate enableStore
it('keeps a restored value paired while another queue finishes an ordinary result', async () => {
  const left = React.unstable_createStore(0);
  const right = React.unstable_createStore(0);
  let finishFirst;
  let finishLast;
  let sendLeft;
  let sendRight;
  let show;
  const first = new Promise(resolve => (finishFirst = resolve));
  const last = new Promise(resolve => (finishLast = resolve));

  function App() {
    const [visible, update] = React.useState(false);
    show = update;
    const [result, send] = React.useActionState((_, n) => {
      left.update(n);
      return n === 0 ? last.then(() => n) : n;
    }, 0);
    sendLeft = send;
    const value = visible ? React.use(left) : null;
    React.useLayoutEffect(() => {
      if (visible) commits.push([result, value]);
    });
    return <Other />;
  }
  function Other() {
    const [, send] = React.useActionState((_, wait) => {
      right.update(1);
      return wait ? first.then(() => 1) : 1;
    }, 0);
    sendRight = send;
    return React.use(right);
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="wait">
        <App />
      </React.Suspense>,
    ),
  );
  await act(async () => {
    React.startTransition(() => {
      sendRight(true);
      show(true);
    });
    await Promise.resolve();
    finishFirst();
    await Promise.resolve();
    // These callbacks restore the committed store value while the second
    // result still waits. The other queue can now schedule an ordinary reveal.
    React.startTransition(() => sendLeft(1));
    await Promise.resolve();
    React.startTransition(() => sendLeft(0));
    await Promise.resolve();
    noop.flushSync(() => {
      sendRight(false);
      show(true);
    });
    await Promise.resolve();
    noop.flushSync(() => show(true));
    await Promise.resolve();
    finishLast();
  });
  expect(commits[commits.length - 1]).toEqual([0, 0]);
  commits.forEach(([result, value]) => {
    expect(value).toBe(result);
  });
});

// @gate enableStore
it('lets ordinary work publish separately when a queued result lane is reused', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const detail = React.unstable_createStore(0, (prev, n) => prev + n);
  let finishFirst;
  const first = new Promise(r => (finishFirst = r));
  let dispatch;
  let update;
  function action(previous, n) {
    if (n === 1) return first;
    detail.update(n);
    return n;
  }
  function App() {
    const [result, send] = React.useActionState(action, 0);
    const [extra, setExtra] = React.useState(0);
    dispatch = send;
    update = amount => {
      detail.update(amount);
      setExtra(prev => prev + amount);
    };
    return result + extra + '/' + React.use(detail);
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => dispatch(1)));
  await act(() => noop.flushSync(() => dispatch(2)));
  await act(() => finishFirst(0));
  expect(root).toMatchRenderedOutput('2/2');

  let finishNext;
  const next = new Promise(r => (finishNext = r));
  await act(() =>
    React.startTransition(() => {
      update(10);
      return next;
    }),
  );
  await act(() => noop.flushSync(() => update(1)));
  expect(root).toMatchRenderedOutput('3/3');
  await act(() => finishNext());
  expect(root).toMatchRenderedOutput('13/13');
});

// @gate enableStore
it('keeps making progress across yields as each revision switches stores', async () => {
  const first = React.unstable_createStore(0);
  const second = React.unstable_createStore(0);
  let setRevision;
  function App() {
    const [revision, set] = React.useState(0);
    setRevision = set;
    Scheduler.log(revision);
    return <Detail revision={revision} />;
  }
  function Detail({revision}) {
    const value = React.use(revision % 2 === 0 ? first : second);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  assertLog([0]);
  await act(async () => {
    for (let i = 1; i <= 10; i++) {
      React.startTransition(() => {
        first.update(i);
        second.update(i);
        setRevision(i);
      });
      await waitFor([i]);
      // The previous revision has committed. This one has only rendered App.
      expect(commits[i - 1]).toEqual([i - 1, i - 1]);
    }
  });
  expect(commits[10]).toEqual([10, 10]);
});

// @gate enableStore
it('reveals a suspended tree with the hidden hook update included by its companion store', async () => {
  store = React.unstable_createStore(0);
  let block;
  let setRevision;
  let resolve;
  const pending = new Promise(r => (resolve = r));
  function Child() {
    const [blocked, setBlocked] = React.useState(false);
    const [revision, set] = React.useState(0);
    block = setBlocked;
    setRevision = set;
    const value = React.use(store);
    if (value === 1) Scheduler.log(1);
    if (blocked) React.use(pending);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="waiting">
        <Child />
      </React.Suspense>,
    ),
  );
  await act(() => block(true));
  expect(root).toMatchRenderedOutput('waiting');
  await act(async () => {
    React.startTransition(() => store.update(1));
    await waitFor([1]);
    // The hook update is marked hidden by the boundary showing its fallback.
    setRevision(2);
    store.update(2);
    resolve();
  });
  expect(commits).toEqual([
    [0, 0],
    [2, 2],
  ]);
});

// @gate enableStore
it('keeps a store write paired with a hook dispatched after the renderer loads', async () => {
  await checkLateRenderer(true);
});

// @gate enableStore
it('pairs a hook and a later store write in an action started before the renderer loads', async () => {
  await checkLateRenderer(false);
});

async function checkLateRenderer(storeFirst) {
  jest.resetModules();
  React = require('react');
  let detail;
  if (storeFirst) detail = React.unstable_createStore(0);
  let resume;
  let write;
  let setRevision;
  React.startTransition(async () => {
    if (storeFirst) detail.update(1);
    await new Promise(r => (resume = r));
    React.startTransition(() => setRevision(1));
    if (!storeFirst) {
      await new Promise(r => (write = r));
      React.startTransition(() => detail.update(1));
    }
  });

  noop = require('react-noop-renderer');
  ({act} = require('internal-test-utils'));
  root = noop.createRoot();
  // This renderer can create its first root before the first store exists.
  if (!storeFirst) detail = React.unstable_createStore(0);
  let reveal;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function App() {
    const [revision, set] = React.useState(0);
    const [visible, show] = React.useState(false);
    setRevision = set;
    reveal = () => show(true);
    const value = visible ? React.use(detail) : null;
    if (revision === 1) React.use(resource);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => resume());
  if (!storeFirst) await act(() => write());
  // The Action has finished, but its hook update still suspends.
  await act(() => noop.flushSync(reveal));
  expect(commits).toEqual([
    [0, null],
    [0, 0],
  ]);
  await act(() => resolve());
  expect(commits).toEqual([
    [0, null],
    [0, 0],
    [1, 1],
  ]);
}

async function checkQueuedStoreAcrossRoots(initiallyVisible) {
  const other = noop.createRoot();
  const detail = React.unstable_createStore(0);
  let dispatch;
  let setOther;
  let finishFirst;
  let finishSecond;
  function App() {
    const [result, update] = React.useActionState(async (_, next) => {
      if (next === 1) {
        await new Promise(r => (finishFirst = r));
      } else {
        detail.update(next);
        await new Promise(r => (finishSecond = r));
      }
      return next;
    }, 0);
    dispatch = update;
    const value = initiallyVisible || result === 2 ? React.use(detail) : null;
    React.useLayoutEffect(() => {
      commits.push([result, value]);
    }, [result, value]);
    return result;
  }
  function Other() {
    const [value, set] = React.useState(0);
    setOther = set;
    return value;
  }
  await act(() => {
    root.render(<App />);
    other.render(<Other />);
  });
  await act(() => {
    React.startTransition(() => {
      dispatch(1);
      dispatch(2);
      setOther(1);
    });
  });
  await act(() => finishFirst());
  expect(other).toMatchRenderedOutput('1');
  expect(commits).toEqual([[0, initiallyVisible ? 0 : null]]);
  await act(() => finishSecond());
  expect(commits).toEqual([
    [0, initiallyVisible ? 0 : null],
    [2, 2],
  ]);
}

// @gate enableStore
it('keeps a queued store write with its result while another root finishes the first action', async () => {
  await checkQueuedStoreAcrossRoots(true);
});

// @gate enableStore
it('lets another root finish while an unread store waits for its queued action', async () => {
  await checkQueuedStoreAcrossRoots(false);
});

// @gate enableStore
it('pairs a queued result that resolves after the tree selected its store value', async () => {
  await checkQueuedResultDuringYield(true);
});

// @gate enableStore
it('pairs the first store read with a queued result that resolves during a yield', async () => {
  await checkQueuedResultDuringYield(false);
});

async function checkQueuedResultDuringYield(initiallyVisible) {
  const detail = React.unstable_createStore(0);
  let dispatch;
  let renderSibling;
  let finishFirst;
  let finishSecond;
  let release;
  const pending = new Promise(resolve => (release = resolve));
  function Sibling() {
    // Enter this fiber in the result's lane without changing any state
    // that would itself suspend on the Action.
    const [, update] = React.useReducer(value => value, 0);
    renderSibling = update;
    Scheduler.log('before result');
    return null;
  }
  function Result() {
    const [result, update] = React.useActionState(async (_, next) => {
      if (next === 1) {
        await new Promise(resolve => (finishFirst = resolve));
      } else {
        await new Promise(resolve => (finishSecond = resolve));
        React.startTransition(() => {
          detail.update(next);
          return pending;
        });
      }
      return next;
    }, 0);
    dispatch = update;
    const value = initiallyVisible || result === 2 ? React.use(detail) : null;
    React.useLayoutEffect(() => {
      commits.push([result, value]);
    }, [result, value]);
    return result;
  }
  await act(() =>
    root.render(
      <>
        <Sibling />
        <Result />
      </>,
    ),
  );
  assertLog(['before result']);
  await act(() => {
    React.startTransition(() => {
      renderSibling();
      dispatch(1);
      dispatch(2);
    });
  });
  Scheduler.unstable_clearLog();
  await act(async () => {
    finishFirst();
    await waitFor(['before result']);
    // The queued result can now resolve even though the nested Action
    // keeps its store write pending.
    finishSecond();
  });
  expect(commits).toEqual([[0, initiallyVisible ? 0 : null]]);
  Scheduler.unstable_clearLog();
  await act(() => release());
  Scheduler.unstable_clearLog();
  expect(commits).toEqual([
    [0, initiallyVisible ? 0 : null],
    [2, 2],
  ]);
}

// @gate enableStore
it('keeps an unread store paired with an equal write in a suspended lane', async () => {
  const left = React.unstable_createStore(0);
  const right = React.unstable_createStore(0);
  let reveal;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function App() {
    const [visible, show] = React.useState(false);
    reveal = () => show(true);
    const value = React.use(left);
    if (value === 1) React.use(resource);
    const detail = visible ? React.use(right) : null;
    React.useLayoutEffect(() => {
      commits.push([value, detail]);
    });
    return null;
  }
  await act(() => root.render(<App />));
  await act(() => left.update(1));
  await act(() => {
    // The first write is still pending. The second event needs its lane
    // even though it leaves the pending value of left unchanged.
    left.update(1);
    right.update(1);
  });
  await act(() => React.startTransition(reveal));
  await act(() => resolve());
  expect(commits).toEqual([
    [0, null],
    [0, 0],
    [1, 1],
  ]);
});

// @gate enableStore
it('pairs a second unread write after the first sync flush in the same event', async () => {
  store = React.unstable_createStore(0);
  let updateRevision;
  let reveal;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function App() {
    const [revision, setRevision] = React.useState(0);
    const [visible, setVisible] = React.useState(false);
    updateRevision = setRevision;
    reveal = () => setVisible(true);
    if (revision === 2) React.use(resource);
    const value = visible ? React.use(store) : null;
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return value;
  }
  function write(revision) {
    store.update(revision);
    updateRevision(revision);
  }
  await act(() => root.render(<App />));
  await act(() => {
    noop.flushSync(() => write(1));
    noop.flushSync(() => write(2));
  });
  // The second flush suspended. Reveal the first reader with revision 1.
  await act(() => React.startTransition(reveal));
  await act(() => resolve());
  expect(commits).toEqual([
    [0, null],
    [1, null],
    [1, 1],
    [2, 2],
  ]);
});

// @gate enableStore
it('applies only ordinary writes when a sync flush first reads the store inside a transition', async () => {
  store = React.unstable_createStore(0, add);
  let addToCount;
  let reveal;
  function App() {
    const [count, setCount] = React.useState(0);
    const [visible, setVisible] = React.useState(false);
    addToCount = amount => setCount(n => n + amount);
    reveal = () => setVisible(true);
    const value = visible ? React.use(store) : null;
    React.useLayoutEffect(() => {
      commits.push([count, value]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => {
      store.update(1);
      noop.flushSync(() => {
        store.update(10);
        addToCount(10);
        reveal();
      });
      addToCount(1);
    });
  });
  expect(commits).toEqual([
    [0, null],
    [10, 10],
    [11, 11],
  ]);
});

// @gate enableStore
it('pairs an unread write with a hook update from a layout effect during a discrete commit', async () => {
  store = React.unstable_createStore(0);
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function App({show}) {
    const [revision, setRevision] = React.useState(0);
    React.useLayoutEffect(() => {
      React.startTransition(() => {
        store.update(1);
        setRevision(1);
      });
    }, []);
    if (revision === 1) React.use(resource);
    const value = show ? React.use(store) : null;
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return value;
  }
  // React runs the mount effect while flushing sync work in a microtask.
  await act(() =>
    noop.discreteUpdates(() => root.render(<App show={false} />)),
  );
  await act(() => noop.flushSync(() => root.render(<App show={true} />)));
  await act(() => resolve());
  expect(commits).toEqual([
    [0, null],
    [0, 0],
    [1, 1],
  ]);
});

// @gate enableStore
it('keeps the last committed value when both an action and a sync write suspend', async () => {
  store = React.unstable_createStore(0, add);
  let addToCount;
  let reveal;
  let finishAction;
  const action = new Promise(r => (finishAction = r));
  let resolve;
  const resource = new Promise(r => (resolve = r));
  function App() {
    const [count, setCount] = React.useState(0);
    const [visible, setVisible] = React.useState(false);
    addToCount = amount => setCount(n => n + amount);
    reveal = () => setVisible(true);
    if (count > 0) React.use(resource);
    const value = visible ? React.use(store) : null;
    React.useLayoutEffect(() => {
      commits.push([count, value]);
    });
    return value;
  }
  function write(amount) {
    store.update(amount);
    addToCount(amount);
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => {
      write(1);
      return action;
    });
    noop.flushSync(() => write(10));
  });
  await act(() => finishAction());
  // Both writes still need the resource. Reveal the previous revision.
  await act(() => React.startTransition(reveal));
  await act(() => resolve());
  expect(commits).toEqual([
    [0, null],
    [0, 0],
    [10, 10],
    [11, 11],
  ]);
});

// @gate enableStore
it('pairs writes after an await with the queued action result that still suspends', async () => {
  const summary = React.unstable_createStore(0);
  const detail = React.unstable_createStore(0);
  let dispatch;
  let reveal;
  let finishFirst;
  let finishSecond;
  let resolve;
  const resource = new Promise(r => (resolve = r));
  async function action(_, next) {
    if (next === 1) {
      await new Promise(r => (finishFirst = r));
    } else {
      await new Promise(r => (finishSecond = r));
      React.startTransition(() => {
        summary.update(next);
        detail.update(next);
      });
    }
    return next;
  }
  function App() {
    const [result, update] = React.useActionState(action, 0);
    const [visible, show] = React.useState(false);
    dispatch = update;
    reveal = () => show(true);
    if (result === 2) React.use(resource);
    const a = React.use(summary);
    const b = visible ? React.use(detail) : null;
    React.useLayoutEffect(() => {
      commits.push([result, a, b]);
    }, [result, a, b]);
    return a;
  }
  await act(() => root.render(<App />));
  await act(() => {
    React.startTransition(() => {
      dispatch(1);
      dispatch(2);
    });
  });
  await act(() => finishFirst());
  await act(() => finishSecond());
  // The second action finished. Its result is waiting for the resource.
  await act(() => noop.flushSync(reveal));
  await act(() => resolve());
  expect(commits).toEqual([
    [0, 0, null],
    [0, 0, 0],
    [2, 2, 2],
  ]);
});

// @gate enableStore
it('prepares both halves of an Action that settles after the root selects its store value', async () => {
  store = React.unstable_createStore(0);
  let setRevision;
  let finish;
  function App() {
    const [revision, set] = React.useState(0);
    setRevision = set;
    const value = React.use(store);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  // Yield before HostRoot checks whether the Action is still pending.
  const stores = require('../ReactFiberStore');
  const prepare = stores.prepareStoreRender;
  jest.spyOn(stores, 'prepareStoreRender').mockImplementationOnce((...args) => {
    prepare(...args);
    Scheduler.log('prepared');
  });
  await act(async () => {
    React.startTransition(async () => {
      store.update(1);
      await new Promise(r => (finish = r));
      React.startTransition(() => setRevision(1));
    });
    await waitFor(['prepared']);
    finish();
  });
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
  ]);
});

// @gate enableStore
it('keeps a hook and an unread store together when an Action reuses their yielded lane', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const detail = React.unstable_createStore(0);
  const data = new Promise(() => {});
  let update;
  let show;
  let finish;
  function App() {
    const [revision, setRevision] = React.useState(0);
    const [screen, setScreen] = React.useState(null);
    update = setRevision;
    show = setScreen;
    if (screen === 'loading') {
      Scheduler.log(revision);
      React.use(data);
    }
    const value = screen === 'detail' ? React.use(detail) : null;
    React.useLayoutEffect(() => {
      if (value !== null) commits.push([revision, value]);
    });
    return value;
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="loading">
        <App />
      </React.Suspense>,
    ),
  );
  await act(async () => {
    React.startTransition(() => {
      update(1);
      detail.update(1);
    });
    noop.flushSync(() => show('loading'));
    // The fallback committed at revision 0. Yield while preparing revision 1.
    assertLog([0]);
    await waitFor([1]);
    React.startTransition(() => new Promise(r => (finish = r)));
  });
  Scheduler.unstable_clearLog();
  await act(() => noop.flushSync(() => show('detail')));
  await act(() => finish());
  expect(commits).toEqual([
    [0, 0],
    [1, 1],
  ]);
});

// @gate enableStore
it('pairs the updates on either side of an await when revealing a fallback', async () => {
  await checkDeferredCompanion('state');
});

// @gate enableStore
it('pairs a deferred class update with its late store write', async () => {
  await checkDeferredCompanion('class');
});

// @gate enableStore
it('reverts a deferred optimistic update with its authoritative store write', async () => {
  await checkDeferredCompanion('optimistic');
});

async function checkDeferredCompanion(source) {
  const detail = React.unstable_createStore(0);
  let resolve;
  const pending = new Promise(r => (resolve = r));
  let setRevision;
  let setPage;
  function Read({revision, page}) {
    const value = React.use(detail);
    if (page === 1) React.use(pending);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  function Hooks() {
    const [revision, update] = React.useState(0);
    const [optimistic, addOptimistic] = React.useOptimistic(0);
    const [page, navigate] = React.useState(0);
    setPage = navigate;
    if (source === 'optimistic') {
      setRevision = addOptimistic;
      return <Read revision={optimistic} page={page} />;
    }
    setRevision = update;
    return <Read revision={revision} page={page} />;
  }
  class Class extends React.Component {
    state = {revision: 0, page: 0};
    render() {
      setRevision = revision => this.setState({revision});
      setPage = page => this.setState({page});
      return <Read revision={this.state.revision} page={this.state.page} />;
    }
  }
  await act(() =>
    root.render(
      <React.Suspense fallback="Loading">
        {source === 'class' ? <Class /> : <Hooks />}
      </React.Suspense>,
    ),
  );

  await act(() =>
    React.startTransition(async () => {
      setRevision(1);
      await pending;
      React.startTransition(() => detail.update(1));
    }),
  );
  const optimistic = source === 'optimistic';
  expect(root).toMatchRenderedOutput(optimistic ? '1/0' : '0/0');
  await act(() => setPage(1));
  expect(root).toMatchRenderedOutput('Loading');

  // The primary tree deferred the update or revert before the store write.
  // Revealing it on an ordinary lane also processes that deferred work.
  commits.length = 0;
  Scheduler.unstable_advanceTime(500);
  await act(async () => {
    resolve();
    await pending;
    await Promise.resolve();
    setPage(2);
  });
  expect(root).toMatchRenderedOutput(optimistic ? '0/1' : '1/1');
  commits.forEach(([revision, value]) => {
    expect(value).toBe(optimistic ? 1 - revision : revision);
  });
}

// @gate enableStore
it('retains the updates a hidden tree deferred when a later edit reuses their lane', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const detail = React.unstable_createStore(0);
  const pending = new Promise(() => {});
  let setRevision;
  let setVisible;
  function Inner({visible}) {
    const [revision, update] = React.useState(0);
    setRevision = update;
    const value = React.use(detail);
    if (!visible) React.use(pending);
    React.useLayoutEffect(() => {
      commits.push([revision, value]);
    });
    return revision + '/' + value;
  }
  function App() {
    const [visible, toggle] = React.useState(true);
    setVisible = toggle;
    return (
      <React.Activity mode={visible ? 'visible' : 'hidden'}>
        <Inner visible={visible} />
      </React.Activity>
    );
  }
  function edit(revision) {
    React.startTransition(() => {
      setRevision(revision);
      detail.update(revision);
    });
  }
  await act(() => root.render(<App />));
  // The root publishes 1 while its hidden tree defers the hook update.
  await act(() => {
    edit(1);
    noop.flushSync(() => setVisible(false));
  });
  // Removing the reused lane from the base lanes would reveal 0/1.
  await act(() => {
    edit(2);
    noop.flushSync(() => setVisible(true));
  });
  expect(root).toMatchRenderedOutput('2/2');
  commits.forEach(([revision, value]) => {
    expect(value).toBe(revision);
  });
});

// @gate enableStore
it('reveals a hidden tree while a later Action reuses its base lane', async () => {
  const scheduler = require('../ReactFiberRootScheduler');
  const lane = scheduler.requestTransitionLane({});
  jest.spyOn(scheduler, 'requestTransitionLane').mockReturnValue(lane);
  const detail = React.unstable_createStore(0);
  let finish;
  const pending = new Promise(resolve => (finish = resolve));
  let setRevision;
  let setVisible;
  let setInput;
  function Inner({visible}) {
    const [revision, update] = React.useState(0);
    setRevision = update;
    const value = React.use(detail);
    if (!visible) React.use(pending);
    return revision + '/' + value;
  }
  function App() {
    const [visible, toggle] = React.useState(true);
    const [input, change] = React.useState('a');
    setVisible = toggle;
    setInput = change;
    return (
      <>
        {input}
        <React.Activity mode={visible ? 'visible' : 'hidden'}>
          <Inner visible={visible} />
        </React.Activity>
      </>
    );
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => setVisible(false)));
  // The suspended prerender retains the lane of the hide. The edit in
  // that same lane was enqueued while hidden, so this reveal skips it.
  await act(() => {
    React.startTransition(() => {
      setRevision(1);
      detail.update(1);
      return pending;
    });
    noop.flushSync(() => setVisible(true));
  });
  expect(root).toMatchRenderedOutput('a0/0');
  await act(() => noop.flushSync(() => setInput('b')));
  expect(root).toMatchRenderedOutput('b0/0');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('b1/1');
});

// @gate enableStore
it('groups separate hook transitions through a store before its first reader mounts', async () => {
  await checkHiddenSum(true);
});

// @gate enableStore
it('lets independent hook transitions progress when they write different unread stores', async () => {
  await checkHiddenSum(false);
});

async function checkHiddenSum(shared) {
  const first = React.unstable_createStore(0, add);
  const second = shared ? first : React.unstable_createStore(0, add);
  let block, advance, reveal;
  let resolve;
  const ready = new Promise(r => (resolve = r));

  function App() {
    const [a, setA] = React.useState(0);
    const [b, setB] = React.useState(0);
    const [show, setShow] = React.useState(false);
    block = () => {
      setA(1);
      first.update(1);
    };
    advance = () => {
      second.update(10);
      setB(10);
    };
    reveal = () => setShow(true);
    if (a === 1) React.use(ready);
    let total = null;
    if (show) {
      total = React.use(first);
      if (!shared) total += React.use(second);
    }
    React.useLayoutEffect(() => {
      if (show) commits.push([a + b, total]);
    });
    return a + b;
  }

  await act(() => root.render(<App />));
  await act(() => React.startTransition(block));
  await act(() => React.startTransition(advance));
  await act(() => noop.flushSync(reveal));
  // A shared transition slot contains 11. If only the second hook had
  // committed, no slot could supply 10 when the reader first mounts.
  const expected = shared ? 0 : 10;
  expect(commits).toEqual([[expected, expected]]);
  await act(() => resolve());
  expect(commits).toEqual([
    [expected, expected],
    [11, 11],
  ]);
}

// @gate enableStore
it('a transition forgets a published ordinary dependency when its lane is recycled', async () => {
  store = React.unstable_createStore(0, add);
  let update, resolve, unblock;
  const resource = new Promise(r => (resolve = r));
  const gate = new Promise(r => (unblock = r));
  function App() {
    const [blocked, set] = React.useState(false);
    const value = React.use(store);
    update = set;
    if (value >= 10) React.use(resource);
    if (blocked) React.use(gate);
    React.useLayoutEffect(() => {
      commits.push([value, blocked]);
    });
    return value;
  }
  await act(() => root.render(<App />));
  await act(() => React.startTransition(() => store.update(10)));
  await act(() => store.update(1));
  await act(() => update(true));
  await act(() => resolve());
  // The default write of 1 already committed. A later default update
  // suspends on its own resource, so the transition can finish without it.
  expect(root).toMatchRenderedOutput('11');
  await act(() => unblock());
  expect(commits).toEqual([
    [0, false],
    [1, false],
    [11, false],
    [11, true],
  ]);
});

// @gate enableStore
it('reveals the revision the parent has already committed before its next Action', async () => {
  store = React.unstable_createStore(0);
  let change, reveal, finish;
  const pending = new Promise(r => {
    finish = r;
  });
  function App() {
    const [counter, set] = React.useState(0);
    const [visible, show] = React.useState(false);
    change = n => {
      set(n);
      store.update(n);
    };
    reveal = () => show(true);
    const pair = counter + '/' + (visible ? React.use(store) : '-');
    React.useLayoutEffect(() => {
      commits.push(pair);
    });
    return pair;
  }
  await act(() => root.render(<App />));
  await act(() => {
    noop.flushSync(() => change(1));
    React.startTransition(() => {
      change(2);
      return pending;
    });
  });
  await act(() => noop.flushSync(reveal));
  await act(() => finish());
  expect(commits).toEqual(['0/-', '1/-', '1/1', '2/2']);
});

// @gate enableStore
it('lets a first reader use the ordinary reduction its root published while another finished both writes', async () => {
  const append = (n, digit) => n * 10 + digit;
  store = React.unstable_createStore(1, append);
  const other = noop.createRoot();
  let edit, editOther, reveal, resolve;
  const resource = new Promise(r => (resolve = r));

  function Other() {
    const [number, set] = React.useReducer(append, 1);
    editOther = set;
    return number;
  }
  function App() {
    const [number, set] = React.useReducer(append, 1);
    const [visible, show] = React.useState(false);
    edit = set;
    reveal = () => show(true);
    if (number === 12 || number === 123) React.use(resource);
    const value = visible ? React.use(store) : null;
    React.useLayoutEffect(() => {
      if (visible) commits.push([number, value]);
    });
    return number;
  }
  function write(digit) {
    editOther(digit);
    store.update(digit);
    edit(digit);
  }

  await act(() => {
    other.render(<Other />);
    root.render(<App />);
  });
  await act(() => React.startTransition(() => write(2)));
  await act(() => noop.flushSync(() => write(3)));
  expect(other).toMatchRenderedOutput('123');
  expect(root).toMatchRenderedOutput('13');
  // Neither root has subscribed. Only this root will ever read the store.
  await act(() => noop.flushSync(reveal));
  expect(commits).toEqual([[13, 13]]);
  await act(() => resolve());
  expect(commits).toEqual([
    [13, 13],
    [123, 123],
  ]);
});

// @gate enableStore
it('reveals both paired writes when an Action restores a hidden store value', async () => {
  store = React.unstable_createStore(0);
  let write, block, finish;
  const pending = new Promise(resolve => (finish = resolve));
  const blocked = new Promise(() => {});

  function Child() {
    const [n, set] = React.useState(0);
    write = next => {
      set(next);
      store.update(next);
    };
    const pair = n + '/' + React.use(store);
    React.useLayoutEffect(() => {
      commits.push(pair);
    });
    return pair;
  }

  function Gate() {
    const [hidden, set] = React.useState(false);
    block = set;
    if (hidden) React.use(blocked);
    return <Child />;
  }

  await act(() =>
    root.render(
      <React.Suspense fallback="waiting">
        <Gate />
      </React.Suspense>,
    ),
  );
  await act(() => noop.flushSync(() => block(true)));
  await act(async () => {
    React.startTransition(() => write(1));
    // Put the second write in a different transition lane.
    await Promise.resolve();
    React.startTransition(() => {
      write(0);
      return pending;
    });
  });
  await act(() => noop.flushSync(() => block(false)));
  // The Action is still pending. Skipping only its lane would show 1/0.
  expect(root).toMatchRenderedOutput('0/0');
  await act(() => finish());
  expect(root).toMatchRenderedOutput('0/0');
  expect(commits.every(pair => pair === '0/0')).toBe(true);
});

// @gate enableStore
it('does not split a pair of store writes when a transition hides an Activity', async () => {
  store = React.unstable_createStore(0);
  let setValue, show, release;
  const pending = new Promise(resolve => (release = resolve));
  function Child() {
    const [value, set] = React.useState(0);
    setValue = set;
    const pair = value + '/' + React.use(store);
    React.useLayoutEffect(() => {
      commits.push(pair);
    });
    return pair;
  }
  function App() {
    const [visible, set] = React.useState(true);
    show = set;
    return (
      <React.Activity mode={visible ? 'visible' : 'hidden'}>
        <Child />
      </React.Activity>
    );
  }
  await act(() => root.render(<App />));
  await act(async () => {
    React.startTransition(() => {
      show(false);
      setValue(1);
      store.update(1);
    });
    await Promise.resolve();
    React.startTransition(() => {
      setValue(0);
      store.update(0);
      return pending;
    });
    // Reveal after the hide commits and before the hidden tree prerenders.
    await waitForPaint([]);
    noop.flushSync(() => show(true));
    expect(root).toMatchRenderedOutput('0/0');
    release();
  });
  expect(commits).toEqual(['0/0', '0/0']);
  expect(root).toMatchRenderedOutput('0/0');
});

// @gate enableStore
it('keeps paired updates together even when they are in separate Activities', async () => {
  store = React.unstable_createStore(0, add);
  const edit = [];
  let show, finish;
  const pending = new Promise(resolve => (finish = resolve));

  function Count({index}) {
    const [count, set] = React.useState(0);
    edit[index] = set;
    return '[' + count + ']';
  }

  function App() {
    const [visible, set] = React.useState(true);
    show = set;
    const mode = visible ? 'visible' : 'hidden';
    return (
      <>
        {'Total ' + React.use(store)}
        <React.Activity mode={mode}>
          <Count index={0} />
        </React.Activity>
        <React.Activity mode={mode}>
          <Count index={1} />
        </React.Activity>
      </>
    );
  }

  await act(() => root.render(<App />));
  expect(root).toMatchRenderedOutput('Total 0[0][0]');
  await act(async () => {
    React.startTransition(() => {
      show(false);
      edit[0](1);
      store.update(1);
    });
    await Promise.resolve();
    React.startTransition(() => {
      edit[1](-1);
      store.update(-1);
      return pending;
    });
    await waitForPaint([]);
    noop.flushSync(() => show(true));
    // The second Activity has no work in the first lane. Deferring just
    // its Action would reveal [1][0] beside the already combined total 0.
    expect(root).toMatchRenderedOutput('Total 0');
    finish();
  });
  expect(root).toMatchRenderedOutput('Total 0[1][-1]');
});
