# Task Data Notes

- When modifying `content.csv` locally, always update the first row timestamp.
- `content.csv` uses row 1 as metadata: `更新时间,<ISO datetime>`.
- Row 2 is the table header, and row 3 onward contains the daily record data.
- This timestamp is used to decide whether local offline edits or online Google Sheets data is newer, so stale timestamps can cause newer local edits to be overwritten.
