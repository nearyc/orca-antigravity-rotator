export function createSafetyTracker({ cooldownMs, circuitWindowMs, circuitMax }) {
  let history = [];
  let trippedUntil = 0;
  return {
    recordSwitch(at) {
      history = history.filter((time) => at - time < Math.max(circuitWindowMs, cooldownMs));
      history.push(at);
      if (history.filter((time) => at - time < circuitWindowMs).length >= circuitMax) {
        trippedUntil = at + circuitWindowMs;
      }
    },
    limitation(at) {
      if (trippedUntil > at) return `切换过于频繁，已暂停（还需 ${Math.ceil((trippedUntil - at) / 1000)} 秒）。`;
      const last = history.at(-1);
      return last !== undefined && at - last < cooldownMs
        ? `切换冷却中（还需 ${Math.ceil((cooldownMs - at + last) / 1000)} 秒）。` : null;
    },
  };
}
