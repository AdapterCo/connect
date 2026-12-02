const { isAiCreditError } = require('../utils/aiCreditError');

const COOLDOWN_MS = 30 * 60 * 1000;
const blocked = new Map();
const keyFor = (companyId, provider) => JSON.stringify([companyId, provider === 'grok' ? 'groq' : provider]);
const versionOf = settings => new Date(settings.updated_at || 0).getTime();

function isBlocked(companyId, settings, provider = settings.ai_provider, now = Date.now()) {
  const key = keyFor(companyId, provider);
  const entry = blocked.get(key);
  if (!entry) return false;
  if (entry.until <= now || entry.version !== versionOf(settings)) {
    blocked.delete(key);
    return false;
  }
  return true;
}

function recordFailure(companyId, settings, error, provider = settings.ai_provider, now = Date.now()) {
  if (!isAiCreditError(error) || isBlocked(companyId, settings, provider, now)) return false;
  blocked.set(keyFor(companyId, provider), { until: now + COOLDOWN_MS, version: versionOf(settings) });
  if (blocked.size > 2000) blocked.delete(blocked.keys().next().value);
  return true;
}

module.exports = { COOLDOWN_MS, isBlocked, recordFailure };
