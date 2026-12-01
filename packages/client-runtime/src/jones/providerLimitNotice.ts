/**
 * Whether an assistant message is Claude Code's own limit sentence, such as
 * "You've hit your 5-hour limit · resets 7:10am". The timeline hides it while the usage-limit
 * recovery notice already says the same thing. A model-named limit stays visible because the notice
 * does not name the model.
 */
const PROVIDER_LIMIT_NOTICE =
  /^(?:You[’']ve hit your (?:(?:5-hour|session|weekly|usage) )?limit|You[’']re out of extra usage|Claude AI usage limit reached)(?: · resets (?:[A-Z][a-z]{2} (?:[1-9]|[12]\d|3[01]), )?(?:[1-9]|1[0-2])(?::[0-5]\d)?(?:am|pm)(?: \([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*\))?)?\.?$/i;

export function isProviderLimitNotice(text: string): boolean {
  return PROVIDER_LIMIT_NOTICE.test(text.trim());
}
