/**
 * Feed refresh rounds (issue #714).
 *
 * Scope: this file covers the always-on refresh round —
 * `MultiGuardFeed.pollAll()` in `feedSubscriptions.ts`, called on a
 * `POLLING.feedMs` timer from `GuardProvider.tsx`. It pins what one round does
 * to every tailed guard, what it returns when a guard fails, and what it
 * remembers across rounds. The manual refresh controls in `feedRefresh.ts`
 * (coalescing, gating, failure copy) are covered in
 * `tests/unit/feedRefresh.test.ts`; the timer and jitter that schedule the
 * rounds are covered in `tests/unit/polling.test.ts`.
 *
 * Everything is deterministic: no clock, no RPC, no timers. The runners are
 * plain doubles whose `pollOnce` is scripted per round.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { GuardEvent } from "stellar-agent-guard-sdk";
import {
  MultiGuardFeed,
  FEED_GUARD_CAP,
  type FeedSource,
  type GuardFeedLike,
} from "../../lib/guard/feedSubscriptions.ts";
import type { FeedGap, FeedGapState } from "../../lib/guard/telemetry.ts";

const GUARD_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const GUARD_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const GUARD_C = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

function source(guard: string, label: string): FeedSource {
  return { guard, label };
}

function row(ledger: number | null): GuardEvent {
  return { topic: "event_auth_checked", ledger } as unknown as GuardEvent;
}

const GAP: FeedGap = {
  reason: "history_pruned",
  fromLedger: 10,
  toLedger: 20,
  detectedAtLedger: 25,
};

const EMPTY_GAPS: FeedGapState = { lost: [], unsettled: null };

interface ScriptedPage {
  events?: GuardEvent[];
  latestLedger?: number;
  gaps?: FeedGapState;
}

/**
 * A runner double driven by a list of scripted rounds. Each `pollOnce` call
 * consumes the next entry; an `Error` entry makes that round throw. Calls
 * beyond the script fail loudly so a runaway refresh is visible.
 */
function scriptedRunner(guard: string, rounds: Array<ScriptedPage | Error>) {
  const calls: Array<number | undefined> = [];
  let stops = 0;
  const runner: GuardFeedLike = {
    guard,
    async pollOnce(limit?: number) {
      calls.push(limit);
      const next = rounds.shift();
      if (next === undefined) throw new Error(`unexpected extra poll for ${guard}`);
      if (next instanceof Error) throw next;
      return {
        events: next.events ?? [],
        cursor: `${guard}:${calls.length}`,
        latestLedger: next.latestLedger ?? 0,
        ...(next.gaps !== undefined ? { gaps: next.gaps } : {}),
      };
    },
    stop() {
      stops += 1;
    },
  };
  return {
    runner,
    calls,
    get stops() {
      return stops;
    },
  };
}

// ── The shape of one refresh round ──────────────────────────────────────────

describe("one refresh round", () => {
  test("with no tailed guard it is empty, not an error", async () => {
    const feed = new MultiGuardFeed({ cap: 0, createFeed: () => scriptedRunner("x", []).runner });
    assert.deepEqual(await feed.pollAll(), { events: [], latestLedger: null, watch: [] });
  });

  test("polls every tailed guard exactly once and forwards the limit", async () => {
    const a = scriptedRunner(GUARD_A, [{ events: [row(10)], latestLedger: 10 }]);
    const b = scriptedRunner(GUARD_B, [{ events: [row(11)], latestLedger: 11 }]);
    const runners: Record<string, ReturnType<typeof scriptedRunner>> = {
      [GUARD_A]: a,
      [GUARD_B]: b,
    };
    const feed = new MultiGuardFeed({ cap: 2, createFeed: (guard) => runners[guard]!.runner });
    feed.sync([source(GUARD_A, "Guard A"), source(GUARD_B, "Guard B")]);

    const page = await feed.pollAll(7);
    assert.equal(page.events.length, 2);
    assert.equal(page.latestLedger, 11, "the highest ledger any stream reached");
    assert.deepEqual(a.calls, [7]);
    assert.deepEqual(b.calls, [7]);
    assert.deepEqual(
      page.watch.map((entry) => [entry.guard, entry.label, entry.ok, entry.error]),
      [
        [GUARD_A, "Guard A", true, null],
        [GUARD_B, "Guard B", true, null],
      ],
    );
  });

  test("the default limit is 50", async () => {
    const a = scriptedRunner(GUARD_A, [{ latestLedger: 1 }]);
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => a.runner });
    feed.sync([source(GUARD_A, "Guard A")]);
    await feed.pollAll();
    assert.deepEqual(a.calls, [50]);
  });

  test("an empty round from every guard is a successful round, not a failure", async () => {
    const a = scriptedRunner(GUARD_A, [{ events: [], latestLedger: 10 }]);
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => a.runner });
    feed.sync([source(GUARD_A, "Guard A")]);
    const page = await feed.pollAll();
    assert.deepEqual(page.events, []);
    assert.equal(page.watch.length, 1);
    assert.equal(page.watch[0]?.ok, true);
    assert.equal(page.watch[0]?.error, null);
    assert.equal(page.watch[0]?.latestLedger, 10);
  });

  test("merged events are newest-first, and diagnostic rows (no ledger) sort above committed ones", async () => {
    const a = scriptedRunner(GUARD_A, [{ events: [row(5), row(null), row(9)], latestLedger: 9 }]);
    const b = scriptedRunner(GUARD_B, [{ events: [row(7), row(9)], latestLedger: 9 }]);
    const runners: Record<string, ReturnType<typeof scriptedRunner>> = {
      [GUARD_A]: a,
      [GUARD_B]: b,
    };
    const feed = new MultiGuardFeed({ cap: 2, createFeed: (guard) => runners[guard]!.runner });
    feed.sync([source(GUARD_A, "Guard A"), source(GUARD_B, "Guard B")]);

    const page = await feed.pollAll();
    assert.deepEqual(
      page.events.map((event) => event.ledger),
      [null, 9, 9, 7, 5],
    );
  });
});

