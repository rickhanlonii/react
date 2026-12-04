/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import type {ReactStore} from 'shared/ReactTypes';
import type {RetryQueue} from './ReactFiberSuspenseComponent';
import type {Fiber, FiberRoot} from './ReactInternalTypes';
import type {Lanes} from './ReactFiberLane';

import {
  enableSchedulingProfiler,
  enableUpdaterTracking,
} from 'shared/ReactFeatureFlags';
import {
  NoLanes,
  SyncLane,
  TransitionLanes,
  isTransitionLane,
  mergeLanes,
  getEntangledLanes,
} from './ReactFiberLane';
import {markUpdateLaneFromFiberToRoot} from './ReactFiberConcurrentUpdates';
import {
  requestUpdateLane,
  scheduleUpdateOnFiber,
  markSkippedUpdateLanes,
  isStoreUpdateDuringRender,
  warnAboutStoreUpdateInRenderDEV,
  checkForStoreUpdateLoop,
} from './ReactFiberWorkLoop';
import {
  peekEntangledActionLane,
  peekEntangledActionThenable,
} from './ReactFiberAsyncAction';
import {markStateUpdateScheduled} from './ReactFiberDevToolsHook';
import {StrictLegacyMode} from './ReactTypeOfMode';
import is from 'shared/objectIs';

export let didReadStores: boolean = false;

function observeStore<T, A>(store: ReactStore<T, A>, root: FiberRoot): void {
  if (store._owner === root) return;
  if (store._owner !== null) {
    throw new Error(
      'A store can only be read by one React root at a time. Create a separate store for each root.',
    );
  }
  // The first read claims the store, even if the component later suspends.
  didReadStores = true;
  store._owner = root;
  store._notify = updateObservedStore;
  trackStore(root, store);
}

// One entry per store needing attention. NoLanes tracks a first read
// or last unsubscribe until the root finishes installing subscriptions.
type StoreWork = {
  stores: Map<ReactStore<any, any>, Lanes>,
  renderLanes: Lanes,
  invalidated: boolean,
};
const storeWork = new WeakMap<FiberRoot, StoreWork>();
// Fixed for the root attempt, even inside a hidden subtree.
let currentStoreLanes: Lanes = NoLanes;

function trackStore(root: FiberRoot, store: ReactStore<any, any>): void {
  let work = storeWork.get(root);
  if (work === undefined) {
    work = {
      stores: new Map(),
      renderLanes: currentStoreLanes,
      invalidated: false,
    };
    storeWork.set(root, work);
  }
  if (!work.stores.has(store)) work.stores.set(store, NoLanes);
}

function getReaders(store: ReactStore<any, any>): Set<Fiber> {
  if (store._readers === null) store._readers = new Set();
  return store._readers;
}

// A transition consumes all writes to the store. An ordinary render
// consumes just the ordinary writes. Include their companion hook updates,
// following dependencies through events that write to more than one store.
export function includeStoreLanes(root: FiberRoot, lanes: Lanes): Lanes {
  const work = storeWork.get(root);
  if (work === undefined || work.stores.size === 0) return lanes;
  function include(writes: Lanes) {
    const included = writes & lanes;
    if (included !== NoLanes) {
      lanes |=
        (included & TransitionLanes) !== NoLanes
          ? writes
          : writes & ~TransitionLanes;
    }
  }
  let previous;
  do {
    previous = lanes;
    work.stores.forEach(include);
    if (previous !== lanes) {
      lanes |= getEntangledLanes(root, lanes & ~previous);
    }
  } while (previous !== lanes);
  return lanes;
}

export function isStoreRenderInvalid(root: FiberRoot): boolean {
  const work = storeWork.get(root);
  return work !== undefined && work.invalidated;
}

function selectValue<T, A>(store: ReactStore<T, A>, included: Lanes): T {
  if (included === NoLanes) return store._committed;
  return (included & TransitionLanes) !== NoLanes
    ? store._transition
    : store._sync;
}

let didReadEntangledStoreAction = false;

