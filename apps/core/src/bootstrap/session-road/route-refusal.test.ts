import { describe, expect, it } from 'vitest';
import { RouteAborted, RouteRefused } from '../../routes/lease.ts';
import { routeRefusal } from './route-refusal.ts';

describe('routeRefusal: what a route refusal means to the executor', () => {
  it('F-118 local_slot_busy is a slot-busy refusal (the delegate step goes to D), not route-unavailable and not a plain one', () => {
    const got = routeRefusal(new RouteRefused('local_slot_busy', 'held'));
    expect(got).toMatchObject({ kind: 'slot-busy', reason: expect.stringContaining('held') });
  });

  it('control: route_unavailable stays the environment kind, another code carries no kind, a foreign throw is none of it', () => {
    expect(routeRefusal(new RouteRefused('route_unavailable', 'down'))?.kind).toBe(
      'route-unavailable',
    );
    expect(routeRefusal(new RouteRefused('no_channel', 'x'))?.kind).toBeUndefined();
    expect(routeRefusal(new RouteAborted('stop'))?.kind).toBe('aborted');
    expect(routeRefusal(new Error('boom'))).toBeNull();
  });
});
