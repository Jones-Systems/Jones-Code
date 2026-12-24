export function ProfileSwatch({ color }: { readonly color: string }) {
  return (
    <span
      aria-hidden
      className="block size-2.5 shrink-0 rounded-full forced-colors:border"
      style={{ backgroundColor: color }}
    />
  );
}
