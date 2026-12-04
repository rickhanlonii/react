/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */
'use strict';

let React;
let ReactNoop;
let ReactNoopSecond;
let Scheduler;
let act;
let use;
let useState;
let startTransition;
let assertLog;
let createStore;

describe('ReactUseStoreMultipleRenderers', () => {
  beforeEach(() => {
    jest.resetModules();
    React = require('react');
    const ReactSharedInternals = require('shared/ReactSharedInternals');
    Scheduler = require('scheduler');
    ReactNoop = require('react-noop-renderer');
    const InternalTestUtils = require('internal-test-utils');
    act = InternalTestUtils.act;
    assertLog = InternalTestUtils.assertLog;

    // A second copy of the reconciler, like react-dom and react-art on the
    // same page. It shares React and the Scheduler with the first one.
    jest.resetModules();
    jest.doMock('react', () => React);
    jest.doMock('shared/ReactSharedInternals', () => ReactSharedInternals);
    jest.doMock('scheduler', () => Scheduler);
    ReactNoopSecond = require('react-noop-renderer');

    use = React.use;
    useState = React.useState;
    startTransition = React.startTransition;
    createStore = React.unstable_createStore;
  });

  afterEach(() => {
    // Restore the mocks of the test setup.
    global.__unmockReact();
    jest.doMock('scheduler', () =>
      jest.requireActual('scheduler/unstable_mock'),
    );
  });

  function Text({text}) {
    Scheduler.log(text);
    return text;
  }

  async function useUpTransitionLane(renderer) {
    // Each renderer assigns transition lanes on its own. Use one up in this
    // renderer, so the renderers pick different lanes for the next one.
    const root = renderer.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(<Text text="Other root" />);
      });
    });
    assertLog(['Other root']);
  }

  async function testHeldUpdate(readingRenderer, otherRenderer) {
    const store = createStore(1);

    function Reader() {
      return <Text text={'Reader: ' + use(store)} />;
    }

    let setShow;
    function App() {
      const [show, _setShow] = useState(false);
      setShow = _setShow;
      return show ? <Reader /> : <Text text="Nothing" />;
    }

    await useUpTransitionLane(otherRenderer);

    const root = readingRenderer.createRoot();
    await act(() => {
      root.render(<App />);
    });
    assertLog(['Nothing']);

    let resolve;
    await act(() => {
      startTransition(async () => {
        store.update(2);
        await new Promise(r => (resolve = r));
      });
    });

    // The first read associates the store with this renderer's action lane.
    await act(() => readingRenderer.flushSync(() => setShow(true)));
    assertLog(['Reader: 1']);
    expect(root).toMatchRenderedOutput('Reader: 1');

    await act(() => resolve());
    assertLog(['Reader: 2']);
    expect(root).toMatchRenderedOutput('Reader: 2');
    expect(store._committed).toBe(store._transition);
    expect(store._sync).toBe(store._committed);
  }

  // @gate enableStore
  it('holds an update until its async action is done in the first renderer', async () => {
    await testHeldUpdate(ReactNoop, ReactNoopSecond);
  });

  // @gate enableStore
  it('holds an update until its async action is done in the last renderer', async () => {
    await testHeldUpdate(ReactNoopSecond, ReactNoop);
  });

  // @gate enableStore
  it('holds a write in a renderer loaded after the action started', async () => {
    const store = createStore(0);
    let resolve;
    await useUpTransitionLane(ReactNoopSecond);
    startTransition(async () => {
      store.update(1);
      await new Promise(r => (resolve = r));
    });

    // Load a fresh reconciler with the same React and Scheduler.
    jest.resetModules();
    const late = require('react-noop-renderer');
    const root = late.createRoot();
    function Reader() {
      return <Text text={String(use(store))} />;
    }
    await act(() => late.flushSync(() => root.render(<Reader />)));
    assertLog(['0']);
    expect(root).toMatchRenderedOutput('0');
    await act(() => resolve());
    assertLog(['1']);
    expect(root).toMatchRenderedOutput('1');
  });

  // @gate enableStore
  it('carries an ordinary edit to a late renderer while an Action is pending', async () => {
    const count = createStore(0, (value, increment) => value + increment);
    const other = createStore(0);
    const commits = [];
    const existing = ReactNoopSecond.createRoot();
    await act(() => existing.render('existing'));

    let resolve;
    startTransition(() => {
      count.update(1);
      return new Promise(r => (resolve = r));
    });
    function Pair() {
      const pair = use(count) + '/' + use(other);
      React.useLayoutEffect(() => {
        commits.push(pair);
      });
      return pair;
    }
    let root;
    await act(() => {
      count.update(10);
      other.update(10);
      // Load the renderer before either store has a reader or this event ends.
      jest.resetModules();
      const late = require('react-noop-renderer');
      root = late.createRoot();
      late.flushSync(() => root.render(<Pair />));
    });
    expect(root).toMatchRenderedOutput('10/10');
    await act(() => resolve());
    expect(commits).toEqual(['10/10', '11/10']);
  });

  it('can commit a hook update in a late renderer during an action with no stores', async () => {
    let resolve;
    await act(() => {
      startTransition(() => new Promise(r => (resolve = r)));
    });
    jest.resetModules();
    const late = require('react-noop-renderer');
    const root = late.createRoot();
    let update;
    function App() {
      const [value, setValue] = useState(0);
      update = setValue;
      return value;
    }
    await act(() => root.render(<App />));
    await act(() => startTransition(() => update(1)));
    expect(root).toMatchRenderedOutput('1');
    await act(() => resolve());
  });

  // @gate enableStore
  it('rejects a second renderer until the first releases ownership', async () => {
    const store = createStore(1);
    function Reader() {
      return use(store);
    }
    const a = ReactNoop.createRoot();
    const b = ReactNoopSecond.createRoot();
    await act(() => a.render(<Reader />));
    await expect(act(() => b.render(<Reader />))).rejects.toThrow(
      'one React root at a time',
    );
    await act(() => a.render(null));
    await act(() => b.render(<Reader />));
    await act(() => store.update(2));
    expect(b).toMatchRenderedOutput('2');
  });
});
