// Pure Node contract tests for Named Waypoints & Patrol Routes in core/zones.js.
// Run with: node tests/patrol.test.mjs

import assert from 'node:assert/strict';
import { createZonesStore, advancePatrolCursor, shouldPatrolEngage } from '../core/zones.js';

// 1. Named Waypoints CRUD + Patrol Route loop & ping-pong traversal.
{
  const z = createZonesStore();
  const wpA = z.addWaypoint('Alpha', -2, 0, -3.46, 0);
  const wpB = z.addWaypoint('Beta', 0, 0, 0, 0);
  const wpC = z.addWaypoint('Gamma', 2, 0, 3.46, 0);

  assert.equal(z.listWaypoints().length, 3);
  assert.equal(z.renameWaypoint(wpB.id, 'Mid Ridge'), true);
  assert.equal(z.getWaypoint(wpB.id).name, 'Mid Ridge');

  const loopRoute = z.createPatrolRoute({
    name: 'Loop North',
    waypointIds: [wpA.id, wpB.id, wpC.id],
    mode: 'loop',
    unitCap: 2,
    leashRadius: 6,
  });
  const ppRoute = z.createPatrolRoute({
    name: 'PingPong Mid',
    waypointIds: [wpA.id, wpB.id, wpC.id],
    mode: 'ping-pong',
    unitCap: 2,
    leashRadius: 6,
  });

  // Verify loop cursor wraps 0 -> 1 -> 2 -> 0.
  let cLoop = { index: 0, dir: 1 };
  const loopSeq = [cLoop.index];
  for (let i = 0; i < 4; i++) {
    cLoop = advancePatrolCursor(loopRoute, cLoop);
    loopSeq.push(cLoop.index);
  }
  assert.deepEqual(loopSeq, [0, 1, 2, 0, 1]);

  // Verify ping-pong cursor bounces 0 -> 1 -> 2 -> 1 -> 0 -> 1.
  let cPP = { index: 0, dir: 1 };
  const ppSeq = [cPP.index];
  for (let i = 0; i < 5; i++) {
    cPP = advancePatrolCursor(ppRoute, cPP);
    ppSeq.push(cPP.index);
  }
  assert.deepEqual(ppSeq, [0, 1, 2, 1, 0, 1]);

  // Deleting a waypoint prunes it cleanly from existing routes.
  z.removeWaypoint(wpB.id);
  assert.deepEqual(z.getPatrolRoute(loopRoute.id).waypointIds, [wpA.id, wpC.id]);
}

// 2. Auto-fill slots, manual assignment swapping excess auto-filled units first (bumping cap only if pinned),
//    and drafting/releasing freeing slots for backfill.
{
  const z = createZonesStore();
  const wp1 = z.addWaypoint('North', 0, -2, 0, -3);
  const wp2 = z.addWaypoint('South', 0, 2, 0, 3);
  const route = z.createPatrolRoute({
    name: 'Border Guard',
    waypointIds: [wp1.id, wp2.id],
    mode: 'ping-pong',
    unitCap: 2,
    leashRadius: 5,
  });

  // Auto-fill fills up to cap (2); 3rd autonomous unit gets null.
  assert.equal(z.claimOpenPatrolSlot(101), route.id);
  assert.equal(z.claimOpenPatrolSlot(102), route.id);
  assert.equal(z.claimOpenPatrolSlot(103), null);
  assert.equal(z.getPatrolRoute(route.id).members.size, 2);

  // Manually assign drafted unit 201 to the full route -> swaps out 1 auto-filled unit without bumping cap!
  z.setDrafted(201, true);
  const res1 = z.assignUnitsToPatrol(route.id, [201]);
  assert.equal(z.isDrafted(201), false, 'assigning to named patrol route undrafts the unit');
  assert.deepEqual(res1.assigned, [201]);
  assert.equal(res1.swappedOut.length, 1, 'should swap out 1 excess auto-filled member');
  assert.equal(res1.newCap, 2, 'cap stays at 2 when auto-filled members absorb the swap');
  assert.equal(z.getUnitPatrolRoute(res1.swappedOut[0]), null);
  assert.equal(z.getUnitPatrolRoute(201), route.id);

  // Manually assign 2 MORE units (202, 203) -> swaps remaining auto-filled unit AND bumps cap to 3 (all pinned).
  const res2 = z.assignUnitsToPatrol(route.id, [202, 203]);
  assert.equal(res2.swappedOut.length, 1, 'should swap out the last auto-filled unit');
  assert.equal(res2.newCap, 3, 'cap bumps to 3 because 201, 202, 203 are all explicitly assigned');
  assert.equal(z.getPatrolRoute(route.id).members.size, 3);

  // Drafting unit 201 (e.g. pulling it to heal) immediately releases its patrol slot so another unit can backfill.
  z.setDrafted(201, true);
  assert.equal(z.getUnitPatrolRoute(201), null);
  assert.equal(z.getPatrolRoute(route.id).members.size, 2);
  assert.equal(z.claimOpenPatrolSlot(103), route.id);
  assert.equal(z.getPatrolRoute(route.id).members.size, 3);
}

