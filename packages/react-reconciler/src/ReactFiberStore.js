/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import ReactSharedInternals from 'shared/ReactSharedInternals';
import {eventPriorityToLane} from './ReactEventPriorities';
import {resolveUpdatePriority} from './ReactFiberConfig';
import {
  requestTransitionLane,
  ensureScheduleIsScheduled,
} from './ReactFiberRootScheduler';
import type {
  StoreRef,
  StoreGroup,
  StoreSlots,
  Project,
} from 'react/src/ReactStore';
import type {ReactStore, Thenable} from 'shared/ReactTypes';
import {getRetryQueue} from './ReactFiberSuspenseComponent';
import type {Fiber, FiberRoot} from './ReactInternalTypes';
import type {Lanes} from './ReactFiberLane';

import {
  enableStore,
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
  markRootEntangled,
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
  entangleAsyncAction,
  peekEntangledActionLane,
  peekEntangledActionThenable,
} from './ReactFiberAsyncAction';
import {markStateUpdateScheduled} from './ReactFiberDevToolsHook';
import {DehydratedFragment, HostRoot} from './ReactWorkTags';
import {
  DehydratedStatic,
  MutationMask,
  LayoutMask,
  PassiveMask,
} from './ReactFiberFlags';
import {StrictLegacyMode} from './ReactTypeOfMode';
import is from 'shared/objectIs';

export let didReadStores: boolean = false;

type Store = ReactStore<any, any>;

// The map keys are subscribed stores or weak handles for writes that
// preceded the first subscription. Zero lanes track subscription changes
// until the mutation effects have installed all the readers.
type StoreWork = StoreGroup & {
  ref: StoreRef<StoreWork>,
  // Event lanes for which this root has already imported the writes.
  joined: Lanes,
  queued: Lanes,
  unmounting: boolean,
  // A tree started before the first store write may finish without a
  // selection. After that, a missing selection means it was invalidated.
  tracked: boolean,
  renders: Map<Fiber, StoreRender>,
  ...
};

type StoreRender = {
  stores: Map<StoreKey, Lanes>,
  lanes: Lanes,
  consumedLanes: Lanes,
  skipped: Lanes,
  preserved: null | WeakMap<Store, {value: any, lanes: Lanes}>,
  action: null | Thenable<void>,
  suspend?: boolean,
  entangledAction?: boolean,
};
const registry = ReactSharedInternals.U;
const storeWork = new WeakMap<FiberRoot, StoreWork>();
// Only roots participating in this event or waiting for an earlier write
// need a projection. Scheduling remains local to the subscribing root.
const pendingRoots: Set<StoreRef<StoreWork>> = enableStore
  ? new Set()
  : (null as any);
const batch: Map<Store, any> = enableStore ? new Map() : (null as any);
let batchLane: Lanes = NoLanes;
let batchOwner: FiberRoot | null = null;
let event: StoreGroup | null = null;
let currentStoreRender: StoreRender | null = null;

export function registerStoreRenderer(): void {
  if (registry.renderers.has(connect)) return;
  registry.renderers.add(connect);
  if (registry.started) connect();
}
let previousDispatch: typeof dispatch | null = null;
function connect(): void {
  previousDispatch = registry.dispatch;
  registry.dispatch = dispatch;
  const previous = registry.current(promise => {
    entangleAsyncAction({} as any, promise as any);
  });
  registry.current = entangle => {
    const action = peekEntangledActionThenable();
    if (action) entangle(action as any);
    return batch.size ? getStoreEvent(batchLane) : event;
  };
  if (previous === null) return;
  forEachStore(previous, ~NoLanes, (store, base, writes) => {
    if (!writes || writes & TransitionLanes) {
      const lane = requestTransitionLane(null);
      const group = getStoreEvent(lane);
      const entry = registry.stage(group, store, base as any);
      // Only transitions carry over. Ordinary edits are already visible
      // in this renderer, including on stores we don't import.
      entry._committed = entry._sync;
      group.stores.set(entry.ref, lane);
    }
  });
}

