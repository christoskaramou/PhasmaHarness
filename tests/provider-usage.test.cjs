const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { AntigravityCLI } = require('../src/providers/antigravity.cjs');
const { MuseCLI } = require('../src/providers/muse.cjs');
const { CursorCLI, parseAbout } = require('../src/providers/cursor.cjs');
const { ProviderLimits } = require('../src/providers/limits.cjs');
const { registerRunnerCommands } = require('../src/runner-commands.cjs');
const { REMOTE_METHODS } = require('../src/remote.cjs');
const {
  readProviderUsage,
  formatPlanName,
  windowDurationLabel,
  normalizeCodexUsage,
  normalizeClaudeUsage,
  normalizeAntigravityUsage,
  normalizeMuseUsage,
  providerHeadroom,
  modelUsageStatus,
  buildAgentUsageReport,
  providerSwapSuggestion,
} = require('../src/provider-usage.cjs');

function mockChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killedCount = 0;
  child.kill = () => {
    child.killedCount++;
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.stdin.end();
    child.stdout.end();
    child.stderr.end();
    child.emit('exit', 0);
    child.emit('close', 0);
  };
  return child;
}

test('AntigravityCLI.readUsage parses groups/buckets, isolates usageHosts from hosts, strips ELECTRON_RUN_AS_NODE, and rejects invalid output', async () => {
  const savedElectron = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const launches = [];
    let holdClose = null;
    const payload = {
      status: 'SUCCESS',
      command: {
        name: '/usage',
        data: {
          groups: [
            {
              name: 'Gemini Pro',
              buckets: [
                { window: '5h', remaining_fraction: 0.75, reset_time: '2026-11-23T06:00:00Z' },
                { window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-11-30T00:00:00Z' },
              ],
            },
          ],
        },
      },
    };
    const cli = new AntigravityCLI((cmd, args, options) => {
      const child = mockChild();
      launches.push({ cmd, args, options, child });
      holdClose = () => {
        child.stdout.write(JSON.stringify(payload) + '\n');
        child.exitCode = 0;
        child.emit('close', 0);
      };
      return child;
    }, () => ({ command: 'agy-bin', args: ['--flag'] }));

    const pending = cli.readUsage();
    assert.equal(cli.hosts.size, 0, 'readUsage must not touch this.hosts');
    assert.equal(cli.usageHosts.size, 1, 'readUsage tracks in-flight child in usageHosts');
    assert.deepEqual(launches[0].args, ['--flag', '-p', '/usage', '--output-format', 'json']);
    assert.equal(launches[0].options.cwd, os.tmpdir());
    assert.equal(launches[0].options.windowsHide, true);
    assert.equal(launches[0].options.env.NO_BROWSER, 'true');
    assert.equal(Object.hasOwn(launches[0].options.env, 'ELECTRON_RUN_AS_NODE'), false);

    holdClose();
    const result = await pending;
    assert.deepEqual(result, payload);
    assert.equal(cli.hosts.size, 0);
    assert.equal(cli.usageHosts.size, 0);
    assert.equal(launches[0].child.exitCode, 0);

    // readCredits() runs /credits --output-format json isolated from hosts
    const creditsPayload = { status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 250 } } };
    const creditsCli = new AntigravityCLI((cmd, args) => {
      launches.push({ cmd, args });
      const child = mockChild();
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify(creditsPayload) + '\n');
        child.exitCode = 0;
        child.emit('close', 0);
      });
      return child;
    }, () => ({ command: 'agy-bin', args: [] }));
    assert.deepEqual(await creditsCli.readCredits(), creditsPayload);
    assert.deepEqual(launches.at(-1).args, ['-p', '/credits', '--output-format', 'json']);
    assert.equal(creditsCli.hosts.size, 0);
    assert.equal(creditsCli.usageHosts.size, 0);

    // close() cleans up in-flight usageHosts too
    const stuckCli = new AntigravityCLI(() => mockChild(), () => ({ command: 'agy-bin', args: [] }));
    const stuckPromise = stuckCli.readUsage();
    assert.equal(stuckCli.usageHosts.size, 1);
    assert.equal(stuckCli.hosts.size, 0);
    await stuckCli.close();
    assert.equal(stuckCli.usageHosts.size, 0);
    await assert.rejects(stuckPromise);

    // Rejects bad status, non-zero exit, invalid JSON
    const failCase = (stdout, code = 0, stderr = '') => new AntigravityCLI(() => {
      const child = mockChild();
      queueMicrotask(() => {
        if (stderr) child.stderr.write(stderr);
        if (stdout) child.stdout.write(stdout);
        child.exitCode = code;
        child.emit('close', code);
      });
      return child;
    }, () => ({ command: 'agy-bin', args: [] }));

    await assert.rejects(failCase(JSON.stringify({ status: 'ERROR', error: 'Not signed in' })).readUsage(), /Not signed in/);
    await assert.rejects(failCase('not-json').readUsage(), /invalid usage JSON/i);
    await assert.rejects(failCase('', 1, 'auth failed').readUsage(), /exit 1.*auth failed/i);
  } finally {
    if (savedElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = savedElectron;
  }
});

test('MuseCLI.readUsage runs usage --json, handles allowance and no_allowance, isolates usageChildren, and rejects errors', async () => {
  const launches = [];
  let release = null;
  const allowancePayload = {
    allowance: {
      tier: 'pro',
      observedAtMs: 1700000000000,
      window: { usedPercent: 35, windowDurationMins: 300, resetsAtMs: 1700018000000 },
      weekly: { usedPercent: 12, resetsAtMs: 1700600000000 },
    },
  };
  const cli = new MuseCLI((cmd, args, options) => {
    const child = mockChild();
    launches.push({ cmd, args, options, child });
    release = () => {
      child.stdout.write(JSON.stringify(allowancePayload));
      child.exitCode = 0;
      child.emit('close', 0);
    };
    return child;
  }, () => ({ command: 'muse-bin', args: ['--profile', 'test'] }));

  const pending = cli.readUsage();
  assert.equal(cli.hosts.size, 0, 'readUsage must not touch this.hosts');
  assert.equal(cli.usageChildren.size, 1);
  assert.deepEqual(launches[0].args, ['--profile', 'test', 'usage', '--json']);
  assert.equal(launches[0].options.cwd, os.tmpdir());
  assert.equal(launches[0].options.windowsHide, true);
  assert.deepEqual(launches[0].options.stdio, ['ignore', 'pipe', 'pipe']);

  release();
  assert.deepEqual(await pending, allowancePayload);
  assert.equal(cli.usageChildren.size, 0);

  // no_allowance payload succeeds cleanly
  const noAllowance = { allowance: null, reason: 'no_allowance' };
  const cliNone = new MuseCLI(() => {
    const child = mockChild();
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify(noAllowance));
      child.exitCode = 0;
      child.emit('close', 0);
    });
    return child;
  }, () => ({ command: 'muse-bin', args: [] }));
  assert.deepEqual(await cliNone.readUsage(), noAllowance);

  // close() terminates in-flight usageChildren
  const hanging = new MuseCLI(() => mockChild(), () => ({ command: 'muse-bin', args: [] }));
  const hangingRead = hanging.readUsage();
  assert.equal(hanging.usageChildren.size, 1);
  await hanging.close();
  assert.equal(hanging.usageChildren.size, 0);
  await assert.rejects(hangingRead);

  // Rejects non-zero exit, invalid JSON, and oversized > 1 MB
  const failCase = (stdout, code = 0, stderr = '') => new MuseCLI(() => {
    const child = mockChild();
    queueMicrotask(() => {
      if (stderr) child.stderr.write(stderr);
      if (stdout) child.stdout.write(stdout);
      child.exitCode = code;
      child.emit('close', code);
    });
    return child;
  }, () => ({ command: 'muse-bin', args: [] }));

  await assert.rejects(failCase('', 2, 'bad auth').readUsage(), /exit 2.*bad auth/i);
  await assert.rejects(failCase('{bad').readUsage(), /invalid usage JSON/i);
  await assert.rejects(failCase('x'.repeat(1024 * 1024 + 10)).readUsage(), /too large/i);
});

