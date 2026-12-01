function isAiCreditError(error) {
  if (Number(error?.status ?? error?.statusCode) === 402) return true;
  const details = [error?.code, error?.error?.code, error?.message, error?.error?.message].filter(Boolean).join(' ');
  return /insufficient[_ -]quota|billing[_ -]hard[_ -]limit|insufficient (?:credits?|balance|funds)|credit balance is too low|payment required|exceeded your current quota/i.test(details);
}

module.exports = { isAiCreditError };
