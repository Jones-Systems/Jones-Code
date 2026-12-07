export function shouldCommitLeadingSwipe(
  canceled: boolean,
  translationX: number,
  translationY: number,
  rowWidth: number,
): boolean {
  "worklet";
  const threshold = Math.min(112, Math.max(72, rowWidth * 0.32));
  return !canceled && translationX >= threshold && Math.abs(translationY) < translationX / 2;
}