// ── Failure isolation ───────────────────────────────────────────────────────

describe("one guard failing does not blank the others", () => {
  test("a throwing runner is recorded as failed and contributes no events", async () => {
    const a = scriptedRunner(GUARD_A, [new Error("getEvents timed out")]);
    const b = scriptedRunner(GUARD_B, [{ events: [row(12)], latestLedger: 12 }]);
    const runners: Record<string, ReturnType<typeof scriptedRunner>> = {
      [GUARD_A]: a,
      [GUARD_B]: b,
    };
    const feed = new MultiGuardFeed({ cap: 2, createFeed: (guard) => runners[guard]!.runner });
    feed.sync([source(GUARD_A, "Guard A"), source(GUARD_B, "Guard B")]);

    const page = await feed.pollAll();
    assert.equal(page.events.length, 1);
    assert.equal(page.latestLedger, 12, "the answering guard still advances the ledger");
    assert.deepEqual(page.watch, [
      {
        guard: GUARD_A,
        label: "Guard A",
        ok: false,
        error: "getEvents timed out",
        latestLedger: null,
        gaps: null,
      },
      {
        guard: GUARD_B,
        label: "Guard B",
        ok: true,
        error: null,
        latestLedger: 12,
        gaps: null,
      },
    ]);
  });

  test("a non-Error throw is reported as text, not as [object Object]", async () => {
    // Scripted rounds are `Error` instances; this raw runner throws a string so
    // the `String(error)` fallback in `pollAll` is exercised too.
    const raw: GuardFeedLike = {
      guard: GUARD_A,
      async pollOnce() {
        throw "raw failure";
      },
    };
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => raw });
    feed.sync([source(GUARD_A, "Guard A")]);
    const page = await feed.pollAll();
    assert.equal(page.watch[0]?.ok, false);
    assert.equal(page.watch[0]?.error, "raw failure");
  });

  test("every guard failing still returns a page, with nothing answered", async () => {
    const a = scriptedRunner(GUARD_A, [new Error("down")]);
    const b = scriptedRunner(GUARD_B, [new Error("also down")]);
    const runners: Record<string, ReturnType<typeof scriptedRunner>> = {
      [GUARD_A]: a,
      [GUARD_B]: b,
    };
    const feed = new MultiGuardFeed({ cap: 2, createFeed: (guard) => runners[guard]!.runner });
    feed.sync([source(GUARD_A, "Guard A"), source(GUARD_B, "Guard B")]);

    const page = await feed.pollAll();
    assert.deepEqual(page.events, []);
    assert.equal(page.latestLedger, null);
    assert.deepEqual(
      page.watch.map((entry) => entry.ok),
      [false, false],
    );
  });
});

// ── Memory across rounds ────────────────────────────────────────────────────