type StoreKey = Store | StoreRef<Store>;
function forEachStore(
  group: StoreGroup,
  lanes: Lanes,
  fn: (Store, StoreSlots, Lanes, StoreKey) => void,
): void {
  // On lanes that skip all retained work, only newly changed keys matter.
  if ((lanes & group.retainedLanes) !== NoLanes) {
    group.changed = null;
    group.retainedLanes = NoLanes;
  }
  function each(writes: Lanes, key: StoreKey) {
    if ('deref' in key) {
      const store = key.deref();
      if (store) fn(store, group.pending.get(store) as any, writes, key);
      else group.stores.delete(key);
    } else fn(key, key, writes, key);
  }
  if (group.changed) {
    group.changed.forEach(key => each(group.stores.get(key) || NoLanes, key));
  } else group.stores.forEach(each);
}

function retainStore(
  group: StoreGroup,
  store: Store,
  key: StoreKey,
  writes: Lanes,
): void {
  if (writes) group.retainedLanes |= writes;
  else {
    group.stores.delete(key);
    if (store !== key) group.pending.delete(store);
  }
}

function trackStore(work: StoreWork, store: StoreKey, lanes: Lanes): void {
  work.stores.set(store, lanes);
  if (work.changed) work.changed.add(store);
}

function getStoreWork(root: FiberRoot): StoreWork {
  let work = storeWork.get(root);
  if (!work) {
    work = {
      ...registry.group(),
      joined: NoLanes,
      queued: NoLanes,
      unmounting: false,
      tracked: false,
      renders: new Map(),
      ref: null as any,
    };
    work.ref = registry.ref(work);
    storeWork.set(root, work);
  }
  return work;
}

export function getStoreEvent(lane: Lanes): StoreGroup {
  const group = event || (event = registry.group());
  // A single lane and owner need only their starting values until another
  // lane or root participates. Materialize those slots on demand.
  if (batch.size !== 0) {
    group.lanes = batchLane;
    if (batchOwner) addRootToEvent(group, getStoreWork(batchOwner), batchLane);
    batch.forEach((base, store) => {
      const entry = registry.stage(group, store);
      entry._committed = base;
      if (isTransitionLane(batchLane)) entry._sync = base;
      group.stores.set(entry.ref, batchLane);
    });
    batch.clear();
  }
  group.lanes |= lane;
  ensureScheduleIsScheduled();
  return group;
}

// Two events can overlap on a store without sharing a subscriber. Import
// earlier writes on any newly connected lane before extending either slot.
function addRootToEvent(
  group: StoreGroup,
  work: StoreWork,
  lanes: Lanes,
): void {
  const added = lanes & ~work.joined;
  if (!added) return;
  pendingRoots.add(work.ref);
  work.joined |= added;
  forEachStore(group, added, (store, base, writes) => {
    if (writes & added) {
      if (
        !work.pending.has(store) &&
        !(store._owner && storeWork.get(store._owner) === work)
      ) {
        const entry = registry.stage(work, store, base as any);
        recordWrite(work, store, entry, writes, false);
      }
      if ((writes & ~work.joined) !== NoLanes) {
        addRootToEvent(group, work, writes);
      }
    }
  });
}

// The urgent optimistic update may reveal the first store reader before
// the transition containing its revert is pending on the root.
export function registerStoreRevert(root: FiberRoot, lane: Lanes): void {
  addRootToEvent(getStoreEvent(lane), getStoreWork(root), lane);
}

export function registerStoreEvent(root: FiberRoot, store?: Store): void {
  const group =
    batch.size && root !== batchOwner ? getStoreEvent(batchLane) : event;
  if (group !== null) {
    const entry = store && group.pending.get(store);
    const lanes =
      (root.pendingLanes & group.lanes) |
      ((entry && group.stores.get(entry.ref)) || NoLanes);
    if (lanes) addRootToEvent(group, getStoreWork(root), lanes);
  }
}

export function finishStoreEvent(): void {
  batch.clear();
  batchOwner = null;
  const group = event;
  if (!group) return;
  const lane = peekEntangledActionLane();
  pendingRoots.forEach(ref => {
    const work = ref.deref();
    if (work !== undefined) {
      // A queued Action can outlive its event. Keep its result lane
      // paired with the writes that haven't committed yet.
      if (work.queued !== NoLanes && lane === NoLanes) {
        work.queued &= work.lanes;
      }
      work.joined = work.queued ? lane : work.joined & lane;
      if (work.joined || work.stores.size) return;
    }
    pendingRoots.delete(ref);
  });
  if (lane !== NoLanes) {
    // Ordinary writes are visible to roots joining an Action in a later
    // event. Only the Action lane can still have a different value.
    forEachStore(group, ~lane, (store, entry, writes, key) => {
      writes &= lane;
      if (writes) {
        entry._committed = entry._sync;
        group.stores.set(key, writes);
      }
      retainStore(group, store, key, writes);
    });
    group.lanes = lane;
    resetChangedStores(group);
  } else event = null;
}

