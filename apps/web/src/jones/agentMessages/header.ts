/**
 * Whether the header Jones writes atop an agent message already links to `threadId`. An expanded
 * message shows that header, so its fold label needs no second link to the same thread.
 */
export function agentMessageHeaderLinksTo(text: string, threadId: string): boolean {
  const header = text.split("\n", 1)[0] ?? "";
  return header.startsWith("**T3M** · From [") && header.includes(`](t3-thread://v1/${threadId})`);
}