// 3. Patrol target filter & leash enforcement.
{
  // Hostile enemy inside aggro & leash -> engage.
  assert.equal(shouldPatrolEngage({
    targetTeam: 2,
    attackerTeam: 1,
    isKillMarked: false,
    attackedByFriendly: false,
    distToTarget: 4.0,
    aggroRadius: 6.0,
    distFromRoute: 3.0,
    leashRadius: 7.0,
  }), true);

  // Hostile enemy pulled beyond leash -> do not engage / break off.
  assert.equal(shouldPatrolEngage({
    targetTeam: 2,
    attackerTeam: 1,
    isKillMarked: true,
    attackedByFriendly: true,
    distToTarget: 3.0,
    aggroRadius: 6.0,
    distFromRoute: 8.5,
    leashRadius: 7.0,
  }), false);

  // Peaceful neutral deer (unmarked, unattacked) -> ignore even if close.
  assert.equal(shouldPatrolEngage({
    targetTeam: 0,
    attackerTeam: 1,
    isKillMarked: false,
    attackedByFriendly: false,
    distToTarget: 2.0,
    aggroRadius: 6.0,
    distFromRoute: 1.0,
    leashRadius: 7.0,
  }), false);

  // Neutral deer that IS kill-marked and close (within leash) -> engage.
  assert.equal(shouldPatrolEngage({
    targetTeam: 0,
    attackerTeam: 1,
    isKillMarked: true,
    attackedByFriendly: false,
    distToTarget: 3.5,
    aggroRadius: 6.0,
    distFromRoute: 2.0,
    leashRadius: 7.0,
  }), true);

  // Neutral deer that was attacked by a friendly unit and is close -> engage.
  assert.equal(shouldPatrolEngage({
    targetTeam: 0,
    attackerTeam: 1,
    isKillMarked: false,
    attackedByFriendly: true,
    distToTarget: 3.5,
    aggroRadius: 6.0,
    distFromRoute: 2.0,
    leashRadius: 7.0,
  }), true);
}

// 4. Duplicate waypoint guard at same axial (q, r) via findWaypointAt.
{
  const z = createZonesStore();
  const wp = z.addWaypoint('North Post', 3, -2, 3.46, -3.0);
  assert.equal(z.findWaypointAt(3, -2)?.id, wp.id);
  assert.equal(z.findWaypointAt(0, 0), null);
}

// 5. Multi-claimant balanced marks & even-split rebalancing across combat, gather, and haul.
{
  const z = createZonesStore();
  z.setMark(500, 'combat', { maxClaimants: 12 });
  assert.equal(z.claimMark(1, 500), true);
  assert.equal(z.claimMark(2, 500), true);
  assert.equal(z.claimMark(3, 500), true);
  assert.equal(z.getMarkClaimants(500).length, 3, 'multiple units must be able to claim a multi-claimant mark');

  // Adding a 2nd combat mark and rebalancing splits units evenly (e.g. 2 & 1).
  z.setMark(501, 'combat', { maxClaimants: 12 });
  const moved = z.rebalanceMarks('combat', (uid, tid) => (uid + tid) % 5);
  assert.ok(moved.length >= 1, 'rebalancing with a 2nd mark should peel excess unit(s) onto the new mark');
  const c0 = z.getMarkClaimants(500).length;
  const c1 = z.getMarkClaimants(501).length;
  assert.equal(c0 + c1, 3);
  assert.ok(Math.abs(c0 - c1) <= 1, `expected even split across 2 combat marks, got ${c0} and ${c1}`);

  // Pick least-loaded mark automatically balances new claimants on gather/haul too.
  z.setMark(600, 'gather', { maxClaimants: 8 });
  z.setMark(601, 'gather', { maxClaimants: 8 });
  const p1 = z.pickBalancedMark('gather');
  z.claimMark(10, p1.targetId);
  const p2 = z.pickBalancedMark('gather');
  assert.notEqual(p2.targetId, p1.targetId, 'pickBalancedMark must spread units evenly across gather marks');
}

// 6. Patrol route enable/disable releases active members and preserves route definition for later re-enabling.
{
  const z = createZonesStore();
  const a = z.addWaypoint('A', 0, 0, 0, 0);
  const b = z.addWaypoint('B', 2, 0, 3.46, 0);
  const r = z.createPatrolRoute({ name: 'Toggle Test', waypointIds: [a.id, b.id], mode: 'loop', unitCap: 2, leashRadius: 5 });
  assert.equal(r.enabled, true);
  assert.equal(z.claimOpenPatrolSlot(1), r.id);
  assert.equal(z.claimOpenPatrolSlot(2), r.id);

  const released = z.setPatrolRouteEnabled(r.id, false);
  assert.equal(released.length, 2, 'disabling route must release all active members');
  assert.equal(z.getUnitPatrolRoute(1), null);
  assert.equal(z.claimOpenPatrolSlot(3), null, 'disabled route must not accept auto-fill');
  assert.deepEqual(z.getPatrolRoute(r.id).waypointIds, [a.id, b.id], 'waypoints must be preserved while paused');

  z.setPatrolRouteEnabled(r.id, true);
  assert.equal(z.claimOpenPatrolSlot(3), r.id, 're-enabled route must accept patrol slots again');
}

console.log('PATROL & WAYPOINTS TESTS PASSED');
