import { T, Var } from "gt-react";

/** The one line a receiver gets when only its own owner sessions can review its requests. */
export function ReviewedElsewhere({ label }: { readonly label: string }) {
  return (
    <p role="status" className="text-sm text-muted-foreground wrap-anywhere">
      <T>
        Review requests on <Var>{label}</Var> in its app or signed-in browser.
      </T>
    </p>
  );
}
