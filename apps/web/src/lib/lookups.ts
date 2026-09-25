'use client';
import { bp } from './api';
import { useApi } from './hooks';
import type { Flow, List, ListResponse, Segment, Template } from './types';

/** Small helpers to populate pickers. Fetch up to 200 items; pickers show "—" if the call fails. */
export const useLists = (brandId: string) => useApi<ListResponse<List>>(bp(brandId, '/lists'), { limit: 200 });
export const useSegments = (brandId: string) => useApi<ListResponse<Segment>>(bp(brandId, '/segments'), { limit: 200 });
export const useTemplates = (brandId: string) => useApi<ListResponse<Template>>(bp(brandId, '/templates'), { limit: 200 });
export const useFlows = (brandId: string) => useApi<ListResponse<Flow>>(bp(brandId, '/flows'), { limit: 200 });

/** Canonical metric names (mirror packages/core/src/metrics.ts). */
export const KNOWN_METRICS = [
  'Placed Order', 'Ordered Product', 'Refunded Order', 'Fulfilled Order', 'Started Checkout', 'Added to Cart',
  'Viewed Product', 'Active on Site', 'Received Email', 'Opened Email', 'Clicked Email', 'Bounced Email',
  'Marked Email as Spam', 'Unsubscribed', 'Subscribed',
];
