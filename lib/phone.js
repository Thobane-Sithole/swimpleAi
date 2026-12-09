// Phone-number helpers shared by api/call.js and api/voice.js.

/** "+27 63 047-4611" → "+27630474611"; a local 0-number is not guessed. */
export function normalizeNumber(n) {
  return String(n || '').replace(/[\s().-]/g, '');
}

export function isE164(n) {
  return /^\+[1-9]\d{7,14}$/.test(n);
}

/** Numbers allowed to call Swimple and to be called by it (SWIMPLE_ALLOWED_CALLERS). */
export function allowedNumbers() {
  return (process.env.SWIMPLE_ALLOWED_CALLERS || '')
    .split(',')
    .map(normalizeNumber)
    .filter(Boolean);
}