test('CursorCLI.parseAbout and readUsage parse ANSI-styled about output', async () => {
  const sample = [
    '\x1b[1mCursor Agent CLI\x1b[0m',
    '  \x1b[36mCLI Version\x1b[0m         2026.11.10-abcdef',
    '  \x1b[36mUser Email\x1b[0m          dev@example.com',
    '  \x1b[36mSubscription Tier\x1b[0m   Premium',
  ].join('\n');
  assert.deepEqual(parseAbout(sample), {
    tier: 'Premium',
    email: 'dev@example.com',
    version: '2026.11.10-abcdef',
  });
  assert.deepEqual(parseAbout('Subscription Tier: Pro Plus\n'), {
    tier: 'Pro Plus',
    email: null,
    version: null,
  });
  assert.deepEqual(parseAbout(''), { tier: null, email: null, version: null });

  const calls = [];
  const cli = new CursorCLI((args) => {
    calls.push(args);
    const child = mockChild();
    queueMicrotask(() => {
      child.stdout.write(sample);
      child.exitCode = 0;
      child.emit('close', 0);
    });
    return child;
  });
  assert.deepEqual(await cli.readUsage(), {
    tier: 'Premium',
    email: 'dev@example.com',
    version: '2026.11.10-abcdef',
  });
  assert.deepEqual(calls, [['about']]);
});

test('formatPlanName and windowDurationLabel format standard and custom values', () => {
  assert.equal(formatPlanName('plus'), 'Plus');
  assert.equal(formatPlanName('pro'), 'Pro');
  assert.equal(formatPlanName('max_20x'), 'Max 20x');
  assert.equal(formatPlanName('chatgpt_plus'), 'ChatGPT Plus');
  assert.equal(formatPlanName(''), null);
  assert.equal(formatPlanName(null), null);

  assert.equal(windowDurationLabel(300), '5-hour');
  assert.equal(windowDurationLabel(1440), 'Daily');
  assert.equal(windowDurationLabel(10080), 'Weekly');
  assert.equal(windowDurationLabel(120), '2-hour');
  assert.equal(windowDurationLabel(45), '45-min');
  assert.equal(windowDurationLabel(0), 'Window');
});

test('normalizers handle Codex, Claude, Antigravity, and Muse payloads accurately', () => {
  // Codex with primary/secondary, credits, and extra buckets
  const codex = normalizeCodexUsage({
    rateLimits: {
      limitId: 'codex',
      planType: 'pro',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1700500000 },
      credits: { hasCredits: true, unlimited: false, balance: '$12.50' },
    },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 } },
      spark: { limitId: 'spark', limitName: 'Codex Spark', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1700002000 } },
    },
  });
  assert.equal(codex.plan, 'Pro');
  assert.deepEqual(codex.windows, [
    { label: '5-hour', usedPercent: 25, remainingPercent: 75, resetsAt: 1700000000000 },
    { label: 'Weekly', usedPercent: 10, remainingPercent: 90, resetsAt: 1700500000000 },
    { label: 'Codex Spark · 5-hour', usedPercent: 40, remainingPercent: 60, resetsAt: 1700002000000 },
  ]);
  assert.deepEqual(codex.extra, ['Credits balance: $12.50']);

  assert.deepEqual(normalizeCodexUsage({ credits: { unlimited: true } }).extra, ['Unlimited credits']);
  assert.deepEqual(normalizeCodexUsage({ credits: { hasCredits: true } }).extra, ['Credits available']);

  // Claude with standard windows, model_scoped, and extra_usage
  const claude = normalizeClaudeUsage({
    rate_limits_available: true,
    subscription_type: 'max',
    rate_limits: {
      five_hour: { utilization: 20, resets_at: '2026-11-23T05:00:00Z' },
      seven_day: { utilization: 45, resets_at: '2026-11-29T00:00:00Z' },
      seven_day_oauth_apps: { utilization: 5, resets_at: null },
      seven_day_opus: { utilization: 70, resets_at: '2026-11-29T00:00:00Z' },
      seven_day_sonnet: { utilization: 15, resets_at: '2026-11-29T00:00:00Z' },
      model_scoped: [
        { display_name: 'Fable', utilization: 95, resets_at: '2026-11-29T00:00:00Z' },
        { display_name: '   ', utilization: 10 },
      ],
      extra_usage: { is_enabled: true, utilization: 12, used_credits: 550, monthly_limit: 5000 },
    },
  });
  assert.equal(claude.available, true);
  assert.equal(claude.plan, 'Max');
  assert.deepEqual(claude.windows.map(w => [w.label, w.usedPercent, w.remainingPercent]), [
    ['5-hour', 20, 80],
    ['Weekly', 45, 55],
    ['CLI/SDK weekly', 5, 95],
    ['Opus weekly', 70, 30],
    ['Sonnet weekly', 15, 85],
    ['Fable weekly', 95, 5],
  ]);
  assert.equal(claude.windows[0].resetsAt, Date.parse('2026-11-23T05:00:00Z'));
  assert.equal(claude.windows[2].resetsAt, null);
  assert.match(claude.extra[0], /Extra usage enabled.*12% used.*\$5\.50 \/ \$50\.00/);
  const claudeEur = normalizeClaudeUsage({
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: true, used_credits: 1250, currency: 'EUR', decimal_places: 2 } },
  });
  assert.match(claudeEur.extra[0], /12\.50 EUR spent/);

  // Claude weekly_scoped_shares attaches Fable's share & cap to Weekly and to Fable weekly (and falls back to limits[] if model_scoped is absent)
  const claudeFable = normalizeClaudeUsage({
    rate_limits_available: true,
    subscription_type: 'max',
    rate_limits: {
      five_hour: { utilization: 2, resets_at: '2026-11-23T15:40:00Z' },
      seven_day: { utilization: 23, resets_at: '2026-11-29T08:00:00Z' },
      limits: [
        { kind: 'session', group: 'session', percent: 2, resets_at: '2026-11-23T15:40:00Z', scope: null },
        { kind: 'weekly_all', group: 'weekly', percent: 23, resets_at: '2026-11-29T08:00:00Z', scope: null },
        { kind: 'weekly_scoped', group: 'weekly', percent: 37, resets_at: '2026-11-29T08:00:00Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      ],
      weekly_scoped_shares: [
        { limit_index: 2, used_percent_of_weekly: 19, allowance_percent_of_weekly: 50 },
      ],
      model_scoped: [
        { display_name: 'Fable', utilization: 37, resets_at: '2026-11-29T08:00:00Z' },
      ],
    },
  });
  assert.deepEqual(claudeFable.windows.find(w => w.label === 'Weekly').shares, [
    { label: 'Fable', usedPercentOfWeekly: 19, allowancePercentOfWeekly: 50 },
  ]);
  const fableWin = claudeFable.windows.find(w => w.label === 'Fable weekly');
  assert.equal(fableWin.usedPercent, 37);
  assert.equal(fableWin.usedPercentOfWeekly, 19);
  assert.equal(fableWin.allowancePercentOfWeekly, 50);
  // Deduplicated: Fable appears once even when listed in both model_scoped and limits[]
  assert.equal(claudeFable.windows.filter(w => w.label === 'Fable weekly').length, 1);
  // Fallback when model_scoped is absent
  const claudeLimitsOnly = normalizeClaudeUsage({
    rate_limits_available: true,
    rate_limits: {
      seven_day: { utilization: 23, resets_at: '2026-11-29T08:00:00Z' },
      limits: [
        { kind: 'weekly_all', group: 'weekly', percent: 23, resets_at: '2026-11-29T08:00:00Z', scope: null },
        { kind: 'weekly_scoped', group: 'weekly', percent: 37, resets_at: '2026-11-29T08:00:00Z', scope: { model: { display_name: 'Fable' } } },
      ],
      weekly_scoped_shares: [{ limit_index: 1, used_percent_of_weekly: 19, allowance_percent_of_weekly: 50 }],
    },
  });
  assert.equal(claudeLimitsOnly.windows.find(w => w.label === 'Fable weekly')?.allowancePercentOfWeekly, 50);

  // Antigravity (places 5-hour before Weekly even when agy returns Weekly first)
  const agy = normalizeAntigravityUsage({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-11-30T00:00:00Z' },
              { window: '5h', remaining_fraction: 0.82, reset_time: '2026-11-23T06:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-30T00:00:00Z' },
              { window: '5h', remaining_fraction: 1, reset_time: '2026-11-23T06:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(agy.windows, [
    { label: 'Gemini · 5-hour', usedPercent: 18, remainingPercent: 82, resetsAt: Date.parse('2026-11-23T06:00:00Z') },
    { label: 'Gemini · Weekly', usedPercent: 75, remainingPercent: 25, resetsAt: Date.parse('2026-11-30T00:00:00Z') },
    { label: 'Claude and GPT models · 5-hour', usedPercent: 0, remainingPercent: 100, resetsAt: Date.parse('2026-11-23T06:00:00Z') },
    { label: 'Claude and GPT models · Weekly', usedPercent: 0, remainingPercent: 100, resetsAt: Date.parse('2026-11-30T00:00:00Z') },
  ]);
  assert.deepEqual(agy.extra, []);
  const agyWithCredits = normalizeAntigravityUsage(
    { status: 'SUCCESS', command: { data: { plan_name: 'google_ai_pro', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.9 }] }] } } },
    { status: 'SUCCESS', command: { data: { remaining_credits: 1250 } } },
  );
  assert.equal(agyWithCredits.plan, 'Google AI Pro');
  assert.deepEqual(agyWithCredits.extra, ['G1 credits: 1,250']);
  assert.deepEqual(
    normalizeAntigravityUsage({ status: 'SUCCESS', command: { data: { groups: [] } } }, { status: 'SUCCESS', command: { data: { remaining_credits: 0 } } }).extra,
    ['G1 credits: 0'],
  );
  assert.equal(normalizeAntigravityUsage({ status: 'SUCCESS', response: 'Quota ready' }).note, 'Quota ready');

  // Muse (snake_case & no_allowance)
  const museSnake = normalizeMuseUsage({
    allowance: {
      tier: 'pro_plus',
      observed_at_ms: 1700000123000,
      window: { used_percent: 42, window_duration_mins: 300, resets_at: '2026-11-23T06:00:00Z' },
      weekly: { used_percent: 18, resets_at_ms: 1700600000000 },
    },
  });
  assert.equal(museSnake.available, true);
  assert.equal(museSnake.plan, 'Pro Plus');
  assert.equal(museSnake.observedAt, 1700000123000);
  assert.deepEqual(museSnake.windows, [
    { label: '5-hour', usedPercent: 42, remainingPercent: 58, resetsAt: Date.parse('2026-11-23T06:00:00Z') },
    { label: 'Weekly', usedPercent: 18, remainingPercent: 82, resetsAt: 1700600000000 },
  ]);
  const museAsOf = normalizeMuseUsage({
    schemaVersion: 1,
    allowance: { tier: 'pro', asOfMs: 1700000999000, source: 'mint', window: { usedPercent: 12, resetsAtMs: 1700018000000 } },
  });
  assert.equal(museAsOf.observedAt, 1700000999000);
  const museEmpty = normalizeMuseUsage({ allowance: null, reason: 'no_allowance' });
  assert.equal(museEmpty.available, false);
  assert.match(museEmpty.note, /no subscription allowance.*no metered allowance/i);
  assert.match(normalizeMuseUsage({ allowance: null, reason: 'server_sent_no_usage' }).note, /first turn in a new window/i);
  assert.match(normalizeMuseUsage({ allowance: null, reason: 'api_key' }).note, /API key.*no subscription allowance/i);
});