export function prepareStoreRender(root: FiberRoot, lanes: Lanes): void {
  currentStoreLanes = lanes;
  didReadEntangledStoreAction = false;
  const work = storeWork.get(root);
  if (work === undefined) return;
  work.renderLanes = lanes;
  work.invalidated = false;
  let skipped = NoLanes;
  work.stores.forEach((writes, store) => {
    skipped |= writes & ~lanes;
    const included = lanes & writes;
    if (is(selectValue(store, included), store._committed)) return;
    if ((included & peekEntangledActionLane()) !== NoLanes) {
      didReadEntangledStoreAction = true;
    }
    const readers = store._readers;
    if (readers !== null) {
      readers.forEach(fiber =>
        markUpdateLaneFromFiberToRoot(fiber, null, included),
      );
    }
  });
  markSkippedUpdateLanes(skipped);
}

// Suspend in beginWork after the root has pushed its context.
export function suspendIfStoreActionPending(): void {
  if (didReadEntangledStoreAction) {
    const action = peekEntangledActionThenable();
    if (action !== null) throw action;
  }
}

export function readStore<T, A>(store: ReactStore<T, A>, root: FiberRoot): T {
  observeStore(store, root);
  const work = storeWork.get(root);
  const writes =
    work === undefined ? NoLanes : work.stores.get(store) || NoLanes;
  return selectValue(store, writes & currentStoreLanes);
}

// Publish before commit callbacks can dispatch into the next batch.
export function publishStores(root: FiberRoot): Lanes {
  let remaining = NoLanes;
  const work = storeWork.get(root);
  if (work !== undefined) {
    const lanes = work.renderLanes;
    work.renderLanes = NoLanes;
    work.stores.forEach((writes, store) => {
      const included = writes & lanes;
      if (included !== NoLanes) {
        store._committed = store._sync = selectValue(store, included);
        work.stores.set(store, writes & ~lanes);
      }
      remaining |= writes & ~lanes;
    });
  }
  return remaining;
}

function updateObservedStore<T, A>(
  store: ReactStore<T, A>,
  nextTransition: T,
  apply: null | (T => T),
): void {
  const root = store._owner;
  if (root === null) return;
  // Check for an infinite update loop before changing anything, so that if
  // this throws, the write is rejected.
  checkForStoreUpdateLoop(root);
  const lane = requestUpdateLane(root.current);
  const isRenderPhaseUpdate = __DEV__ && isStoreUpdateDuringRender(root);
  if (isRenderPhaseUpdate) {
    // Unlike the state of a component, a store is shared, so updating it
    // during render is a side effect.
    warnAboutStoreUpdateInRenderDEV();
  }

  if (__DEV__ && apply !== null) {
    let strict = false;
    getReaders(store).forEach(reader => {
      if ((reader.mode & StrictLegacyMode) !== 0) strict = true;
    });
    if (strict) apply(store._transition);
  }
  const work = storeWork.get(root);
  if (work === undefined) return;
  const writes = work.stores.get(store) || NoLanes;
  const transition = isTransitionLane(lane);
  let sync = store._sync;
  if (!transition) {
    if (apply === null || is(sync, store._transition)) {
      sync = nextTransition;
    } else {
      try {
        sync = apply(sync);
      } catch {
        // The full reduction succeeded. An ordinary write can depend on
        // a prerequisite in the transition slot.
      }
    }
  }
  const alreadyPending = (writes & lane) !== NoLanes;
  if (
    (writes === NoLanes || alreadyPending) &&
    is(nextTransition, store._transition) &&
    is(sync, store._sync)
  )
    return;

  // A write to a group this attempt consumes must be rendered with its
  // event, including when React reuses the very same lane during a yield.
  const included = (writes | lane) & work.renderLanes;
  if (
    (included & TransitionLanes) !== NoLanes ||
    (!transition && included !== NoLanes)
  ) {
    work.invalidated = true;
  }
  store._sync = sync;
  store._transition = nextTransition;
  work.stores.set(store, writes | lane);

  const hostRoot = root.current;
  if (!alreadyPending || enableSchedulingProfiler) {
    getReaders(store).forEach(fiber => {
      fiber.lanes = mergeLanes(fiber.lanes, lane);
      const alternate = fiber.alternate;
      if (alternate !== null) {
        alternate.lanes = mergeLanes(alternate.lanes, lane);
      }
      if (enableSchedulingProfiler) markStateUpdateScheduled(fiber, lane);
    });
  }
  let source = hostRoot;
  if ((__DEV__ || enableUpdaterTracking) && !isRenderPhaseUpdate) {
    source = getReaders(store).values().next().value || hostRoot;
  }
  scheduleUpdateOnFiber(root, source, lane);
}