function resetChangedStores(group: StoreGroup): void {
  if (group.changed) group.changed.clear();
  else if (group.retainedLanes) group.changed = new Set();
}

function getActionWork(fiber: Fiber): null | StoreRef<StoreWork> {
  let node = fiber;
  while (node.return !== null) node = node.return;
  return node.tag === HostRoot ? getStoreWork(node.stateNode).ref : null;
}

// An ordinary useActionState result can include an earlier transition:
// callbacks receive the previous result even before it has committed.
// Associate the result's lane with the stores written by the callback.
let currentAction: null | (Lanes => void) = null;
export function bindStoreAction<S, P, R>(
  fiber: Fiber,
  result: Lanes,
  queued: boolean,
  action: (S, P) => R,
): (S, P) => R {
  // An immediate callback only needs the root if it writes a store. A
  // queued callback can outlive the root, so keep a weak reference.
  let source: Fiber | null = queued ? null : fiber;
  let ref = queued ? getActionWork(fiber) : null;
  function link(lane: Lanes) {
    if (source !== null) {
      ref = getActionWork(source);
      source = null;
    }
    const work = ref === null ? undefined : ref.deref();
    if (work === undefined) return;
    work.queued |= result;
    addRootToEvent(getStoreEvent(lane), work, lane);
  }
  return (state, payload) => {
    if (queued) {
      // The callback may write after an await in this Action's scope.
      link(
        isTransitionLane(result)
          ? requestTransitionLane(null)
          : eventPriorityToLane(resolveUpdatePriority()),
      );
    }
    const previous = currentAction;
    currentAction = link;
    try {
      return action(state, payload);
    } finally {
      source = null;
      currentAction = previous;
    }
  };
}

// A queued ordinary callback may run inside the preceding transition.
function getStoreWriteLanes(work: StoreWork, lane: Lanes): Lanes {
  const queued = work.queued;
  return lane | (isTransitionLane(lane) ? queued : queued & ~TransitionLanes);
}

function getReaders(store: ReactStore<any, any>): Set<Fiber> {
  // Owned stores always have a set, even before their first commit.
  return store._readers as any;
}

// A transition consumes all writes to the store. An ordinary render
// consumes just the ordinary writes. Include their companion hook updates,
// following dependencies through events that write to more than one store.

export function includeStoreLanes(root: FiberRoot, lanes: Lanes): Lanes {
  registerStoreEvent(root);
  const work = storeWork.get(root);
  if (!work) return lanes;
  let prev;
  do {
    prev = lanes;
    forEachStore(work, lanes, (_, entry, writes) => {
      const included = writes & lanes;
      if (included) {
        lanes |=
          included & (TransitionLanes | work.queued)
            ? writes
            : writes & ~TransitionLanes;
      }
    });
    if (prev !== lanes) lanes |= getEntangledLanes(root, lanes & ~prev);
  } while (prev !== lanes);
  return lanes;
}

function getRenderAction(work: StoreWork, lanes: Lanes): Thenable<void> | null {
  // An async Action owns a transition lane and any queued result lanes.
  const actionLanes = peekEntangledActionLane() | work.queued;
  return (lanes & actionLanes) === NoLanes
    ? null
    : peekEntangledActionThenable();
}

export function isStoreRenderInvalid(
  root: FiberRoot,
  tree: Fiber | null,
): boolean {
  const work = storeWork.get(root);
  if (!work || !tree) return false;
  registerStoreEvent(root);
  const render = work.renders.get(tree);
  if (!render) return work.tracked;
  // Revealing a hidden tree can process companion updates through its
  // base lanes. Retry if those lanes skipped a store they updated.
  const missing = render.consumedLanes & render.skipped;
  if (missing) markRootEntangled(root, render.lanes | missing);
  return (
    !!missing ||
    (!!work.stores.size &&
      render.action !== getRenderAction(work, render.lanes))
  );
}

function selectSlot(store: Store, slots: StoreSlots, included: Lanes): any {
  if (included === NoLanes) return slots._committed;
  return (included & TransitionLanes) !== NoLanes
    ? store._transition
    : slots._sync;
}

