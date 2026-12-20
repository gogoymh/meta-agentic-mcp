import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FOREACH_ITEMS, McpToolCallResult } from '../src/index.js';
import { createFixtureMcp, startHarness, textOf } from './helpers/fixtures.js';

interface BatchStepView {
  id: string;
  status: 'ok' | 'error' | 'skipped';
  text?: string;
  error?: string;
  reason?: string;
  truncatedItems?: number;
  structuredContent?: unknown;
}

function parseBatchReply(res: McpToolCallResult): {
  ok: number;
  failed: number;
  skipped: number;
  steps: BatchStepView[];
} {
  return JSON.parse(textOf(res)) as {
    ok: number;
    failed: number;
    skipped: number;
    steps: BatchStepView[];
  };
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Read back arguments',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'object' },
        id: { type: 'string' },
        idx: { type: 'number' },
        fallback: { type: 'string' },
        extra: { type: 'string' },
      },
    },
  },
  {
    name: 'echo_structured',
    description: 'Read back structured arguments',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sleep',
    description: 'Read after a delay',
    inputSchema: { type: 'object', properties: { ms: { type: 'number' }, idx: { type: 'number' } } },
  },
  {
    name: 'edit_record',
    description: 'Edit a record in storage',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'fail',
    description: 'Read and fail',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
  },
];

test('$from default handles missing and null paths while rejecting malformed references', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fx.config });
  try {
    const res = await h.call('agentic_call', {
      calls: [
        {
          id: 'seed',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { present: 'yes', nullable: null, items: [] },
        },
        {
          id: 'consumer',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: {
            present: { $from: 'seed', path: 'present', default: 'no' },
            fromNull: { $from: 'seed', path: 'nullable', default: 'replaced-null' },
            fromMissing: { $from: 'seed', path: 'items[0].id', default: 'fallback-id' },
            falseDefault: { $from: 'seed', path: 'missingBool', default: false },
          },
        },
      ],
    });
    assert.equal(res.isError, undefined, textOf(res));
    const parsed = parseBatchReply(res);
    assert.deepEqual(parsed.steps[1].structuredContent, {
      present: 'yes',
      fromNull: 'replaced-null',
      fromMissing: 'fallback-id',
      falseDefault: false,
    });

    // Reject unknown keys in $from before anything runs
    const bad = await h.call('agentic_call', {
      calls: [
        { id: 's1', mcp: 'm', tool: 'echo', arguments: {} },
        { id: 's2', mcp: 'm', tool: 'echo', arguments: { id: { $from: 's1', path: 'x', unknownKey: 1 } } },
      ],
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /invalid `\$from`/i);
  } finally {
    await h.stop();
  }
});

test('when supports exists, nonEmpty, equals, notEquals, truthy, and skips without triggering sequential stopOnError', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fx.config });
  try {
    const res = await h.call('agentic_call', {
      mode: 'sequential',
      stopOnError: true,
      calls: [
        {
          id: 'state',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: {
            emptyArr: [],
            fullArr: ['a'],
            blankStr: '   ',
            zero: 0,
            flagFalse: false,
            flagTrue: true,
            nullVal: null,
            meta: { status: 'draft', tags: ['v1'] },
          },
        },
        {
          id: 'skip_empty',
          mcp: 'm',
          tool: 'echo',
          when: { $from: 'state', path: 'emptyArr', nonEmpty: true },
          arguments: { id: 'should-not-run' },
        },
        {
          id: 'skip_blank',
          mcp: 'm',
          tool: 'echo',
          when: { $from: 'state', path: 'blankStr', nonEmpty: true },
          arguments: { id: 'should-not-run' },
        },
        {
          id: 'skip_exists',
          mcp: 'm',
          tool: 'echo',
          when: { $from: 'state', path: 'nullVal', exists: true },
          arguments: { id: 'should-not-run' },
        },
        {
          id: 'skip_equals',
          mcp: 'm',
          tool: 'echo',
          when: { $from: 'state', path: 'meta.status', equals: 'published' },
          arguments: { id: 'should-not-run' },
        },
        {
          id: 'run_after_skips',
          mcp: 'm',
          tool: 'echo_structured',
          when: {
            $from: 'state',
            path: 'meta',
            nonEmpty: true,
            equals: { status: 'draft', tags: ['v1'] },
          },
          arguments: { ran: true },
        },
        {
          id: 'run_not_equals',
          mcp: 'm',
          tool: 'echo_structured',
          when: { $from: 'state', path: 'zero', nonEmpty: false, notEquals: 5 },
          arguments: { zeroChecked: true },
        },
        {
          id: 'skip_chained',
          mcp: 'm',
          tool: 'echo',
          when: { $from: 'skip_equals', exists: true },
          arguments: { id: 'chained-skip' },
        },
        {
          id: 'final_truthy',
          mcp: 'm',
          tool: 'echo_structured',
          when: { $from: 'state', path: 'flagTrue' },
          arguments: { done: true },
        },
      ],
    });

    assert.equal(res.isError, undefined, textOf(res));
    const parsed = parseBatchReply(res);
    const byId = new Map(parsed.steps.map((s) => [s.id, s]));

    for (const skippedId of ['skip_empty', 'skip_blank', 'skip_exists', 'skip_equals']) {
      assert.equal(byId.get(skippedId)?.status, 'skipped', skippedId);
      assert.equal(byId.get(skippedId)?.reason, 'Condition not met.');
      assert.equal(byId.get(skippedId)?.error, undefined);
    }
    assert.equal(byId.get('skip_chained')?.status, 'skipped');
    assert.equal(byId.get('run_after_skips')?.status, 'ok');
    assert.deepEqual(byId.get('run_after_skips')?.structuredContent, { ran: true });
    assert.equal(byId.get('run_not_equals')?.status, 'ok');
    assert.equal(byId.get('final_truthy')?.status, 'ok');

    // Invalid forward reference in when is rejected before anything runs
    const bad = await h.call('agentic_call', {
      calls: [
        { id: 'a', mcp: 'm', tool: 'echo', when: { $from: 'b', exists: true }, arguments: {} },
        { id: 'b', mcp: 'm', tool: 'echo', arguments: {} },
      ],
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /not an earlier step/);
  } finally {
    await h.stop();
  }
});