export function getStoreReads(fiber: Fiber | null): Array<any> | null {
  if (fiber === null) return null;
  const state: any = fiber.updateQueue;
  return state === null ? null : state.storeReads || null;
}

function unsubscribeStore(store: ReactStore<any, any>, fiber: Fiber): void {
  const readers = store._readers;
  if (readers !== null) {
    readers.delete(fiber);
    if (fiber.alternate !== null) readers.delete(fiber.alternate);
    if (readers.size === 0 && store._owner !== null) {
      trackStore(store._owner, store);
    }
  }
}

export function getRetryStoreReads(
  fiber: Fiber | null,
): Set<ReactStore<any, any>> | null {
  const queue: RetryQueue | null =
    fiber === null ? null : (fiber.updateQueue as any);
  return queue === null ? null : queue.storeReads;
}

export function commitRetryStoreReads(
  current: Fiber | null,
  finished: Fiber | null,
): void {
  if (!didReadStores) return;
  const prev = getRetryStoreReads(current);
  const next = getRetryStoreReads(finished);
  if (prev === next) return;
  if (prev !== null && current !== null) {
    prev.forEach(store => unsubscribeStore(store, current));
  }
  if (next !== null && finished !== null) {
    next.forEach(store => getReaders(store).add(finished));
  }
}

export function commitStoreReads(
  current: Fiber | null,
  finished: Fiber | null,
): void {
  if (!didReadStores) return;
  const prev = getStoreReads(current);
  const next = getStoreReads(finished);
  if (prev === next) return;
  if (current !== null && prev !== null) {
    for (let i = 0; i < prev.length; i += 2) {
      unsubscribeStore(prev[i], current);
    }
  }
  if (finished !== null && next !== null) {
    let stale = false;
    for (let i = 0; i < next.length; i += 2) {
      const store = next[i];
      getReaders(store).add(finished);
      // Hydration reads the creation value to match the server.
      if (!is(next[i + 1], store._committed)) stale = true;
    }
    if (stale) {
      const root = markUpdateLaneFromFiberToRoot(finished, null, SyncLane);
      if (root !== null) scheduleUpdateOnFiber(root, finished, SyncLane);
    }
  }
}

export function mergeStoreReads(
  target: Set<ReactStore<any, any>>,
  reads: Set<ReactStore<any, any>>,
): void {
  reads.forEach(store => target.add(store));
}

// Called when a component suspends. The primary children of the Suspense
// boundary are thrown away if the boundary shows its fallback, so they won't
// subscribe to the stores they read. Collect the stores read by the component
// that suspended and the components above it, up to the boundary: those are
// the reads that can change what it renders. A store update then retries the
// boundary, like an update to a context they read.
export function collectStoreReadsOfSuspendedTree(
  sourceFiber: Fiber | null,
  boundary: Fiber,
  stores: Set<ReactStore<any, any>> | null,
): Set<ReactStore<any, any>> | null {
  if (!didReadStores) return stores;
  let fiber: Fiber | null = sourceFiber;
  while (fiber !== null && fiber !== boundary) {
    const queue: any = fiber.updateQueue;
    if (queue !== null && queue.storeReads != null) {
      if (stores === null) stores = new Set();
      const reads: Array<any> | Set<ReactStore<any, any>> = queue.storeReads;
      if (Array.isArray(reads)) {
        for (let i = 0; i < reads.length; i += 2) {
          stores.add(reads[i]);
        }
      } else {
        // If a fallback suspends, its primary children may have read a store
        // that can unblock them before the fallback finishes loading.
        mergeStoreReads(stores, reads);
      }
    }
    fiber = fiber.return;
  }
  return stores;
}

export function commitStores(root: FiberRoot): void {
  const work = storeWork.get(root);
  if (work === undefined) return;
  work.stores.forEach((writes, store) => {
    const readers = store._readers;
    if (readers === null || readers.size === 0) {
      store._owner = null;
      store._notify = null;
      store._readers = null;
      store._committed = store._sync = store._transition;
    } else if (writes !== NoLanes) {
      return;
    }
    work.stores.delete(store);
  });
}
