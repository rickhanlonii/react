/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import type {
  ReactStore,
  Wakeable,
  SuspenseListTailMode,
} from 'shared/ReactTypes';
import type {OffscreenQueue} from './ReactFiberOffscreenComponent';
import type {Fiber} from './ReactInternalTypes';
import type {SuspenseInstance} from './ReactFiberConfig';
import type {Lane} from './ReactFiberLane';
import type {TreeContext} from './ReactFiberTreeContext';
import type {CapturedValue} from './ReactCapturedValue';

import {enableStore} from 'shared/ReactFeatureFlags';
import {
  OffscreenComponent,
  SuspenseComponent,
  SuspenseListComponent,
} from './ReactWorkTags';
import {NoFlags, DidCapture} from './ReactFiberFlags';
import {
  isSuspenseInstancePending,
  isSuspenseInstanceFallback,
} from './ReactFiberConfig';

// A null SuspenseState represents an unsuspended normal Suspense boundary.
// A non-null SuspenseState means that it is blocked for one reason or another.
// - A non-null dehydrated field means it's blocked pending hydration.
//   - A non-null dehydrated field can use isSuspenseInstancePending or
//     isSuspenseInstanceFallback to query the reason for being dehydrated.
// - A null dehydrated field means it's blocked by something suspending and
//   we're currently showing a fallback instead.
export type SuspenseState = {
  // If this boundary is still dehydrated, we store the SuspenseInstance
  // here to indicate that it is dehydrated (flag) and for quick access
  // to check things like isSuspenseInstancePending.
  dehydrated: null | SuspenseInstance,
  treeContext: null | TreeContext,
  // Represents the lane we should attempt to hydrate a dehydrated boundary at.
  // OffscreenLane is the default for dehydrated boundaries.
  // NoLane is the default for normal boundaries, which turns into "normal" pri.
  retryLane: Lane,
  // Stashed Errors that happened while attempting to hydrate this boundary.
  hydrationErrors: Array<CapturedValue<mixed>> | null,
};

export type SuspenseListRenderState = {
  isBackwards: boolean,
  // The currently rendering tail row.
  rendering: null | Fiber,
  // The absolute time when we started rendering the most recent tail row.
  renderingStartTime: number,
  // The last of the already rendered children.
  last: null | Fiber,
  // Remaining rows on the tail of the list.
  tail: null | Fiber,
  // Tail insertions setting.
  tailMode: SuspenseListTailMode,
  // Keep track of total number of forks during multiple passes
  treeForkCount: number,
};

// A suspended child can be unblocked by a wakeable settling or by a store
// write (e.g. selecting a different resource). At commit we attach listeners
// to the wakeables and subscribe to the stores. Only the store set is
// retained to unsubscribe on a subsequent attempt, reveal, or deletion.
export type RetryQueue = {
  wakeables: Set<Wakeable> | null,
  storeReads: Set<ReactStore<any, any>> | null,
};

export function getRetryQueue(fiber: Fiber): RetryQueue | null {
  if (fiber.tag === OffscreenComponent) {
    const queue: OffscreenQueue | null = fiber.updateQueue as any;
    return queue === null ? null : queue.retryQueue;
  }
  return fiber.updateQueue as any;
}

export function setRetryQueue(
  fiber: Fiber,
  retryQueue: RetryQueue | null,
): void {
  if (fiber.tag === OffscreenComponent) {
    const queue: OffscreenQueue | null = fiber.updateQueue as any;
    if (queue === null) {
      if (retryQueue !== null) {
        fiber.updateQueue = {
          transitions: null,
          markerInstances: null,
          retryQueue,
        };
      }
    } else if (
      enableStore &&
      fiber.alternate !== null &&
      queue === fiber.alternate.updateQueue
    ) {
      // The current tree still owns the previous retry subscriptions.
      fiber.updateQueue = {
        transitions: queue.transitions,
        markerInstances: queue.markerInstances,
        retryQueue,
      };
    } else {
      queue.retryQueue = retryQueue;
    }
  } else {
    fiber.updateQueue = retryQueue;
  }
}

export function getOrCreateRetryWakeables(fiber: Fiber): Set<Wakeable> {
  let wakeables = getRetryWakeables(getRetryQueue(fiber));
  if (wakeables === null) {
    wakeables = new Set();
    setRetryQueue(
      fiber,
      enableStore ? {wakeables, storeReads: null} : (wakeables as any),
    );
  }
  return wakeables;
}

// With stores disabled the update queue is the wakeable set itself.
export function getRetryWakeables(
  queue: RetryQueue | null,
): Set<Wakeable> | null {
  if (enableStore && queue !== null) return queue.wakeables;
  return queue as any;
}

export function findFirstSuspended(row: Fiber): null | Fiber {
  let node = row;
  // $FlowFixMe[invalid-compare]
  while (node !== null) {
    if (node.tag === SuspenseComponent) {
      const state: SuspenseState | null = node.memoizedState;
      if (state !== null) {
        const dehydrated: null | SuspenseInstance = state.dehydrated;
        if (
          dehydrated === null ||
          isSuspenseInstancePending(dehydrated) ||
          isSuspenseInstanceFallback(dehydrated)
        ) {
          return node;
        }
      }
    } else if (
      node.tag === SuspenseListComponent &&
      // Independent revealOrder can't be trusted because it doesn't
      // keep track of whether it suspended or not.
      node.memoizedProps.revealOrder !== 'independent'
    ) {
      const didSuspend = (node.flags & DidCapture) !== NoFlags;
      if (didSuspend) {
        return node;
      }
    } else if (node.child !== null) {
      node.child.return = node;
      node = node.child;
      continue;
    }
    if (node === row) {
      return null;
    }
    while (node.sibling === null) {
      if (node.return === null || node.return === row) {
        return null;
      }
      node = node.return;
    }
    node.sibling.return = node.return;
    node = node.sibling;
  }
  return null;
}