test('forEach fans out with $item and $index, enforces concurrency and 20-item cap, aggregates for downstream $from, and passes read-only gate', async () => {
  assert.equal(MAX_FOREACH_ITEMS, 20);
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fx.config });

  try {
    // 1. Fan-out over 25 items -> capped at 20 with truncatedItems: 5, downstream step reads [0] and [19]
    const twentyFive = Array.from({ length: 25 }, (_, i) => ({
      sub: { id: `rec-${i}` },
      label: `L${i}`,
    }));
    const res = await h.call('agentic_call', {
      concurrency: 4,
      calls: [
        {
          id: 'source',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { records: twentyFive, empty: [], notArray: { a: 1 } },
        },
        {
          id: 'fanout',
          mcp: 'm',
          tool: 'echo_structured',
          forEach: { $from: 'source', path: 'records' },
          arguments: {
            id: { $item: 'sub.id' },
            whole: { $item: '' },
            pos: { $index: true },
          },
        },
        {
          id: 'empty_fanout',
          mcp: 'm',
          tool: 'echo_structured',
          forEach: { $from: 'source', path: 'empty' },
          arguments: { whole: { $item: '' } },
        },
        {
          id: 'after',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: {
            firstId: { $from: 'fanout', path: '[0].id' },
            lastPos: { $from: 'fanout', path: '[19].pos' },
            viaItemsPath: { $from: 'fanout', path: 'items[1].whole.label' },
            afterEmpty: { $from: 'empty_fanout', path: '[0].id', default: 'empty-ok' },
          },
        },
      ],
    });

    assert.equal(res.isError, undefined, textOf(res));
    const parsed = parseBatchReply(res);
    const byId = new Map(parsed.steps.map((s) => [s.id, s]));

    const fanoutStep = byId.get('fanout')!;
    assert.equal(fanoutStep.status, 'ok');
    assert.equal(fanoutStep.truncatedItems, 5);
    assert.ok(Array.isArray(fanoutStep.structuredContent));
    assert.equal((fanoutStep.structuredContent as unknown[]).length, 20);

    assert.equal(byId.get('empty_fanout')?.status, 'ok');
    assert.deepEqual(byId.get('empty_fanout')?.structuredContent, []);

    assert.deepEqual(byId.get('after')?.structuredContent, {
      firstId: 'rec-0',
      lastPos: 19,
      viaItemsPath: 'L1',
      afterEmpty: 'empty-ok',
    });

    // 2. Verify concurrency bound (concurrency: 2 across 6 sleep calls)
    const seenBefore = fx.log().length;
    const concRes = await h.call('agentic_call', {
      concurrency: 2,
      calls: [
        {
          id: 'nums',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { list: [1, 2, 3, 4, 5, 6] },
        },
        {
          id: 'sleeps',
          mcp: 'm',
          tool: 'sleep',
          forEach: { $from: 'nums', path: 'list', limit: 5 },
          arguments: { ms: 40, idx: { $index: true } },
        },
      ],
    });
    assert.equal(concRes.isError, undefined, textOf(concRes));
    const concStep = parseBatchReply(concRes).steps[1];
    assert.equal(concStep.truncatedItems, 1);

    let activeNow = 0;
    let peakActive = 0;
    for (const line of fx.log().slice(seenBefore)) {
      if (line.startsWith('start sleep')) activeNow += 1;
      else if (line.startsWith('end sleep')) activeNow -= 1;
      peakActive = Math.max(peakActive, activeNow);
    }
    assert.ok(peakActive >= 1 && peakActive <= 2, `forEach peak concurrency ${peakActive} exceeded limit 2`);

    // 3. Whole-object $item placeholder passes screenStep even when schema declares property `item`
    const wholeArgsRes = await h.call('agentic_call', {
      calls: [
        {
          id: 'argObjects',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { rows: [{ id: 'one' }, { id: 'two' }] },
        },
        {
          id: 'wholeCall',
          mcp: 'm',
          tool: 'echo',
          forEach: { $from: 'argObjects', path: 'rows' },
          arguments: { $item: '' },
        },
      ],
    });
    assert.equal(wholeArgsRes.isError, undefined, textOf(wholeArgsRes));
    assert.equal(parseBatchReply(wholeArgsRes).steps[1].status, 'ok');

    // 4. Read-only safety gate blocks write tools inside forEach
    h.daemon.config.security.readOnlyMode = true;
    const seenRo = fx.log().length;
    const roRes = await h.call('agentic_call', {
      calls: [
        {
          id: 'targets',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { ids: ['a', 'b'] },
        },
        {
          id: 'edits',
          mcp: 'm',
          tool: 'edit_record',
          forEach: { $from: 'targets', path: 'ids' },
          arguments: { id: { $item: '' } },
        },
      ],
    });
    const roSteps = parseBatchReply(roRes).steps;
    assert.equal(roSteps[0].status, 'ok');
    assert.equal(roSteps[1].status, 'error');
    assert.match(roSteps[1].error ?? '', /Read-only/);
    assert.equal(
      fx.log().slice(seenRo).some((l) => l.includes('edit_record')),
      false,
      'write tool must never execute in readOnlyMode during forEach',
    );
  } finally {
    await h.stop();
  }
});

