/** Words too common in spoken requests to say which thread is meant. */
const COMMON_WORDS = new Set(
  `a about above actually after again all also am an and any are aren as at away back be because been
  before being but by can cannot could did didn do does doesn doing don done down during each else etc
  even ever every everything few for from get gets getting give go goes going gone got gotten had has
  hasn have haven having he her here hers him his how i id if im in instead into is isn it its itself
  just kind know let lets like ll look make makes making many may maybe me might mine more most much
  must my need needs no nor not now of off ok okay on once one only or other our out over own please
  probably put quite re really right said same say see seem seems should shouldn so some something
  sort still stuff such sure take than that the their them then there these they thing things think
  this those though through to too try trying two under until up us use used using ve very want wanted
  wants was wasn way we well went were weren what whatever when where whether which while who whole
  why will with without won work working works would wouldn yeah yes yet you your`.split(/\s+/),
);

export const normalizeLookup = (value: string | null) =>
  (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

const words = (value: string) => value.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];

/** Folds plain English endings, so "badges" finds "badge" and "routing" finds "routed". */
const foldEnding = (word: string) => {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let stem = word;
  if (stem.length > 4 && stem.endsWith("ies")) stem = `${stem.slice(0, -3)}y`;
  else if (/(?:ss|sh|ch|x|z)es$/.test(stem)) stem = stem.slice(0, -2);
  else if (stem.endsWith("s") && !/(?:ss|us|is)$/.test(stem)) stem = stem.slice(0, -1);
  if (stem.length > 5 && stem.endsWith("ing")) stem = stem.slice(0, -3);
  else if (stem.length > 4 && stem.endsWith("ed")) stem = stem.slice(0, -2);
  if (stem.length > 3 && /([bdfgklmnprt])\1$/.test(stem)) stem = stem.slice(0, -1);
  if (stem.length > 3 && stem.endsWith("e")) stem = stem.slice(0, -1);
  return stem;
};

/** The distinct words of already normalized text, by their folded endings. */
export const lookupWords = (normalized: string): ReadonlySet<string> =>
  new Set(words(normalized).map(foldEnding));

/** The words of a query that can tell threads apart, or all of them when none can. */
export const queryWords = (normalized: string): ReadonlySet<string> => {
  const all = words(normalized);
  const telling = all.filter((word) => !COMMON_WORDS.has(word) && !/^[a-z]$/.test(word));
  return new Set((telling.length > 0 ? telling : all).map(foldEnding));
};
