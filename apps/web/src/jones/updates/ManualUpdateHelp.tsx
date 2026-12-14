import { msg, T, useGT } from "gt-react";
import type { ComponentProps } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { m } from "../../i18n/messages";
import { Button } from "../../components/ui/button";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";

/**
 * The update help that replaces upstream's "Open downloads" link. Jones Code has no public
 * download page, and an upstream build shares this app's bundle ID and would replace it.
 * Matches the desktop "Manual update required" dialog's copied text.
 */
function manualUpdateHelpDetails(input: {
  readonly appVersion: string;
  readonly availableVersion: string;
}): string {
  const { appVersion, availableVersion } = input;
  return [
    m(
      msg`Jones Code ${{ appVersion }} found version ${{ availableVersion }}, but this copy cannot install updates itself.`,
    ),
    "",
    `- ${m(msg("Update steps: docs/user/updating.md and docs/user/install.md."))}`,
    `- ${m(msg("Do not install an upstream T3 Code build or open its download page. It shares this app's bundle ID and would replace Jones Code."))}`,
    `- ${m(msg("Do not run `t3 update` or `npx t3@latest`: they act on upstream T3 Code, not Jones Code."))}`,
  ].join("\n");
}

/** Copies Jones update help for a copy that cannot install updates itself. */
export function CopyManualUpdateHelpButton({
  appVersion,
  availableVersion,
  ...buttonProps
}: {
  readonly appVersion: string;
  readonly availableVersion: string;
} & Pick<ComponentProps<typeof Button>, "size" | "variant">) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "update help",
      unavailableMessage: msg("Clipboard API is unavailable while copying update help."),
      failureMessage: msg("Could not copy update help to the clipboard."),
    },
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy update help`,
          description: error.message,
        }),
      ),
  });
  return (
    <Button
      {...buttonProps}
      onClick={() => copyToClipboard(manualUpdateHelpDetails({ appVersion, availableVersion }))}
    >
      {isCopied ? <T>Copied update help</T> : <T>Copy update help</T>}
    </Button>
  );
}
