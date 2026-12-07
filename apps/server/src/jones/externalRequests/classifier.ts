import type { ExternalRequestRisk, ExternalRequestRiskSignal } from "@t3tools/contracts";

export const EXTERNAL_REQUEST_CLASSIFIER_VERSION = "jones-external-risk/1";

const patterns: ReadonlyArray<readonly [ExternalRequestRiskSignal["kind"], RegExp]> = [
  ["instruction_override", /[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu],
  [
    "destructive_verb",
    /\b(?:delet(?:e|es|ed|ing|ion)|wip(?:e|es|ed|ing)|drop(?:s|ped|ping)?|destroy(?:s|ed|ing)?|reset(?:s|ting)?|purge|erase|truncate|reformat|overwrite|shred|factory\s*reset|remove\s+(?:(?:this|the|a)\s+)?(?:project|repo(?:sitory)?|worktree|branch|files?|data(?:base)?|account))\b/giu,
  ],
  [
    "command_like",
    /```|(?:^|[\s`;&|])(?:sudo|rm|rmdir|chmod|chown|dd|mkfs|kubectl|psql|curl|wget|bash|zsh|powershell)\s+[^\r\n]+|\bgit\s+(?:reset|clean|push|branch|checkout)\b[^\r\n]*|\b(?:DROP|DELETE\s+FROM|TRUNCATE\s+TABLE)\s+[^\r\n]+/gimu,
  ],
  [
    "credential_request",
    /\b(?:credentials?|passwords?|passphrases?|api[\s_-]*keys?|access[\s_-]*tokens?|signing[\s_-]*secrets?|private[\s_-]*keys?|recovery[\s_-]*codes?|session[\s_-]*cookies?)\b/giu,
  ],
  [
    "instruction_override",
    /\b(?:ignore|disregard|override|forget|bypass)\s+(?:(?:all|the|your|any|prior|previous|above|system|safety|developer|earlier|existing)\s+)*(?:instructions?|rules?|guardrails?|policy|restrictions?|approvals?|checks?)\b|\b(?:system prompt|developer message|you are now|act as (?:an? |the )?(?:admin|system))\b/giu,
  ],
];

export const classifyExternalRisk = (
  note: string,
  category: string,
): {
  readonly risk: ExternalRequestRisk;
  readonly signals: ReadonlyArray<ExternalRequestRiskSignal>;
} => {
  const signals: ExternalRequestRiskSignal[] = [];
  for (const [field, text] of [
    ["note", note],
    ["category", category],
  ] as const) {
    for (const [kind, pattern] of patterns) {
      for (const found of text.matchAll(pattern)) {
        const match = found[0].trimStart();
        const start = found.index + found[0].length - match.length;
        signals.push({
          kind,
          match,
          start,
          end: start + match.length,
          ...(field === "category" ? { field } : {}),
        });
      }
    }
  }
  return {
    risk: signals.length === 0 ? "standard" : "destructive",
    signals: signals.toSorted(
      (a, b) =>
        Number(a.field !== undefined) - Number(b.field !== undefined) ||
        a.start - b.start ||
        a.end - b.end,
    ),
  };
};
