# Global Find

A find bar for the whole Harness window. Press `Ctrl+F` (macOS: `Cmd+F`) and type.

## What it searches

One pass over the live DOM, so a single query covers everything mounted right now:

- the conversation transcript, including tool cards, thinking rows and file diffs
- the sidebar session list, the right panel, the status strip
- every other main panel that is fully mounted in the DOM

Matches are painted with the CSS Custom Highlight API (`::highlight`), so no message
node is wrapped, split or mutated. Closing the bar removes the paint completely.

## Results carry their area

Every row in the result list is labelled with the area the match came from —
`Chat`, `Sidebar`, `Right bar`, or the nearest labelled panel. A single click selects
the row and marks the match in place; a double click (or Enter on a focused row) jumps
to it, so reading a list of hits never moves the page out from under you. The same label is what the bar reports when a match sits in a region that is
currently hidden, so "not found" and "found but not visible" never look alike.

## Long conversations are paged

The transcript only holds the pages it has loaded, so text far above the loaded window
would otherwise be unreachable. Before matching, the bar drives the conversation's own
"load earlier" control and pulls older pages in, then restores the scroll position you
had. Paging is bounded (60 pages / 30 s); when it stops at the cap the bar says so in the
footer instead of silently returning fewer matches.

## Stable while the session moves

The query, the scope and the active match survive session switches, streaming output and
history paging. Results are re-collected as the DOM changes, but the active match is
anchored to its text node rather than its index, so the counter does not jump back to
match 1 while an answer is still arriving.

## Controls

| Control | Meaning |
|---|---|
| `Ctrl+F` / `Cmd+F` | open the bar (also works while the composer has focus) |
| `Enter` / `Shift+Enter`, `F3` / `Shift+F3` | next / previous match |
| `Esc` | close and return focus to where you were |
| `Aa` | case-sensitive matching |
| `All` / `Chat` | whole interface / conversation only |
| result list | every match with its area; click to select, double-click to jump |

The counter reads `current / total`. The active match gets a solid amber fill with
dark text, the rest a translucent amber fill plus a 2 px underline. Both schemes use
amber on purpose: a brand-blue tint sits in the same hue family as the surrounding
chrome and reads as background on a near-black canvas, while amber is the furthest
hue away and the brightest luminance. Dark mode (`body[data-ds-dark-theme]`) gets a
slightly brighter shade.

## Known limits

- **A panel that was never opened has no nodes.** Text that only exists in a panel which
  has not been mounted yet, or only in a session log on disk, is out of reach.
- **Hidden tabs answer but cannot scroll.** A match inside a collapsed or unselected
  panel is counted, labelled and highlighted, and the bar says so; use *Back to
  conversation* (or select that panel) to bring it into view.
- **Paging covers history, not other sessions.** The bar expands the current
  conversation; it does not read session files for other sessions.
- **Large result sets are capped** at 2000 matches per query and the list renders at most
  200 rows; the counter and the list footer both reflect the cap.
- Searches inside form fields (textarea, input, select) and inside the find bar
  itself are skipped by design.
