// Preserve an existing backslash even when it precedes a table delimiter.
export function escapeMarkdownTableCell(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\|]/g, '\\$&');
}
