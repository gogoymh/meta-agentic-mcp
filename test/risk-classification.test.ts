import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyTools,
  ConfigStore,
  heuristicClassifyTool,
  McpToolDefinition,
  RISK_CLASSIFIER_VERSION,
} from '../src/index.js';
import { createFixtureMcp, startHarness, textOf } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

test('heuristicClassifyTool classifies live MCP tool names accurately without false positives from description nouns', () => {
  // Canvas / editing verbs previously misclassified as read because descriptions had read words
  assert.equal(
    heuristicClassifyTool({
      name: 'erase',
      description: 'Erase pixels on the current layer and get updated canvas status info',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'draw_scatter',
      description: 'Draw scattered brush strokes and view the resulting bounding box',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'adjust_layer',
      description: 'Adjust layer opacity or blend mode and show layer info',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'tween_frames',
      description: 'Tween intermediate animation frames and check frame count',
    }),
    'write',
  );

  // Idioms like "drop shadow" and "reset zoom" must not escalate to destructive
  assert.equal(
    heuristicClassifyTool({
      name: 'layer_effect',
      description: 'Apply a drop shadow, outer glow, or bevel to the selected layer',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'set_zoom',
      description: 'Set canvas zoom percentage or pass 100 to reset zoom to fit',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'reset_zoom',
      description: 'Reset zoom and viewport position',
    }),
    'write',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'reset_database',
      description: 'Reset all tables to factory state',
    }),
    'destructive',
  );

  // Clear read tool names must stay read even when descriptions mention commit, save, comment, or drop shadow
  assert.equal(
    heuristicClassifyTool({
      name: 'get_snapshot',
      description: 'Retrieve document snapshot for a given commit hash',
    }),
    'read',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'list_versions',
      description: 'List all saved versions and commit messages of the manuscript',
    }),
    'read',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'download_pdf',
      description: 'Download compiled PDF URL. Save it locally with curl if needed.',
    }),
    'read',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'get_feedback',
      description: 'Get critique notes and reviewer comments for the current canvas',
    }),
    'read',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'preset_list',
      description: 'List available composition presets and drop shadow styles',
    }),
    'read',
  );

  // Destructive and external verbs on tool names
  assert.equal(heuristicClassifyTool({ name: 'withdraw', description: 'Withdraw an application' }), 'destructive');
  assert.equal(heuristicClassifyTool({ name: 'force_push', description: 'Force push branch' }), 'destructive');
  assert.equal(heuristicClassifyTool({ name: 'request_review', description: 'Ask peers for review' }), 'external');
  assert.equal(heuristicClassifyTool({ name: 'add_comment', description: 'Post a comment on an issue' }), 'external');
  assert.equal(heuristicClassifyTool({ name: 'resolve_feedback', description: 'Resolve review thread' }), 'external');

  // Ambiguous name falls back to idiom-cleaned description, and defaults to write when still ambiguous
  assert.equal(
    heuristicClassifyTool({
      name: 'visual_fx',
      description: 'Preview a drop shadow filter without modifying the image',
    }),
    'read',
  );
  assert.equal(
    heuristicClassifyTool({
      name: 'opaque_operation',
      description: 'Perform specialized domain workflow step on target artifact',
    }),
    'write',
  );
});

test('Official MCP annotations destructiveHint: false prevents destructive escalation while preserving priority order', async () => {
  const addRecords: McpToolDefinition = {
    name: 'add_records',
    description: 'Add ontology records; may drop duplicate temporary staging entries during upsert',
    annotations: {
      destructiveHint: false,
      readOnlyHint: false,
    },
  };
  assert.equal(heuristicClassifyTool(addRecords), 'write');

  const nonDestructiveDrop: McpToolDefinition = {
    name: 'drop_cache_entry',
    description: 'Drop an in-memory cache entry safely',
    annotations: {
      destructiveHint: false,
    },
  };
  assert.equal(heuristicClassifyTool(nonDestructiveDrop), 'write');

  const nonReadGet: McpToolDefinition = {
    name: 'get_or_create_token',
    description: 'Get existing session or mint a new one',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
  };
  assert.equal(heuristicClassifyTool(nonReadGet), 'write');

  const labels = await classifyTools(
    [addRecords, nonDestructiveDrop],
    { drop_cache_entry: 'read' },
    async () => 'destructive',
  );
  // Priority 1: manual override wins
  assert.equal(labels.drop_cache_entry, 'read');
  // Priority 2/3: explicit destructiveHint: false caps even an agentClassifier returning destructive
  assert.equal(labels.add_records, 'write');
});