function makeRunnerFixture(overrides = {}) {
  const limits = new ProviderLimits({}, () => 1700000000000);
  const events = { changed: 0, codexUsage: [] };
  const primary = {
    account: { type: 'chatgpt', plan: 'plus', email: 'user@chatgpt.example' },
    codex: { connected: true },
    client: {
      call: async (method, params) => {
        assert.equal(method, 'account/rateLimits/read');
        assert.deepEqual(params, { excludeResetCreditDetails: true });
        return {
          rateLimits: {
            limitId: 'codex',
            planType: 'plus',
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1700010000 },
            secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1700500000 },
            credits: { hasCredits: true, balance: '4.25' },
          },
          rateLimitsByLimitId: {
            codex: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1700010000 } },
            o3: { limitId: 'o3', limitName: 'o3', primary: { usedPercent: 80, windowDurationMins: 1440, resetsAt: 1700080000 } },
          },
        };
      },
    },
    codexUsage(snapshot) {
      events.codexUsage.push(snapshot);
      limits.setUsage('codex', snapshot);
    },
    changed() { events.changed++; },
    claude: {
      status: { loggedIn: true, email: 'user@claude.example', subscriptionType: 'max', authMethod: 'claude.ai' },
      accountKey: () => 'claude-acct-hash',
      readUsage: async () => ({
        rate_limits_available: true,
        subscription_type: 'max',
        rate_limits: {
          five_hour: { utilization: 10, resets_at: '2026-11-23T05:00:00Z' },
          seven_day: { utilization: 65, resets_at: '2026-11-29T00:00:00Z' },
        },
      }),
    },
    cursor: {
      status: { loggedIn: true, email: 'user@cursor.example', identity: 'user@cursor.example' },
      readUsage: async () => ({ tier: 'Pro', email: 'user@cursor.example', version: '2026.11.10' }),
    },
    nativeCLIs: new Map([
      ['native:antigravity', {
        status: { installed: true, loggedIn: true, account: 'user@gmail.com' },
        readUsage: async () => ({
          status: 'SUCCESS',
          command: {
            data: {
              groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.6, reset_time: '2026-11-23T06:00:00Z' }] }],
            },
          },
        }),
        readCredits: async () => ({
          status: 'SUCCESS',
          command: { name: 'credits', data: { remaining_credits: 420 } },
        }),
      }],
      ['native:muse', {
        status: { installed: true, loggedIn: true, account: 'user@meta.example' },
        readUsage: async () => ({
          allowance: {
            tier: 'standard',
            observedAtMs: 1700000000500,
            window: { usedPercent: 22, windowDurationMins: 300, resetsAtMs: 1700018000000 },
          },
        }),
      }],
      ['native:deepseek', {
        status: { installed: true, loggedIn: true, account: null },
      }],
    ]),
    providers: {
      configured: id => id === 'openrouter',
    },
    limits,
    data: {
      settings: {
        claudeEnabled: true,
        cursorEnabled: true,
        antigravityEnabled: true,
        museEnabled: true,
        deepseekEnabled: true,
        providers: [
          { id: 'openrouter', name: 'OpenRouter', enabled: true },
          { id: 'disabled-api', name: 'Disabled API', enabled: false },
        ],
      },
    },
    ...overrides,
  };
  return { runner: { controller: primary }, primary, limits, events };
}

test('readProviderUsage queries all connected providers in parallel and surfaces active limits', async () => {
  const { runner, primary, limits, events } = makeRunnerFixture();
  // Verify parallel dispatch: codex & claude both start before either resolves
  const started = [];
  let releaseCodex, releaseClaude;
  const origCodex = primary.client.call;
  const origClaude = primary.claude.readUsage;
  primary.client.call = (...args) => {
    started.push('codex');
    return new Promise(resolve => { releaseCodex = () => resolve(origCodex(...args)); });
  };
  primary.claude.readUsage = () => {
    started.push('claude');
    return new Promise(resolve => { releaseClaude = () => resolve(origClaude()); });
  };

  // Mark active provider-wide and model-scoped limits
  limits.mark('claude-cli', { until: 1700050000000, reason: 'Claude Opus weekly full.', family: 'opus' });
  limits.mark('cursor-cli', { until: null, reason: 'Cursor: Upgrade your plan to continue.' });

  const pending = readProviderUsage(runner);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started.sort(), ['claude', 'codex'], 'providers are queried in parallel');
  releaseCodex();
  releaseClaude();

  const report = await pending;
  assert.equal(report.filter, null);
  assert.equal(typeof report.checkedAt, 'number');
  assert.deepEqual(report.providers.map(p => p.id), [
    'codex', 'claude-cli', 'cursor-cli', 'native:antigravity', 'native:muse', 'native:deepseek', 'openrouter',
  ]);

  const byId = Object.fromEntries(report.providers.map(p => [p.id, p]));
  assert.equal(byId.codex.status, 'ok');
  assert.equal(byId.codex.plan, 'Plus');
  assert.equal(byId.codex.account, 'user@chatgpt.example');
  assert.equal(byId.codex.windows.length, 3);
  assert.equal(byId.codex.windows[2].label, 'o3 · Daily');
  assert.deepEqual(byId.codex.extra, ['Credits balance: 4.25']);
  assert.equal(events.codexUsage.length, 1);

  assert.equal(byId['claude-cli'].status, 'ok');
  assert.equal(byId['claude-cli'].plan, 'Max');
  assert.equal(byId['claude-cli'].windows.length, 2);
  assert.deepEqual(byId['claude-cli'].limits, [
    { family: 'opus', reason: 'Claude Opus weekly full.', until: 1700050000000, known: true },
  ]);
  assert.ok(events.changed >= 2);

  assert.equal(byId['cursor-cli'].status, 'unavailable');
  assert.equal(byId['cursor-cli'].plan, 'Pro');
  assert.equal(byId['cursor-cli'].account, 'user@cursor.example');
  assert.equal(byId['cursor-cli'].limits.length, 1);
  assert.equal(byId['cursor-cli'].limits[0].known, false);

  assert.equal(byId['native:antigravity'].status, 'ok');
  assert.equal(byId['native:antigravity'].account, 'user@gmail.com');
  assert.deepEqual(byId['native:antigravity'].windows[0], {
    label: 'Gemini · 5-hour',
    usedPercent: 40,
    remainingPercent: 60,
    resetsAt: Date.parse('2026-11-23T06:00:00Z'),
  });
  assert.deepEqual(byId['native:antigravity'].extra, ['G1 credits: 420']);

  // A failing /credits lookup must not break Antigravity's /usage windows
  primary.nativeCLIs.get('native:antigravity').readCredits = async () => { throw new Error('credits offline'); };
  const agyOnly = await readProviderUsage(runner, { filter: 'antigravity' });
  assert.equal(agyOnly.providers[0].status, 'ok');
  assert.equal(agyOnly.providers[0].windows.length, 1);
  assert.deepEqual(agyOnly.providers[0].extra, []);

  assert.equal(byId['native:muse'].status, 'ok');
  assert.equal(byId['native:muse'].plan, 'Standard');
  assert.equal(byId['native:muse'].observedAt, 1700000000500);

  assert.equal(byId['native:deepseek'].status, 'unavailable');
  assert.equal(byId['native:deepseek'].account, 'API key');

  assert.equal(byId.openrouter.status, 'unavailable');
  assert.equal(byId.openrouter.account, 'API key saved');
});