describe("what a refresh remembers across rounds", () => {
  test("a reported gap is kept when the next round fails, so the warning does not vanish", async () => {
    const a = scriptedRunner(GUARD_A, [
      { events: [], latestLedger: 25, gaps: { lost: [GAP], unsettled: null } },
      new Error("transient RPC failure"),
    ]);
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => a.runner });
    feed.sync([source(GUARD_A, "Guard A")]);

    const first = await feed.pollAll();
    assert.deepEqual(first.watch[0]?.gaps, { lost: [GAP], unsettled: null });

    const second = await feed.pollAll();
    assert.equal(second.watch[0]?.ok, false);
    assert.deepEqual(
      second.watch[0]?.gaps,
      { lost: [GAP], unsettled: null },
      "a failed poll keeps the last known gap instead of erasing it",
    );
  });

  test("a later clean round that reports no gaps clears the remembered gap", async () => {
    const a = scriptedRunner(GUARD_A, [
      { latestLedger: 25, gaps: { lost: [GAP], unsettled: null } },
      { latestLedger: 30, gaps: EMPTY_GAPS },
    ]);
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => a.runner });
    feed.sync([source(GUARD_A, "Guard A")]);

    await feed.pollAll();
    const cleared = await feed.pollAll();
    assert.deepEqual(cleared.watch[0]?.gaps, EMPTY_GAPS);
  });

  test("a runner that cannot report gaps simply has none on record", async () => {
    const a = scriptedRunner(GUARD_A, [{ latestLedger: 5 }]);
    const feed = new MultiGuardFeed({ cap: 1, createFeed: () => a.runner });
    feed.sync([source(GUARD_A, "Guard A")]);
    const page = await feed.pollAll();
    assert.equal(page.watch[0]?.gaps, null);
  });
});

// ── Boundaries ──────────────────────────────────────────────────────────────

describe("boundaries", () => {
  test("the cap bounds a refresh round: only tailed guards are polled", async () => {
    const polled: string[] = [];
    const feed = new MultiGuardFeed({
      cap: 2,
      createFeed: (guard) => ({
        guard,
        async pollOnce() {
          polled.push(guard);
          return { events: [], cursor: guard, latestLedger: 1 };
        },
      }),
    });
    const registry = [
      source(GUARD_A, "Guard A"),
      source(GUARD_B, "Guard B"),
      source(GUARD_C, "Guard C"),
    ];
    feed.sync(registry);
    assert.equal(FEED_GUARD_CAP >= 2, true, "the test cap is within the shipped bound");

    const page = await feed.pollAll();
    assert.deepEqual(polled, [GUARD_A, GUARD_B]);
    assert.equal(page.watch.length, 2);
    assert.deepEqual(feed.droppedLabels(), ["Guard C"], "the untailed guard is named");
  });

  test("after stopAll a refresh round polls nothing and reports nothing", async () => {
    let polls = 0;
    const feed = new MultiGuardFeed({
      cap: 2,
      createFeed: (guard) => ({
        guard,
        async pollOnce() {
          polls += 1;
          return { events: [], cursor: guard, latestLedger: 1 };
        },
        stop() {},
      }),
    });
    feed.sync([source(GUARD_A, "Guard A")]);
    feed.stopAll();

    const page = await feed.pollAll();
    assert.deepEqual(page, { events: [], latestLedger: null, watch: [] });
    assert.equal(polls, 0, "a stopped feed does not start a round");
  });

  test("a refresh round passes over a blank guard address instead of polling it", async () => {
    const a = scriptedRunner(GUARD_A, [{ latestLedger: 3 }]);
    const feed = new MultiGuardFeed({ cap: 3, createFeed: () => a.runner });
    feed.sync([source("   ", "Blank"), source(GUARD_A, "Guard A")]);
    const page = await feed.pollAll();
    assert.equal(page.watch.length, 1);
    assert.equal(page.watch[0]?.guard, GUARD_A);
  });

  test("a sync between rounds moves the listener set the next round polls", async () => {
    const a = scriptedRunner(GUARD_A, [{ latestLedger: 1 }, { latestLedger: 2 }]);
    const b = scriptedRunner(GUARD_B, [{ latestLedger: 9 }]);
    const runners: Record<string, ReturnType<typeof scriptedRunner>> = {
      [GUARD_A]: a,
      [GUARD_B]: b,
    };
    const feed = new MultiGuardFeed({ cap: 1, createFeed: (guard) => runners[guard]!.runner });

    const one = [source(GUARD_A, "Guard A")];
    const two = [source(GUARD_B, "Guard B")];
    feed.sync(one);
    const first = await feed.pollAll();
    assert.deepEqual(
      first.watch.map((entry) => entry.guard),
      [GUARD_A],
    );

    feed.sync(two);
    const second = await feed.pollAll();
    assert.deepEqual(
      second.watch.map((entry) => entry.guard),
      [GUARD_B],
    );
    assert.equal(a.stops, 1, "the replaced guard's runner was stopped");
    assert.equal(feed.listenerCount(), 1);
  });
});
