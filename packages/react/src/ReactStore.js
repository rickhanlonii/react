/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import is from 'shared/objectIs';
import type {ReactStore} from 'shared/ReactTypes';
import {REACT_STORE_TYPE} from 'shared/ReactSymbols';
import {enableStore, enableGestureTransition} from 'shared/ReactFeatureFlags';
import type {SharedStateClient} from './ReactSharedInternalsClient';

type Store = ReactStore<any, any>;
// Before a root first reads a store, it can have a different committed
// and ordinary value. The latest transition value is shared on the store.

export type StagedSlots = {ref: StoreRef<Store>, _committed: any, _sync: any};
export type StoreSlots = Store | StagedSlots;
export interface StoreRef<T> {
  deref(): T | void;
}

export type GroupFields = {
  lanes: number,
  retainedLanes: number,
  nextSweep: number,
  pending: WeakMap<Store, StagedSlots>,
  stores: Map<StoreRef<Store> | Store, number>,
  changed: null | Set<StoreRef<Store> | Store>,
};
export type StoreGroup = {...GroupFields, ...};
export type Project = (base: any, strict?: boolean) => any;
export type StoreRegistry = {
  renderers: Set<() => void>,
  dispatch: null | ((Store, any, Project) => void),
  started: boolean,
  group: typeof group,
  stage: typeof stage,
  ref: typeof ref,
  unavailable: mixed,
  current: ((Promise<mixed>) => void) => null | StoreGroup,
};

function group(): GroupFields {
  return {
    lanes: 0,
    retainedLanes: 0,
    nextSweep: 2,
    pending: new WeakMap(),
    stores: new Map(),
    changed: null,
  };
}

function ref<T: {...}>(key: T): StoreRef<T> {
  return typeof WeakRef === 'function' ? new WeakRef(key) : {deref: () => key};
}

function stage(
  scope: StoreGroup,
  store: Store,
  base?: StagedSlots,
): StagedSlots {
  let entry = scope.pending.get(store);
  if (!entry) {
    entry = {
      ref: base ? base.ref : ref(store),
      _committed: base ? base._committed : store._transition,
      _sync: base ? base._sync : store._transition,
    };
    scope.pending.set(store, entry);
    scope.stores.set(entry.ref, 0);
    // During a long Action, discard expired handles each time the index
    // doubles in size. The values themselves are only held in the WeakMap.
    if (scope.stores.size >= scope.nextSweep) {
      scope.stores.forEach((_, key) => {
        if ('deref' in key && !key.deref()) {
          scope.stores.delete(key);
          if (scope.changed) scope.changed.delete(key);
        }
      });
      scope.nextSweep = scope.stores.size * 2;
    }
  }
  if (scope.changed) scope.changed.add(entry.ref);
  return entry;
}
// A valid reduction may depend on a transition that the ordinary projection
// skips. Keep that projection unavailable until the full value can render.
const unavailable: any = enableStore
  ? __DEV__
    ? new Error(
        'Suspense Exception: This store update requires a pending transition. ' +
          'If you catch this error, rethrow it immediately.',
      )
    : {}
  : null;

let ReactSharedInternals: SharedStateClient;

// React can receive a transition before any renderer loads.
const actions: Set<Promise<mixed>> = enableStore ? new Set() : (null as any);
let initial: StoreGroup | null = null;
function release(): void {
  if (actions.size === 0) initial = null;
}

export function trackInitialAction(action: Promise<mixed>): void {
  // A renderer with a root already tracks the lifetime of its own actions.

  if (ReactSharedInternals.U.renderers.size) return;
  actions.add(action);
  function settle() {
    actions.delete(action);
    release();
  }
  action.then(settle, settle);
}

export function initializeStoreRegistry(internals: SharedStateClient): void {
  ReactSharedInternals = internals;
  internals.U = {
    renderers: new Set(),
    dispatch: null,
    started: false,
    group,
    stage,
    ref,
    unavailable,
    current(entangle) {
      // An Action may write its first store after an await. Transfer it
      // even if it has not written yet, then let the renderer own the slots.
      actions.forEach(entangle);
      const previous = initial;
      initial = null;
      return previous;
    },
  };
}

function updateStore<T, A>(this: ReactStore<T, A>, action: A): void {
  if (__DEV__) {
    // using a reference to `arguments` bails out of GCC optimizations which affect function arity
    const args = arguments;
    if (typeof args[1] === 'function') {
      console.error(
        "store.update() doesn't support a second callback argument. " +
          'To execute a side effect after rendering, declare it in the ' +
          'component body with useEffect().',
      );
    }
  }
  if (enableGestureTransition) {
    // Check this before changing anything, so the store is unchanged if it
    // throws.
    const transition = ReactSharedInternals.T;
    if (transition !== null && transition.gesture) {
      throw new Error(
        'Cannot update a store inside a startGestureTransition. Move the update to the Action.',
      );
    }
  }
  const reducer = this._reducer;
  let value;
  let project: Project;
  if (reducer === null) {
    // A function without a reducer is itself the next value.
    value = action as any;
    project = _base => action;
  } else {
    const reduce = (base: T): T => {
      const dispatcher = ReactSharedInternals.H;
      ReactSharedInternals.H = null;
      try {
        return reducer(base, action);
      } finally {
        ReactSharedInternals.H = dispatcher;
      }
    };
    // Compute the full value first. A rejected write leaves every slot alone.
    const full = this._transition;
    const next = reduce(full);
    value = next;
    let previous = full;
    let cached = next;
    project = (base, strict) => {
      if (__DEV__ && strict) return reduce(base);
      if (base === unavailable) return base;
      if (is(base, full)) return next;
      // An event and its participating root usually have the same ordinary
      // base. Reduce it once, eagerly, without keeping the action for render.
      if (!is(previous, base)) {
        previous = base;
        try {
          cached = reduce(base);
        } catch {
          cached = unavailable;
        }
      }
      return cached;
    };
  }
  const dispatch = ReactSharedInternals.U.dispatch;
  if (dispatch !== null) {
    dispatch(this, value, project);
  } else if (ReactSharedInternals.T) {
    if (!initial) {
      initial = group();
      Promise.resolve().then(release);
    }
    stage(initial as any, this);
  } else if (initial) {
    const entry = initial.pending.get(this);
    if (entry) entry._committed = entry._sync = project(entry._sync);
  }
  this._transition = value;
}

export const createStore: {
  <T>(initialValue: T, reducer?: void): ReactStore<T>,
  <T, A>(initialValue: T, reducer: (T, A) => T): ReactStore<T, A>,
  ...
} = function createStore<T, A>(
  initialValue: T,
  reducer?: (T, A) => T,
): ReactStore<T, A> {
  if (!enableStore) {
    throw new Error('Not implemented.');
  }

  const registry = ReactSharedInternals.U;
  if (!registry.started) {
    registry.started = true;
    registry.renderers.forEach(connect => connect());
  }
  const store: ReactStore<T, A> = {
    $$typeof: REACT_STORE_TYPE,
    _reducer: reducer === undefined ? null : reducer,
    // These two slots belong to the observing root. Until there is one,
    // only _transition advances on the store itself.
    _committed: initialValue,
    // Ordinary writes since the last commit.
    _sync: initialValue,
    // The value with every update applied in the order it was dispatched.
    _transition: initialValue,
    // The value the store was created with. This is what the server renders,
    // so it's also what the client hydrates with.
    _initial: initialValue,
    _owner: null,
    _readers: null,
    update: null as any,
  };
  store.update = updateStore.bind(store);

  return store;
};