test('readProviderUsage handles error fallbacks, unavailable accounts, and provider errors', async () => {
  const { runner, primary, limits } = makeRunnerFixture();

  // Seed cache for codex and claude-cli, then make live reads fail
  limits.setUsage('codex', {
    limitId: 'codex',
    planType: 'pro',
    primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1700010000 },
  });
  limits.setUsage('claude-cli', {
    rate_limits_available: true,
    rate_limits: { seven_day: { utilization: 80, resets_at: '2026-11-29T00:00:00Z' } },
  }, 'claude-acct-hash');

  primary.client.call = async () => { throw new Error('RPC offline'); };
  primary.claude.readUsage = async () => { throw new Error('Claude timeout'); };
  primary.cursor.readUsage = async () => { throw new Error('about failed'); };
  primary.nativeCLIs.get('native:antigravity').readUsage = async () => { throw new Error('agy broken'); };
  primary.nativeCLIs.get('native:muse').readUsage = async () => ({ allowance: null, reason: 'no_allowance' });

  const report = await readProviderUsage(runner);
  const byId = Object.fromEntries(report.providers.map(p => [p.id, p]));

  assert.equal(byId.codex.status, 'ok');
  assert.equal(byId.codex.cached, true);
  assert.equal(byId.codex.observedAt, 1700000000000);
  assert.equal(byId.codex.error, 'RPC offline');
  assert.equal(byId.codex.windows[0].usedPercent, 55);

  assert.equal(byId['claude-cli'].status, 'ok');
  assert.equal(byId['claude-cli'].cached, true);
  assert.equal(byId['claude-cli'].observedAt, 1700000000000);
  assert.equal(byId['claude-cli'].error, 'Claude timeout');
  assert.equal(byId['claude-cli'].windows[0].usedPercent, 80);

  assert.equal(byId['cursor-cli'].status, 'error');
  assert.equal(byId['cursor-cli'].error, 'about failed');
  assert.equal(byId['cursor-cli'].plan, null);
  assert.equal(byId['cursor-cli'].account, 'user@cursor.example');
  assert.match(byId['cursor-cli'].note, /interactive terminal \(\/usage\).*cursor\.com\/dashboard\?tab=usage/i);

  assert.equal(byId['native:antigravity'].status, 'error');
  assert.equal(byId['native:antigravity'].error, 'agy broken');

  assert.equal(byId['native:muse'].status, 'unavailable');
  assert.match(byId['native:muse'].note, /no subscription allowance/i);
  assert.match(byId['native:deepseek'].note, /dsh --profile web.*Settings → Providers/i);

  // Without cached data, errors report status: 'error'; non-ChatGPT Codex and Claude unavailable report status: 'unavailable'
  const fresh = makeRunnerFixture();
  fresh.primary.account = { type: 'apiKey', email: null };
  fresh.primary.claude.readUsage = async () => ({ rate_limits_available: false, subscription_type: 'free', rate_limits: null });
  const r2 = await readProviderUsage(fresh.runner, { filter: 'codex' });
  assert.equal(r2.providers[0].status, 'unavailable');
  assert.match(r2.providers[0].note, /ChatGPT sign-in/);
  const r3 = await readProviderUsage(fresh.runner, { filter: 'claude' });
  assert.equal(r3.providers[0].status, 'unavailable');
  assert.match(r3.providers[0].note, /did not return its plan usage this time/);

  // Claude error without cache -> status: 'error'
  fresh.primary.claude.readUsage = async () => { throw new Error('hard failure'); };
  const r4 = await readProviderUsage(fresh.runner, { filter: 'claude' });
  assert.equal(r4.providers[0].status, 'error');
  assert.equal(r4.providers[0].error, 'hard failure');
});

test('readProviderUsage isolates Claude account switches and cache fallback by account key', async () => {
  const { runner, primary, limits } = makeRunnerFixture();
  // Seed cache for old account A
  limits.setUsage('claude-cli', {
    rate_limits_available: true,
    rate_limits: { seven_day: { utilization: 91, resets_at: '2026-11-29T00:00:00Z' } },
  }, 'acct-old');

  // Switch active account to B before lookup; timeout must NOT show account A's 91%
  primary.claude.accountKey = () => 'acct-new';
  primary.claude.status = { loggedIn: true, email: 'new@claude.example', subscriptionType: 'max' };
  primary.claude.readUsage = async () => { throw new Error('timeout'); };
  const afterSwitchFail = await readProviderUsage(runner, { filter: 'claude' });
  assert.equal(afterSwitchFail.providers[0].status, 'error');
  assert.equal(afterSwitchFail.providers[0].cached, false);
  assert.deepEqual(afterSwitchFail.providers[0].windows, []);
  assert.equal(afterSwitchFail.providers[0].account, 'new@claude.example');

  // Account changes mid-lookup: result must be discarded and not saved under the new account
  let currentKey = 'acct-A';
  primary.claude.accountKey = () => currentKey;
  primary.claude.status = { loggedIn: true, email: 'a@claude.example', subscriptionType: 'max' };
  primary.claude.readUsage = async () => {
    currentKey = 'acct-B';
    primary.claude.status = { loggedIn: true, email: 'b@claude.example', subscriptionType: 'pro' };
    return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 99, resets_at: '2026-11-23T06:00:00Z' } } };
  };
  const midSwitch = await readProviderUsage(runner, { filter: 'claude' });
  assert.equal(midSwitch.providers[0].status, 'error');
  assert.match(midSwitch.providers[0].error, /account changed/i);
  assert.deepEqual(midSwitch.providers[0].windows, []);
  assert.equal(limits.quotas['claude-cli']?.five_hour, undefined, 'stale report must not be saved under the new account');
});