// A changed value may be selected before the first reader mounts or
// discovered by a live reader after its sibling began hydrating.
export function markStoreHydration(
  root: FiberRoot,
  tree: Fiber | null,
  store: Store,
  value: any,
): void {
  if (
    tree !== null &&
    (root.current.subtreeFlags & DehydratedStatic) !== 0 &&
    !is(value, store._initial)
  ) {
    tree.flags |= DehydratedStatic;
  }
}

// A dehydrated subtree has no subscribers yet. It may have rendered this
// store on the server, so attempt selective hydration before a live change
// can commit next to its original HTML.
export function requestStoreHydration(root: FiberRoot, lanes: Lanes): boolean {
  const tree = root.current.alternate;
  if (tree === null || (tree.flags & DehydratedStatic) === 0) return false;
  // Keep the root marked through bailouts. A companion update inside a
  // hidden Activity can become visible during a later render.
  if ((tree.subtreeFlags & DehydratedStatic) === 0) {
    tree.flags &= ~DehydratedStatic;
  }
  if (!hasLiveEffects(tree)) return false;
  // A boundary that hydrated in this render still read the creation value.
  return scheduleStoreHydration(root.current, lanes);
}

function scheduleStoreHydration(current: Fiber, lanes: Lanes): boolean {
  let child = current.child;
  if (child !== null && child.tag === DehydratedFragment) {
    // A context change similarly marks both the boundary and its children.
    if ((current.lanes & current.childLanes & lanes) !== NoLanes) return false;
    current.lanes |= lanes;
    current.childLanes |= lanes;
    return true;
  }
  let changed = false;
  while (child !== null) {
    if (
      (child.subtreeFlags & DehydratedStatic) !== 0 &&
      scheduleStoreHydration(child, lanes)
    ) {
      changed = true;
    }
    child = child.sibling;
  }
  if (changed) current.childLanes |= lanes;
  return changed;
}

const LiveEffectsMask = MutationMask | LayoutMask | PassiveMask;

function hasLiveEffects(fiber: Fiber): boolean {
  const current = fiber.alternate;
  if (
    current !== null &&
    current.child !== null &&
    current.child.tag === DehydratedFragment &&
    fiber.deletions === null
  ) {
    // Hydrating in place still shows the server's initial value.
    return false;
  }
  if ((fiber.flags & LiveEffectsMask) !== 0) return true;
  if ((fiber.subtreeFlags & LiveEffectsMask) !== 0) {
    let child = fiber.child;
    while (child !== null) {
      if (hasLiveEffects(child)) return true;
      child = child.sibling;
    }
  }
  return false;
}

export function recordStoreCompanionLane(lane: Lanes): void {
  if (currentStoreRender !== null) {
    currentStoreRender.consumedLanes |= lane;
  }
}

export function enterStoreRender(root: FiberRoot, tree: Fiber | null): void {
  const work = storeWork.get(root);
  currentStoreRender =
    work === undefined || tree === null ? null : work.renders.get(tree) || null;
}

export function exitStoreRender(): void {
  currentStoreRender = null;
}

export function prepareStoreRender(
  root: FiberRoot,
  tree: Fiber,
  lanes: Lanes,
): void {
  const work = storeWork.get(root);
  if (!work) return;
  if (!lanes) {
    work.renders.delete(tree);
    return;
  }
  const render: StoreRender = {
    stores: work.stores,
    lanes,
    consumedLanes: NoLanes,
    skipped: work.retainedLanes,
    preserved: null,
    action: getRenderAction(work, lanes),
  };
  work.tracked = true;
  work.renders.set(tree, render);
  const action = peekEntangledActionLane();
  forEachStore(work, lanes, (store, slots, writes, key) => {
    render.skipped |= writes & ~lanes;
    const included = writes & lanes;
    if (!included) return;
    const value = selectSlot(store, slots, included);
    markStoreHydration(root, tree, store, value);
    const changed = !is(slots._committed, value);
    if (included & action) {
      if (changed || work.queued) render.suspend = true;
      else if (included !== action) render.entangledAction = true;
    }
    if (changed && slots === store) {
      getReaders(store).forEach(f =>
        markUpdateLaneFromFiberToRoot(f, null, included),
      );
    }
  });
  markSkippedUpdateLanes(render.skipped);
}

export function hasEntangledStoreAction(): boolean {
  return !!(currentStoreRender && currentStoreRender.entangledAction);
}

// Suspend in beginWork after the root has pushed its context.
export function suspendIfStoreActionPending(): void {
  if (currentStoreRender !== null && currentStoreRender.suspend) {
    throw currentStoreRender.action;
  }
}

