function isAiCreditError(error) {
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
    if (Number(current.status ?? current.statusCode) === 402) return true;
    const details = [current.code, current.error?.code, current.message, current.error?.message].filter(Boolean).join(' ');
    if (/insufficient[_ -]quota|billing[_ -]hard[_ -]limit|insufficient (?:credits?|balance|funds)|credit balance is too low|payment required|exceeded your current quota/i.test(details)) return true;
  }
  return false;
}

module.exports = { isAiCreditError };