test('readProviderUsage queries documented OpenRouter and DeepSeek API endpoints when configured', async () => {
  const { runner, primary } = makeRunnerFixture();
  const requests = [];
  primary.data.settings.providers = [
    { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', enabled: true },
    { id: 'deepseek-api', name: 'DeepSeek API', baseUrl: 'https://api.deepseek.com/v1', enabled: true },
    { id: 'local-llm', name: 'Local LLM', baseUrl: 'http://localhost:1234/v1', enabled: true },
  ];
  primary.providers = {
    configured: id => ['openrouter', 'deepseek-api'].includes(id),
    headers: id => ({ Authorization: `Bearer key-${id}` }),
    fetch: async (url, opts) => {
      requests.push({ url, auth: opts.headers.Authorization });
      if (url === 'https://openrouter.ai/api/v1/key') {
        return new Response(JSON.stringify({
          data: { label: 'sk-or-prod', usage: 2.5, limit: 10, limit_remaining: 7.5, limit_reset: 'monthly', is_free_tier: false },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://api.deepseek.com/user/balance') {
        return new Response(JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'USD', total_balance: '14.25' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  };

  const orRes = await readProviderUsage(runner, { filter: 'openrouter' });
  assert.equal(orRes.providers[0].status, 'ok');
  assert.equal(orRes.providers[0].account, 'sk-or-prod');
  assert.deepEqual(orRes.providers[0].windows, [{ label: 'Key limit (monthly)', usedPercent: 25, remainingPercent: 75, resetsAt: null }]);
  assert.match(orRes.providers[0].extra[0], /\$2\.5000 \/ \$10\.00.*\$7\.5000 remaining/);

  const dsRes = await readProviderUsage(runner, { filter: 'DeepSeek API' });
  assert.equal(dsRes.providers[0].status, 'ok');
  assert.deepEqual(dsRes.providers[0].extra, ['Balance: 14.25 USD']);

  const localRes = await readProviderUsage(runner, { filter: 'local-llm' });
  assert.equal(localRes.providers[0].status, 'unavailable');
  assert.match(localRes.providers[0].note, /OpenAI-compatible API providers do not report account quota/);
  assert.equal(requests.length, 2);

  // HTTP error on OpenRouter reports status: 'error'
  primary.providers.fetch = async () => new Response('unauthorized', { status: 401 });
  const errRes = await readProviderUsage(runner, { filter: 'openrouter' });
  assert.equal(errRes.providers[0].status, 'error');
  assert.match(errRes.providers[0].error, /HTTP 401/);
});

test('readProviderUsage filter matches connected, disconnected, unknown, and validates bad filters', async () => {
  const { runner, primary } = makeRunnerFixture();
  primary.data.settings.museEnabled = false;

  const connectedMatch = await readProviderUsage(runner, { filter: '  AGY ' });
  assert.equal(connectedMatch.filter, 'AGY');
  assert.deepEqual(connectedMatch.providers.map(p => [p.id, p.status]), [['native:antigravity', 'ok']]);

  const disconnectedMatch = await readProviderUsage(runner, { filter: 'muse' });
  assert.equal(disconnectedMatch.providers.length, 1);
  assert.equal(disconnectedMatch.providers[0].id, 'native:muse');
  assert.equal(disconnectedMatch.providers[0].connected, false);
  assert.equal(disconnectedMatch.providers[0].status, 'disconnected');
  assert.match(disconnectedMatch.providers[0].note, /Not connected/);

  const disabledApi = await readProviderUsage(runner, { filter: 'Disabled API' });
  assert.equal(disabledApi.providers.length, 1);
  assert.equal(disabledApi.providers[0].status, 'disconnected');

  const unknown = await readProviderUsage(runner, { filter: 'nonexistent-provider' });
  assert.equal(unknown.filter, 'nonexistent-provider');
  assert.deepEqual(unknown.providers, []);

  await assert.rejects(readProviderUsage(runner, { filter: 42 }), /must be a provider name/);
  await assert.rejects(readProviderUsage(runner, { filter: 'a'.repeat(121) }), /too long/);
});

test('providerUsage is registered in runner-commands, allowed on sub-bots, and wired in preload/remote', async () => {
  const { runner } = makeRunnerFixture();
  const commands = new Map();
  const agents = {
    closing: false,
    owner: () => ({ agentId: 'sub' }),
    profile: () => ({ id: 'sub', createdBy: 'lead' }),
    isSubBot: profile => profile?.createdBy === 'lead',
  };
  registerRunnerCommands((name, handler) => commands.set(name, handler), {
    runner: { ...runner, agents, updater: { state: { status: 'idle' } } },
  });

  assert.equal(commands.has('providerUsage'), true);
  assert.equal(REMOTE_METHODS.has('providerUsage'), true);

  // Works even when invoked without filter (and is not blocked by sub-bot chatMutations)
  const result = await commands.get('providerUsage')('chatgpt');
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].id, 'codex');

  const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.cjs'), 'utf8');
  const remoteApi = fs.readFileSync(path.join(__dirname, '..', 'ui', 'remote-api.js'), 'utf8');
  assert.match(preload, /'providerUsage'/);
  assert.match(remoteApi, /'providerUsage'/);
});

// 2026-11-24, the user: Claude (Max) showed "not available" until Refresh was pressed again.
test('a Claude answer without plan usage is read once more before the panel says so', async () => {
  const good = { rate_limits_available: true, subscription_type: 'max', rate_limits: { five_hour: { utilization: 19, resets_at: '2026-11-24T04:39:59Z' } } };
  const empty = { rate_limits_available: false, subscription_type: 'max', rate_limits: null };
  const first = makeRunnerFixture(), answers = [empty, good];
  first.primary.claude.status.subscriptionType = 'max';
  let reads = 0;
  first.primary.claude.readUsage = async () => answers[reads++];
  const fixed = (await readProviderUsage(first.runner, { filter: 'claude' })).providers[0];
  assert.deepEqual([reads, fixed.status, fixed.windows[0].usedPercent], [2, 'ok', 19]);
  const second = makeRunnerFixture();
  second.primary.claude.status.subscriptionType = 'max';
  reads = 0;
  second.primary.claude.readUsage = async () => { reads++; return empty; };
  const still = (await readProviderUsage(second.runner, { filter: 'claude' })).providers[0];
  assert.deepEqual([reads, still.status], [2, 'unavailable']);
  assert.match(still.note, /did not return its plan usage this time/);
});

test('providerHeadroom ignores expired windows, handles provider-wide vs model-scoped 0% windows, and checks active limits', () => {
  const now = 1700000000000;
  const past = now - 1000;
  const future = now + 60_000;

  assert.deepEqual(providerHeadroom(null, now), {
    blocked: false,
    minRemainingPercent: null,
    limitingWindow: null,
    weeklyWindow: null,
    shortTermWindow: null,
    effectiveScore: null,
  });

  // Expired 0% window is ignored; non-expired 70% window is used
  const expiredIgnored = providerHeadroom({
    id: 'codex',
    windows: [
      { label: '5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: past, extraField: 'ignored' },
      { label: 'Weekly', usedPercent: 30, remainingPercent: 70, resetsAt: future },
    ],
    limits: [{ family: null, reason: 'Expired limit', until: now, known: true }],
  }, now);
  assert.equal(expiredIgnored.blocked, false);
  assert.equal(expiredIgnored.minRemainingPercent, 70);
  assert.deepEqual(expiredIgnored.limitingWindow, { label: 'Weekly', usedPercent: 30, remainingPercent: 70, resetsAt: future });
  assert.equal(expiredIgnored.weeklyWindow.remainingPercent, 70);
  assert.equal(expiredIgnored.shortTermWindow, null);

  // Claude: model-scoped 0% does NOT block provider; provider-wide 0% DOES block provider
  const claudeScopedZero = providerHeadroom({
    id: 'claude-cli',
    windows: [
      { label: '5-hour', usedPercent: 20, remainingPercent: 80, resetsAt: future },
      { label: 'Opus weekly', usedPercent: 100, remainingPercent: 0, resetsAt: future, usedPercentOfWeekly: 50 },
    ],
    limits: [{ family: 'opus', reason: 'Opus limit', until: future, known: true }],
  }, now);
  assert.equal(claudeScopedZero.blocked, false);
  assert.equal(claudeScopedZero.minRemainingPercent, 0);
  assert.deepEqual(claudeScopedZero.limitingWindow, { label: 'Opus weekly', usedPercent: 100, remainingPercent: 0, resetsAt: future });

  const claudeWideZero = providerHeadroom({
    id: 'claude-cli',
    windows: [
      { label: '5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: future },
      { label: 'Sonnet weekly', usedPercent: 10, remainingPercent: 90, resetsAt: future },
    ],
  }, now);
  assert.equal(claudeWideZero.blocked, true);
  assert.equal(claudeWideZero.minRemainingPercent, 0);

  // Codex: bucket-prefixed 0% does NOT block provider; unprefixed 0% DOES block provider
  assert.equal(providerHeadroom({
    id: 'codex',
    windows: [
      { label: '5-hour', usedPercent: 15, remainingPercent: 85, resetsAt: future },
      { label: 'GPT-5.3-Codex-Spark · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: future },
    ],
  }, now).blocked, false);

  assert.equal(providerHeadroom({
    id: 'codex',
    windows: [
      { label: 'Weekly', usedPercent: 100, remainingPercent: 0, resetsAt: future },
      { label: 'GPT-5.3-Codex-Spark · 5-hour', usedPercent: 10, remainingPercent: 90, resetsAt: future },
    ],
  }, now).blocked, true);

  // Antigravity: one group at 0% does NOT block provider when another group has headroom; all groups at 0% DOES block
  assert.equal(providerHeadroom({
    id: 'native:antigravity',
    windows: [
      { label: 'Gemini Pro · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: future },
      { label: 'Claude / GPT · 5-hour', usedPercent: 25, remainingPercent: 75, resetsAt: future },
    ],
  }, now).blocked, false);

  assert.equal(providerHeadroom({
    id: 'native:antigravity',
    windows: [
      { label: 'Gemini Pro · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: future },
      { label: 'Claude / GPT · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: future },
    ],
  }, now).blocked, true);

  // Provider-wide active limit without family blocks provider even with 100% windows
  assert.equal(providerHeadroom({
    id: 'cursor-cli',
    windows: [],
    limits: [{ family: null, reason: 'Upgrade', until: future, known: false }],
  }, now).blocked, true);
});

test('modelUsageStatus matches windows per provider and falls back conservatively when needed', () => {
  const now = 1700000000000;
  const future = now + 60_000;
  const past = now - 5_000;

  // Claude: standard + Opus/Sonnet/Fable scoped + unknown scope fallback + expired window ignored
  const claudeEntry = {
    id: 'claude-cli',
    status: 'ok',
    windows: [
      { label: '5-hour', usedPercent: 20, remainingPercent: 80, resetsAt: future },
      { label: 'Weekly', usedPercent: 40, remainingPercent: 60, resetsAt: future },
      { label: 'CLI/SDK weekly', usedPercent: 10, remainingPercent: 90, resetsAt: future },
      { label: 'Opus weekly', usedPercent: 95, remainingPercent: 5, resetsAt: future },
      { label: 'Sonnet weekly', usedPercent: 15, remainingPercent: 85, resetsAt: future },
      { label: 'Fable weekly', usedPercent: 100, remainingPercent: 0, resetsAt: future },
      { label: 'Expired weekly', usedPercent: 100, remainingPercent: 0, resetsAt: past },
    ],
  };

  const opusStatus = modelUsageStatus(claudeEntry, 'claude-opus-4-6', 'Claude Opus 4.6 · medium', null, now);
  assert.equal(opusStatus.blocked, false);
  assert.equal(opusStatus.remainingPercent, 5);
  assert.equal(opusStatus.weeklyRemainingPercent, 5);
  assert.equal(opusStatus.limitingWindow.label, 'Opus weekly');

  const sonnetStatus = modelUsageStatus(claudeEntry, 'claude-sonnet-4-6', 'Claude Sonnet 4.6 · medium', null, now);
  assert.equal(sonnetStatus.blocked, false);
  assert.equal(sonnetStatus.remainingPercent, 60);
  assert.equal(sonnetStatus.weeklyRemainingPercent, 60);
  assert.equal(sonnetStatus.limitingWindow.label, 'Weekly');

  const fableStatus = modelUsageStatus(claudeEntry, 'claude-fable-1', 'Claude Fable', null, now);
  assert.equal(fableStatus.blocked, true);
  assert.equal(fableStatus.remainingPercent, 0);
  assert.equal(fableStatus.limitingWindow.label, 'Fable weekly');

  // Unknown scope name conservatively applies to all Claude models
  const claudeUnknownScope = {
    id: 'claude-cli',
    status: 'ok',
    windows: [
      { label: '5-hour', usedPercent: 10, remainingPercent: 90, resetsAt: future },
      { label: 'Multi Surface / Beta weekly', usedPercent: 88, remainingPercent: 12, resetsAt: future },
    ],
  };
  const haikuUnknown = modelUsageStatus(claudeUnknownScope, 'claude-haiku-4-5', 'Claude Haiku 4.5', null, now);
  assert.equal(haikuUnknown.remainingPercent, 12);
  assert.equal(haikuUnknown.weeklyRemainingPercent, 12);
  assert.equal(haikuUnknown.limitingWindow.label, 'Multi Surface / Beta weekly');

  // Codex: primary/secondary + bucket-prefixed spark window
  const codexEntry = {
    id: 'codex',
    status: 'ok',
    windows: [
      { label: '5-hour', usedPercent: 25, remainingPercent: 75, resetsAt: future },
      { label: 'Weekly', usedPercent: 35, remainingPercent: 65, resetsAt: future },
      { label: 'GPT-5.3-Codex-Spark · 5-hour', usedPercent: 90, remainingPercent: 10, resetsAt: future },
    ],
  };
  const gpt54 = modelUsageStatus(codexEntry, 'gpt-5.4', 'gpt-5.4 · medium', null, now);
  assert.equal(gpt54.remainingPercent, 65);
  assert.equal(gpt54.weeklyRemainingPercent, 65);
  assert.equal(gpt54.limitingWindow.label, 'Weekly');

  const spark = modelUsageStatus(codexEntry, 'gpt-5.3-codex-spark', 'gpt-5.3-codex-spark · medium', null, now);
  assert.equal(spark.remainingPercent, 10);
  assert.equal(spark.weeklyRemainingPercent, 65);
  assert.equal(spark.limitingWindow.label, 'GPT-5.3-Codex-Spark · 5-hour');

  // Antigravity: group matching (Gemini Pro vs Claude / GPT) + conservative fallback when no group matches
  const agyEntry = {
    id: 'native:antigravity',
    status: 'ok',
    windows: [
      { label: 'Gemini Pro · 5-hour', usedPercent: 80, remainingPercent: 20, resetsAt: future },
      { label: 'Gemini Pro · Weekly', usedPercent: 50, remainingPercent: 50, resetsAt: future },
      { label: 'Claude / GPT · 5-hour', usedPercent: 10, remainingPercent: 90, resetsAt: future },
      { label: 'Claude / GPT · Weekly', usedPercent: 5, remainingPercent: 95, resetsAt: future },
    ],
  };
  const agyGeminiPro = modelUsageStatus(agyEntry, 'gemini-3-pro', 'Gemini 3 Pro', null, now);
  assert.equal(agyGeminiPro.remainingPercent, 20);
  assert.equal(agyGeminiPro.weeklyRemainingPercent, 50);
  assert.equal(agyGeminiPro.limitingWindow.label, 'Gemini Pro · 5-hour');

  const agyClaude = modelUsageStatus(agyEntry, 'claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)', null, now);
  assert.equal(agyClaude.remainingPercent, 90);
  assert.equal(agyClaude.weeklyRemainingPercent, 95);

  const agyGpt = modelUsageStatus(agyEntry, 'gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', null, now);
  assert.equal(agyGpt.remainingPercent, 90);
  assert.equal(agyGpt.weeklyRemainingPercent, 95);

  // Unmatched Antigravity model falls back conservatively to all non-expired Antigravity windows
  const agyNeon = modelUsageStatus(agyEntry, 'gemini-4-neon-high', 'Gemini 4 Neon (High)', null, now);
  assert.equal(agyNeon.remainingPercent, 20);
  assert.equal(agyNeon.limitingWindow.label, 'Gemini Pro · 5-hour');

  // Muse: all non-expired windows apply
  const museEntry = {
    id: 'native:muse',
    status: 'ok',
    windows: [
      { label: '5-hour', usedPercent: 30, remainingPercent: 70, resetsAt: future },
      { label: 'Weekly', usedPercent: 45, remainingPercent: 55, resetsAt: future },
    ],
  };
  const museStatus = modelUsageStatus(museEntry, 'muse-1', 'Muse 1', null, now);
  assert.equal(museStatus.usageStatus, 'ok');
  assert.equal(museStatus.blocked, false);
  assert.equal(museStatus.remainingPercent, 55);
  assert.equal(museStatus.weeklyRemainingPercent, 55);
  assert.deepEqual(museStatus.limitingWindow, { label: 'Weekly', usedPercent: 45, remainingPercent: 55, resetsAt: future });
  assert.equal(museStatus.weeklyWindow.remainingPercent, 55);
  assert.equal(museStatus.shortTermWindow.remainingPercent, 70);
  assert.equal(museStatus.limit, null);

  // Unmetered / Cursor with active limit (expired limit is ignored, active limit blocks)
  const cursorEntry = { id: 'cursor-cli', status: 'unavailable', windows: [] };
  assert.deepEqual(modelUsageStatus(cursorEntry, 'composer-1.5', 'Composer 1.5', { reason: 'Old', until: past, known: true }, now), {
    usageStatus: 'unavailable',
    blocked: false,
    remainingPercent: null,
    weeklyRemainingPercent: null,
    weeklyWindow: null,
    shortTermWindow: null,
    effectiveScore: null,
    limitingWindow: null,
    limit: null,
  });

  const cursorLimited = modelUsageStatus(cursorEntry, 'composer-1.5', 'Composer 1.5', { reason: 'Upgrade plan', until: future, known: false }, now);
  assert.deepEqual(cursorLimited, {
    usageStatus: 'unavailable',
    blocked: true,
    remainingPercent: null,
    weeklyRemainingPercent: null,
    weeklyWindow: null,
    shortTermWindow: null,
    effectiveScore: 0,
    limitingWindow: null,
    limit: { reason: 'Upgrade plan', until: future, known: false },
  });
});

test('buildAgentUsageReport ranks models by headroom, handles tie-breaks, currentAgent, and filter scoping', () => {
  const now = 1700000000000;
  const resetEarly = now + 10_000;
  const resetMid = now + 30_000;
  const resetLate = now + 60_000;

  const limits = new ProviderLimits({}, () => now);
  limits.mark('claude-cli', { until: resetMid, reason: 'Opus weekly limit', family: 'opus' });

  const catalog = [
    { id: 'codex:gpt-5.4:low', provider: 'codex', model: 'gpt-5.4', effort: 'low', label: 'gpt-5.4 · low', worker: true },
    { id: 'codex:gpt-5.4:medium', provider: 'codex', model: 'gpt-5.4', effort: 'medium', label: 'gpt-5.4 · medium', worker: true },
    { id: 'codex:gpt-5.3-codex-spark:medium', provider: 'codex', model: 'gpt-5.3-codex-spark', effort: 'medium', label: 'gpt-5.3-codex-spark · medium', worker: true },
    { id: 'claude-cli:claude-sonnet-4-6:medium', provider: 'claude-cli', model: 'claude-sonnet-4-6', effort: 'medium', label: 'Claude Sonnet 4.6 · medium', worker: true },
    { id: 'claude-cli:claude-opus-4-6:high', provider: 'claude-cli', model: 'claude-opus-4-6', effort: 'high', label: 'Claude Opus 4.6 · high', worker: true, preferred: true },
    { id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', effort: null, label: 'Gemini 3 Pro', worker: true },
    { id: 'native:antigravity:gpt-oss-120b', provider: 'native:antigravity', model: 'gpt-oss-120b', effort: null, label: 'GPT-OSS 120B', worker: true },
    { id: 'cursor-cli:composer-1.5:medium', provider: 'cursor-cli', model: 'composer-1.5', effort: 'medium', label: 'Composer 1.5 · medium', worker: true },
  ];

  const primary = {
    data: { hubMode: 'codex:gpt-5.4:medium' },
    limits,
    catalog: () => catalog,
    available: () => true,
    resolveWorker: id => catalog.find(p => p.id === id) || null,
  };
  const agents = {
    primary,
    agentName: id => (id === 'bot-1' ? 'Researcher' : 'Hub'),
    botSetting: (id, key) => (id === 'bot-1' && key === 'workerModel' ? 'chat' : 'off'),
  };
  const controller = {
    agentId: 'bot-1',
    data: { settings: { mode: 'autoeffort:codex:gpt-5.4' } },
  };

  const usageData = {
    checkedAt: now,
    filter: null,
    providers: [
      {
        id: 'codex',
        status: 'ok',
        windows: [
          { label: '5-hour', usedPercent: 30, remainingPercent: 70, resetsAt: resetLate },
          { label: 'Weekly', usedPercent: 20, remainingPercent: 80, resetsAt: resetLate },
          { label: 'GPT-5.3-Codex-Spark · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: resetEarly },
        ],
        limits: [],
      },
      {
        id: 'claude-cli',
        status: 'ok',
        windows: [
          { label: '5-hour', usedPercent: 30, remainingPercent: 70, resetsAt: resetLate },
          { label: 'Weekly', usedPercent: 50, remainingPercent: 50, resetsAt: resetLate },
          { label: 'Sonnet weekly', usedPercent: 30, remainingPercent: 70, resetsAt: resetLate },
        ],
        limits: [{ family: 'opus', reason: 'Opus weekly limit', until: resetMid, known: true }],
      },
      {
        id: 'native:antigravity',
        status: 'ok',
        windows: [
          { label: 'Gemini Pro · 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: resetLate },
          { label: 'Claude / GPT · 5-hour', usedPercent: 10, remainingPercent: 90, resetsAt: resetLate },
        ],
        limits: [],
      },
      {
        id: 'cursor-cli',
        status: 'unavailable',
        windows: [],
        limits: [],
      },
    ],
  };

  const report = buildAgentUsageReport(agents, controller, usageData);
  assert.ok(!('swapSuggestion' in report));
  const suggested = buildAgentUsageReport(agents, controller, {
    ...usageData, providers: usageData.providers.map(p => p.id === 'codex' ? { ...p, limits: [{}] } : p),
  }).swapSuggestion;
  assert.equal(suggested.currentProvider, 'codex');
  assert.equal(suggested.reached, true);
  assert.equal(report.checkedAt, now);
  assert.equal(report.filter, null);
  assert.deepEqual(report.currentAgent, {
    agentId: 'bot-1',
    name: 'Researcher',
    mode: 'autoeffort:codex:gpt-5.4',
    provider: 'codex',
    model: 'gpt-5.4',
    workerModel: 'chat',
    advisorModel: 'off',
    reviewerModel: 'off',
    secondaryModel: 'off',
    router: 'off',
    effortCap: 'off',
  });
  assert.equal(report.providers.every(p => p.headroom && typeof p.headroom.blocked === 'boolean'), true);

  // Expected order:
  // Tier 0 (remainingPercent desc, weeklyRemainingPercent desc):
  //   1. native:antigravity gpt-oss-120b (90%)
  //   2. codex gpt-5.4 (70%, weekly 80%)
  //   3. claude-cli claude-sonnet-4-6 (50% because Weekly is 50%, weekly 50%)
  // Tier 1 (unmetered):
  //   4. cursor-cli composer-1.5 (remainingPercent null)
  // Tier 2 (blocked, earliest reset first):
  //   5. codex gpt-5.3-codex-spark (resetEarly = +10s)
  //   6. claude-cli claude-opus-4-6 (resetMid = +30s)
  //   7. native:antigravity gemini-3-pro (resetLate = +60s)
  assert.deepEqual(report.models.map(m => `${m.provider}:${m.model}`), [
    'native:antigravity:gpt-oss-120b',
    'codex:gpt-5.4',
    'claude-cli:claude-sonnet-4-6',
    'cursor-cli:composer-1.5',
    'codex:gpt-5.3-codex-spark',
    'claude-cli:claude-opus-4-6',
    'native:antigravity:gemini-3-pro',
  ]);

  const currentEntry = report.models.find(m => m.provider === 'codex' && m.model === 'gpt-5.4');
  assert.equal(currentEntry.current, true);
  assert.equal(currentEntry.mode, 'autoeffort:codex:gpt-5.4');
  assert.deepEqual(currentEntry.efforts, ['auto', 'low', 'medium']);
  assert.equal(report.models.filter(m => m.current).length, 1);

  // Weekly tie-break when two models share the exact same remainingPercent
  const tieReport = buildAgentUsageReport(agents, { agentId: 'main', data: { settings: { mode: 'auto' } } }, {
    checkedAt: now,
    filter: null,
    providers: [
      { id: 'codex', status: 'ok', windows: [{ label: '5-hour', usedPercent: 30, remainingPercent: 70, resetsAt: resetLate }, { label: 'Weekly', usedPercent: 10, remainingPercent: 90, resetsAt: resetLate }] },
      { id: 'claude-cli', status: 'ok', windows: [{ label: '5-hour', usedPercent: 30, remainingPercent: 70, resetsAt: resetLate }, { label: 'Weekly', usedPercent: 25, remainingPercent: 75, resetsAt: resetLate }] },
    ],
  });
  assert.equal(tieReport.currentAgent.agentId, 'main');
  assert.equal(tieReport.currentAgent.name, 'Hub');
  assert.equal(tieReport.currentAgent.provider, 'codex');
  assert.equal(tieReport.currentAgent.model, 'gpt-5.4');
  const codexIdx = tieReport.models.findIndex(m => m.provider === 'codex' && m.model === 'gpt-5.4');
  const sonnetIdx = tieReport.models.findIndex(m => m.provider === 'claude-cli' && m.model === 'claude-sonnet-4-6');
  assert.ok(codexIdx < sonnetIdx, 'higher weeklyRemainingPercent wins tie-break');

  // Filter scoping restricts models to providers present in usageData.providers
  const filteredReport = buildAgentUsageReport(agents, controller, {
    checkedAt: now,
    filter: 'codex',
    providers: [usageData.providers[0]],
  });
  assert.equal(filteredReport.filter, 'codex');
  assert.deepEqual(filteredReport.models.map(m => m.provider), ['codex', 'codex']);

  // Within identical provider quota headroom, stronger / higher-ranked models rank ahead of cheap/lightweight ones.
  const sameQuotaCatalog = [
    { id: 'claude-cli:claude-haiku-4-5:medium', provider: 'claude-cli', model: 'claude-haiku-4-5', effort: 'medium', label: 'Claude Haiku 4.5', rank: 35, worker: true },
    { id: 'claude-cli:claude-opus-4-6:high', provider: 'claude-cli', model: 'claude-opus-4-6', effort: 'high', label: 'Claude Opus 4.6', rank: 35, worker: true, description: 'Flagship reasoning' },
    { id: 'codex:gpt-5.6-terra:low', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'gpt-5.6-terra · low', rank: 20, worker: true },
    { id: 'codex:gpt-6-astra:xhigh', provider: 'codex', model: 'gpt-6-astra', effort: 'xhigh', label: 'gpt-6-astra · xhigh', rank: 50, worker: true },
  ];
  const sameQuotaReport = buildAgentUsageReport(
    { ...agents, primary: { ...primary, catalog: () => sameQuotaCatalog, limits: new ProviderLimits({}, () => now) } },
    controller,
    {
      checkedAt: now,
      filter: null,
      providers: [
        { id: 'codex', status: 'ok', windows: [{ label: '5-hour', usedPercent: 20, remainingPercent: 80, resetsAt: resetLate }] },
        { id: 'claude-cli', status: 'ok', windows: [{ label: '5-hour', usedPercent: 20, remainingPercent: 80, resetsAt: resetLate }] },
      ],
    },
  );
  assert.deepEqual(sameQuotaReport.models.map(m => m.model), [
    'gpt-6-astra',
    'claude-opus-4-6',
    'claude-haiku-4-5',
    'gpt-5.6-terra',
  ], 'higher-ranked and flagship models rank ahead of lightweight/cheap models within equal quota');
  assert.equal(sameQuotaReport.models.find(m => m.model === 'claude-opus-4-6').description, 'Flagship reasoning');
});


const swapWindow = (label, usedPercent, resetsAt) => ({ label, usedPercent, resetsAt });
const swap = (windows, alternatives, options = {}, current = {}) => {
  const cur = { id: 'codex', label: 'Codex CLI / ChatGPT', windows, ...current };
  return providerSwapSuggestion([cur, ...alternatives], cur.id, { now: 0, ...options });
};
const claudeRoom = { id: 'claude-cli', label: 'Claude CLI', windows: [swapWindow('Weekly', 30), swapWindow('Opus weekly', 100)] };

test('swap suggestion reports the urgent applicable window and time left, without switching', () => {
  const short = swap([swapWindow('5h', 85, 80 * 60000)], [claudeRoom]);
  assert.deepEqual(short, {
    key: 'codex:5h:4800000', currentProvider: 'codex', currentLabel: 'Codex CLI / ChatGPT',
    windowKind: '5-hour', windowLabel: '5h', usedPercent: 85, remainingPercent: 15, reached: false, resetsAt: 4800000,
    bestAlternative: { id: 'claude-cli', label: 'Claude CLI', shortLabel: 'Claude', remainingPercent: 70, weeklyRemainingPercent: 70 },
    alternatives: [short.bestAlternative],
    message: 'Codex is near its 5-hour limit (85% used, resets in 1h 20m). Claude has more room (70% left) if you want to switch.',
  });
  const weekly = swap([swapWindow('7-day', 86, 52 * 3600000), swapWindow('5-hour', 99)], [claudeRoom]);
  assert.match(weekly.message, /weekly limit \(86% used, resets in 2d 4h\)/);
  assert.match(swap([swapWindow('Weekly', 99), swapWindow('5-hour', 100, 4)], [claudeRoom]).message,
    /reached its 5-hour limit \(resets in <1m\)/);
  assert.match(swap([], [claudeRoom], {}, { limits: [{ until: 900000 }] }).message, /reached its usage limit \(resets in 15m\)/);
});

test('swap stays quiet without a current issue or an eligible alternative with substantially more room', () => {
  assert.equal(providerSwapSuggestion(null, 'codex'), null);
  const weekly = [swapWindow('Weekly', 85)];
  assert.equal(swap(weekly, []), null);
  assert.equal(swap([swapWindow('Weekly', 84.9), swapWindow('Session', 100, 0), swapWindow('Other', NaN)], [claudeRoom], {}, { limits: [{ until: 0 }] }), null);
  assert.equal(swap(weekly, [
    { id: 'near', windows: weekly }, { id: 'full', windows: [swapWindow('Weekly', 100)] },
    { id: 'too-close', windows: [swapWindow('Weekly', 71)] }, { id: 'blocked', limits: [{}] },
    { id: 'offline', status: 'disconnected' }, { id: 'error', status: 'error' },
  ]), null);
  assert.equal(swap(weekly, [claudeRoom], { nearLimitPercent: 90 }), null);
});

test('swap ranks verified alternatives by weekly then limiting room and falls back to unmetered connections', () => {
  const api = { id: 'api', label: 'Custom API', status: 'unavailable', limits: [{ until: -1 }] };
  const moreWeekly = { id: 'cursor', label: 'Cursor CLI', windows: [swapWindow('Session', 65), swapWindow('Weekly', 10)] };
  const ranked = swap([swapWindow('Session', 90)], [api, claudeRoom, moreWeekly]);
  assert.deepEqual(ranked.alternatives.map(p => p.id), ['cursor', 'claude-cli', 'api']);
  assert.equal(ranked.bestAlternative.remainingPercent, 35);
  const fallback = swap([swapWindow('Weekly', 100)], [api]);
  assert.equal(fallback.bestAlternative.remainingPercent, null);
  assert.match(fallback.message, /Custom API is available if you want to switch\./);
});

test('swap scopes family limits and metered windows to the active model', () => {
  const api = [{ id: 'api' }];
  const claude = { id: 'claude-cli', label: 'Claude CLI', limits: [{ family: 'opus' }] };
  const windows = [swapWindow('Opus weekly', 95), swapWindow('Sonnet weekly', 12)];
  assert.equal(swap(windows, api, { currentLabel: 'Claude Sonnet' }, claude), null);
  assert.match(swap(windows, api, { currentModel: 'claude-opus-4' }, claude).message, /reached its Opus limit/);
  assert.match(swap(windows, api, { currentModel: 'claude-opus-4' }, { ...claude, limits: [] }).message, /Opus weekly limit/);
  assert.equal(swap([swapWindow('GPT-5 Spark \u00b7 Weekly', 91)], api, { currentModel: 'gpt-5' }), null);
  assert.equal(swap([swapWindow('GPT-5 Spark \u00b7 Weekly', 91)], api, { currentModel: 'gpt-5-spark' }).usedPercent, 91);
  const groups = [swapWindow('Gemini Flash models \u00b7 Weekly', 98), swapWindow('Claude / GPT models quota \u00b7 Weekly', 20)];
  const ag = { id: 'native:antigravity' };
  assert.equal(swap(groups, api, { currentLabel: 'GPT Pro' }, ag), null);
  assert.equal(swap(groups, api, { currentLabel: 'Unknown' }, ag).usedPercent, 98);
});
