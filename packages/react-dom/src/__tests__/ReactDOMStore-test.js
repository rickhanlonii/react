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
let ReactDOMClient;

let Scheduler;
let act;
let use;
let startTransition;

let createStore;
let assertLog;
let waitFor;

describe('ReactDOMStore', () => {
  beforeEach(() => {
    jest.resetModules();
    React = require('react');
    ReactDOMClient = require('react-dom/client');

    Scheduler = require('scheduler');
    act = require('internal-test-utils').act;

    use = React.use;
    startTransition = React.startTransition;

    createStore = React.unstable_createStore;

    const InternalTestUtils = require('internal-test-utils');
    assertLog = InternalTestUtils.assertLog;
    waitFor = InternalTestUtils.waitFor;
  });

  function Text({text}) {
    Scheduler.log(text);
    return text;
  }

  // @gate enableStore
  it('a reader inside a newly inserted host component catches up without warnings', async () => {
    const store = createStore(1);

    function Reader({name}) {
      return <Text text={name + ': ' + use(store)} />;
    }

    const container = document.createElement('div');
    const root = ReactDOMClient.createRoot(container);
    await act(async () => {
      startTransition(() => {
        root.render(
          <div>
            <Reader name="A" />
            <Reader name="B" />
          </div>,
        );
      });
      await waitFor(['A: 1']);
      // Dispatched after A rendered and before the tree commits.
      store.update(2);
    });
    assertLog(['B: 1', 'A: 2', 'B: 2']);
    expect(container.textContent).toBe('A: 2B: 2');
  });

  // @gate enableStore
  it('keeps a controlled input in sync', async () => {
    const store = createStore('');

    function Input() {
      return (
        <input
          value={use(store)}
          onChange={e => store.update(e.target.value)}
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = ReactDOMClient.createRoot(container);
    await act(() => {
      root.render(<Input />);
    });
    const input = container.firstChild;

    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set;
    await act(() => {
      setValue.call(input, 'hello');
      input.dispatchEvent(new Event('input', {bubbles: true}));
    });
    expect(input.value).toBe('hello');

    // A store that rejects the change restores the controlled value.
    const lockedStore = createStore('locked');
    function LockedInput() {
      return <input value={use(lockedStore)} onChange={() => {}} />;
    }
    await act(() => {
      root.render(<LockedInput />);
    });
    const lockedInput = container.firstChild;
    await act(() => {
      setValue.call(lockedInput, 'changed');
      lockedInput.dispatchEvent(new Event('input', {bubbles: true}));
    });
    expect(lockedInput.value).toBe('locked');
    document.body.removeChild(container);
  });
  // @gate enableStore
  it('releases the root when it unmounts, without another store update', async () => {
    const store = createStore('A');

    function Reader() {
      return <Text text={use(store)} />;
    }

    const root = ReactDOMClient.createRoot(document.createElement('div'));
    await act(() => {
      root.render(<Reader />);
    });
    assertLog(['A']);
    expect(store._owner).not.toBe(null);

    await act(() => {
      root.unmount();
    });
    // The store no longer references the root.
    expect(store._owner).toBe(null);
  });

  async function testContainerReuse(writeDuringCleanup) {
    const store = createStore('A', (value, next) => value + next);
    let finish;
    function write() {
      React.startTransition(() => {
        store.update('B');
        return new Promise(resolve => (finish = resolve));
      });
    }
    function Reader({cleanup}) {
      React.useLayoutEffect(() => cleanup, [cleanup]);
      return use(store);
    }
    const container = document.createElement('div');
    const first = ReactDOMClient.createRoot(container);
    await act(() =>
      first.render(<Reader cleanup={writeDuringCleanup ? write : undefined} />),
    );
    if (!writeDuringCleanup) await act(write);
    await act(() => first.unmount());
    const second = ReactDOMClient.createRoot(container);
    await act(() => second.render(<Reader />));
    await act(() => store.update('C'));
    expect(container.textContent).toBe('AC');
    await act(() => finish());
    // Retrying the empty first root here would clear the second root's DOM.
    expect(container.textContent).toBe('ABC');
    await act(() => second.unmount());
  }

  // @gate enableStore
  it('settles a pending write in the root that took over an unmounted container', async () => {
    await testContainerReuse(false);
  });

  // @gate enableStore
  it('settles a write from unmount cleanup in the root that took over the container', async () => {
    await testContainerReuse(true);
  });

  // @gate enableStore
  it('renders a store update from componentWillMount in the same mount, without a warning', async () => {
    const store = createStore(0);

    function A() {
      return <Text text={'A: ' + use(store)} />;
    }
    class B extends React.Component {
      UNSAFE_componentWillMount() {
        store.update(1);
      }
      render() {
        return <Text text="B" />;
      }
    }

    const container = document.createElement('div');
    const root = ReactDOMClient.createRoot(container);
    await act(() => {
      root.render(
        <div>
          <A />
          <B />
        </div>,
      );
    });
    // B writes to the slot A read, so React restarts the mount.
    assertLog(['A: 0', 'B', 'A: 1', 'B']);
    expect(container.textContent).toBe('A: 1B');
  });

  // @gate enableStore
  it('an update the root rejects for an infinite loop is not applied to the store', async () => {
    const store = createStore(0);
    let lastRendered;
    function NonTerminating() {
      const step = use(store);
      lastRendered = step;
      React.useLayoutEffect(() => {
        store.update(step + 1);
      });
      return step;
    }

    const container = document.createElement('div');
    const root = ReactDOMClient.createRoot(container);
    await expect(async () => {
      await act(() => {
        root.render(<NonTerminating />);
      });
    }).rejects.toThrow('Maximum');

    // The update that hit the limit threw from store.update, so a root that
    // starts reading the store sees the last value that rendered.
    function Reader() {
      return use(store);
    }
    const container2 = document.createElement('div');
    const root2 = ReactDOMClient.createRoot(container2);
    await act(() => {
      root2.render(<Reader />);
    });
    expect(container2.textContent).toBe(String(lastRendered));
  });

  // @gate enableStore
  it('defers writes from an idle scheduler message alongside hook state', async () => {
    const {flushSync} = require('react-dom');
    const store = createStore(1);
    const root = ReactDOMClient.createRoot(document.createElement('div'));
    const commits = [];
    let write;
    function App() {
      const value = use(store);
      const [count, setCount] = React.useState(1);
      write = next => {
        store.update(next);
        setCount(next);
      };
      React.useLayoutEffect(() => {
        commits.push([value, count]);
      });
      return null;
    }
    await act(() => root.render(<App />));
    window.addEventListener(
      'message',
      () => {
        Scheduler.unstable_runWithPriority(
          Scheduler.unstable_IdlePriority,
          () => {
            write(10);
            flushSync(() => write(2));
            write(11);
          },
        );
      },
      {once: true},
    );
    await act(() => {
      window.dispatchEvent(new MessageEvent('message'));
    });
    expect(commits).toEqual([
      [1, 1],
      [2, 2],
      [11, 11],
    ]);
  });

  // @gate enableStore
  it('keeps urgent readers and portals on their suspended root version', async () => {
    const {createPortal, flushSync} = require('react-dom');
    const store = createStore(0);
    const b = document.createElement('div');
    const portal = document.createElement('div');
    const slow = ReactDOMClient.createRoot(b);
    let finish;
    const gate = new Promise(resolve => {
      finish = resolve;
    });
    function Reader() {
      return use(store);
    }
    function Slow({text}) {
      if (use(store) === 1) use(gate);
      return (
        <>
          {text}
          <Reader />
          {createPortal(<Reader />, portal)}
        </>
      );
    }
    await act(() => {
      slow.render(<Slow text="" />);
    });
    await act(() => startTransition(() => store.update(1)));
    await act(() => flushSync(() => slow.render(<Slow text="typed" />)));
    expect([b.textContent, portal.textContent]).toEqual(['typed0', '0']);
    await act(() => finish());
    expect([b.textContent, portal.textContent]).toEqual(['typed1', '1']);
  });

  // @gate enableStore
  it('releases ownership on root unmount with a transition pending', async () => {
    const {flushSync} = require('react-dom');
    const store = createStore(0);
    const first = ReactDOMClient.createRoot(document.createElement('div'));
    const container = document.createElement('div');
    const second = ReactDOMClient.createRoot(container);
    function Reader() {
      return use(store);
    }
    await act(() => first.render(<Reader />));
    await act(() => {
      startTransition(() => store.update(1));
      first.unmount();
      flushSync(() => second.render(<Reader />));
    });
    expect(container.textContent).toBe('1');
    await act(() => store.update(2));
    expect(container.textContent).toBe('2');
  });
});
