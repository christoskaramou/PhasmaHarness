// The model's own meter (after FreeHand's per-turn status line, 2026-12-19): what the bot's last turn cost and how full
// its context is, so it can pace itself. Only numbers the provider reported; anything unknown is left out, never zero.

const number = n => Math.round(n).toLocaleString('en-US');

function duration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const count = n => Number.isFinite(n) && n >= 0;

function usageMeterNote(session) {
  const usage = session?.usage, parts = [];
  const last = usage?.last, window = usage?.modelContextWindow;
  // The same estimate as the user's context meter (ui/app.js contextUsage).
  const context = last?.totalTokens ?? (count(last?.inputTokens) && count(last?.outputTokens) ? last.inputTokens + last.outputTokens : null);
  if (count(context) && count(window) && window > 0)
    parts.push(`context ${number(context)} of ${number(window)} tokens (${Math.round(context / window * 100)}%)`);

  const route = (session?.routes || []).findLast(item => count(item.endedAt) && count(item.at));
  if (route) {
    const turn = route.turnUsage, detail = [];
    if (count(turn?.inputTokens) && count(turn?.outputTokens)) {
      detail.push(`${number(turn.inputTokens)} input${count(turn.cachedInputTokens) ? ` (${number(turn.cachedInputTokens)} cached)` : ''}`,
        `${number(turn.outputTokens)} output`);
    }
    detail.push(duration(route.endedAt - route.at));
    if (count(route.providerEstimateUsd)) detail.push(`~$${route.providerEstimateUsd.toFixed(2)} provider estimate`);
    parts.push(`last turn ${detail.join(', ')}`);
  }
  return parts.length ? `[Harness meter: ${parts.join('; ')}.]\n\n` : '';
}

module.exports = { usageMeterNote };