export function readStore<T, A>(store: ReactStore<T, A>, root: FiberRoot): T {
  if (store._owner !== root) {
    if (store._owner !== null) {
      throw new Error(
        'A store can only be read by one React root at a time. Create a separate store for each root.',
      );
    }
    registerStoreEvent(root, store);
    const work = getStoreWork(root);
    const entry = work.pending.get(store);
    let writes = NoLanes;
    if (entry) {
      writes = work.stores.get(entry.ref) || NoLanes;
      // A first read can suspend at the root. Imported writes must
      // be able to unblock it before its first subscription commits.
      root.pendingLanes |= writes;
      store._committed = entry._committed;
      store._sync = entry._sync;
      retainStore(work, store, entry.ref, NoLanes);
      if (work.changed) work.changed.delete(entry.ref);
    } else store._committed = store._sync = store._transition;
    trackStore(work, store, writes);
    store._owner = root;
    store._readers = new Set();
    didReadStores = true;
  }
  const render = currentStoreRender;
  if (!render) return store._committed;
  const saved = render.preserved && render.preserved.get(store);
  if (saved) return saved.value;
  if (!render.skipped) return store._transition;
  const writes = render.stores.get(store) || NoLanes;
  return selectSlot(store, store, writes & render.lanes);
}

export function publishStores(root: FiberRoot, tree: Fiber): Lanes {
  const work = storeWork.get(root);
  if (!work) return NoLanes;
  registerStoreEvent(root);
  const render = work.renders.get(tree);
  work.tracked = true;
  work.renders.clear();
  if (!tree.child && !tree.lanes) {
    work.unmounting = true;
    work.changed = null;
    return NoLanes;
  }
  let pending = work.retainedLanes;
  const lanes = render ? render.lanes : NoLanes;
  forEachStore(work, lanes, (store, slots, writes, key) => {
    const included = writes & lanes;
    if (included) {
      const saved = render && render.preserved && render.preserved.get(store);
      slots._committed = saved
        ? saved.value
        : selectSlot(store, slots, included);
      writes &= ~included;
      if (!(writes & ~TransitionLanes)) slots._sync = slots._committed;
      if (saved) writes |= saved.lanes;
      work.stores.set(key, writes);
    }
    pending |= writes;
  });
  work.lanes = pending;
  if (!work.joined) work.queued &= pending;
  return pending;
}

// An overwrite after a yield must not change the selection of the
// partially rendered tree. Preserve only overwritten transition values.
// Other writes can change which lanes to include, so restart those trees.
function recordWrite(
  work: StoreWork,
  store: Store,
  slots: StoreSlots,
  lane: Lanes,
  duringRender: boolean,
  previous?: Lanes,
): void {
  const key = 'ref' in slots ? slots.ref : store;
  const writes =
    previous === undefined ? work.stores.get(key) || NoLanes : previous;
  trackStore(work, key, writes | lane);
  work.lanes |= lane;
  const renders = work.renders;
  if (work.queued || duringRender) {
    work.tracked = true;
    renders.clear();
    return;
  }
  if (renders.size === 0) return;
  renders.forEach((render, tree) => {
    const lanes = render.lanes;
    render.skipped |= lane & ~lanes;
    if (!(lanes & (writes | lane))) return;
    if ((lane & ~TransitionLanes) !== NoLanes || render.action !== null) {
      renders.delete(tree);
    } else {
      const values = render.preserved || (render.preserved = new WeakMap());
      const saved = values.get(store);
      if (saved) {
        saved.lanes |= lane & lanes;
      } else {
        values.set(store, {
          value: selectSlot(store, slots, writes & lanes),
          lanes: lane & lanes,
        });
      }
    }
  });
}

