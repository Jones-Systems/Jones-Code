/**
 * The upstream first-launch Welcome route and its iOS launch splash show T3 artwork and offer
 * T3 Connect sign-in. The Jones Code TestFlight build carries Jones identity and does not use
 * T3 Connect, so it keeps the plain launch splash and opens Home, where pairing starts.
 */
export const JONES_TESTFLIGHT_VARIANT = "jones-testflight";

export function opensUpstreamWelcome(appVariant: unknown): boolean {
  return appVariant !== JONES_TESTFLIGHT_VARIANT;
}