test('Read-only mode blocks drawing.erase and stale tools-cache.json is auto-reclassified to RISK_CLASSIFIER_VERSION while keeping overrides', async () => {
  assert.equal(RISK_CLASSIFIER_VERSION, 2);
  const homeDir = createTempDir('mam-risk-cache-');
  const drawing = createFixtureMcp({
    tools: [
      {
        name: 'erase',
        description: 'Erase strokes from layer and get status',
        inputSchema: { type: 'object', properties: { layer: { type: 'string' } } },
      },
      {
        name: 'get_feedback',
        description: 'Get critique comments and feedback',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'set_zoom',
        description: 'Set zoom or reset view',
        inputSchema: { type: 'object', properties: { zoom: { type: 'number' } } },
      },
      {
        name: 'layer_effect',
        description: 'Configure drop shadow effect on a layer',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  });

  // Seed legacy v1 tools-cache.json with misclassified labels (no riskClassifierVersion)
  const store = new ConfigStore(homeDir);
  store.ensureDirs();
  store.saveToolCache({
    drawing: {
      mcpName: 'drawing',
      schemaHash: 'legacy-hash',
      updatedAt: '2026-01-01T00:00:00.000Z',
      tools: [
        { name: 'erase', description: 'Erase strokes from layer and get status' },
        { name: 'get_feedback', description: 'Get critique comments and feedback' },
        { name: 'set_zoom', description: 'Set zoom or reset view' },
        { name: 'layer_effect', description: 'Configure drop shadow effect on a layer' },
      ],
      riskLabels: {
        erase: 'read',
        get_feedback: 'external',
        set_zoom: 'destructive',
        layer_effect: 'destructive',
      },
    },
  });

  const h = await startHarness(
    {
      drawing: {
        ...drawing.config,
        toolRiskOverrides: {
          set_zoom: 'read', // user manually allowed set_zoom in read-only mode
        },
      },
    },
    {
      daemon: { homeDir },
      tweak: (cfg) => {
        cfg.security.readOnlyMode = true;
      },
    },
  );

  try {
    // Verify SubMcpPool upgraded the cached labels immediately on startup without spawning the MCP
    assert.equal(h.daemon.pool.getStatusSnapshots().length, 0);
    const cached = h.daemon.pool.getCachedMetadata('drawing')!;
    assert.equal(cached.riskClassifierVersion, RISK_CLASSIFIER_VERSION);
    assert.equal(cached.riskLabels.erase, 'write');
    assert.equal(cached.riskLabels.get_feedback, 'read');
    assert.equal(cached.riskLabels.layer_effect, 'write');
    assert.equal(cached.riskLabels.set_zoom, 'read', 'manual toolRiskOverrides must be preserved');

    // Verify upgraded cache was persisted to disk
    const onDisk = JSON.parse(fs.readFileSync(path.join(homeDir, 'cache', 'tools-cache.json'), 'utf8'));
    assert.equal(onDisk.drawing.riskClassifierVersion, RISK_CLASSIFIER_VERSION);
    assert.equal(onDisk.drawing.riskLabels.erase, 'write');
    assert.equal(onDisk.drawing.riskLabels.get_feedback, 'read');

    // Read-only mode blocks `erase` without executing the tool
    const blocked = await h.call('agentic_call', {
      mcp: 'drawing',
      tool: 'erase',
      arguments: { layer: 'bg' },
    });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /Read-only/);
    assert.deepEqual(drawing.log(), []);

    // Read tool `get_feedback` and manually overridden `set_zoom` are permitted in read-only mode
    const allowedFeedback = await h.call('agentic_call', {
      mcp: 'drawing',
      tool: 'get_feedback',
      arguments: {},
    });
    assert.equal(allowedFeedback.isError, undefined, textOf(allowedFeedback));

    const allowedZoom = await h.call('agentic_call', {
      mcp: 'drawing',
      tool: 'set_zoom',
      arguments: { zoom: 100 },
    });
    assert.equal(allowedZoom.isError, undefined, textOf(allowedZoom));

    // Fresh metadata refresh also records RISK_CLASSIFIER_VERSION
    const refreshed = await h.daemon.pool.ensureToolsKnown('drawing', { forceRefresh: true });
    assert.equal(refreshed.riskClassifierVersion, RISK_CLASSIFIER_VERSION);
    assert.equal(refreshed.riskLabels.erase, 'write');
    assert.equal(refreshed.riskLabels.set_zoom, 'read');
  } finally {
    await h.stop();
  }
});