function dispatch(store: Store, next: any, apply: Project): void {
  if (previousDispatch) previousDispatch(store, next, apply);
  // A renderer that has not claimed the store may still have work that
  // precedes its first read. Only the owning renderer schedules readers.
  const owner = store._owner;
  const own = owner === null ? undefined : storeWork.get(owner);
  const root = own === undefined ? null : owner;
  if (root) checkForStoreUpdateLoop(root);
  const lane = root
    ? requestUpdateLane(root.current)
    : ReactSharedInternals.T
      ? requestTransitionLane(ReactSharedInternals.T)
      : eventPriorityToLane(resolveUpdatePriority());
  const isRenderPhaseUpdate = !!(root && isStoreUpdateDuringRender(root));
  if (__DEV__ && isRenderPhaseUpdate) warnAboutStoreUpdateInRenderDEV();
  if (__DEV__ && root && store._reducer) {
    let strict = false;
    getReaders(store).forEach(reader => {
      if (reader.mode & StrictLegacyMode) strict = true;
    });
    if (strict) apply(store._transition, true);
  }
  if (currentAction) currentAction(lane);
  const transition = isTransitionLane(lane);

  if (
    !event &&
    !pendingRoots.size &&
    (!batch.size || (batchLane === lane && batchOwner === root))
  ) {
    if (!batch.size) {
      batchLane = lane;
      batchOwner = root;
      ensureScheduleIsScheduled();
    }
    if (!batch.has(store)) batch.set(store, store._transition);
  } else {
    const group = getStoreEvent(lane);
    if (own) addRootToEvent(group, own, lane);
    const base = registry.stage(group, store);
    const before = group.stores.get(base.ref) || NoLanes;
    pendingRoots.forEach(ref => {
      const work = ref.deref();
      if (!work || work === own) return;
      if (!(work.joined & (before | lane)) && !work.pending.has(store)) return;
      // An overlapping unread write also brings earlier companions from
      // this event into the root (including writes to other unread stores).
      addRootToEvent(group, work, before | lane);
      const entry = registry.stage(work, store);
      recordWrite(work, store, entry, getStoreWriteLanes(work, lane), false);
      if (!transition) entry._sync = apply(entry._sync);
    });
    if (!transition) base._sync = apply(base._sync);
    group.stores.set(base.ref, before | lane);
  }
  if (root === null || own === undefined) return;
  const writes = own.stores.get(store) || NoLanes;
  const sync = transition ? store._sync : apply(store._sync);
  if (
    is(next, store._transition) &&
    is(sync, store._sync) &&
    (isRenderPhaseUpdate ||
      (!writes &&
        (!(root.current.subtreeFlags & DehydratedStatic) ||
          is(next, store._initial))))
  ) {
    return;
  }
  const paired = getStoreWriteLanes(own, lane);
  recordWrite(own, store, store, paired, isRenderPhaseUpdate, writes);
  store._sync = sync;
  if (own.unmounting) return;
  const hostRoot = root.current;
  if ((writes & lane) === NoLanes || enableSchedulingProfiler) {
    // Mark the readers now so a subsequent setState on the same fiber sees
    // pending work when deciding whether to bail out eagerly.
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
      const work = getStoreWork(store._owner);
      trackStore(work, store, work.stores.get(store) || NoLanes);
    }
  }
}

export function getRetryStoreReads(
  fiber: Fiber | null,
): Set<ReactStore<any, any>> | null {
  const queue = fiber === null ? null : getRetryQueue(fiber);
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
    const queue: any = getRetryQueue(fiber);
    const reads: ?(Array<any> | Set<Store>) =
      queue === null ? null : queue.storeReads;
    if (reads != null) {
      if (stores === null) stores = new Set();
      if (Array.isArray(reads)) {
        for (let i = 0; i < reads.length; i += 2) stores.add(reads[i]);
      } else {
        // If a fallback suspended, the capturing boundary also takes
        // over the retry subscriptions of the boundaries it discards.
        const target = stores;
        reads.forEach(store => target.add(store));
      }
    }
    fiber = fiber.return;
  }
  return stores;
}

export function commitStores(root: FiberRoot): void {
  const work = storeWork.get(root);
  if (!work) return;
  if (work.unmounting) {
    storeWork.delete(root);
    pendingRoots.delete(work.ref);
    if (batchOwner === root) batchOwner = null;
  }
  forEachStore(work, NoLanes, (store, slots, writes, key) => {
    if (store === key && getReaders(store).size === 0) {
      if (writes && !work.unmounting) {
        const pending = registry.stage(work, store);
        pending._committed = store._committed;
        pending._sync = store._sync;
        work.stores.set(pending.ref, writes);
        pendingRoots.add(work.ref);
      }
      // Once the last subscriber commits its removal, later writes only
      // modify the public full value until another root claims the store.
      store._owner = store._readers = null;
      store._sync = store._committed = store._initial;
      writes = NoLanes;
    }
    retainStore(work, store, key, writes);
  });
  resetChangedStores(work);
  if (!work.joined && !work.stores.size) pendingRoots.delete(work.ref);
}