test('Macros save and expand batches containing when, forEach, $from.default, $item, and $index without corrupting directives', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fx.config });

  try {
    // 1. Explicit macro definition with $param in arguments, $from.default, and when.equals
    const saveExplicit = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'conditional_fanout',
      mode: 'sequential',
      parameters: {
        expectedMode: { default: 'active' },
        fallbackOwner: { default: 'nobody' },
      },
      calls: [
        {
          id: 'input',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: {
            mode: { $param: 'mode' },
            entries: [{ name: 'alpha' }, { name: 'beta' }],
          },
        },
        {
          id: 'fan',
          mcp: 'm',
          tool: 'echo_structured',
          when: { $from: 'input', path: 'mode', equals: { $param: 'expectedMode' } },
          forEach: { $from: 'input', path: 'entries' },
          arguments: {
            tag: { $item: 'name' },
            pos: { $index: true },
            owner: { $from: 'input', path: 'owner', default: { $param: 'fallbackOwner' } },
          },
        },
      ],
    });
    assert.equal(saveExplicit.isError, undefined, textOf(saveExplicit));

    // When mode !== expectedMode -> fan step is skipped
    const skippedRun = parseBatchReply(
      await h.call('agentic_call', {
        memory: 'conditional_fanout',
        arguments: { mode: 'paused' },
      }),
    );
    assert.equal(skippedRun.steps[1].status, 'skipped');
    assert.equal(skippedRun.steps[1].reason, 'Condition not met.');

    // When mode === expectedMode -> fan step runs for both items with expanded fallbackOwner
    const activeRun = parseBatchReply(
      await h.call('agentic_call', {
        memory: 'conditional_fanout',
        arguments: { mode: 'active', fallbackOwner: 'team-core' },
      }),
    );
    assert.equal(activeRun.steps[1].status, 'ok');
    assert.deepEqual(activeRun.steps[1].structuredContent, [
      { tag: 'alpha', pos: 0, owner: 'team-core' },
      { tag: 'beta', pos: 1, owner: 'team-core' },
    ]);

    // 2. fromLast + replace preserves $item, $index, and $from keys intact even when replace values overlap booleans/strings
    await h.call('agentic_call', {
      mode: 'sequential',
      calls: [
        {
          id: 'seed',
          mcp: 'm',
          tool: 'echo_structured',
          arguments: { env: 'staging', list: [{ id: 'x1' }, { id: 'x2' }] },
        },
        {
          id: 'run',
          mcp: 'm',
          tool: 'echo_structured',
          when: { $from: 'seed', path: 'env', equals: 'staging' },
          forEach: { $from: 'seed', path: 'list' },
          arguments: {
            env: 'staging',
            itemId: { $item: 'id' },
            idx: { $index: true },
          },
        },
      ],
    });

    const saveFromLast = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'from_last_flow',
      fromLast: true,
      replace: { env: 'staging' },
    });
    assert.equal(saveFromLast.isError, undefined, textOf(saveFromLast));

    const replayProd = parseBatchReply(
      await h.call('agentic_call', {
        memory: 'from_last_flow',
        arguments: { env: 'prod' },
      }),
    );
    assert.equal(replayProd.steps[1].status, 'ok');
    assert.deepEqual(replayProd.steps[1].structuredContent, [
      { env: 'prod', itemId: 'x1', idx: 0 },
      { env: 'prod', itemId: 'x2', idx: 1 },
    ]);
  } finally {
    await h.stop();
  }
});
